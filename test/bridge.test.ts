import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mkdtempSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type { BridgeCaller } from '../src/bridge.ts';
import { Engine } from '../src/engine.ts';
import { USER, type AgentAdapter, type EngineEvent, type SessionInput, type TurnResult } from '../src/types.ts';

const engines: Engine[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const engine of engines.splice(0)) await engine.stop();
});

/** Sessions that hang until interrupted, keeping what each was opened with. */
function hanging() {
  const opened: SessionInput[] = [];
  const adapter: AgentAdapter = {
    kind: 'fake',
    open(input) {
      opened.push(input);
      let stop: ((result: TurnResult) => void) | undefined;
      return {
        alive: true,
        runTurn: (_prompt, onEvent) => {
          onEvent({ type: 'session', sessionId: 's-1' });
          return new Promise<TurnResult>((res) => (stop = res));
        },
        interrupt: () => stop?.({ text: 'interrupted', isError: true, interrupted: true }),
        close: () => stop?.({ text: 'closed', isError: true }),
      };
    },
  };
  return { adapter, opened };
}

async function connect(url: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '0' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  return client;
}

const said = (result: unknown) => ((result as { content: Array<{ text: string }> }).content[0]!.text);

test('each session reaches the bridge with a secret of its own, revoked when the session ends', async () => {
  const asked: string[] = [];
  const engine = new Engine({
    workDir: mkdtempSync(join(tmpdir(), 'strelay-')),
    onUserAsk: async (from, text, session) => {
      asked.push(`${from}: ${text}`);
      return session ? 'answered' : 'no session';
    },
  });
  engines.push(engine);
  await engine.start();
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  const { adapter, opened } = hanging();
  engine.addAgent({ name: 'a', adapter });
  engine.addAgent({ name: 'b', adapter });

  const first = engine.ask(USER, 'a', 'work').catch(() => 'gone');
  await vi.waitFor(() => expect(opened).toHaveLength(1));
  const old = await connect(opened[0]!.mcp.url);
  expect(said(await old.callTool({ name: 'ask', arguments: { agent: 'user', message: 'hi?' } }))).toBe('answered');

  // The agent is removed and added again: its successor runs a turn of its own.
  engine.removeAgent('a');
  await first;
  engine.addAgent({ name: 'a', adapter });
  const second = engine.ask(USER, 'a', 'work').catch(() => 'stopped');
  await vi.waitFor(() => expect(opened).toHaveLength(2));
  expect(opened[1]!.mcp.url).not.toBe(opened[0]!.mcp.url);

  // The old session's client reaches nothing anymore.
  await expect(old.callTool({ name: 'ask', arguments: { agent: 'user', message: 'again?' } })).rejects.toThrow();
  await expect(connect(opened[0]!.mcp.url)).rejects.toThrow();
  expect(asked).toEqual(['a: hi?']);

  const current = await connect(opened[1]!.mcp.url);
  expect(said(await current.callTool({ name: 'list_agents', arguments: {} }))).toContain('"b"');

  // The secret is nowhere in the state, the events or the agent's record.
  const secret = new URL(opened[1]!.mcp.url).pathname.split('/').at(-1)!;
  expect(secret.length).toBeGreaterThanOrEqual(32);
  expect(JSON.stringify(engine.snapshot())).not.toContain(secret);
  expect(JSON.stringify(events)).not.toContain(secret);

  engine.interrupt('a');
  await second;
  // A closed session is revoked too.
  expect(engine.resetSession('a')).toBe(true);
  await expect(current.callTool({ name: 'list_agents', arguments: {} })).rejects.toThrow();
});

test('a bridge call acts only while its session is live and its process alive', async () => {
  const engine = new Engine({ workDir: mkdtempSync(join(tmpdir(), 'strelay-')) });
  engines.push(engine);
  await engine.start();
  const opened: Array<{ input: SessionInput; session: { alive: boolean } }> = [];
  const adapter: AgentAdapter = {
    kind: 'fake',
    open(input) {
      const session = {
        alive: true,
        runTurn: async () => ({ text: 'ok', isError: false }),
        interrupt() {},
        close() {},
      };
      opened.push({ input, session });
      return session;
    },
  };
  engine.addAgent({ name: 'a', adapter });
  engine.addAgent({ name: 'b', adapter, role: 'the other one' });
  await engine.ask(USER, 'a', 'hi');
  const secret = new URL(opened[0]!.input.mcp.url).pathname.split('/').at(-1)!;

  // A call let in before the session closed: it does not act once the session is gone.
  const callerFor = (engine as unknown as { callerFor(secret: string): BridgeCaller | undefined }).callerFor.bind(engine);
  const caller = callerFor(secret)!;
  expect(caller.peers().map((peer) => peer.name)).toContain('b');
  expect(engine.resetSession('a')).toBe(true);
  expect(() => caller.peers()).toThrow(/over/);
  expect(() => caller.send('b', 'hi')).toThrow(/over/);
  await expect(caller.ask('b', 'hi')).rejects.toThrow(/over/);

  // A session whose process died between turns, not yet closed by the engine, calls nothing.
  await engine.ask(USER, 'a', 'again');
  const client = await connect(opened[1]!.input.mcp.url);
  opened[1]!.session.alive = false;
  await expect(client.callTool({ name: 'send', arguments: { agent: 'b', message: 'hi' } })).rejects.toThrow();
  expect(engine.snapshot().messages.filter((message) => message.from === 'a')).toEqual([]);
});

