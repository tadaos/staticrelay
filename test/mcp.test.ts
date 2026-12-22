import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { BridgeCaller } from '../src/bridge.ts';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { Engine } from '../src/engine.ts';
import { createRenderer } from '../src/render.ts';
import { startServer } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { ENGINE_TOOLS } from '../src/mcp.ts';
import { PROTOCOL_VERSION, type ServerFrame } from '../src/protocol.ts';
import {
  USER,
  type AdapterCapabilities,
  type AgentAdapter,
  type AgentRecord,
  type AgentSpec,
  type AgentStatus,
  type EngineEvent,
  type McpServer,
  type SessionInput,
  type UserAnswers,
  type UserQuestion,
} from '../src/types.ts';
import { turnsEnded } from './helpers.ts';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const claude = (...extra: string[]) => new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs'), ...extra]);
const codex = (...extra: string[]) => new CodexAdapter(process.execPath, [fixture('fake-codex.mjs'), ...extra], false);

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** A folder for a test, removed once everything else of it is closed. */
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-mcp-'));
  closers.unshift(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function engineFor(options: ConstructorParameters<typeof Engine>[0] = {}): Engine {
  const engine = new Engine({ workDir: scratch(), ...options });
  closers.push(() => engine.stop());
  return engine;
}

/** Sets an environment variable for the test, put back as it was afterwards. */
function setEnv(name: string, value: string | undefined): void {
  const before = process.env[name];
  closers.unshift(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

const FULL: AdapterCapabilities = { mcp: { stdio: true, http: true, userMcp: true }, toolDeny: true };

/** Adapter that records what each session was opened with; a turn runs `script` if given. */
function recorder(
  capabilities: AdapterCapabilities = FULL,
  script?: (input: SessionInput, body: string) => Promise<string> | string,
  checkSpec?: AgentAdapter['checkSpec'],
) {
  const opens: SessionInput[] = [];
  const closed: SessionInput[] = [];
  const adapter: AgentAdapter = {
    kind: 'fake',
    capabilities,
    ...(checkSpec ? { checkSpec } : {}),
    open(input) {
      opens.push(input);
      let alive = true;
      return {
        get alive() {
          return alive;
        },
        async runTurn(prompt, onEvent) {
          onEvent({ type: 'session', sessionId: `s-${input.agent}` });
          const body = prompt.split('\n').slice(1).join('\n');
          const text = script ? await script(input, body) : 'ok';
          return { sessionId: `s-${input.agent}`, text, isError: false };
        },
        interrupt() {},
        close() {
          alive = false;
          closed.push(input);
        },
      };
    },
  };
  return { adapter, opens, closed };
}

/** The tools the bridge gives the live session of `agent`. */
function bridgeOf(engine: Engine, agent: string): BridgeCaller {
  const internal = engine as unknown as {
    agents: Map<string, { context?: { secret: string } }>;
    callerFor(secret: string): BridgeCaller | undefined;
  };
  const secret = internal.agents.get(agent)?.context?.secret;
  const caller = secret === undefined ? undefined : internal.callerFor(secret);
  if (!caller) throw new Error(`no live session of ${agent}`);
  return caller;
}

const record = (engine: Engine, name = 'a'): AgentRecord => engine.agentRecord(name)!;

const WORD: McpServer = { type: 'stdio', command: 'node', args: ['word.mjs'], env: { WORD: 'plain' } };

describe('the settings an agent gives are checked at every door', () => {
  const bad: Array<[string, Partial<AgentSpec>, RegExp]> = [
    ['a list of servers', { mcpServers: [] as unknown as Record<string, McpServer> }, /mcpServers must be an object, not a list/],
    ['null servers', { mcpServers: null as unknown as Record<string, McpServer> }, /mcpServers must be an object, not null/],
    ['a name with a dot', { mcpServers: { 'a.b': WORD } }, /invalid MCP server name "a\.b"/],
    ['a name with a space', { mcpServers: { 'a b': WORD } }, /invalid MCP server name/],
    ['an empty name', { mcpServers: { '': WORD } }, /invalid MCP server name/],
    ['a long name', { mcpServers: { [`s${'x'.repeat(64)}`]: WORD } }, /invalid MCP server name/],
    ["the engine's name", { mcpServers: { relay: WORD } }, /engine's own MCP server/],
    ["the engine's name in capitals", { mcpServers: { RELAY: WORD } }, /engine's own MCP server/],
    ['no type', { mcpServers: { s: { command: 'x' } as unknown as McpServer } }, /type must be "stdio" or "http"/],
    ['another type', { mcpServers: { s: { type: 'sse', url: 'http://x' } as unknown as McpServer } }, /type must be "stdio" or "http", not "sse"/],
    ['null server', { mcpServers: { s: null as unknown as McpServer } }, /mcpServers\.s must be an object, not null/],
    ['no command', { mcpServers: { s: { type: 'stdio' } as McpServer } }, /mcpServers\.s\.command must be a string/],
    ['an empty command', { mcpServers: { s: { type: 'stdio', command: '' } } }, /command must not be empty/],
    ['a command of two lines', { mcpServers: { s: { type: 'stdio', command: 'a\nb' } } }, /command must be on one line/],
    ['a NUL in an argument', { mcpServers: { s: { type: 'stdio', command: 'a', args: ['x\0'] } } }, /args\[0\] must not contain a NUL/],
    ['args of numbers', { mcpServers: { s: { type: 'stdio', command: 'a', args: [1] as unknown as string[] } } }, /args\[0\] must be a string/],
    ['args not a list', { mcpServers: { s: { type: 'stdio', command: 'a', args: 'x' as unknown as string[] } } }, /args must be a list/],
    ['an unknown field', { mcpServers: { s: { type: 'stdio', command: 'a', cwd: '.' } as unknown as McpServer } }, /unknown field "cwd"/],
    ['url on stdio', { mcpServers: { s: { type: 'stdio', command: 'a', url: 'http://x' } as unknown as McpServer } }, /unknown field "url"/],
    ['an env name with a dash', { mcpServers: { s: { type: 'stdio', command: 'a', env: { 'A-B': 'x' } } } }, /env has an invalid name "A-B"/],
    ['a number in env', { mcpServers: { s: { type: 'stdio', command: 'a', env: { A: 1 as unknown as string } } } }, /env\.A \(a text or \{ fromEnv \}\) must be an object, not number/],
    ['null in env', { mcpServers: { s: { type: 'stdio', command: 'a', env: { A: null as unknown as string } } } }, /must be an object, not null/],
    ['a bad fromEnv', { mcpServers: { s: { type: 'stdio', command: 'a', env: { A: { fromEnv: 'A B' } } } } }, /fromEnv must name an environment variable/],
    ['more beside fromEnv', { mcpServers: { s: { type: 'stdio', command: 'a', env: { A: { fromEnv: 'A', value: 'x' } as unknown as { fromEnv: string } } } } }, /unknown field "value"/],
    ['no url', { mcpServers: { s: { type: 'http' } as McpServer } }, /url must be a string/],
    ['not a url', { mcpServers: { s: { type: 'http', url: 'nowhere' } } }, /url is not a URL/],
    ['a file url', { mcpServers: { s: { type: 'http', url: 'file:///etc/passwd' } } }, /url must be http or https/],
    ['a header of two lines', { mcpServers: { s: { type: 'http', url: 'http://x', headers: { A: 'b\r\nC: d' } } } }, /headers\.A must be on one line/],
    ['a header name with a colon', { mcpServers: { s: { type: 'http', url: 'http://x', headers: { 'A:': 'b' } } } }, /headers has an invalid name/],
    ['too many servers', { mcpServers: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`s${i}`, WORD])) }, /at most 32 servers/],
    ['userMcp of a text', { userMcp: 'no' as unknown as boolean }, /userMcp must be true or false, not string/],
    ['userMcp null', { userMcp: null as unknown as boolean }, /userMcp must be true or false, not null/],
    ['tools of a list', { tools: [] as unknown as { deny: string[] } }, /tools must be an object, not a list/],
    ['tools with allow', { tools: { allow: ['x'] } as unknown as { deny: string[] } }, /tools has an unknown field "allow"/],
    ['deny not a list', { tools: { deny: 'Bash' as unknown as string[] } }, /tools\.deny must be a list/],
    ['deny of numbers', { tools: { deny: [3] as unknown as string[] } }, /must be a string, not number/],
    // A single tool of the engine, by its exact name, is taken (test/relay019.test.ts): anything wider is not.
    ['the engine server', { tools: { deny: ['mcp:relay'] } }, /engine's own MCP server only single tools can be turned off/],
    ['a tool the engine has not', { tools: { deny: ['mcp:relay:nothing'] } }, /engine's own MCP server only single tools can be turned off/],
    ['an engine tool in capitals', { tools: { deny: ['mcp:Relay:send'] } }, /engine's own MCP server only single tools can be turned off/],
    ["the engine server by the CLI's name", { tools: { deny: ['mcp__relay'] } }, /engine's own MCP server only single tools can be turned off/],
    ["an engine tool by the CLI's name, with a rule", { tools: { deny: ['mcp__relay__ask(x)'] } }, /engine's own MCP server only single tools can be turned off/],
    ['an option for a tool', { tools: { deny: ['--dangerously-skip-permissions'] } }, /starts with a letter/],
    ['three parts', { tools: { deny: ['mcp:a:b:c'] } }, /write mcp:<server> or mcp:<server>:<tool>/],
    ['an empty server', { tools: { deny: ['mcp:'] } }, /write mcp:<server>/],
  ];

  test.each(bad)('addAgent refuses %s, and nothing is added', (_name, given, message) => {
    const engine = engineFor();
    const { adapter } = recorder();
    expect(() => engine.addAgent({ name: 'a', adapter, ...given })).toThrow(message);
    expect(engine.hasAgent('a')).toBe(false);
    expect(engine.snapshot().agents).toEqual([]);
  });

  // null clears a setting in an update.
  test.each(bad.filter(([, given]) => !Object.values(given as Record<string, unknown>).includes(null)))('updateAgent refuses %s, and nothing changes', (_name, given, message) => {
    const engine = engineFor();
    const { adapter } = recorder();
    engine.addAgent({ name: 'a', adapter, mcpServers: { word: WORD } });
    const before = JSON.stringify(record(engine));
    expect(() => engine.updateAgent('a', given as Parameters<Engine['updateAgent']>[1])).toThrow(message);
    expect(JSON.stringify(record(engine))).toBe(before);
  });

  test('what the adapter does not declare is refused, with the reason', () => {
    const engine = engineFor();
    const none = recorder({}).adapter;
    expect(() => engine.addAgent({ name: 'a', adapter: none, mcpServers: { word: WORD } })).toThrow(
      /mcpServers\.word is a stdio server, which this adapter does not take/,
    );
    const stdioOnly = recorder({ mcp: { stdio: true } }).adapter;
    expect(() => engine.addAgent({ name: 'a', adapter: stdioOnly, mcpServers: { web: { type: 'http', url: 'http://x' } } })).toThrow(
      /mcpServers\.web is a http server, which this adapter does not take/,
    );
    expect(() => engine.addAgent({ name: 'a', adapter: stdioOnly, userMcp: false })).toThrow(/userMcp: false is not offered/);
    expect(() => engine.addAgent({ name: 'a', adapter: stdioOnly, tools: { deny: ['Bash'] } })).toThrow(/cannot turn tools off/);
    // What says nothing more than the default passes anywhere.
    engine.addAgent({ name: 'a', adapter: none, userMcp: true, tools: { deny: [] }, mcpServers: {} });
    expect(record(engine)).toMatchObject({ userMcp: true, tools: { deny: [] }, mcpServers: {} });
  });

  test('the adapter is checked with the settings the agent gives', () => {
    const engine = engineFor();
    const seen: unknown[] = [];
    const { adapter } = recorder(FULL, undefined, (spec) => {
      seen.push({ mcpServers: spec.mcpServers, userMcp: spec.userMcp, tools: spec.tools });
      if (spec.tools?.deny?.includes('Nope')) throw new Error('Nope is not a tool');
    });
    expect(() => engine.addAgent({ name: 'a', adapter, tools: { deny: ['Nope'] } })).toThrow(/Nope is not a tool/);
    engine.addAgent({ name: 'a', adapter, mcpServers: { word: WORD }, userMcp: false, tools: { deny: ['Bash'] } });
    expect(seen.at(-1)).toEqual({ mcpServers: { word: WORD }, userMcp: false, tools: { deny: ['Bash'] } });
    expect(() => engine.updateAgent('a', { tools: { deny: ['Nope'] } })).toThrow(/Nope is not a tool/);
    expect(record(engine).tools).toEqual({ deny: ['Bash'] });
  });

  test('the record keeps its own copy of what was given', () => {
    const engine = engineFor();
    const { adapter } = recorder();
    const servers: Record<string, McpServer> = { word: { type: 'stdio', command: 'node', args: ['a'] } };
    const deny = ['Bash'];
    engine.addAgent({ name: 'a', adapter, mcpServers: servers, tools: { deny } });
    (servers.word as { args: string[] }).args.push('b');
    servers.other = WORD;
    deny.push('Edit');
    expect(record(engine).mcpServers).toEqual({ word: { type: 'stdio', command: 'node', args: ['a'] } });
    expect(record(engine).tools).toEqual({ deny: ['Bash'] });
  });
});

describe('the session gets the servers, values read as it opens', () => {
  test('a value from the environment is read at each opening, and the record keeps only its name', async () => {
    setEnv('STRELAY_TEST_TOKEN', 'first-value');
    const engine = engineFor();
    const { adapter, opens } = recorder();
    engine.addAgent({
      name: 'a',
      adapter,
      mcpServers: {
        word: { type: 'stdio', command: 'node', env: { TOKEN: { fromEnv: 'STRELAY_TEST_TOKEN' }, PLAIN: 'p' } },
        web: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: { fromEnv: 'STRELAY_TEST_TOKEN' } } },
      },
      userMcp: false,
      tools: { deny: ['mcp:word:secret_word', 'Bash'] },
    });
    // Nothing is read before a session opens.
    expect(opens).toHaveLength(0);
    await engine.ask(USER, 'a', 'one');
    expect(opens[0]!.mcpServers).toEqual({
      word: { type: 'stdio', command: 'node', env: { TOKEN: 'first-value', PLAIN: 'p' } },
      web: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'first-value' } },
    });
    expect(opens[0]!.userMcp).toBe(false);
    expect(opens[0]!.tools).toEqual({ deny: ['mcp:word:secret_word', 'Bash'] });
    expect(record(engine).mcpServers!.word).toEqual({
      type: 'stdio',
      command: 'node',
      env: { TOKEN: { fromEnv: 'STRELAY_TEST_TOKEN' }, PLAIN: 'p' },
    });
    // The open session goes on with what it read; a new one reads again.
    process.env.STRELAY_TEST_TOKEN = 'second-value';
    await engine.ask(USER, 'a', 'two');
    expect(opens).toHaveLength(1);
    expect(engine.updateAgent('a', { role: 'reader' })).toBe(true);
    await engine.ask(USER, 'a', 'three');
    expect(opens).toHaveLength(2);
    expect((opens[1]!.mcpServers!.word as { env: Record<string, string> }).env.TOKEN).toBe('second-value');
  });

  test('an agent that says nothing of MCP gets nothing of it', async () => {
    const engine = engineFor();
    const { adapter, opens } = recorder();
    engine.addAgent({ name: 'a', adapter, tools: { deny: [] }, mcpServers: {} });
    await engine.ask(USER, 'a', 'one');
    expect('mcpServers' in opens[0]!).toBe(false);
    expect('userMcp' in opens[0]!).toBe(false);
    expect('tools' in opens[0]!).toBe(false);
  });

  test('a variable that is not set fails the turn, names it and no value, and opens nothing', async () => {
    setEnv('STRELAY_TEST_MISSING', undefined);
    setEnv('STRELAY_TEST_PRESENT', 'present-value-1234');
    const engine = engineFor();
    const { adapter, opens } = recorder();
    engine.addAgent({
      name: 'a',
      adapter,
      mcpServers: {
        ok: { type: 'stdio', command: 'node', env: { P: { fromEnv: 'STRELAY_TEST_PRESENT' } } },
        web: { type: 'http', url: 'http://x', headers: { 'X-Key': { fromEnv: 'STRELAY_TEST_MISSING' } } },
      },
    });
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    await expect(engine.ask(USER, 'a', 'one')).rejects.toMatchObject({ kind: 'permission' });
    expect(opens).toHaveLength(0);
    const [ended] = turnsEnded(events);
    expect(ended!.failure).toMatchObject({ kind: 'permission', sessionReusable: true });
    expect(ended!.text).toContain('STRELAY_TEST_MISSING');
    expect(ended!.text).toContain('"web"');
    expect(ended!.text).toContain('X-Key');
    expect(JSON.stringify(engine.snapshot())).not.toContain('present-value-1234');
    expect(record(engine).status?.mcp).toBeUndefined();
    // Set, the next turn runs.
    process.env.STRELAY_TEST_MISSING = 'now-set';
    expect(await engine.ask(USER, 'a', 'two')).toBe('ok');
    expect(opens).toHaveLength(1);
  });

  test('a failure that quotes a value read for the session is stored without it; an answer is the agent\'s', async () => {
    setEnv('STRELAY_TEST_QUOTED', 'quoted-value-77');
    const engine = engineFor();
    const { adapter } = recorder(FULL);
    const read = (input: SessionInput) => (input.mcpServers!.word as { env: Record<string, string> }).env.K;
    adapter.open = ((open) => (input: SessionInput) => {
      const session = open(input);
      return {
        ...session,
        alive: true,
        runTurn: async (prompt: string) =>
          prompt.endsWith('fail')
            ? { text: `could not start with K=${read(input)}`, isError: true, failure: { kind: 'transport' as const } }
            : { text: `the server said ${read(input)}`, isError: false },
      };
    })(adapter.open.bind(adapter));
    engine.addAgent({ name: 'a', adapter, mcpServers: { word: { type: 'stdio', command: 'x', env: { K: { fromEnv: 'STRELAY_TEST_QUOTED' } } } } });
    await expect(engine.ask(USER, 'a', 'fail')).rejects.toThrow('could not start with K=[secret]');
    expect(await engine.ask(USER, 'a', 'answer')).toBe('the server said quoted-value-77');
    const texts = engine.snapshot().turns.map((turn) => turn.text);
    expect(texts).toEqual(['could not start with K=[secret]', 'the server said quoted-value-77']);
  });

  test('a change of servers reopens the session, keeps the conversation, and null clears', async () => {
    const engine = engineFor();
    const { adapter, opens, closed } = recorder();
    engine.addAgent({ name: 'a', adapter, mcpServers: { word: WORD } });
    await engine.ask(USER, 'a', 'one');
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    expect(engine.updateAgent('a', { mcpServers: { other: { type: 'http', url: 'http://h' } }, tools: { deny: ['mcp:other'] } })).toBe(true);
    await engine.idle();
    // One write: one event of the agent.
    expect(events.filter((event) => event.type === 'agent')).toHaveLength(1);
    expect(closed).toHaveLength(1);
    await engine.ask(USER, 'a', 'two');
    expect(opens[1]!.sessionId).toBe('s-a');
    expect(opens[1]!.mcpServers).toEqual({ other: { type: 'http', url: 'http://h' } });
    expect(opens[1]!.tools).toEqual({ deny: ['mcp:other'] });
    expect(engine.updateAgent('a', { mcpServers: null, tools: null, userMcp: false })).toBe(true);
    expect(record(engine)).not.toHaveProperty('mcpServers');
    expect(record(engine)).not.toHaveProperty('tools');
    await engine.ask(USER, 'a', 'three');
    expect('mcpServers' in opens[2]!).toBe(false);
    expect(opens[2]!.userMcp).toBe(false);
    expect(engine.updateAgent('a', { userMcp: null })).toBe(true);
    expect(record(engine)).not.toHaveProperty('userMcp');
  });

  test('restored and forked agents keep their servers', async () => {
    const dir = scratch();
    const dbPath = join(dir, 'state.db');
    const first = new Engine({ workDir: dir, dbPath });
    const { adapter } = recorder({ ...FULL, fork: true });
    first.addAgent({ name: 'a', adapter, mcpServers: { word: WORD }, userMcp: false, tools: { deny: ['Bash'] } });
    await first.ask(USER, 'a', 'one');
    first.forkAgent('a', { name: 'b' });
    expect(record(first, 'b')).toMatchObject({ mcpServers: { word: WORD }, userMcp: false, tools: { deny: ['Bash'] } });
    await first.stop();
    const second = engineFor({ workDir: dir, dbPath });
    second.restoreAgent('a', adapter);
    expect(record(second)).toMatchObject({ mcpServers: { word: WORD }, userMcp: false, tools: { deny: ['Bash'] } });
    // A stored agent whose settings the adapter no longer takes is not restored; it can be retired.
    expect(() => second.restoreAgent('b', recorder({ fork: true }).adapter)).toThrow(/does not take/);
    expect(second.hasAgent('b')).toBe(false);
    expect(second.retireAgent('b')).toBe(true);
  });
});

describe('the state of the servers', () => {
  test('what the session reports is kept bounded, without the values read for it, and ends with it', async () => {
    setEnv('STRELAY_TEST_SECRET', 'hush-hush-42');
    const engine = engineFor();
    let report!: (status: Partial<AgentStatus>) => void;
    const { adapter } = recorder(FULL, (input) => {
      report = input.onStatus!;
      return 'ok';
    });
    engine.addAgent({ name: 'a', adapter, mcpServers: { word: { type: 'stdio', command: 'x', env: { K: { fromEnv: 'STRELAY_TEST_SECRET' } } } } });
    await engine.ask(USER, 'a', 'one');
    report({
      mcp: [
        { name: 'word', status: 'ready' },
        { name: 'bad', status: 'failed', error: 'started with K=hush-hush-42 and failed' },
        { name: 'z'.repeat(500), status: 'starting' },
        { name: 'odd', status: 'weird' },
        'junk',
        null,
        { status: 'ready' },
        ...Array.from({ length: 100 }, (_, i) => ({ name: `n${i}`, status: 'ready', error: 'e'.repeat(5000) })),
      ] as unknown as AgentStatus['mcp'],
    });
    const mcp = record(engine).status!.mcp!;
    expect(mcp).toHaveLength(64);
    expect(mcp[0]).toEqual({ name: 'word', status: 'ready' });
    expect(mcp[1]).toEqual({ name: 'bad', status: 'failed', error: 'started with K=[secret] and failed' });
    expect(Array.from(mcp[2]!.name)).toHaveLength(128);
    expect(mcp.some((state) => state.name === 'odd')).toBe(false);
    expect(Array.from(mcp[3]!.error!)).toHaveLength(500);
    expect(JSON.stringify(engine.snapshot())).not.toContain('hush-hush-42');
    // Something that is not a list says nothing of them.
    report({ mcp: 'nothing' as unknown as AgentStatus['mcp'], model: 'm' });
    expect(record(engine).status).toMatchObject({ model: 'm', mcp: expect.any(Array) });
    // The session closes: what it said of its servers goes.
    expect(engine.updateAgent('a', { role: 'r' })).toBe(true);
    expect(record(engine).status!.mcp).toBeUndefined();
    // What the closed session says afterwards is not taken.
    report({ mcp: [{ name: 'late', status: 'ready' }] });
    expect(record(engine).status!.mcp).toBeUndefined();
  });

  test('a session that goes, a removal, a stop and a restart leave no server state published', async () => {
    const dir = scratch();
    const dbPath = join(dir, 'state.db');
    const engine = new Engine({ workDir: dir, dbPath });
    const reports: Array<(status: Partial<AgentStatus>) => void> = [];
    const { adapter } = recorder(FULL, (input) => {
      reports.push(input.onStatus!);
      input.onStatus!({ mcp: [{ name: input.agent, status: 'ready' }] });
      return 'ok';
    });
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter });
    await engine.ask(USER, 'a', 'one');
    await engine.ask(USER, 'b', 'one');
    expect(record(engine, 'b').status!.mcp).toEqual([{ name: 'b', status: 'ready' }]);
    engine.removeAgent('b');
    expect(record(engine, 'b')).toMatchObject({ removed: true });
    expect(record(engine, 'b').status!.mcp).toBeUndefined();
    expect(record(engine, 'a').status!.mcp).toEqual([{ name: 'a', status: 'ready' }]);
    await engine.stop();
    const again = engineFor({ workDir: dir, dbPath });
    expect(again.agentRecord('a')!.status!.mcp).toBeUndefined();
    expect(again.agentRecord('b')!.status!.mcp).toBeUndefined();
  });

  test('a crash leaves none either: the recovery clears it', async () => {
    const dir = scratch();
    const dbPath = join(dir, 'state.db');
    const engine = new Engine({ workDir: dir, dbPath });
    const { adapter } = recorder(FULL, (input) => {
      input.onStatus!({ mcp: [{ name: 'word', status: 'ready' }] });
      return 'ok';
    });
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'one');
    expect(record(engine).status!.mcp).toHaveLength(1);
    // As after a crash: the file as it was, with no stop to clear anything.
    const copy = join(dir, 'copy.db');
    const internal = engine as unknown as { store: { db: { exec(sql: string): void } } };
    internal.store.db.exec(`VACUUM INTO '${copy.replace(/'/g, "''")}'`);
    await engine.stop();
    const again = engineFor({ workDir: dir, dbPath: copy });
    expect(again.agentRecord('a')!.status!.mcp).toBeUndefined();
  });
});

