import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { createRenderer } from '../src/render.ts';
import { Store } from '../src/store.ts';
import type { AgentRecord } from '../src/types.ts';

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

/** Servers still running: a test that times out or fails before they listen must not leave them behind. */
const running = new Set<ChildProcess>();
afterEach(() => {
  for (const child of running) child.kill();
  running.clear();
});

/** Starts `strelay serve`, waits for it to listen or exit, then closes its stdin so that it ends. */
function serve(args: string[]): Promise<{ code: number | null; listened: boolean; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'serve', ...args, '--token-stdin'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    running.add(child);
    let stdout = '';
    let stderr = '';
    let listened = false;
    child.stdout.on('data', (data: Buffer) => {
      stdout += data.toString();
      if (!listened && stdout.includes('"listening"')) {
        listened = true;
        child.stdin.end();
      }
    });
    child.stderr.on('data', (data: Buffer) => (stderr += data.toString()));
    child.on('close', (code) => {
      running.delete(child);
      resolve({ code, listened, stderr });
    });
    child.stdin.write('test-token\n');
  });
}

const agent = (record: Partial<AgentRecord> & Pick<AgentRecord, 'name' | 'adapter'>): AgentRecord => ({ busy: false, ...record });

test('an agent of an earlier run that no longer passes is left out, removed, and the server starts with the others', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  const dbPath = join(dir, '.relay', 'state.db');
  mkdirSync(join(dir, '.relay'));
  const store = new Store(dbPath);
  store.put([
    { type: 'agent', record: agent({ name: 'bad', adapter: 'claude', mode: 'approval-required', sessionId: 's-1', options: { extraArgs: ['--settings', '{}'] } }) },
    { type: 'agent', record: agent({ name: 'good', adapter: 'codex', mode: 'auto' }) },
  ]);
  store.close();

  const run = await serve(['--dir', dir]);
  expect(run.listened).toBe(true);
  expect(run.code).toBe(0);
  expect(run.stderr).toContain('agente bad nao recriado: extraArgs has --settings');

  const after = new Store(dbPath);
  const agents = after.all<AgentRecord>('agent');
  after.close();
  // Removed as any removal is: the conversation stays.
  expect(agents.find((record) => record.name === 'bad')).toMatchObject({ removed: true, sessionId: 's-1' });
  expect(agents.find((record) => record.name === 'good')?.removed).toBeUndefined();
}, 30_000);

test('an agent of the config that does not pass stops the start', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  const config = join(dir, 'config.json');
  writeFileSync(
    config,
    JSON.stringify({ agents: [{ name: 'x', adapter: 'claude', mode: 'auto', options: { extraArgs: ['--settings', '{}'] } }] }),
  );
  const run = await serve([config]);
  expect(run.listened).toBe(false);
  expect(run.code).not.toBe(0);
  expect(run.stderr).toContain('extraArgs has --settings');
}, 30_000);

test('the terminal announces a turn once, though it comes again running when its conversation is known', () => {
  const render = createRenderer();
  const turn = { id: 7, agent: 'a', messageId: 1, status: 'running' as const, startedAt: 1 };
  const lines = [
    render({ seq: 1, ts: 1, type: 'turn', record: turn }),
    render({ seq: 2, ts: 1, type: 'turn', record: { ...turn, sessionId: 's-1', conversation: 1 } }),
    render({ seq: 3, ts: 2, type: 'turn', record: { ...turn, status: 'completed', endedAt: 2, text: 'ok' } }),
  ];
  expect(lines[0]).toMatch(/turno 7 iniciado/);
  expect(lines[1]).toBeUndefined();
  expect(lines[2]).toMatch(/turno 7 ok/);
});

test('the ACP profiles of the config are adapters; a stored agent of a profile no longer configured is left out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  mkdirSync(join(dir, '.relay'));
  const store = new Store(join(dir, '.relay', 'state.db'));
  store.put([{ type: 'agent', record: agent({ name: 'gone', adapter: 'old-acp', sessionId: 's-1' }) }]);
  store.close();
  const fake = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url));
  const config = join(dir, 'config.json');
  writeFileSync(
    config,
    JSON.stringify({
      acpAdapters: { 'fake-acp': { command: process.execPath, args: [fake] } },
      agents: [{ name: 'x', adapter: 'fake-acp' }],
    }),
  );
  const run = await serve([config]);
  expect(run.listened).toBe(true);
  expect(run.code).toBe(0);
  expect(run.stderr).toContain('agente gone ignorado: adaptador desconhecido "old-acp"');

  // A client cannot give the command: the options of a profile's agent are only the host's.
  writeFileSync(
    config,
    JSON.stringify({
      acpAdapters: { 'fake-acp': { command: process.execPath, args: [fake] } },
      agents: [{ name: 'y', adapter: 'fake-acp', options: { command: 'evil' } }],
    }),
  );
  const refused = await serve([config]);
  expect(refused.listened).toBe(false);
  expect(refused.stderr).toContain('takes no option "command"');

  writeFileSync(config, JSON.stringify({ acpAdapters: { claude: { command: 'x' } }, agents: [] }));
  const reserved = await serve([config]);
  expect(reserved.listened).toBe(false);
  expect(reserved.stderr).toContain('is the name of a native adapter');
}, 60_000);
