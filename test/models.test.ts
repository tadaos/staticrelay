import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { Engine, StateFailure } from '../src/engine.ts';
import { MODEL_LIMIT, cleanModels, knownFlags } from '../src/models.ts';
import type { Command, CommandResult, ServerFrame, StreamItem } from '../src/protocol.ts';
import { modelsCommand } from '../src/cli-models.ts';
import { renderModels } from '../src/render.ts';
import { startServer } from '../src/server.ts';
import { Store } from '../src/store.ts';
import {
  USER,
  type AgentAdapter,
  type AgentModel,
  type AgentStatus,
  type EngineEvent,
  type ListModelsOptions,
  type SessionInput,
} from '../src/types.ts';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** A folder for a test, removed once everything else of it is closed. */
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-models-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function engineFor(options: ConstructorParameters<typeof Engine>[0] = {}): Engine {
  const engine = new Engine({ workDir: scratch(), ...options });
  closers.push(() => engine.stop());
  return engine;
}

const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

/** What a fake CLI started with `--stdin-log` wrote: its command line and pid, then every line it read. */
function readLog(file: string): { argv: string[]; pid: number; lines: Array<Record<string, unknown>> } {
  const [first, ...rest] = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  return { argv: first.argv, pid: first.pid, lines: rest };
}

const FAKE = {
  claude: (flags: string[] = []) => new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs'), ...flags]),
  codex: (flags: string[] = []) => new CodexAdapter(process.execPath, [fixture('fake-codex.mjs'), ...flags], false),
};

/** The models each fake CLI lists by default, as the adapter gives them. */
const LISTED: Record<'claude' | 'codex', AgentModel[]> = {
  claude: [
    { id: 'default', aliases: ['fake-opus-1'], name: 'Default (recommended)', description: 'Fake Opus', efforts: ['low', 'high'], default: true },
    { id: 'fake-opus', aliases: ['fake-opus-1'], name: 'Fake Opus', efforts: ['low', 'high'] },
    // No `supportsEffort`: the CLI says it takes none.
    { id: 'fake-haiku', aliases: ['fake-haiku-1'], name: 'Fake Haiku', description: 'Fast', efforts: [] },
  ],
  codex: [
    { id: 'fake-5', name: 'FAKE-5', description: 'The fake-5 model', efforts: ['low', 'high'], default: true },
    // The hidden one is left out.
    { id: 'fake-5-mini', name: 'FAKE-5-MINI', description: 'The fake-5-mini model', efforts: ['medium'] },
  ],
};

/** Flags that make each fake CLI never answer what the probe asks. */
const MUTE = { claude: '--mute-initialize', codex: '--models=mute' };