test('a session whose process exited serves nothing, though a child of it still holds its output open', async () => {
  const { ClaudeAdapter } = await import('../src/adapters/claude.ts');
  const fake = new URL('./fixtures/fake-claude.mjs', import.meta.url);
  const engine = new Engine({ workDir: mkdtempSync(join(tmpdir(), 'strelay-')) });
  engines.push(engine);
  await engine.start();
  engine.addAgent({ name: 'a', adapter: new ClaudeAdapter(process.execPath, [fileURLToPath(fake)]) });
  engine.addAgent({ name: 'b', adapter: new ClaudeAdapter(process.execPath, [fileURLToPath(fake)]) });
  const pid = Number(await engine.ask(USER, 'a', 'pid'));
  const callerFor = (engine as unknown as { callerFor(secret: string): BridgeCaller | undefined }).callerFor.bind(engine);
  const secret = (engine as unknown as { agents: Map<string, { context?: { secret: string } }> }).agents.get('a')!.context!.secret;
  expect(callerFor(secret)).toBeDefined();
  const dying = engine.ask(USER, 'a', 'orphan-die').catch(() => 'died');
  const exited = () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  await vi.waitFor(() => expect(exited()).toBe(true), { timeout: 3000 });
  // Well before the child lets go of the output (4 s).
  await vi.waitFor(() => expect(callerFor(secret)).toBeUndefined(), { timeout: 1000 });
  expect(await dying).toBe('died');
}, 15_000);

test('delegate, task_status and task_cancel act for the session the URL names, and only on its own tasks', async () => {
  const engine = new Engine({ workDir: mkdtempSync(join(tmpdir(), 'strelay-')) });
  engines.push(engine);
  await engine.start();
  const { adapter, opened } = hanging();
  engine.addAgent({ name: 'a', adapter });
  engine.addAgent({ name: 'b', adapter });
  engine.addAgent({ name: 'c', adapter });
  const turns = ['a', 'c'].map((name) => engine.ask(USER, name, 'work').catch(() => 'stopped'));
  await vi.waitFor(() => expect(opened.map((input) => input.agent).sort()).toEqual(['a', 'c']));
  const urlOf = (agent: string) => opened.find((input) => input.agent === agent)!.mcp.url;
  const a = await connect(urlOf('a'));
  const c = await connect(urlOf('c'));
  const json = (result: unknown) => JSON.parse(said(result)) as Record<string, unknown>;

  const listed = await a.listTools();
  expect(listed.tools.map((tool) => tool.name).sort()).toEqual([
    'ask',
    'cancel_schedule',
    'delegate',
    'list_agents',
    'list_models',
    'list_schedules',
    'request_secret',
    'schedule_message',
    'send',
    'submit_output',
    'task_cancel',
    'task_status',
  ]);

  // To a peer, and to a child made for it: the answer names the task and says not to poll.
  const toPeer = json(await a.callTool({ name: 'delegate', arguments: { task: 'look into x', agent: 'b' } }));
  expect(toPeer).toMatchObject({ taskId: 1, agent: 'b', next: expect.stringMatching(/comes to you by itself.*Do not poll/) });
  const toChild = json(await a.callTool({ name: 'delegate', arguments: { task: 'look into y', role: 'looker' } }));
  expect(toChild).toMatchObject({ taskId: 2, agent: 'a-1' });
  // The caller is the URL's session, whatever the arguments say.
  expect(engine.snapshot().tasks.map((task) => [task.from, task.to])).toEqual([
    ['a', 'b'],
    ['a', 'a-1'],
  ]);
  expect(engine.agentRecord('a-1')).toMatchObject({ parent: 'a', role: 'looker' });

  expect(json(await a.callTool({ name: 'task_status', arguments: { taskId: 1 } }))).toMatchObject({ id: 1, status: 'running' });
  // c did not delegate it: it can neither read it nor stop it.
  for (const name of ['task_status', 'task_cancel']) {
    const refused = await c.callTool({ name, arguments: { taskId: 1 } });
    expect(refused.isError).toBe(true);
    expect(said(refused)).toBe('task 1 is not one you delegated');
  }
  const refused = await a.callTool({ name: 'delegate', arguments: { task: 'x', agent: 'b', model: 'm' } });
  expect(refused.isError).toBe(true);

  // a stops its task: it gets the task as it ended.
  expect(json(await a.callTool({ name: 'task_cancel', arguments: { taskId: 1 } }))).toMatchObject({ id: 1, status: 'cancelled' });
  expect(engine.snapshot().tasks[0]).toMatchObject({ status: 'cancelled', delivered: false });

  // Removed and added again, a is another agent: its old URL reaches nothing, and the new one sees none of the old tasks.
  engine.removeAgent('a');
  await expect(a.callTool({ name: 'task_status', arguments: { taskId: 2 } })).rejects.toThrow();
  engine.addAgent({ name: 'a', adapter });
  turns.push(engine.ask(USER, 'a', 'again').catch(() => 'stopped'));
  await vi.waitFor(() => expect(opened.filter((input) => input.agent === 'a')).toHaveLength(2));
  const again = await connect(opened.filter((input) => input.agent === 'a').at(-1)!.mcp.url);
  const notMine = await again.callTool({ name: 'task_status', arguments: { taskId: 2 } });
  expect([notMine.isError, said(notMine)]).toEqual([true, 'task 2 is not one you delegated']);
  await engine.stop();
  await Promise.all(turns);
});