describe('children run with the servers of their parent', () => {
  function family() {
    const engine = engineFor();
    const { adapter, opens } = recorder(FULL, (input, body) => {
      if (body === 'make') bridgeOf(engine, input.agent).delegate({ task: 'help' });
      return 'ok';
    });
    return { engine, adapter, opens };
  }

  test('a child takes them on creation and follows every change of its parent', async () => {
    const { engine, adapter, opens } = family();
    engine.addAgent({ name: 'a', adapter, mcpServers: { word: WORD }, userMcp: false, tools: { deny: ['Bash'] } });
    await engine.ask(USER, 'a', 'make');
    await engine.idle();
    expect(record(engine, 'a-1')).toMatchObject({ parent: 'a', mcpServers: { word: WORD }, userMcp: false, tools: { deny: ['Bash'] } });
    const child = opens.find((input) => input.agent === 'a-1')!;
    expect(child.mcpServers).toEqual({ word: WORD });
    expect(child.userMcp).toBe(false);
    expect(child.tools).toEqual({ deny: ['Bash'] });
    // Not its own to change.
    for (const change of [{ mcpServers: null }, { userMcp: true }, { tools: { deny: [] as string[] } }]) {
      expect(() => engine.updateAgent('a-1', change)).toThrow(/child of a: its modes, options, MCP servers and tools are those of a/);
    }
    expect(engine.updateAgent('a-1', { role: 'helper' })).toBe(true);
    // The parent changes: the child's record follows at once, and its next turn opens with it.
    expect(engine.updateAgent('a', { mcpServers: { web: { type: 'http', url: 'http://w' } }, userMcp: null, tools: null })).toBe(true);
    expect(record(engine, 'a-1').mcpServers).toEqual({ web: { type: 'http', url: 'http://w' } });
    expect(record(engine, 'a-1')).not.toHaveProperty('userMcp');
    expect(record(engine, 'a-1')).not.toHaveProperty('tools');
    const before = opens.length;
    await engine.ask(USER, 'a-1', 'again');
    expect(opens).toHaveLength(before + 1);
    expect(opens.at(-1)!).toMatchObject({ agent: 'a-1', mcpServers: { web: { type: 'http', url: 'http://w' } } });
    expect('userMcp' in opens.at(-1)!).toBe(false);
  });

  test('a child added again by its name runs with its parent\'s, whatever it is given', () => {
    const { engine, adapter } = family();
    engine.addAgent({ name: 'a', adapter, mcpServers: { word: WORD } });
    return (async () => {
      await engine.ask(USER, 'a', 'make');
      await engine.idle();
      engine.removeAgent('a-1');
      engine.addAgent({ name: 'a-1', adapter, mcpServers: { mine: { type: 'http', url: 'http://mine' } }, userMcp: false });
      expect(record(engine, 'a-1')).toMatchObject({ parent: 'a', mcpServers: { word: WORD } });
      expect(record(engine, 'a-1')).not.toHaveProperty('userMcp');
    })();
  });
});