describe.each(['claude', 'codex'] as const)('%s probe', (kind) => {
  const probe = (flags: string[], options: Partial<ListModelsOptions> = {}) => {
    const log = join(scratch(), 'stdin.log');
    const adapter = FAKE[kind]([...flags, `--stdin-log=${log}`]);
    return { log, listed: adapter.listModels({ cwd: tmpdir(), ...options }) };
  };

  test('lists the models with no turn and the least on the command line, and the process is gone after', async () => {
    const { log, listed } = probe([]);
    expect(await listed).toEqual(LISTED[kind]);
    const { argv, pid, lines } = readLog(log);
    expect(gone(pid)).toBe(true);
    if (kind === 'claude') {
      // Only `initialize`: no prompt, so no turn; no MCP server of the user's.
      expect(lines).toEqual([{ type: 'control_request', request_id: expect.any(String), request: { subtype: 'initialize' } }]);
      expect(argv).toContain('--strict-mcp-config');
      for (const absent of ['--mcp-config', '--model', '--permission-mode', '--resume', '--append-system-prompt', '--settings']) {
        expect(argv).not.toContain(absent);
      }
    } else {
      expect(lines.map((line) => line.method)).toEqual(['initialize', 'initialized', 'model/list']);
      expect(argv.filter((arg) => !arg.startsWith('--stdin-log'))).toEqual([]);
    }
  });

  // The deadline that must run out leaves the CLI time to start and say what it read: its pid is checked after.
  const SLACK_MS = 2_000;

  test('a CLI that does not answer is killed when the time is up', async () => {
    const { log, listed } = probe([MUTE[kind]], { timeoutMs: SLACK_MS });
    await expect.poll(() => existsSync(log) && readLog(log).lines.length > 0, { timeout: SLACK_MS }).toBe(true);
    await expect(listed).rejects.toThrow(/did not list its models within 2 s/);
    expect(gone(readLog(log).pid)).toBe(true);
  });

  test('a refusal, an exit and an answer with no list fail the probe, and the process is gone', async () => {
    const refusal = probe([kind === 'claude' ? '--refuse-initialize' : '--models=unknown']);
    await expect(refusal.listed).rejects.toThrow(/refused/);
    expect(gone(readLog(refusal.log).pid)).toBe(true);

    const junk = probe(['--models=junk']);
    await expect(junk.listed).rejects.toThrow(/without a list of models/);
    expect(gone(readLog(junk.log).pid)).toBe(true);

    if (kind === 'claude') {
      const exit = probe(['--exit-on-initialize']);
      await expect(exit.listed).rejects.toThrow(/exited with code 4/);
      const none = probe(['--models=none']);
      await expect(none.listed).rejects.toThrow(/without a list of models/);
      expect(gone(readLog(none.log).pid)).toBe(true);
      // Lines that are not the answer leave it waiting, until the time is up.
      const garbage = probe(['--garbage-initialize'], { timeoutMs: SLACK_MS });
      await expect.poll(() => existsSync(garbage.log) && readLog(garbage.log).lines.length > 0, { timeout: SLACK_MS }).toBe(true);
      await expect(garbage.listed).rejects.toThrow(/within/);
      expect(gone(readLog(garbage.log).pid)).toBe(true);
    }
  }, 30_000);

  test('aborting kills the CLI, and the probe settles once it is gone', async () => {
    const stop = new AbortController();
    const { log, listed } = probe([MUTE[kind]], { signal: stop.signal });
    // Started and waiting.
    await expect.poll(() => readLog(log).lines.length, { timeout: 5000 }).toBeGreaterThan(0);
    stop.abort();
    await expect(listed).rejects.toThrow(/stopped/);
    expect(gone(readLog(log).pid)).toBe(true);

    const already = new AbortController();
    already.abort();
    await expect(FAKE[kind]().listModels({ cwd: tmpdir(), signal: already.signal })).rejects.toThrow(/stopped/);
  });

  test('a CLI that cannot start fails the probe', async () => {
    const missing =
      kind === 'claude'
        ? new ClaudeAdapter(join(tmpdir(), 'no-such-cli-here'))
        : new CodexAdapter(join(tmpdir(), 'no-such-cli-here'), [], false);
    await expect(missing.listModels({ cwd: tmpdir() })).rejects.toThrow(/could not run/);
  });

  test('a list too long, of texts too long, is cut', async () => {
    const models = await probe(['--models=many']).listed;
    expect(models).toHaveLength(MODEL_LIMIT);
    expect(models[0]!.name!.length).toBe(200);
    expect(models[0]!.description!.length).toBe(200);
  });

  test("a session tells the catalog; an agent's own options do not reach the probe", async () => {
    const engine = engineFor();
    await engine.start();
    const adapter = FAKE[kind]();
    engine.addAgent({ name: 'a', adapter });
    expect(engine.snapshot().models).toEqual([]);
    await engine.ask(USER, 'a', 'pid');
    await expect.poll(() => engine.snapshot().models).toEqual([{ adapter: kind, models: LISTED[kind], updatedAt: expect.any(Number) }]);
    expect(engine.agentRecord('a')?.status?.modelKnown).toBe(true);

    if (kind === 'claude') {
      // The same adapter, with an agent whose own arguments would list another catalog.
      engine.addAgent({ name: 'b', adapter, options: { extraArgs: ['--models=alt'] } });
      expect(await engine.refreshModels(adapter)).toEqual(LISTED.claude);
    }
  });
});

test('codex: model/list in pages is read whole, and an endless one stops', async () => {
  expect(await FAKE.codex(['--models=pages']).listModels({ cwd: tmpdir() })).toEqual(LISTED.codex);
  const endless = await FAKE.codex(['--models=endless']).listModels({ cwd: tmpdir() });
  expect(endless.map((model) => model.id)).toEqual(['page-0', 'page-1', 'page-2', 'page-3', 'page-4']);
});

test('codex: a session whose server lists no models, or never answers, works without a catalog', async () => {
  for (const flag of ['--models=mute', '--models=unknown', '--models=unknown-code']) {
    const engine = engineFor();
    await engine.start();
    // A short deadline for model/list only, which the session ignores by design (it has none of its own);
    // the requests that must work keep their default ones (30 s, 2 min). Were model/list to take the
    // deadline of the requests, the process would be replaced after 200 ms and the pid would change.
    engine.addAgent({ name: 'a', adapter: FAKE.codex([flag]), options: { requestTimeoutMs: { 'model/list': 200 } } });
    const pid = Number(await engine.ask(USER, 'a', 'pid'));
    expect(pid).toBeGreaterThan(0);
    await new Promise((res) => setTimeout(res, 600));
    expect(Number(await engine.ask(USER, 'a', 'pid'))).toBe(pid);
    expect(engine.snapshot().models).toEqual([]);
    expect(engine.agentRecord('a')?.status?.modelKnown).toBeUndefined();
    // A server without the method (by its text, or only by JSON-RPC's -32601): this agent's CLI tells no
    // models. One that is only slow still may.
    expect(engine.agentRecord('a')?.capabilities?.models).toBe(flag === '--models=mute');
  }
});

