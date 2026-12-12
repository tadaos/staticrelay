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
