import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { CLIENT_TTL_MS, digestOf, newCredential } from '../src/clients.ts';
import { Engine, StateFailure } from '../src/engine.ts';
import type { StoredPairedClient } from '../src/types.ts';

const dirs: string[] = [];
const engines: Engine[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  dirs.push(dir);
  return dir;
}

function open(dbPath?: string, workDir?: string): Engine {
  const engine = new Engine({ dbPath, workDir: workDir ?? scratch() });
  engines.push(engine);
  return engine;
}

function record(overrides: Partial<StoredPairedClient> = {}, now = 1_000): { record: StoredPairedClient; token: string } {
  const { id, token } = newCredential();
  return {
    token,
    record: { id, label: 'phone', permissions: ['read'], createdAt: now, expiresAt: now + CLIENT_TTL_MS, tokenDigest: digestOf(token), ...overrides },
  };
}

test('a paired device is stored by its digest only, listed without it, and comes back after a restart', async () => {
  const dir = scratch();
  const dbPath = join(dir, 'state.db');
  const engine = open(dbPath, dir);
  const { record: given, token } = record({ permissions: ['send', 'read', 'read'] });
  const added = engine.addPairedClient(given);
  expect(added).toEqual({ id: given.id, label: 'phone', permissions: ['read', 'send'], createdAt: 1_000, expiresAt: 1_000 + CLIENT_TTL_MS });
  expect(engine.pairedClients()).toEqual([added]);
  expect(JSON.stringify(engine.pairedClients())).not.toContain(given.tokenDigest);
  // Nothing of it is state for the clients: no event, nothing in a snapshot.
  expect(JSON.stringify(engine.snapshot())).not.toContain(given.id);
  expect(engine.eventsAfter(0)).toEqual([]);
  await engine.stop();

  const files = ['state.db', 'state.db-wal'].map((name) => {
    try {
      return readFileSync(join(dir, name)).toString('latin1');
    } catch {
      return '';
    }
  });
  expect(files.join('')).toContain(given.tokenDigest);
  expect(files.join('')).not.toContain(token);
  expect(files.join('')).not.toContain(token.split('.')[2]);

  const again = open(dbPath, dir);
  expect(again.pairedClients()).toEqual([added]);
  expect(again.pairedClientRecord(given.id)?.tokenDigest).toBe(given.tokenDigest);
});

test('permissions are checked: known ones only, never admin, always with read', () => {
  const engine = open();
  for (const permissions of [[], ['admin'], ['read', 'admin'], ['send'], ['write'], 'read']) {
    expect(() => engine.addPairedClient(record({ permissions: permissions as never }).record)).toThrow();
  }
  expect(() => engine.addPairedClient(record({ id: 'short' }).record)).toThrow(/id/);
  expect(() => engine.addPairedClient(record({ tokenDigest: 'x' }).record)).toThrow(/SHA-256/);
  expect(() => engine.addPairedClient(record({ expiresAt: 1_000 }).record)).toThrow(/expiresAt/);
  expect(() => engine.addPairedClient(record({ label: 'two\nlines' }).record)).toThrow(/label/);
  expect(engine.pairedClients()).toEqual([]);
  const { record: one } = record();
  engine.addPairedClient(one);
  expect(() => engine.addPairedClient({ ...one })).toThrow(/already exists/);
});

test('permissions change and access is revoked; the server hears of each after the write', async () => {
  const engine = open();
  const heard: string[] = [];
  engine.onPairedClientChange((id) => heard.push(id));
  const { record: given } = record();
  engine.addPairedClient(given);
  expect(engine.setPairedClientPermissions(given.id, ['read', 'respond'])?.permissions).toEqual(['read', 'respond']);
  expect(() => engine.setPairedClientPermissions(given.id, ['respond'])).toThrow(/read/);
  expect(engine.setPairedClientPermissions('unknown', ['read'])).toBeUndefined();
  // Not from inside the call.
  expect(heard).toEqual([]);
  await Promise.resolve();
  expect(heard).toEqual([given.id]);
  expect(engine.revokePairedClient(given.id)).toBe(true);
  expect(engine.revokePairedClient(given.id)).toBe(false);
  await Promise.resolve();
  expect(heard).toEqual([given.id, given.id]);
  expect(engine.pairedClients()).toEqual([]);
});

test('at most 64 valid devices; expired ones are cleared by the next pairing', () => {
  const engine = open();
  const first = record({ createdAt: 0, expiresAt: 500 }).record;
  engine.addPairedClient(first);
  for (let i = 1; i < 64; i++) engine.addPairedClient(record({}, 100).record);
  expect(() => engine.addPairedClient(record({}, 200).record)).toThrow(/64/);
  // At 600 the first one expired: it goes in the same write that stores the new one.
  engine.addPairedClient(record({}, 600).record);
  expect(engine.pairedClients()).toHaveLength(64);
  expect(engine.pairedClientRecord(first.id)).toBeUndefined();
});

test('a stopped engine refuses every change of paired devices', async () => {
  const engine = open();
  const { record: given } = record();
  engine.addPairedClient(given);
  await engine.stop();
  expect(() => engine.addPairedClient(record().record)).toThrow(/stopped/);
  expect(() => engine.setPairedClientPermissions(given.id, ['read'])).toThrow(/stopped/);
  expect(() => engine.revokePairedClient(given.id)).toThrow(/stopped/);
});

test('a write that fails stores nothing and stops the engine with the StateFailure', async () => {
  const dir = scratch();
  const dbPath = join(dir, 'state.db');
  const failures: unknown[] = [];
  const engine = new Engine({ dbPath, workDir: dir, onFailure: (failure) => failures.push(failure) });
  engines.push(engine);
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TRIGGER fail_writes BEFORE INSERT ON records WHEN NEW.type = 'paired_client' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  db.close();
  const stops: number[] = [];
  engine.onStop(() => { stops.push(1); });
  expect(() => engine.addPairedClient(record().record)).toThrow(StateFailure);
  expect(engine.pairedClients()).toEqual([]);
  await engine.stop();
  // Told once the stop it began is over.
  await new Promise((res) => setTimeout(res, 0));
  expect(failures).toEqual([engine.failure]);
  expect(stops).toEqual([1]);
});

test('onStop is told once as the stop begins, and at once (outside the call) when already stopped', async () => {
  const engine = open();
  const told: string[] = [];
  engine.onStop(() => { told.push('first'); });
  const stopping = engine.stop();
  expect(told).toEqual(['first']);
  await stopping;
  await engine.stop();
  expect(told).toEqual(['first']);
  engine.onStop(() => { told.push('late'); });
  expect(told).toEqual(['first']);
  await Promise.resolve();
  expect(told).toEqual(['first', 'late']);
});