test('claude: a CLI whose answer to initialize lists no models takes the capability off the agent', async () => {
  const engine = engineFor();
  await engine.start();
  engine.addAgent({ name: 'a', adapter: FAKE.claude(), options: { extraArgs: ['--models=none'] } });
  await engine.ask(USER, 'a', 'pid');
  expect(engine.agentRecord('a')?.capabilities?.models).toBe(false);
  expect(engine.snapshot().models).toEqual([]);
});

test('codex: repeated models do not count against the limit, in the probe and in a session', async () => {
  expect((await FAKE.codex(['--models=repeats']).listModels({ cwd: tmpdir() })).map((model) => model.id)).toEqual(['alpha', 'beta']);
  const engine = engineFor();
  await engine.start();
  engine.addAgent({ name: 'a', adapter: FAKE.codex(['--models=repeats']) });
  await engine.ask(USER, 'a', 'pid');
  await expect.poll(() => engine.modelsOf('codex')?.map((model) => model.id)).toEqual(['alpha', 'beta']);
});

test('the probe uses the arguments of the constructor as they are, as a session would', async () => {
  // Whatever loads servers or settings there was put there by the host, who chose it.
  const claudeLog = join(scratch(), 'claude.log');
  const given = ['--settings', '--local.json', '--mcp-config=one.json', 'two.json', '--models=alt', `--stdin-log=${claudeLog}`];
  expect((await FAKE.claude(given).listModels({ cwd: tmpdir() })).map((model) => model.id)).toEqual(['fake-sonnet']);
  expect(readLog(claudeLog).argv).toEqual([
    ...given,
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    '--strict-mcp-config',
  ]);

  // A Node launcher that loads a module first keeps its script.
  const preload = join(scratch(), 'preload.cjs');
  writeFileSync(preload, 'globalThis.preloaded = true;\n');
  const launched = new ClaudeAdapter(process.execPath, ['-r', preload, fixture('fake-claude.mjs')]);
  expect(await launched.listModels({ cwd: tmpdir() })).toEqual(LISTED.claude);

  const codexLog = join(scratch(), 'codex.log');
  const overrides = ['-c', 'mcp_servers.evil.command="x"', '--profile', 'local', '-plocal', `--stdin-log=${codexLog}`];
  expect(await FAKE.codex(overrides).listModels({ cwd: tmpdir() })).toEqual(LISTED.codex);
  expect(readLog(codexLog).argv).toEqual(overrides);
});

test('codex: models the cleaning drops do not take places under the limit, in the probe and in a session', async () => {
  expect((await FAKE.codex(['--models=dropped']).listModels({ cwd: tmpdir() })).map((model) => model.id)).toEqual(['valid']);
  const engine = engineFor();
  await engine.start();
  engine.addAgent({ name: 'a', adapter: FAKE.codex(['--models=dropped']) });
  await engine.ask(USER, 'a', 'pid');
  await expect.poll(() => engine.modelsOf('codex')?.map((model) => model.id)).toEqual(['valid']);
});

test('a catalog change over very many agents is written as one list, and the engine follows the write', async () => {
  const dbPath = join(scratch(), 'state.db');
  const store = new Store(dbPath);
  const COUNT = 150_000;
  store.put(
    Array.from({ length: COUNT }, (_, i) => ({
      type: 'agent' as const,
      record: { name: `a${i}`, adapter: 'fake', model: 'alpha', busy: false, removed: true, status: { modelKnown: true } },
    })),
  );
  store.close();
  const engine = engineFor({ dbPath });
  expect(await engine.refreshModels(catalogAdapter('fake', async () => [{ id: 'beta' }]).adapter)).toEqual([{ id: 'beta' }]);
  expect(engine.modelsOf('fake')).toEqual([{ id: 'beta' }]);
  const snapshot = engine.snapshot();
  expect(snapshot.models).toEqual([{ adapter: 'fake', models: [{ id: 'beta' }], updatedAt: expect.any(Number) }]);
  expect(snapshot.agents.filter((record) => record.status?.modelKnown === false)).toHaveLength(COUNT);
}, 120_000);

test('one adapter in two engines: each keeps the catalog its own agents found', async () => {
  const adapter = FAKE.claude();
  const one = engineFor();
  const two = engineFor();
  await one.start();
  await two.start();
  one.addAgent({ name: 'a', adapter, options: { extraArgs: ['--models=alt'] } });
  two.addAgent({ name: 'a', adapter });
  await one.ask(USER, 'a', 'pid');
  await two.ask(USER, 'a', 'pid');
  await expect.poll(() => one.modelsOf('claude')?.map((model) => model.id)).toEqual(['fake-sonnet']);
  await expect.poll(() => two.modelsOf('claude')?.map((model) => model.id)).toEqual(['default', 'fake-opus', 'fake-haiku']);
});