describe('claude', () => {
  async function setup(spec: Partial<AgentSpec>, ...extra: string[]) {
    const engine = engineFor();
    await engine.start();
    engine.addAgent({ name: 'a', adapter: claude(...extra), ...spec });
    return engine;
  }
  const argsOf = async (engine: Engine) => JSON.parse(await engine.ask(USER, 'a', 'args')) as string[];

  test('the servers go in the session file next to the engine\'s, which no other replaces', async () => {
    const engine = await setup({
      mcpServers: {
        word: { type: 'stdio', command: 'node', args: ['w.mjs'], env: { A: 'b' } },
        web: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer t' } },
      },
    });
    const file = JSON.parse(await engine.ask(USER, 'a', 'mcp-file')) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(file.mcpServers)).toEqual(['word', 'web', 'relay']);
    expect(file.mcpServers.word).toEqual({ type: 'stdio', command: 'node', args: ['w.mjs'], env: { A: 'b' } });
    expect(file.mcpServers.web).toEqual({ type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer t' } });
    expect(file.mcpServers.relay).toMatchObject({ type: 'http', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//) });
    const args = await argsOf(engine);
    expect(args).not.toContain('--strict-mcp-config');
    expect(args).not.toContain('--disallowedTools');
  });

  test('userMcp false leaves the user\'s servers out, and isolated says the same', async () => {
    expect(await argsOf(await setup({ userMcp: false }))).toContain('--strict-mcp-config');
    expect(await argsOf(await setup({ userMcp: true }))).not.toContain('--strict-mcp-config');
    const both = await setup({ userMcp: false, options: { isolated: true } });
    expect((await argsOf(both)).filter((arg) => arg === '--strict-mcp-config')).toHaveLength(1);
    expect(() => engineFor().addAgent({ name: 'a', adapter: claude(), userMcp: true, options: { isolated: true } })).toThrow(
      /option isolated leaves the user's own MCP servers out, and userMcp is true/,
    );
  });

  test('each entry of tools.deny is one --disallowedTools, in the name the CLI uses', async () => {
    const engine = await setup({
      mcpServers: { word: WORD },
      tools: { deny: ['mcp:word', 'mcp:other:read_file', 'Bash(git push:*)', 'WebFetch'] },
    });
    const args = await argsOf(engine);
    const denied = args.flatMap((arg, i) => (arg === '--disallowedTools' ? [args[i + 1]] : []));
    expect(denied).toEqual(['mcp__word', 'mcp__other__read_file', 'Bash(git push:*)', 'WebFetch']);
    // The engine's tools stay pre-approved.
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('mcp__relay');
  });

  test('no wildcard, and nothing that reads as the engine\'s tools', () => {
    const engine = engineFor();
    for (const entry of ['*', 'mcp__*', 'mcp__rel*', 'Bash(', 'a b']) {
      expect(() => engine.addAgent({ name: 'a', adapter: claude(), tools: { deny: [entry] } })).toThrow(/tools\.deny has/);
    }
    for (const entry of ['mcp__relay', 'mcp:relay', 'mcp:RELAY:delegate', 'mcp__relay__ask(x)']) {
      expect(() => engine.addAgent({ name: 'a', adapter: claude(), tools: { deny: [entry] } })).toThrow(/engine's own MCP server/);
    }
  });

  test('arguments that would set servers or tools are refused next to them, and only then', () => {
    const engine = engineFor();
    for (const arg of ['--strict-mcp-config', '--disallowedTools', '--disallowed-tools=x', '--settings', '--setting-sources', '--plugin-dir']) {
      for (const given of [{ mcpServers: {} }, { userMcp: true }, { tools: { deny: [] } }]) {
        expect(() => engine.addAgent({ name: 'a', adapter: claude(), ...given, options: { extraArgs: [arg, 'x'] } })).toThrow(
          /extraArgs has .*which sets MCP servers or tools/,
        );
        expect(() => engine.addAgent({ name: 'a', adapter: claude(arg, 'x'), ...given })).toThrow(
          /the adapter's arguments have .*which sets MCP servers or tools/,
        );
      }
    }
    engine.addAgent({ name: 'a', adapter: claude(), options: { extraArgs: ['--strict-mcp-config', '--disallowedTools', 'Bash'] } });
    expect(() => engine.updateAgent('a', { tools: { deny: ['Edit'] } })).toThrow(/which sets MCP servers or tools/);
    expect(() => engine.updateAgent('a', { userMcp: false })).toThrow(/which sets MCP servers or tools/);
    expect(record(engine)).not.toHaveProperty('tools');
  });

  test('the init line says how the servers are', async () => {
    const engine = await setup({
      mcpServers: {
        word: WORD,
        'fail-one': WORD,
        'pend-two': WORD,
        'auth-three': { type: 'http', url: 'http://a' },
        'off-four': WORD,
      },
    });
    await engine.ask(USER, 'a', 'pid');
    expect(record(engine).status!.mcp).toEqual([
      { name: 'word', status: 'ready' },
      { name: 'fail-one', status: 'failed' },
      { name: 'pend-two', status: 'starting' },
      { name: 'auth-three', status: 'failed', error: 'needs-auth' },
      { name: 'relay', status: 'ready' },
    ]);
  });

  test('a flood of servers in the init line is cut', async () => {
    const engine = await setup({}, '--mcp-junk');
    await engine.ask(USER, 'a', 'pid');
    const mcp = record(engine).status!.mcp!;
    expect(mcp).toHaveLength(64);
    expect(mcp.every((state) => Array.from(state.name).length <= 128)).toBe(true);
  });

  test('the session file goes with the session', async () => {
    const engine = engineFor();
    await engine.start();
    const workDir = (engine as unknown as { options: { workDir: string } }).options.workDir;
    engine.addAgent({ name: 'a', adapter: claude(), mcpServers: { word: WORD } });
    await engine.ask(USER, 'a', 'pid');
    expect(readdirSync(workDir).filter((name) => name.startsWith('mcp-a-'))).toHaveLength(1);
    expect(engine.updateAgent('a', { mcpServers: null })).toBe(true);
    for (let i = 0; i < 100 && readdirSync(workDir).some((name) => name.startsWith('mcp-a-')); i++) await new Promise((res) => setTimeout(res, 20));
    expect(readdirSync(workDir).filter((name) => name.startsWith('mcp-a-'))).toHaveLength(0);
  });
});

describe('codex', () => {
  async function setup(spec: Partial<AgentSpec>, ...extra: string[]) {
    const engine = engineFor();
    await engine.start();
    engine.addAgent({ name: 'a', adapter: codex(...extra), ...spec });
    return engine;
  }
  const configOf = async (engine: Engine) =>
    (JSON.parse(await engine.ask(USER, 'a', 'thread')) as { config: Record<string, unknown> }).config;

  test('the servers are keys of the thread\'s config, before the engine\'s own', async () => {
    const engine = await setup({
      mcpServers: {
        word: { type: 'stdio', command: 'node', args: ['w.mjs'], env: { A: 'b' } },
        bare: { type: 'stdio', command: 'x' },
        web: { type: 'http', url: 'https://example.test/mcp', headers: { Authorization: 'Bearer t' } },
      },
      tools: { deny: ['mcp:word:secret_word', 'mcp:word:other', 'mcp:bare'] },
    });
    const config = await configOf(engine);
    const keys = Object.keys(config);
    expect(config).toMatchObject({
      'mcp_servers.word.command': 'node',
      'mcp_servers.word.args': ['w.mjs'],
      'mcp_servers.word.env': { A: 'b' },
      'mcp_servers.word.disabled_tools': ['secret_word', 'other'],
      'mcp_servers.bare.command': 'x',
      'mcp_servers.bare.enabled': false,
      'mcp_servers.web.url': 'https://example.test/mcp',
      'mcp_servers.web.http_headers': { Authorization: 'Bearer t' },
    });
    expect(keys).not.toContain('mcp_servers.bare.args');
    expect(keys).not.toContain('mcp_servers.word.default_tools_approval_mode');
    expect(keys.indexOf('mcp_servers.web.http_headers')).toBeLessThan(keys.indexOf('mcp_servers.relay.url'));
  });

  test('in full access, their tools need no approval, which Codex would refuse to ask for', async () => {
    const config = await configOf(await setup({ mode: 'full-access', mcpServers: { word: WORD } }));
    expect(config['mcp_servers.word.default_tools_approval_mode']).toBe('approve');
    const asking = await configOf(await setup({ mode: 'auto-accept-edits', mcpServers: { word: WORD } }));
    expect(asking).not.toHaveProperty('mcp_servers.word.default_tools_approval_mode');
  });

  test('what Codex cannot do is refused: userMcp false, its own tools, servers it was not given', () => {
    const engine = engineFor();
    expect(() => engine.addAgent({ name: 'a', adapter: codex(), userMcp: false })).toThrow(/userMcp: false is not offered/);
    expect(() => engine.addAgent({ name: 'a', adapter: codex(), tools: { deny: ['shell'] } })).toThrow(
      /Codex can only turn off tools of MCP servers/,
    );
    expect(() => engine.addAgent({ name: 'a', adapter: codex(), mcpServers: { word: WORD }, tools: { deny: ['mcp:other:x'] } })).toThrow(
      /only turn off tools of the agent's own MCP servers/,
    );
    for (const entry of ['mcp:relay', 'mcp__relay', 'mcp:relay:nothing']) {
      expect(() => engine.addAgent({ name: 'a', adapter: codex(), tools: { deny: [entry] } })).toThrow(/engine's own MCP server/);
    }
    // A single tool of the engine is the engine's to keep from the agent: Codex hears nothing of it.
    engine.addAgent({ name: 'without', adapter: codex(), tools: { deny: ['mcp:relay:ask', 'mcp__relay__schedule_message'] } });
    engine.addAgent({ name: 'a', adapter: codex(), userMcp: true });
  });

  test('config keys and arguments that would set servers are refused next to them, and only then', () => {
    const engine = engineFor();
    for (const given of [{ mcpServers: { word: WORD } }, { userMcp: true }, { tools: { deny: [] } }]) {
      expect(() => engine.addAgent({ name: 'a', adapter: codex(), ...given, options: { config: { 'mcp_servers.word.enabled': true } } })).toThrow(
        /config has mcp_servers\.word\.enabled, which sets MCP servers or tools/,
      );
      expect(() => engine.addAgent({ name: 'a', adapter: codex(), ...given, options: { config: { mcp_servers: { x: { url: 'u' } } } } })).toThrow(
        /mcp_servers/,
      );
      expect(() => engine.addAgent({ name: 'a', adapter: codex('-c', 'mcp_servers.other.url=u'), ...given })).toThrow(
        /the adapter's arguments have mcp_servers\.other\.url, which sets MCP servers or tools/,
      );
    }
    engine.addAgent({ name: 'a', adapter: codex(), options: { config: { 'mcp_servers.mine.url': 'http://m' } } });
    expect(() => engine.updateAgent('a', { mcpServers: { word: WORD } })).toThrow(/which sets MCP servers or tools/);
  });

  test('the startup of each server makes its state, also before the thread is answered', async () => {
    for (const early of [[], ['--mcp-early']]) {
      const engine = await setup({ mcpServers: { word: WORD, 'fail-x': { type: 'stdio', command: 'x', env: { K: 'plain' } } } }, ...early);
      await engine.ask(USER, 'a', 'pid');
      expect(record(engine).status!.mcp).toEqual([
        { name: 'word', status: 'ready' },
        { name: 'fail-x', status: 'failed', error: 'MCP client for `fail-x` failed to start with {"K":"plain"}' },
      ]);
    }
  });

  test('a server turned off whole reports nothing; a flood is cut', async () => {
    const off = await setup({ mcpServers: { word: WORD }, tools: { deny: ['mcp:word'] } });
    await off.ask(USER, 'a', 'pid');
    expect(record(off).status?.mcp).toBeUndefined();
    const flood = await setup({}, '--mcp-junk');
    await flood.ask(USER, 'a', 'pid');
    const mcp = record(flood).status!.mcp!;
    expect(mcp).toHaveLength(64);
    expect(mcp.every((state) => Array.from(state.name).length <= 128 && Array.from(state.error ?? '').length <= 500)).toBe(true);
  });
});

describe('a value read from the environment is never written anywhere', () => {
  // Characters JSON escapes, and one that a URL encodes: every form it may come back in must be caught.
  const SECRET = `strelay "secret" \\ ${process.pid}\n${Date.now().toString(36)}-zq`;
  const HEADER = `strelay "header" \\ ${process.pid}-${Date.now().toString(36)}-hq`;
  /** The forms a value can take in a text: as it is, inside a JSON string (once and twice), and in a URL. */
  const forms = (value: string) => {
    const once = JSON.stringify(value).slice(1, -1);
    return [value, once, JSON.stringify(once).slice(1, -1), encodeURIComponent(value)];
  };
  const leaks = (text: string) =>
    [SECRET, HEADER].flatMap(forms).reduce((count, form) => count + text.split(form).length - 1, 0);

  test("not in the state file, the events, the snapshot, the server's frames, the CLI's log or the debug output", async () => {
    setEnv('STRELAY_TEST_VALUE', SECRET);
    setEnv('STRELAY_TEST_HEADER', HEADER);
    setEnv('STRELAY_DEBUG', '1');
    const dir = scratch();
    const dbPath = join(dir, 'state.db');
    const workDir = join(dir, 'work');
    const engine = new Engine({ workDir, dbPath });
    closers.push(() => engine.stop());
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    // What `strelay run` prints and logs: the renderer's lines and every event as JSON.
    const render = createRenderer();
    const printed: string[] = [];
    engine.on((event) => {
      printed.push(JSON.stringify(event));
      const line = render(event);
      if (line) printed.push(line);
    });
    const debug: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void debug.push(args.map(String).join(' ')));
    closers.push(() => spy.mockRestore());
    await engine.start();
    const server = await startServer(engine, { token: 'token', adapters: { claude: () => claude(), codex: () => codex() } });
    closers.push(() => server.close());
    const frames: string[] = [];
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
    closers.push(() => socket.close());
    await new Promise((res, rej) => ((socket.onopen = res), (socket.onerror = rej)));
    const answers = new Map<number, (frame: ServerFrame) => void>();
    socket.onmessage = (message) => {
      frames.push(String(message.data));
      const frame = JSON.parse(String(message.data)) as ServerFrame & { id?: number };
      if (frame.id !== undefined) answers.get(frame.id)?.(frame);
    };
    let id = 0;
    const call = (method: string, params: unknown) =>
      new Promise<ServerFrame>((res) => {
        answers.set(++id, res);
        socket.send(JSON.stringify({ id, method, params }));
      });
    await call('auth', { token: 'token', protocol: PROTOCOL_VERSION });
    await call('subscribe', {});
    const servers = (header: string): Record<string, McpServer> => ({
      word: { type: 'stdio', command: 'node', env: { TOKEN: { fromEnv: 'STRELAY_TEST_VALUE' } } },
      'fail-echo': { type: 'stdio', command: 'node', env: { TOKEN: { fromEnv: 'STRELAY_TEST_VALUE' } } },
      web: { type: 'http', url: 'https://example.test/mcp', headers: { [header]: { fromEnv: 'STRELAY_TEST_HEADER' } } },
    });
    const command = (body: unknown) => call('command', { commandId: `c${id}`, command: body });
    await command({ type: 'agent.add', agent: { name: 'c', adapter: 'claude', mcpServers: servers('Authorization') } });
    await command({ type: 'agent.add', agent: { name: 'x', adapter: 'codex', mcpServers: servers('X-Key') } });
    await command({ type: 'message.send', to: 'c', text: 'pid' });
    await command({ type: 'message.send', to: 'x', text: 'pid' });
    await engine.idle();
    // The CLIs got it: the file of the open Claude session has it; Codex quoted it in an error, which the state has without it.
    const files = readdirSync(workDir).filter((name) => name.startsWith('mcp-c-'));
    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(workDir, files[0]!), 'utf8')).mcpServers.word.env.TOKEN).toBe(SECRET);
    // Codex quoted the env as JSON: the escaped form is what had to be caught.
    expect(engine.agentRecord('x')!.status!.mcp).toContainEqual({
      name: 'fail-echo',
      status: 'failed',
      error: 'MCP client for `fail-echo` failed to start with {"TOKEN":"[secret]"}',
    });
    // A refused configuration, quoted whole in the failure.
    engine.addAgent({ name: 'y', adapter: codex('--config-error'), mcpServers: servers('X-Key') });
    await expect(engine.ask(USER, 'y', 'pid')).rejects.toThrow(/failed to load configuration: .*\[secret\]/);
    await command({ type: 'agent.update', name: 'x', role: 'changed' });
    await command({ type: 'agent.remove', name: 'c' });
    const snapshot = JSON.stringify(engine.snapshot());
    // Everything stored, while the database is open (its write-ahead log holds the latest) and once it is closed.
    const onDisk = () => {
      const stored = readdirSync(dir).filter((entry) => entry.startsWith('state.db'));
      expect(stored.length).toBeGreaterThan(0);
      for (const name of stored) {
        const bytes = readFileSync(join(dir, name));
        expect(leaks(bytes.toString('latin1')) + leaks(bytes.toString('utf8')), name).toBe(0);
      }
      return stored;
    };
    expect(onDisk()).toContain('state.db-wal');
    await engine.stop();
    onDisk();
    expect(leaks(snapshot)).toBe(0);
    expect(leaks(JSON.stringify(events))).toBe(0);
    expect(frames.length).toBeGreaterThan(5);
    expect(leaks(frames.join('\n'))).toBe(0);
    expect(leaks(printed.join('\n'))).toBe(0);
    expect(debug.some((line) => line.startsWith('[codex]') && line.includes('[secret]'))).toBe(true);
    expect(leaks(debug.join('\n'))).toBe(0);
    // No file of a session is left in the scratch folder.
    expect(readdirSync(workDir).filter((name) => name.startsWith('mcp-'))).toEqual([]);
  });
});

describe('server', () => {
  test('agent.add and agent.update take the new fields; auth says what each adapter offers', async () => {
    const engine = engineFor();
    const server = await startServer(engine, { token: 't', adapters: { claude: () => claude(), codex: () => codex() } });
    closers.push(() => server.close());
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
    closers.push(() => socket.close());
    await new Promise((res, rej) => ((socket.onopen = res), (socket.onerror = rej)));
    const answers = new Map<number, (frame: Record<string, unknown>) => void>();
    socket.onmessage = (message) => {
      const frame = JSON.parse(String(message.data)) as Record<string, unknown>;
      if (typeof frame.id === 'number') answers.get(frame.id)?.(frame);
    };
    let id = 0;
    const call = (method: string, params: unknown) =>
      new Promise<Record<string, unknown>>((res) => {
        answers.set(++id, res);
        socket.send(JSON.stringify({ id, method, params }));
      });
    const auth = (await call('auth', { token: 't' })).result as { adapters: Record<string, AdapterCapabilities> };
    expect(auth.adapters.claude).toMatchObject({ mcp: { stdio: true, http: true, userMcp: true }, toolDeny: true });
    expect(auth.adapters.codex).toMatchObject({ mcp: { stdio: true, http: true, userMcp: false }, toolDeny: true });
    const command = (body: unknown) => call('command', { commandId: `c${id}`, command: body });
    expect(
      await command({ type: 'agent.add', agent: { name: 'a', adapter: 'claude', mcpServers: { word: WORD }, userMcp: false, tools: { deny: ['Bash'] } } }),
    ).toMatchObject({ result: { type: 'agent.add' } });
    expect(record(engine)).toMatchObject({ mcpServers: { word: WORD }, userMcp: false, tools: { deny: ['Bash'] } });
    expect(await command({ type: 'agent.add', agent: { name: 'b', adapter: 'codex', userMcp: false } })).toMatchObject({
      error: { code: 'rejected', message: expect.stringMatching(/userMcp: false is not offered/) },
    });
    expect(await command({ type: 'agent.add', agent: { name: 'b', adapter: 'claude', mcpServers: { relay: WORD } } })).toMatchObject({
      error: { code: 'rejected' },
    });
    expect(await command({ type: 'agent.update', name: 'a', mcpServers: null, tools: { deny: ['mcp:word'] }, userMcp: null })).toMatchObject({
      result: { type: 'agent.update' },
    });
    expect(record(engine)).toMatchObject({ tools: { deny: ['mcp:word'] } });
    expect(record(engine)).not.toHaveProperty('mcpServers');
    expect(await command({ type: 'agent.update', name: 'a', tools: { deny: ['mcp:relay'] } })).toMatchObject({
      error: { code: 'rejected', message: expect.stringMatching(/engine's own MCP server/) },
    });
  });
});

describe('one adapter, several agents and engines', () => {
  test('each session gets its own agent\'s servers', async () => {
    const adapter = claude();
    const one = engineFor();
    const two = engineFor();
    await one.start();
    await two.start();
    one.addAgent({ name: 'a', adapter, mcpServers: { first: WORD } });
    one.addAgent({ name: 'b', adapter, mcpServers: { second: WORD } });
    two.addAgent({ name: 'a', adapter, mcpServers: { third: WORD }, userMcp: false });
    const servers = async (engine: Engine, name: string) =>
      Object.keys((JSON.parse(await engine.ask(USER, name, 'mcp-file')) as { mcpServers: object }).mcpServers);
    expect(await servers(one, 'a')).toEqual(['first', 'relay']);
    expect(await servers(one, 'b')).toEqual(['second', 'relay']);
    expect(await servers(two, 'a')).toEqual(['third', 'relay']);
    expect(one.agentRecord('a')!.status!.mcp!.map((state) => state.name)).toEqual(['first', 'relay']);
    expect(two.agentRecord('a')!.status!.mcp!.map((state) => state.name)).toEqual(['third', 'relay']);
  });
});

describe('strelay serve', () => {
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

  /** Starts `strelay serve`, waits for it to listen or exit, then closes its stdin so that it ends. */
  function serve(args: string[]): Promise<{ code: number | null; listened: boolean; stderr: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'serve', ...args, '--token-stdin'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      closers.push(() => child.kill());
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
      child.on('close', (code) => resolve({ code, listened, stderr }));
      child.stdin.write('test-token\n');
    });
  }

  test('a stored agent whose MCP settings no longer pass is removed, and the server starts with the others', async () => {
    const dir = scratch();
    const dbPath = join(dir, '.relay', 'state.db');
    mkdirSync(join(dir, '.relay'));
    const store = new Store(dbPath);
    const agent = (record: Partial<AgentRecord> & Pick<AgentRecord, 'name' | 'adapter'>): AgentRecord => ({ busy: false, ...record });
    store.put([
      { type: 'agent', record: agent({ name: 'leaves', adapter: 'codex', userMcp: false, sessionId: 's-1' }) },
      { type: 'agent', record: agent({ name: 'reserved', adapter: 'claude', mcpServers: { relay: WORD } }) },
      { type: 'agent', record: agent({ name: 'broken', adapter: 'claude', tools: { deny: [null] } as unknown as { deny: string[] } }) },
      {
        type: 'agent',
        record: agent({
          name: 'good',
          adapter: 'claude',
          mcpServers: { word: { type: 'stdio', command: 'node', env: { T: { fromEnv: 'STRELAY_NOT_SET_ANYWHERE' } } } },
          status: { mcp: [{ name: 'word', status: 'ready' }] },
        }),
      },
    ]);
    store.close();
    const run = await serve(['--dir', dir]);
    expect(run.listened).toBe(true);
    expect(run.code).toBe(0);
    expect(run.stderr).toContain('agente leaves nao recriado: userMcp: false is not offered');
    expect(run.stderr).toContain("agente reserved nao recriado: \"relay\" is the name of the engine's own MCP server");
    expect(run.stderr).toContain('agente broken nao recriado: tools.deny[0] must be a string, not null');
    const after = new Store(dbPath);
    const agents = after.all<AgentRecord>('agent');
    after.close();
    expect(agents.find((record) => record.name === 'leaves')).toMatchObject({ removed: true, sessionId: 's-1' });
    expect(agents.find((record) => record.name === 'reserved')).toMatchObject({ removed: true });
    expect(agents.find((record) => record.name === 'broken')).toMatchObject({ removed: true });
    // A variable that is not set only matters when a session opens.
    const good = agents.find((record) => record.name === 'good')!;
    expect(good.removed).toBeUndefined();
    expect(good.status?.mcp).toBeUndefined();
  }, 30_000);

  test('an agent of the config whose MCP settings do not pass stops the start', async () => {
    const dir = scratch();
    const config = join(dir, 'config.json');
    writeFileSync(config, JSON.stringify({ agents: [{ name: 'x', adapter: 'codex', tools: { deny: ['shell'] } }] }));
    const run = await serve([config]);
    expect(run.listened).toBe(false);
    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain('Codex can only turn off tools of MCP servers');
  }, 30_000);
});

describe('what the review of task 21 found', () => {
  test('1. a short value is replaced only as a whole word, beside a longer one, in one pass', async () => {
    setEnv('STRELAY_TEST_SHORT', 'x');
    setEnv('STRELAY_TEST_LONG', 'xx "long" \\ value');
    const engine = engineFor();
    let report!: (status: Partial<AgentStatus>) => void;
    const { adapter } = recorder(FULL, (input) => {
      report = input.onStatus!;
      return 'ok';
    });
    const env = { S: { fromEnv: 'STRELAY_TEST_SHORT' }, L: { fromEnv: 'STRELAY_TEST_LONG' } };
    engine.addAgent({ name: 'a', adapter, mcpServers: { word: { type: 'stdio', command: 'c', env } } });
    await engine.ask(USER, 'a', 'one');
    const json = JSON.stringify('xx "long" \\ value').slice(1, -1);
    report({ mcp: [{ name: 'word', status: 'failed', error: `x said xx "long" \\ value, then ${json}, then ${encodeURIComponent('xx "long" \\ value')}; box x.` }] });
    expect(record(engine).status!.mcp![0]!.error).toBe('[secret] said [secret], then [secret], then [secret]; box [secret].');
  });

  test('2. no entry of tools.deny names, by its translation, a tool of the engine', () => {
    const engine = engineFor();
    for (const entry of ['mcp:relay__ask', 'mcp:RELAY__send', 'mcp__relay__l*', 'mcp__rel*', '*']) {
      expect(() => engine.addAgent({ name: 'a', adapter: recorder().adapter, tools: { deny: [entry] } }), entry).toThrow(/engine's own MCP server|ambiguous/);
    }
    // Separators inside a name would let two entries give one native name.
    for (const entry of ['mcp:a__b', 'mcp:a:b__c', 'mcp__a__b__c', 'mcp__a____b']) {
      expect(() => engine.addAgent({ name: 'a', adapter: recorder().adapter, tools: { deny: [entry] } }), entry).toThrow(/ambiguous/);
    }
    expect(() => engine.addAgent({ name: 'a', adapter: recorder().adapter, mcpServers: { a__b: WORD } })).toThrow(/invalid MCP server name/);
    engine.addAgent({ name: 'a', adapter: recorder().adapter, tools: { deny: ['mcp:docs:read_file', 'mcp__docs__read', 'mcp:relayed'] } });
  });

  test('3. an open that throws stores its error without the value, and leaves no server state', async () => {
    setEnv('STRELAY_TEST_OPEN', 'open-value-913');
    const engine = engineFor();
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: FULL,
      open(input) {
        input.onStatus!({ mcp: [{ name: 'word', status: 'ready' }], model: 'from-the-failed-session' });
        throw new Error(`could not start: K=${(input.mcpServers!.word as { env: Record<string, string> }).env.K}`);
      },
    };
    engine.addAgent({ name: 'a', adapter, mcpServers: { word: { type: 'stdio', command: 'c', env: { K: { fromEnv: 'STRELAY_TEST_OPEN' } } } } });
    await expect(engine.ask(USER, 'a', 'one')).rejects.toThrow('could not start: K=[secret]');
    await engine.idle();
    expect(record(engine).status?.mcp).toBeUndefined();
    expect(record(engine).status?.model).toBeUndefined();
    expect(JSON.stringify(events)).not.toContain('open-value-913');
    // The failure and the cleared record in one write: next to each other, nothing between.
    const ended = events.findIndex((event) => event.type === 'turn' && event.record.status === 'failed');
    const last = events.filter((event) => event.type === 'agent').at(-1)!;
    expect(last.type === 'agent' && last.record.status?.mcp).toBeUndefined();
    expect(Math.abs(events.indexOf(last) - ended)).toBe(1);
  });

  test('4. a reset or a switch of the conversation is one write, with the server state gone', async () => {
    const engine = engineFor();
    const { adapter } = recorder(FULL, (input) => {
      input.onStatus!({ mcp: [{ name: 'word', status: 'ready' }] });
      return 'ok';
    });
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'one');
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    expect(engine.resetSession('a')).toBe(true);
    await new Promise((res) => setTimeout(res, 0));
    const agents = events.filter((event) => event.type === 'agent');
    expect(agents).toHaveLength(1);
    expect(agents[0]!.type === 'agent' && agents[0]!.record.sessionId).toBeUndefined();
    expect(agents[0]!.type === 'agent' && agents[0]!.record.status?.mcp).toBeUndefined();
    await engine.ask(USER, 'a', 'two');
    events.length = 0;
    engine.switchSession('a', 's-a');
    await new Promise((res) => setTimeout(res, 0));
    // Already in it: nothing. Back to another one: one write.
    expect(events).toHaveLength(0);
  });

  test('4b. a switch to another conversation is one write too', async () => {
    const engine = engineFor();
    let n = 0;
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: FULL,
      open(input) {
        return {
          alive: true,
          async runTurn(_prompt, onEvent) {
            const sessionId = `s-${++n}`;
            onEvent({ type: 'session', sessionId });
            input.onStatus!({ mcp: [{ name: 'word', status: 'ready' }] });
            return { sessionId, text: 'ok', isError: false };
          },
          interrupt() {},
          close() {},
        };
      },
    };
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'one');
    engine.resetSession('a');
    await engine.ask(USER, 'a', 'two');
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    engine.switchSession('a', 's-1');
    await new Promise((res) => setTimeout(res, 0));
    const agents = events.filter((event) => event.type === 'agent');
    expect(agents).toHaveLength(1);
    expect(agents[0]!.type === 'agent' && agents[0]!.record).toMatchObject({ sessionId: 's-1' });
    expect(agents[0]!.type === 'agent' && agents[0]!.record.status?.mcp).toBeUndefined();
  });

  test('5. what a session found its CLI does not offer holds for the next session: the turn fails and nothing opens', async () => {
    const engine = engineFor();
    const { adapter, opens } = recorder(FULL, (input) => {
      input.onCapabilities!({ mcp: { stdio: false, http: true, userMcp: true } });
      return 'ok';
    });
    engine.addAgent({ name: 'a', adapter, mcpServers: { word: WORD } });
    await engine.ask(USER, 'a', 'one');
    expect(record(engine).capabilities?.mcp).toEqual({ stdio: false, http: true, userMcp: true });
    expect(engine.resetSession('a')).toBe(true);
    await expect(engine.ask(USER, 'a', 'two')).rejects.toMatchObject({
      kind: 'permission',
      message: expect.stringContaining('stdio server, which this adapter does not take'),
    });
    expect(opens).toHaveLength(1);
    // A correction only takes away.
    expect(engine.updateAgent('a', { mcpServers: null })).toBe(true);
    await engine.ask(USER, 'a', 'three');
    expect(opens).toHaveLength(2);
    expect(record(engine).capabilities?.mcp).toEqual({ stdio: false, http: true, userMcp: true });
  });

  test('6. what the check takes is what the adapter gets', async () => {
    const engine = engineFor();
    const adapter = recorder().adapter;
    for (const name of ['__proto__', 'constructor', 'prototype']) {
      const servers = JSON.parse(`{"${name}": {"type": "stdio", "command": "c"}}`) as Record<string, McpServer>;
      expect(() => engine.addAgent({ name: 'a', adapter, mcpServers: servers }), name).toThrow(/invalid MCP server name/);
      const env = JSON.parse(`{"${name}": "v"}`) as Record<string, string>;
      expect(() => engine.addAgent({ name: 'a', adapter, mcpServers: { s: { type: 'stdio', command: 'c', env } } }), name).toThrow(/invalid name/);
      const headers = JSON.parse(`{"${name}": "v"}`) as Record<string, string>;
      expect(() => engine.addAgent({ name: 'a', adapter, mcpServers: { s: { type: 'http', url: 'http://h', headers } } }), name).toThrow(/invalid name/);
    }
    // eslint-disable-next-line no-sparse-arrays
    const sparse = ['a', , 'b'] as string[];
    expect(() => engine.addAgent({ name: 'a', adapter, mcpServers: { s: { type: 'stdio', command: 'c', args: sparse } } })).toThrow(/args\[1\] is missing/);
    expect(() => engine.addAgent({ name: 'a', adapter, tools: { deny: sparse } })).toThrow(/tools\.deny\[1\] is missing/);
    const { adapter: kept, opens } = recorder();
    engine.addAgent({ name: 'a', adapter: kept, mcpServers: { s: { type: 'stdio', command: 'c', args: ['a', '', 'b'], env: { A: '' } } } });
    await engine.ask(USER, 'a', 'one');
    expect(opens[0]!.mcpServers).toEqual({ s: { type: 'stdio', command: 'c', args: ['a', '', 'b'], env: { A: '' } } });
  });

  test('6b. a header read from the environment that breaks its line is refused, naming no value', async () => {
    setEnv('STRELAY_TEST_BROKEN', 'v1\r\nX-Evil: 1');
    const engine = engineFor();
    const { adapter, opens } = recorder();
    engine.addAgent({ name: 'a', adapter, mcpServers: { web: { type: 'http', url: 'http://h', headers: { A: { fromEnv: 'STRELAY_TEST_BROKEN' } } } } });
    const failure = await engine.ask(USER, 'a', 'one').catch((error: Error) => error);
    expect(failure).toMatchObject({ kind: 'permission' });
    expect((failure as Error).message).toContain('STRELAY_TEST_BROKEN');
    expect((failure as Error).message).not.toContain('X-Evil');
    expect(opens).toHaveLength(0);
  });

  test('7. codex takes the native name of a tool of its own servers', async () => {
    const engine = engineFor();
    await engine.start();
    engine.addAgent({
      name: 'a',
      adapter: codex(),
      mcpServers: { docs: WORD, off: WORD },
      tools: { deny: ['mcp__docs__read', 'mcp:docs:write', 'mcp__off'] },
    });
    const config = (JSON.parse(await engine.ask(USER, 'a', 'thread')) as { config: Record<string, unknown> }).config;
    expect(config['mcp_servers.docs.disabled_tools']).toEqual(['read', 'write']);
    expect(config['mcp_servers.off.enabled']).toBe(false);
    expect(() => engine.addAgent({ name: 'b', adapter: codex(), mcpServers: { docs: WORD }, tools: { deny: ['mcp__other__read'] } })).toThrow(
      /only turn off tools of the agent's own MCP servers/,
    );
  });

  test('the bridge tools the checks guard are the bridge\'s', () => {
    const registered = [...readFileSync(fileURLToPath(new URL('../src/bridge.ts', import.meta.url)), 'utf8').matchAll(/registerTool\(\s*'([^']+)'/g)].map((m) => m[1]);
    expect([...ENGINE_TOOLS].sort()).toEqual(registered.sort());
  });

  test('the model probe stays passive: no server of an agent, no value read, no file', async () => {
    setEnv('STRELAY_TEST_NEVER_SET', undefined);
    const engine = engineFor();
    await engine.start();
    const workDir = (engine as unknown as { options: { workDir: string } }).options.workDir;
    const servers = { word: { type: 'stdio' as const, command: 'node', env: { K: { fromEnv: 'STRELAY_TEST_NEVER_SET' } } } };
    const seen: unknown[] = [];
    const spy = (adapter: ClaudeAdapter | CodexAdapter) => {
      const list = adapter.listModels.bind(adapter);
      adapter.listModels = (options) => {
        seen.push(Object.keys(options).sort());
        return list(options);
      };
      return adapter;
    };
    engine.addAgent({ name: 'c', adapter: claude(), mcpServers: servers, userMcp: false, tools: { deny: ['mcp:word'] } });
    engine.addAgent({ name: 'x', adapter: codex(), mcpServers: servers, tools: { deny: ['mcp:word'] } });
    expect((await engine.refreshModels(spy(claude()))).length).toBeGreaterThan(0);
    expect((await engine.refreshModels(spy(codex()))).length).toBeGreaterThan(0);
    expect(seen).toEqual([['cwd', 'signal'], ['cwd', 'signal']]);
    expect(readdirSync(workDir).filter((name) => name.startsWith('mcp-'))).toEqual([]);
    // Nothing of the agents changed, and no session opened for them.
    expect(record(engine, 'c').status?.mcp).toBeUndefined();
    expect(engine.snapshot().turns).toEqual([]);
  });
});

