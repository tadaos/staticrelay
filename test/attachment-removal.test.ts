import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, test, vi } from 'vitest';
import { Engine } from '../src/engine.ts';

/**
 * Deleting a locked file fails, as on Windows with a file another program holds
 * open without sharing; writing to an opened file fails while `failWrites`.
 */
const fault = vi.hoisted(() => ({ locked: new Set<string>(), lockAll: false, failWrites: false }));
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    unlinkSync: (path: string) => {
      if (fault.lockAll || fault.locked.has(String(path))) {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      }
      return real.unlinkSync(path);
    },
    writeFileSync: (target: unknown, ...rest: unknown[]) => {
      if (fault.failWrites && typeof target === 'number') {
        // Part of it goes out first, as when the disk fills up.
        real.writeSync(target, Buffer.from('par'));
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return (real.writeFileSync as (...args: unknown[]) => void)(target, ...rest);
    },
  };
});

const made: string[] = [];
const engines: Engine[] = [];
afterEach(async () => {
  vi.useRealTimers();
  fault.locked.clear();
  fault.lockAll = false;
  fault.failWrites = false;
  for (const engine of engines.splice(0)) await engine.stop();
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  made.push(dir);
  return dir;
};
function open(options: ConstructorParameters<typeof Engine>[0]): Engine {
  const engine = new Engine(options);
  engines.push(engine);
  return engine;
}
const text = (value: string) => new TextEncoder().encode(value);

/** Every file under the attachments folder of `workDir`. */
function stored(workDir: string): string[] {
  const root = join(workDir, 'attachments');
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

function pendingIn(dbPath: string): unknown[] {
  const db = new DatabaseSync(dbPath);
  const rows = db.prepare("SELECT id FROM records WHERE type = 'pending_attachment'").all().map((row) => row.id);
  db.close();
  return rows;
}

test('a file the clean-up at the start cannot delete keeps its record: it is tried again in the run, and at the next start', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const workDir = tempDir();
  const dbPath = join(tempDir(), 'state.db');
  const first = open({ workDir, dbPath });
  const file = first.addAttachment({ name: 'a.txt', mimeType: 'text/plain', data: text('a') });
  const [path] = stored(workDir);
  await first.stop();

  fault.locked.add(path!);
  vi.setSystemTime(Date.now() + 61 * 60_000);
  const second = open({ workDir, dbPath });
  expect(existsSync(path!)).toBe(true);
  expect(pendingIn(dbPath)).toEqual([file.id]);
  // Its hour is over: no message may use it, though its file is still there.
  expect(() => second.readAttachment(file.id)).toThrow(/unknown attachment/);
  vi.advanceTimersByTime(10 * 60_000);
  expect(pendingIn(dbPath)).toEqual([file.id]);
  await second.stop();

  // The next start tries again.
  fault.locked.clear();
  open({ workDir, dbPath });
  expect(existsSync(path!)).toBe(false);
  expect(pendingIn(dbPath)).toEqual([]);
});

test('the same, in the same run, once the file can go', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const workDir = tempDir();
  const dbPath = join(tempDir(), 'state.db');
  const engine = open({ workDir, dbPath });
  const file = engine.addAttachment({ name: 'a.txt', mimeType: 'text/plain', data: text('a') });
  const [path] = stored(workDir);
  fault.locked.add(path!);
  vi.advanceTimersByTime(61 * 60_000);
  expect(existsSync(path!)).toBe(true);
  expect(pendingIn(dbPath)).toEqual([file.id]);
  expect(() => engine.readAttachment(file.id)).toThrow(/unknown attachment/);
  expect(() => engine.submit('nobody', 'x', 'ask', 'queue', [file.id])).toThrow();
  vi.advanceTimersByTime(10 * 60_000);
  expect(pendingIn(dbPath)).toEqual([file.id]);
  fault.locked.clear();
  vi.advanceTimersByTime(10 * 60_000);
  expect(existsSync(path!)).toBe(false);
  expect(pendingIn(dbPath)).toEqual([]);
});

test('a write cut short leaves neither the file nor its record; one whose file cannot go keeps the record', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const workDir = tempDir();
  const dbPath = join(tempDir(), 'state.db');
  const engine = open({ workDir, dbPath });
  fault.failWrites = true;
  expect(() => engine.addAttachment({ name: 'a.txt', mimeType: 'text/plain', data: text('whole') })).toThrow(/ENOSPC/);
  expect(stored(workDir)).toEqual([]);
  expect(pendingIn(dbPath)).toEqual([]);

  fault.lockAll = true;
  expect(() => engine.addAttachment({ name: 'b.txt', mimeType: 'text/plain', data: text('whole') })).toThrow(/ENOSPC/);
  expect(stored(workDir)).toHaveLength(1);
  expect(pendingIn(dbPath)).toHaveLength(1);
  // The next start, past the hour, takes it.
  fault.failWrites = false;
  fault.lockAll = false;
  vi.setSystemTime(Date.now() + 61 * 60_000);
  open({ workDir, dbPath });
  expect(stored(workDir)).toEqual([]);
  expect(pendingIn(dbPath)).toEqual([]);
});