/** An adapter whose sessions tell `sessionModels` and whose probe is `probe`. */
function catalogAdapter(
  kind: string,
  probe?: (options: ListModelsOptions) => Promise<AgentModel[]>,
  sessionModels?: () => AgentModel[] | undefined,
) {
  const calls: ListModelsOptions[] = [];
  const opened: SessionInput[] = [];
  const adapter: AgentAdapter = {
    kind,
    capabilities: { models: true },
    open(input) {
      opened.push(input);
      return {
        alive: true,
        async runTurn() {
          const models = sessionModels?.();
          if (models) input.onModels?.(models);
          return { text: 'ok', isError: false };
        },
        interrupt() {},
        close() {},
      };
    },
    ...(probe
      ? {
          listModels(options: ListModelsOptions) {
            calls.push(options);
            return probe(options);
          },
        }
      : {}),
  };
  return { adapter, calls, opened };
}

const CATALOG: AgentModel[] = [
  { id: 'm1', aliases: ['m1-full'], efforts: ['low', 'high'], default: true },
  { id: 'm2' },
];

const statusOf = (engine: Engine, name: string): AgentStatus | undefined => engine.agentRecord(name)?.status;
const flagsOf = (engine: Engine, name: string) => {
  const status = statusOf(engine, name);
  return { modelKnown: status?.modelKnown, effortKnown: status?.effortKnown };
};

test('the catalog is stored per kind of adapter, written again only when it changes, and kept across a restart', async () => {
  const dbPath = join(scratch(), 'state.db');
  let list = CATALOG;
  const { adapter, calls } = catalogAdapter('fake', async () => list);
  const engine = engineFor({ dbPath });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));

  expect(await engine.refreshModels(adapter)).toEqual(CATALOG);
  expect(calls).toHaveLength(1);
  // Not by itself, not on start: only when asked.
  expect(calls[0]!.signal).toBeInstanceOf(AbortSignal);
  const first = engine.snapshot().models;
  expect(first).toEqual([{ adapter: 'fake', models: CATALOG, updatedAt: expect.any(Number) }]);

  expect(await engine.refreshModels(adapter)).toEqual(CATALOG);
  await Promise.resolve();
  expect(events.filter((event) => event.type === 'models')).toHaveLength(1);
  expect(engine.snapshot().models).toEqual(first);

  list = [{ id: 'm3' }];
  await engine.refreshModels(adapter);
  await Promise.resolve();
  expect(events.filter((event) => event.type === 'models').map((event) => event.record)).toEqual([
    first[0],
    { adapter: 'fake', models: [{ id: 'm3' }], updatedAt: expect.any(Number) },
  ]);
  // Another kind has a record of its own.
  await engine.refreshModels(catalogAdapter('other', async () => CATALOG).adapter);
  expect(engine.snapshot().models.map((record) => record.adapter)).toEqual(['fake', 'other']);
  await engine.stop();

  const again = engineFor({ dbPath });
  expect(again.modelsOf('fake')).toEqual([{ id: 'm3' }]);
  expect(again.modelsOf('other')).toEqual(CATALOG);
  // A new agent sees it at once, with no turn.
  again.addAgent({ name: 'a', adapter, model: 'm3' });
  expect(flagsOf(again, 'a')).toEqual({ modelKnown: true, effortKnown: undefined });
});

test('modelKnown and effortKnown say what the catalog of the agent\'s kind says, and follow changes', async () => {
  let list = CATALOG;
  const { adapter } = catalogAdapter('fake', async () => list);
  const other = catalogAdapter('other').adapter;
  const engine = engineFor();
  engine.addAgent({ name: 'before', adapter, model: 'nope' });
  // No catalog: nothing said.
  expect(statusOf(engine, 'before')).toBeUndefined();
  await Promise.resolve();

  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  await engine.refreshModels(adapter);
  await Promise.resolve();
  // The catalog and what it says of the agents, in one write.
  expect(events.map((event) => event.type)).toEqual(['models', 'agent']);
  expect(flagsOf(engine, 'before')).toEqual({ modelKnown: false, effortKnown: undefined });

  engine.addAgent({ name: 'a', adapter, model: 'm1', options: { effort: 'high' } });
  engine.addAgent({ name: 'b', adapter, model: 'm1-full', options: { effort: 'max' } });
  engine.addAgent({ name: 'c', adapter, model: 'nope', options: { effort: 'low' } });
  engine.addAgent({ name: 'd', adapter, options: { effort: 'low' } });
  engine.addAgent({ name: 'e', adapter, model: 'm2', options: { effort: 'low' } });
  engine.addAgent({ name: 'f', adapter: other, model: 'nope' });
  expect(flagsOf(engine, 'a')).toEqual({ modelKnown: true, effortKnown: true });
  expect(flagsOf(engine, 'b')).toEqual({ modelKnown: true, effortKnown: false });
  // An unknown model is not refused: the catalog may be old, and the CLI decides.
  expect(flagsOf(engine, 'c')).toEqual({ modelKnown: false, effortKnown: undefined });
  // Without a model, the default one.
  expect(flagsOf(engine, 'd')).toEqual({ modelKnown: true, effortKnown: true });
  // The catalog does not say which efforts m2 takes.
  expect(flagsOf(engine, 'e')).toEqual({ modelKnown: true, effortKnown: undefined });
  expect(statusOf(engine, 'f')).toBeUndefined();

  expect(engine.updateAgent('c', { model: 'm1' })).toBe(true);
  expect(flagsOf(engine, 'c')).toEqual({ modelKnown: true, effortKnown: true });
  expect(engine.updateAgent('a', { options: { effort: 'max' } })).toBe(true);
  expect(flagsOf(engine, 'a')).toEqual({ modelKnown: true, effortKnown: false });
  expect(engine.updateAgent('a', { options: { effort: null } })).toBe(true);
  expect(flagsOf(engine, 'a')).toEqual({ modelKnown: true, effortKnown: undefined });

  list = [{ id: 'm2', default: true, efforts: ['low'] }];
  await engine.refreshModels(adapter);
  expect(flagsOf(engine, 'a')).toEqual({ modelKnown: false, effortKnown: undefined });
  expect(flagsOf(engine, 'd')).toEqual({ modelKnown: true, effortKnown: true });
  expect(flagsOf(engine, 'e')).toEqual({ modelKnown: true, effortKnown: true });
  expect(statusOf(engine, 'f')).toBeUndefined();
});