describe('what the second review of task 21 found', () => {
  const VALUE = 'second-review "value" \\ x9';

  test('1. claude: a value the CLI names as its model is not stored', async () => {
    setEnv('STRELAY_TEST_LEAK', VALUE);
    const engine = engineFor();
    await engine.start();
    engine.addAgent({
      name: 'a',
      adapter: claude('--leak-mcp-env'),
      mcpServers: { word: { type: 'stdio', command: 'node', env: { TOKEN: { fromEnv: 'STRELAY_TEST_LEAK' } } } },
    });
    await engine.ask(USER, 'a', 'pid');
    expect(record(engine).status!.model).toBe('[secret]');
    expect(JSON.stringify(engine.snapshot())).not.toContain('second-review');
  });

  test('1. every text a session gives through its callbacks is stored without the values read for it', async () => {
    setEnv('STRELAY_TEST_LEAK', VALUE);
    const json = JSON.stringify(VALUE).slice(1, -1);
    const engine = engineFor({ approvals: true });
    engine.on((event) => {
      if (event.type === 'request' && event.record.status === 'pending') {
        if (event.record.kind === 'approval') engine.resolveApproval(event.record.id, { type: 'accept' });
        else engine.answerQuestion(event.record.id, { q: ['ok'] });
      }
    });
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: { ...FULL, approvals: true, questions: true },
      open(input) {
        return {
          alive: true,
          async runTurn(_prompt, onEvent) {
            input.onStatus!({ model: VALUE, effort: `e ${json}`, permissionMode: encodeURIComponent(VALUE), limits: [{ name: VALUE, usedPercent: 1 }] });
            input.onCommands!([{ name: 'cmd', description: `runs with ${VALUE}`, argumentHint: json }]);
            input.onModels!([{ id: 'm', name: 'm', description: `knows ${VALUE}` } as never]);
            await input.requestApproval!(`tool ${VALUE}`, { token: VALUE, nested: [{ deep: json }] });
            await input.requestUserInput!([{ id: 'q', question: `asks ${VALUE}?`, options: [{ label: VALUE }] }]);
            onEvent({ type: 'notice', level: 'info', text: `notice ${VALUE}` });
            return { text: 'ok', isError: false };
          },
          interrupt() {},
          close() {},
        };
      },
    };
    engine.addAgent({ name: 'a', adapter, mcpServers: { word: { type: 'stdio', command: 'c', env: { K: { fromEnv: 'STRELAY_TEST_LEAK' } } } } });
    expect(await engine.ask(USER, 'a', 'one')).toBe('ok');
    await engine.idle();
    const all = JSON.stringify(engine.snapshot());
    for (const form of [VALUE, JSON.stringify(VALUE).slice(1, -1), encodeURIComponent(VALUE)]) expect(all).not.toContain(form);
    expect(record(engine).status).toMatchObject({ model: '[secret]', effort: 'e [secret]', permissionMode: '[secret]' });
    expect(engine.snapshot().commands[0]!.commands[0]).toEqual({ name: 'cmd', description: 'runs with [secret]', argumentHint: '[secret]' });
  });

  test('2 and 3. an open that throws leaves nothing of it: status, commands, capabilities', async () => {
    const engine = engineFor();
    let n = 0;
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: { ...FULL, modes: ['approval-required', 'full-access'] },
      open(input) {
        n++;
        if (n === 1) input.onStatus!({ mode: 'approval-required' });
        if (n === 2) {
          input.onCommands!([{ name: 'from-the-failed-session' }]);
          input.onCapabilities!({ toolDeny: false });
          throw new Error('could not start');
        }
        return {
          alive: true,
          async runTurn() {
            return { text: 'ok', isError: false };
          },
          interrupt() {},
          close() {},
        };
      },
    };
    engine.addAgent({ name: 'a', adapter, mode: 'full-access', tools: { deny: ['Bash'] } });
    await engine.ask(USER, 'a', 'one');
    expect(record(engine).status!.mode).toBe('approval-required');
    const before = JSON.stringify(record(engine).status);
    engine.resetSession('a');
    await expect(engine.ask(USER, 'a', 'two')).rejects.toThrow('could not start');
    await engine.idle();
    expect(JSON.stringify(record(engine).status)).toBe(before);
    expect(engine.snapshot().commands).toEqual([]);
    expect(record(engine).capabilities?.toolDeny).toBe(true);
    // The next turn tries to open again.
    expect(await engine.ask(USER, 'a', 'three')).toBe('ok');
    expect(n).toBe(3);
  });

  test('4. a native name goes by the servers the agent declares', async () => {
    const engine = engineFor();
    await engine.start();
    engine.addAgent({ name: 'a', adapter: codex(), mcpServers: { docs_: WORD }, tools: { deny: ['mcp__docs___read', 'mcp:docs_:write'] } });
    const config = (JSON.parse(await engine.ask(USER, 'a', 'thread')) as { config: Record<string, unknown> }).config;
    expect(config['mcp_servers.docs_.disabled_tools']).toEqual(['read', 'write']);
    // With both declared, the native form could mean either: refused, the other form named.
    expect(() =>
      engine.addAgent({ name: 'b', adapter: codex(), mcpServers: { docs: WORD, docs_: WORD }, tools: { deny: ['mcp__docs___read'] } }),
    ).toThrow(/mcp__docs___read.*more than one.*mcp:<server>:<tool>/);
    engine.addAgent({ name: 'b', adapter: codex(), mcpServers: { docs: WORD, docs_: WORD }, tools: { deny: ['mcp:docs:_read', 'mcp__docs__x'] } });
    const second = (JSON.parse(await engine.ask(USER, 'b', 'thread')) as { config: Record<string, unknown> }).config;
    expect(second['mcp_servers.docs.disabled_tools']).toEqual(['_read', 'x']);
    expect(second).not.toHaveProperty(['mcp_servers.docs_.disabled_tools']);
  });

  test('5. fromEnv never reads what process.env inherits', async () => {
    const engine = engineFor();
    for (const name of ['__proto__', 'constructor', 'prototype']) {
      expect(
        () => engine.addAgent({ name: 'a', adapter: recorder().adapter, mcpServers: { s: { type: 'stdio', command: 'c', env: { K: { fromEnv: name } } } } }),
        name,
      ).toThrow(/fromEnv/);
    }
    // Inherited names that pass the form are not set: the turn fails as for a missing variable.
    const { adapter, opens } = recorder();
    engine.addAgent({ name: 'a', adapter, mcpServers: { s: { type: 'stdio', command: 'c', env: { K: { fromEnv: 'hasOwnProperty' } } } } });
    await expect(engine.ask(USER, 'a', 'one')).rejects.toMatchObject({ kind: 'permission', message: expect.stringContaining('hasOwnProperty') });
    expect(opens).toHaveLength(0);
  });

  test('6. claude: a rule in parentheses does not hide the separators of the name', () => {
    const engine = engineFor();
    expect(() => engine.addAgent({ name: 'a', adapter: claude(), tools: { deny: ['mcp__docs__read__more(example)'] } })).toThrow(/ambiguous/);
    expect(() => engine.addAgent({ name: 'a', adapter: claude(), tools: { deny: ['mcp__docs__read__more'] } })).toThrow(/ambiguous/);
    engine.addAgent({ name: 'a', adapter: claude(), tools: { deny: ['mcp__docs__read(example)', 'Bash(git push:*)'] } });
  });
});