test('a write that fails reaches the agent as the tool\'s error, before the bridge goes down', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  const dbPath = join(dir, 'state.db');
  for (const [what, when, call] of [
    ['delegate', `NEW.type = 'turn'`, { name: 'delegate', arguments: { task: 'x', agent: 'b' } }],
    ['task_cancel', `NEW.type = 'task' AND json_extract(NEW.data, '$.status') = 'cancelled'`, { name: 'task_cancel', arguments: { taskId: 1 } }],
  ] as const) {
    const path = `${dbPath}-${what}`;
    const engine = new Engine({ workDir: dir, dbPath: path, onFailure: () => {} });
    engines.push(engine);
    await engine.start();
    const { adapter, opened } = hanging();
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter });
    void engine.ask(USER, 'a', 'work').catch(() => {});
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    const client = await connect(opened[0]!.mcp.url);
    if (what === 'task_cancel') {
      await client.callTool({ name: 'delegate', arguments: { task: 'x', agent: 'b' } });
    }
    const db = new DatabaseSync(path);
    db.exec(`CREATE TRIGGER fail_writes BEFORE INSERT ON records WHEN ${when} BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    db.close();
    const result = await client.callTool(call);
    expect(result.isError).toBe(true);
    expect(said(result)).toMatch(/state could not be saved: disk full/);
  }
}, 20_000);

test('a tool refuses an argument it does not know, instead of dropping it', async () => {
  const engine = new Engine({ workDir: mkdtempSync(join(tmpdir(), 'strelay-')) });
  engines.push(engine);
  await engine.start();
  const { adapter, opened } = hanging();
  engine.addAgent({ name: 'a', adapter });
  engine.addAgent({ name: 'b', adapter });
  void engine.ask(USER, 'a', 'work').catch(() => {});
  await vi.waitFor(() => expect(opened).toHaveLength(1));
  const client = await connect(opened[0]!.mcp.url);
  for (const [name, args] of [
    ['delegate', { task: 'x', agent: 'b', attachments: ['x'] }],
    ['ask', { agent: 'b', message: 'x', mode: 'steer' }],
    ['send', { agent: 'b', message: 'x', attachments: ['x'] }],
    ['task_status', { taskId: 1, verbose: true }],
    ['task_cancel', { taskId: 1, force: true }],
    ['list_agents', { all: true }],
  ] as const) {
    const refused = await client.callTool({ name, arguments: args }).then(
      (result) => (result.isError ? said(result) : `accepted: ${said(result)}`),
      (error: Error) => error.message,
    );
    expect(refused, name).toMatch(/unrecognized/i);
  }
  expect(engine.snapshot().tasks).toEqual([]);
  expect(engine.snapshot().messages.filter((message) => message.from === 'a')).toEqual([]);
});