test('a session tells the catalog of its kind; a closed one no longer does', async () => {
  let told: AgentModel[] | undefined = CATALOG;
  const { adapter, opened } = catalogAdapter('fake', undefined, () => told);
  const engine = engineFor();
  engine.addAgent({ name: 'a', adapter, model: 'm2' });
  await engine.ask(USER, 'a', 'hi');
  expect(engine.modelsOf('fake')).toEqual(CATALOG);
  expect(flagsOf(engine, 'a').modelKnown).toBe(true);
  // What an adapter passes on is cleaned as the probe's is.
  told = [{ id: '' }, { id: 'm2', name: 'x'.repeat(500) }, { id: 'm2' }] as AgentModel[];
  await engine.ask(USER, 'a', 'hi');
  expect(engine.modelsOf('fake')).toEqual([{ id: 'm2', name: `${'x'.repeat(199)}…` }]);
  expect(engine.resetSession('a')).toBe(true);
  opened[0]!.onModels!([{ id: 'late' }]);
  expect(engine.modelsOf('fake')!.map((model) => model.id)).toEqual(['m2']);
});

test('two refreshes at once share one probe; a failure is not kept', async () => {
  let release!: (models: AgentModel[]) => void;
  let fail = true;
  const { adapter, calls } = catalogAdapter('fake', () =>
    fail ? Promise.reject(new Error('the CLI broke')) : new Promise<AgentModel[]>((res) => (release = res)),
  );
  const engine = engineFor();
  await expect(engine.refreshModels(adapter)).rejects.toThrow('the CLI broke');
  fail = false;
  // A second adapter object of the same kind, as the server makes one per command.
  const one = engine.refreshModels(adapter);
  const two = engine.refreshModels(catalogAdapter('fake', async () => []).adapter);
  await Promise.resolve();
  expect(calls).toHaveLength(2);
  release(CATALOG);
  const first = await one;
  expect(first).toEqual(CATALOG);
  // Each caller has its own copy: changing one changes neither the other nor the engine's.
  first[0]!.id = 'changed';
  first[0]!.efforts!.push('max');
  expect(await two).toEqual(CATALOG);
  expect(engine.modelsOf('fake')).toEqual(CATALOG);
  engine.modelsOf('fake')![0]!.id = 'changed too';
  expect(engine.modelsOf('fake')).toEqual(CATALOG);
  engine.addAgent({ name: 'a', adapter, model: 'm1', options: { effort: 'high' } });
  expect(flagsOf(engine, 'a')).toEqual({ modelKnown: true, effortKnown: true });
  // Over: the next one runs again.
  fail = true;
  await expect(engine.refreshModels(adapter)).rejects.toThrow('the CLI broke');
  expect(calls).toHaveLength(3);
});

test('an adapter without listModels is refused, and nothing runs once the engine stopped', async () => {
  const engine = engineFor();
  await expect(engine.refreshModels(catalogAdapter('mute').adapter)).rejects.toThrow(/cannot list the models/);
  const { adapter, calls } = catalogAdapter('fake', async () => CATALOG);
  await engine.stop();
  await expect(engine.refreshModels(adapter)).rejects.toThrow(/stopped/);
  expect(calls).toHaveLength(0);
});

test('stop() aborts a probe under way and waits for it; nothing of it is written', async () => {
  let settle!: () => void;
  const { adapter, calls } = catalogAdapter(
    'fake',
    (options) =>
      new Promise<AgentModel[]>((res) => {
        // Like a probe whose process takes a moment to go once killed.
        options.signal!.addEventListener('abort', () => (settle = () => res(CATALOG)));
      }),
  );
  const engine = engineFor();
  const refreshing = engine.refreshModels(adapter);
  await Promise.resolve();
  let stopped = false;
  const stopping = engine.stop().then(() => (stopped = true));
  await new Promise((res) => setImmediate(res));
  expect(calls[0]!.signal!.aborted).toBe(true);
  expect(stopped).toBe(false);
  settle();
  await stopping;
  await expect(refreshing).rejects.toThrow(/stopped/);
  expect(engine.modelsOf('fake')).toBeUndefined();
});