describe('what the check of the second review found (hiding on the way out)', () => {
  /** An adapter whose one turn runs `script` with the session's input. */
  function scripted(script: (input: SessionInput) => Promise<string>, capabilities: AdapterCapabilities = { ...FULL, approvals: true, questions: true }) {
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities,
      open(input) {
        return {
          alive: true,
          async runTurn() {
            return { text: await script(input), isError: false };
          },
          interrupt() {},
          close() {},
        };
      },
    };
    return adapter;
  }
  const env = (names: string[]) => Object.fromEntries(names.map((name) => [name, { fromEnv: name }]));

  test('1. two requests that differ only in their hidden values are two requests', async () => {
    setEnv('STRELAY_TEST_A', 'alpha-value-1');
    setEnv('STRELAY_TEST_B', 'bravo-value-2');
    const engine = engineFor({ approvals: true });
    const asked: number[] = [];
    engine.on((event) => {
      if (event.type === 'request' && event.record.status === 'pending' && event.record.kind === 'approval') {
        asked.push(event.record.id);
        engine.resolveApproval(event.record.id, { type: 'acceptForSession' });
      }
    });
    const adapter = scripted(async (input) => {
      const first = await input.requestApproval!('Read', { path: 'alpha-value-1' });
      const second = await input.requestApproval!('Read', { path: 'bravo-value-2' });
      const again = await input.requestApproval!('Read', { path: 'alpha-value-1' });
      return [first.type, second.type, again.type].join(' ');
    });
    engine.addAgent({ name: 'a', adapter, mcpServers: { s: { type: 'stdio', command: 'c', env: env(['STRELAY_TEST_A', 'STRELAY_TEST_B']) } } });
    expect(await engine.ask(USER, 'a', 'one')).toBe('acceptForSession acceptForSession accept');
    expect(asked).toHaveLength(2);
    expect(JSON.stringify(engine.snapshot())).not.toMatch(/alpha-value|bravo-value/);
  });

  test('2. the adapter gets the answers for the ids and options it asked, though they were published hidden', async () => {
    setEnv('STRELAY_TEST_A', 'alpha-value-1');
    setEnv('STRELAY_TEST_B', 'bravo-value-2');
    const engine = engineFor({ approvals: true });
    let published: UserQuestion[] = [];
    engine.on((event) => {
      if (event.type === 'request' && event.record.status === 'pending' && event.record.kind === 'question') {
        published = event.record.questions;
        engine.answerQuestion(event.record.id, {
          [published[0]!.id]: [published[0]!.options[1]!.label],
          [published[1]!.id]: [published[1]!.options[0]!.label, 'free text'],
        });
      }
    });
    let answers: UserAnswers | undefined;
    const adapter = scripted(async (input) => {
      answers = await input.requestUserInput!([
        { id: 'pick alpha-value-1', question: 'which?', options: [{ label: 'alpha-value-1' }, { label: 'bravo-value-2' }] },
        { id: 'pick bravo-value-2', question: 'and?', options: [{ label: 'x alpha-value-1' }] },
      ]);
      return 'ok';
    });
    engine.addAgent({ name: 'a', adapter, mcpServers: { s: { type: 'stdio', command: 'c', env: env(['STRELAY_TEST_A', 'STRELAY_TEST_B']) } } });
    await engine.ask(USER, 'a', 'one');
    // Published: hidden, and told apart where hiding made two the same.
    expect(published.map((question) => question.id)).toEqual(['pick [secret]#1', 'pick [secret]#2']);
    expect(published[0]!.options.map((option) => option.label)).toEqual(['[secret]#1', '[secret]#2']);
    expect(answers).toEqual({ 'pick alpha-value-1': ['bravo-value-2'], 'pick bravo-value-2': ['x alpha-value-1', 'free text'] });
  });

  test('3. an open that throws writes nothing: no status, no request', async () => {
    const engine = engineFor({ approvals: true });
    let n = 0;
    let refused: unknown;
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: { ...FULL, approvals: true, modes: ['approval-required', 'full-access'] },
      open(input) {
        n++;
        if (n === 1) input.onStatus!({ mode: 'approval-required' });
        if (n === 2) {
          void input.requestApproval!('Bash', { command: 'x' }).then((decision) => (refused = decision));
          throw new Error('could not start');
        }
        return {
          alive: true,
          async runTurn() {
            return { text: 'ok', isError: false };
          },
          interrupt() {},
          close() {},
        };
      },
    };
    engine.addAgent({ name: 'a', adapter, mode: 'full-access' });
    await engine.ask(USER, 'a', 'one');
    engine.resetSession('a');
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    await expect(engine.ask(USER, 'a', 'two')).rejects.toThrow('could not start');
    await engine.idle();
    expect(events.filter((event) => event.type === 'request')).toEqual([]);
    expect(events.filter((event) => event.type === 'agent').map((event) => event.type === 'agent' && event.record.status?.mode)).not.toContain('full-access');
    expect(refused).toEqual({ type: 'decline', message: 'the session did not open' });
  });

  test('4. what a session says while it opens is copied as it comes, in one order', async () => {
    const engine = engineFor();
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: FULL,
      open(input) {
        const status: Partial<AgentStatus> = { model: 'first' };
        input.onStatus!(status);
        input.onCommands!([{ name: 'between' }]);
        status.model = 'second';
        input.onStatus!(status);
        status.model = 'changed after';
        return {
          alive: true,
          async runTurn() {
            return { text: 'ok', isError: false };
          },
          interrupt() {},
          close() {},
        };
      },
    };
    const models: Array<string | undefined> = [];
    engine.on((event) => {
      if (event.type === 'agent') models.push(event.record.status?.model);
      if (event.type === 'commands') models.push('commands');
    });
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'one');
    // Each value as it was said, once each, in order (later records of the agent repeat the last).
    const said = models.filter((model) => model === 'first' || model === 'second' || model === 'commands');
    expect(said.filter((model, at) => model !== said[at - 1])).toEqual(['first', 'commands', 'second']);
    expect(record(engine).status!.model).toBe('second');
  });

  test('5. states and declared names are what the CLI said; free text is hidden once', async () => {
    setEnv('STRELAY_TEST_READY', 'ready');
    setEnv('STRELAY_TEST_WORD', 'secret');
    const engine = engineFor();
    let report!: (status: Partial<AgentStatus>) => void;
    const adapter = scripted(async (input) => {
      report = input.onStatus!;
      return 'ok';
    }, FULL);
    engine.addAgent({
      name: 'a',
      adapter,
      mcpServers: { ready: { type: 'stdio', command: 'c', env: env(['STRELAY_TEST_READY', 'STRELAY_TEST_WORD']) } },
    });
    await engine.ask(USER, 'a', 'one');
    report({ mcp: [{ name: 'ready', status: 'ready' }, { name: 'other', status: 'failed', error: 'the secret was ready' }] });
    expect(record(engine).status!.mcp).toEqual([
      { name: 'ready', status: 'ready' },
      { name: 'other', status: 'failed', error: 'the [secret] was [secret]' },
    ]);
  });

  test('6. codex takes no rule in parentheses', () => {
    const engine = engineFor();
    expect(() => engine.addAgent({ name: 'a', adapter: codex(), mcpServers: { docs: WORD }, tools: { deny: ['mcp__docs__read(example)'] } })).toThrow(
      /no rule in parentheses/,
    );
  });

  test('7. only readings the grammar allows make a native name ambiguous', async () => {
    const engine = engineFor();
    await engine.start();
    engine.addAgent({ name: 'a', adapter: codex(), mcpServers: { docs: WORD, docs_: WORD }, tools: { deny: ['mcp__docs____read'] } });
    const config = (JSON.parse(await engine.ask(USER, 'a', 'thread')) as { config: Record<string, unknown> }).config;
    expect(config['mcp_servers.docs_.disabled_tools']).toEqual(['_read']);
    expect(config).not.toHaveProperty(['mcp_servers.docs.disabled_tools']);
  });

  test('8. the code of a notice is hidden too', async () => {
    setEnv('STRELAY_TEST_CODE', 'code-value-77');
    const engine = engineFor();
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: FULL,
      open() {
        return {
          alive: true,
          async runTurn(_prompt, onEvent) {
            onEvent({ type: 'notice', level: 'info', code: 'x-code-value-77', text: 'code-value-77' });
            return { text: 'ok', isError: false };
          },
          interrupt() {},
          close() {},
        };
      },
    };
    engine.addAgent({ name: 'a', adapter, mcpServers: { s: { type: 'stdio', command: 'c', env: env(['STRELAY_TEST_CODE']) } } });
    await engine.ask(USER, 'a', 'one');
    const notice = engine.snapshot().items.find((item) => item.event.type === 'notice')!.event;
    expect(notice).toEqual({ type: 'notice', level: 'info', code: 'x-[secret]', text: '[secret]' });
  });
});