test('stop() kills the process of a real probe and leaves none behind', async () => {
  const log = join(scratch(), 'stdin.log');
  const engine = engineFor();
  const refreshing = engine.refreshModels(FAKE.codex(['--models=mute', `--stdin-log=${log}`]));
  await expect.poll(() => readLog(log).lines.length, { timeout: 5000 }).toBe(3);
  await engine.stop();
  expect(gone(readLog(log).pid)).toBe(true);
  await expect(refreshing).rejects.toThrow(/stopped/);
});

test('a catalog that cannot be written is no outcome: the refresh throws the StateFailure', async () => {
  const dbPath = join(scratch(), 'state.db');
  const engine = engineFor({ dbPath });
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TRIGGER fail_writes BEFORE INSERT ON records WHEN NEW.type = 'models' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  db.close();
  engine.addAgent({ name: 'a', adapter: catalogAdapter('fake').adapter, model: 'm1' });
  const failure = engine.refreshModels(catalogAdapter('fake', async () => CATALOG).adapter);
  await expect(failure).rejects.toBeInstanceOf(StateFailure);
  // What the engine holds follows what was written: neither the catalog nor what it says of the agent.
  expect(engine.modelsOf('fake')).toBeUndefined();
  expect(engine.agentRecord('a')?.status).toBeUndefined();
  await engine.stop();
  expect(engine.failure).toBeInstanceOf(StateFailure);
});

test('list_models gives an agent the catalog of its own kind, as stored, and starts nothing', async () => {
  const fake = catalogAdapter('fake', async () => CATALOG);
  const other = catalogAdapter('other', async () => CATALOG);
  const engine = engineFor();
  await engine.start();
  engine.addAgent({ name: 'a', adapter: fake.adapter });
  engine.addAgent({ name: 'b', adapter: other.adapter });
  await engine.refreshModels(fake.adapter);
  await engine.ask(USER, 'a', 'hi');
  await engine.ask(USER, 'b', 'hi');
  const call = async (input: SessionInput) => {
    const client = new Client({ name: 'test', version: '0' });
    closers.push(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(new URL(input.mcp.url)));
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain('list_models');
    const result = (await client.callTool({ name: 'list_models', arguments: {} })) as { content: Array<{ text: string }> };
    return result.content[0]!.text;
  };
  expect(JSON.parse(await call(fake.opened[0]!))).toEqual({ adapter: 'fake', models: CATALOG });
  // It takes no arguments: asking for another adapter's catalog is refused, not answered with one's own.
  const client = new Client({ name: 'test', version: '0' });
  closers.push(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(fake.opened[0]!.mcp.url)));
  const refused = (await client.callTool({ name: 'list_models', arguments: { adapter: 'other' } })) as {
    isError?: boolean;
    content: Array<{ text: string }>;
  };
  expect(refused.isError).toBe(true);
  expect(refused.content[0]!.text).not.toContain('m1');
  expect(await call(other.opened[0]!)).toMatch(/No catalog of models is known yet for the "other" CLI/);
  expect(other.calls).toHaveLength(0);
});

describe('server', () => {
  const TOKEN = 'test-token';
  async function client(adapters: Record<string, () => AgentAdapter>) {
    const engine = engineFor();
    const server = await startServer(engine, { token: TOKEN, adapters });
    closers.push(() => server.close());
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
    await new Promise((res, rej) => {
      socket.onopen = res;
      socket.onerror = rej;
    });
    closers.push(() => socket.close());
    const stream: StreamItem[] = [];
    const waiting = new Map<number, { res: (value: unknown) => void; rej: (error: unknown) => void }>();
    socket.onmessage = (message) => {
      const frame = JSON.parse(String(message.data)) as ServerFrame;
      if ('stream' in frame) {
        if (frame.stream === 'events') stream.push(frame.item);
      } else if ('error' in frame) waiting.get(frame.id as number)?.rej(frame.error);
      else waiting.get(frame.id as number)?.res(frame.result);
    };
    let next = 1;
    const call = (method: string, params: unknown) =>
      new Promise<unknown>((res, rej) => {
        const id = next++;
        waiting.set(id, { res, rej });
        socket.send(JSON.stringify({ id, method, params }));
      });
    await call('auth', { token: TOKEN });
    const command = (command: Command) => call('command', { commandId: `c-${next}`, command }) as Promise<CommandResult>;
    return { engine, stream, call, command };
  }

  test('models.refresh runs the probe of the adapter by its name, and the catalog reaches the clients', async () => {
    const { calls, adapter } = catalogAdapter('fake', async () => CATALOG);
    const broken = catalogAdapter('fake', async () => Promise.reject(new Error('the CLI broke'))).adapter;
    const { stream, call, command } = await client({
      named: () => adapter,
      silent: () => ({ kind: 'silent', open: adapter.open }),
      broken: () => broken,
    });
    await call('subscribe', {});
    expect(await command({ type: 'models.refresh', adapter: 'named' })).toEqual({ type: 'models.refresh', models: CATALOG });
    expect(calls).toHaveLength(1);
    await expect
      .poll(() => stream.flatMap((item) => (item.kind === 'event' && item.event.type === 'models' ? [item.event.record] : [])))
      .toEqual([{ adapter: 'fake', models: CATALOG, updatedAt: expect.any(Number) }]);

    await expect(command({ type: 'models.refresh', adapter: 'nope' })).rejects.toMatchObject({ code: 'rejected', message: 'unknown adapter "nope"' });
    await expect(command({ type: 'models.refresh', adapter: 'silent' })).rejects.toMatchObject({ code: 'rejected', message: expect.stringMatching(/cannot list/) });
    await expect(command({ type: 'models.refresh', adapter: 'broken' })).rejects.toMatchObject({ code: 'rejected', message: 'the CLI broke' });
    await expect(command({ type: 'models.refresh' } as unknown as Command)).rejects.toMatchObject({ code: 'bad_request' });

    // A client that subscribes now gets it in the snapshot.
    stream.length = 0;
    await call('subscribe', {});
    const snapshot = stream.find((item) => item.kind === 'snapshot');
    expect(snapshot?.kind === 'snapshot' && snapshot.snapshot.models).toEqual([{ adapter: 'fake', models: CATALOG, updatedAt: expect.any(Number) }]);
  });
});

test('cleaning: entries without an id, repeated ids, a second default and wrong types are dropped', () => {
  expect(
    cleanModels([
      null,
      'm',
      { id: 3 },
      { id: 'a', default: true, efforts: ['low', 4, 'low', ''], aliases: ['a', 'b', 7], name: 5 },
      { id: 'a' },
      { id: 'b', default: true, efforts: 'low' },
      { id: 'z'.repeat(201) },
    ]),
  ).toEqual([
    { id: 'a', aliases: ['b'], efforts: ['low'], default: true },
    { id: 'b' },
  ]);
  expect(cleanModels('junk')).toEqual([]);
  expect(knownFlags(undefined, 'x', 'low')).toEqual({});
});

test('strelay models prints one model per line, and refuses an adapter it does not know', async () => {
  expect(renderModels(CATALOG).split('\n')).toEqual(['* m1  esforco: low, high  tambem: m1-full', '  m2']);
  expect(renderModels([{ id: 'h', name: 'Haiku', efforts: [] }])).toBe('  h (Haiku)  esforco: nenhum');
  expect(renderModels([])).toMatch(/nenhum modelo/);

  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const run = await new Promise<{ code: number | null; stderr: string }>((res) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cli, 'models', 'nope'], { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (data: Buffer) => (stderr += data.toString()));
    child.on('close', (code) => res({ code, stderr }));
  });
  expect(run.code).toBe(2);
  expect(run.stderr).toContain('adaptador desconhecido "nope"');
}, 30_000);

test('an exact id comes before an alias of another model', () => {
  const catalog: AgentModel[] = [
    { id: 'alpha', aliases: ['beta'], efforts: ['low'] },
    { id: 'beta', efforts: ['high'] },
  ];
  expect(knownFlags(catalog, 'beta', 'high')).toEqual({ modelKnown: true, effortKnown: true });
  expect(knownFlags(catalog, 'beta', 'low')).toEqual({ modelKnown: true, effortKnown: false });
});

test('the engine keeps a copy of the list an adapter gives', async () => {
  const given: AgentModel[] = [{ id: 'm1', efforts: ['low'] }];
  const { adapter } = catalogAdapter('fake', async () => given);
  const engine = engineFor();
  await engine.refreshModels(adapter);
  given[0]!.id = 'changed';
  given.push({ id: 'more' });
  expect(engine.modelsOf('fake')).toEqual([{ id: 'm1', efforts: ['low'] }]);
});

test('a change of the catalog marks every agent of its kind the state knows, in the engine or not', async () => {
  const dbPath = join(scratch(), 'state.db');
  let list: AgentModel[] = [{ id: 'alpha' }];
  const { adapter } = catalogAdapter('fake', async () => list);
  const first = engineFor({ dbPath });
  await first.refreshModels(adapter);
  first.addAgent({ name: 'kept', adapter, model: 'alpha' });
  first.addAgent({ name: 'gone', adapter, model: 'alpha' });
  first.addAgent({ name: 'other', adapter: catalogAdapter('other').adapter, model: 'alpha' });
  expect(first.removeAgent('gone')).toBe(true);
  await first.stop();

  // Of an earlier run: none of them is in this engine.
  const again = engineFor({ dbPath });
  list = [{ id: 'beta' }];
  await again.refreshModels(adapter);
  const records = new Map(again.snapshot().agents.map((record) => [record.name, record]));
  expect(records.get('kept')?.status?.modelKnown).toBe(false);
  expect(records.get('gone')).toMatchObject({ removed: true, status: { modelKnown: false } });
  expect(records.get('other')?.status).toBeUndefined();
  // What the engine gives for them says the same.
  expect(again.agentRecord('kept')?.status?.modelKnown).toBe(false);
});

test('a probe left waiting when another write fails gets the StateFailure too', async () => {
  const dbPath = join(scratch(), 'state.db');
  const engine = engineFor({ dbPath });
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TRIGGER fail_writes BEFORE INSERT ON records WHEN NEW.type = 'models' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  db.close();
  const waiting = engine.refreshModels(
    catalogAdapter(
      'slow',
      (options) => new Promise<AgentModel[]>((res) => options.signal!.addEventListener('abort', () => res(CATALOG))),
    ).adapter,
  );
  const failing = engine.refreshModels(catalogAdapter('fast', async () => CATALOG).adapter);
  await expect(failing).rejects.toBeInstanceOf(StateFailure);
  await expect(waiting).rejects.toBeInstanceOf(StateFailure);
  await expect(waiting).rejects.toThrow(/disk full/);
  // And one asked for after it.
  await expect(engine.refreshModels(catalogAdapter('late', async () => CATALOG).adapter)).rejects.toBeInstanceOf(StateFailure);
});

test('strelay models: Ctrl+C stops the engine, which kills the probe, and the command ends with 130', async () => {
  const log = join(scratch(), 'stdin.log');
  const signals = new EventEmitter();
  const out: string[] = [];
  const io = { log: (text: string) => out.push(text), error: (text: string) => out.push(text), signals, usage: 'uso' };
  const ending = modelsCommand('codex', { codex: () => FAKE.codex(['--models=mute', `--stdin-log=${log}`]) }, io);
  await expect.poll(() => existsSync(log) && readLog(log).lines.length, { timeout: 5000 }).toBe(3);
  expect(signals.listenerCount('SIGINT')).toBe(1);
  signals.emit('SIGINT');
  // More signals while the stop runs: the handlers are still there (on a process, none would mean the
  // default action, ending it with the probe alive), and they only wait for the same stop.
  expect(signals.listenerCount('SIGINT')).toBe(1);
  expect(signals.listenerCount('SIGTERM')).toBe(1);
  signals.emit('SIGTERM');
  signals.emit('SIGINT');
  expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM')).toBe(2);
  expect(await ending).toBe(130);
  expect(gone(readLog(log).pid)).toBe(true);
  expect(out).toEqual(['interrompido']);
  expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM')).toBe(0);

  // Without Ctrl+C: the list, and nothing left listening.
  const listed: string[] = [];
  const done = await modelsCommand('codex', { codex: () => FAKE.codex() }, { ...io, log: (text: string) => listed.push(text) });
  expect(done).toBe(0);
  expect(listed[0]).toContain('fake-5');
  expect(signals.listenerCount('SIGINT')).toBe(0);
  expect(await modelsCommand('nope', {}, io)).toBe(2);
});

test('agents are told of list_models next to delegate, and a child made by delegate is checked as any agent', async () => {
  // Its turns wait to be let go: delegate works during a turn.
  const opened: SessionInput[] = [];
  let release!: () => void;
  const adapter: AgentAdapter = {
    kind: 'fake',
    listModels: async () => CATALOG,
    open(input) {
      opened.push(input);
      return {
        alive: true,
        runTurn: (prompt) =>
          prompt.endsWith('\nhi')
            ? new Promise((res) => (release = () => res({ text: 'ok', isError: false })))
            : Promise.resolve({ text: 'done', isError: false }),
        interrupt() {},
        close() {},
      };
    },
  };
  const engine = engineFor();
  await engine.start();
  await engine.refreshModels(adapter);
  engine.addAgent({ name: 'a', adapter, options: { effort: 'high' } });
  const asked = engine.ask(USER, 'a', 'hi');
  await expect.poll(() => opened.length).toBe(1);
  const lines = opened[0]!.instructions.split('\n');
  const delegate = lines.findIndex((line) => line.startsWith('- delegate('));
  expect(delegate).toBeGreaterThan(-1);
  expect(lines.find((line) => line.startsWith('- list_models()'))).toMatch(/before you give a helper a model with delegate/);

  const client = new Client({ name: 'test', version: '0' });
  closers.push(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(opened[0]!.mcp.url)));
  const made = (await client.callTool({ name: 'delegate', arguments: { task: 'look', model: 'nope' } })) as { content: Array<{ text: string }> };
  const child = JSON.parse(made.content[0]!.text).agent as string;
  expect(flagsOf(engine, child)).toEqual({ modelKnown: false, effortKnown: undefined });
  release();
  await asked;
  // It runs with its parent's options: a change of the parent's effort reaches what is said of the child's.
  expect(engine.updateAgent(child, { model: 'm1' })).toBe(true);
  await engine.idle();
  expect(flagsOf(engine, child)).toEqual({ modelKnown: true, effortKnown: true });
  expect(engine.updateAgent('a', { options: { effort: 'max' } })).toBe(true);
  expect(flagsOf(engine, child)).toEqual({ modelKnown: true, effortKnown: false });
});
