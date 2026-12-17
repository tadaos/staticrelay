import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { AcpAdapter } from '../src/adapters/acp.ts';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import type { BridgeCaller } from '../src/bridge.ts';
import { Engine, StateFailure } from '../src/engine.ts';
import { SCHEMA_VERSION, Store, type Migration } from '../src/store.ts';
import {
  USER,
  type AdapterEvent,
  type AgentAdapter,
  type AgentRecord,
  type ApprovalDecision,
  type EngineEvent,
  type Snapshot,
  type TurnResult,
} from '../src/types.ts';
import { approvalAsked } from './helpers.ts';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const tempDir = () => mkdtempSync(join(tmpdir(), 'strelay-'));

const engines: Engine[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
});
function open(options: ConstructorParameters<typeof Engine>[0] = {}): Engine {
  const engine = new Engine(options);
  engines.push(engine);
  return engine;
}

/** Asks for an approval in every turn and answers with what was decided. */
const asker: AgentAdapter = {
  kind: 'fake',
  open: (input) => ({
    alive: true,
    async runTurn(prompt, onEvent) {
      onEvent({ type: 'session', sessionId: 's-1' });
      onEvent({ type: 'text', text: 'thinking' });
      const decision = await input.requestApproval!('Bash', { command: prompt.split('\n').at(-1) });
      return { text: decision.type, isError: false };
    },
    interrupt() {},
    close() {},
  }),
};

/** A client's copy of the state, built only from events. */
function replica() {
  const records = new Map<string, unknown>();
  let seq = 0;
  return {
    apply(event: EngineEvent) {
      const id =
        event.type === 'agent'
          ? event.record.name
          : event.type === 'commands'
            ? event.record.agent
            : event.type === 'models'
              ? event.record.adapter
              : event.record.id;
      records.set(`${event.type}:${id}`, event.record);
      seq = Math.max(seq, event.seq);
    },
    snapshot(): Snapshot {
      const of = (type: string) => [...records].filter(([key]) => key.startsWith(`${type}:`)).map(([, record]) => record);
      return {
        seq,
        agents: of('agent'),
        messages: of('message'),
        turns: of('turn'),
        requests: of('request'),
        items: of('item'),
        commands: of('commands'),
        conversations: of('conversation'),
        tasks: of('task'),
        schedules: of('schedule'),
        models: of('models'),
        projects: of('project'),
        worktrees: of('worktree'),
        checkpoints: of('checkpoint'),
      } as Snapshot;
    },
  };
}

test('events are numbered without gaps, arrive in order and rebuild the state', async () => {
  const engine = open({ approvals: true });
  const first: EngineEvent[] = [];
  const second: EngineEvent[] = [];
  // Answering from inside a listener causes changes while others are being delivered.
  engine.on((event) => {
    first.push(event);
    const asked = approvalAsked(event);
    if (asked) engine.resolveApproval(asked.id, { type: 'accept' });
  });
  engine.on((event) => second.push(event));
  engine.addAgent({ name: 'a', adapter: asker });
  engine.addAgent({ name: 'b', adapter: asker });

  await Promise.all([engine.ask(USER, 'a', 'one'), engine.ask(USER, 'b', 'two'), engine.ask(USER, 'a', 'three')]);

  const seqs = first.map((event) => event.seq);
  expect(seqs).toEqual(seqs.map((_, i) => i + 1));
  expect(second).toEqual(first);

  const snapshot = engine.snapshot();
  expect(snapshot.seq).toBe(seqs.at(-1));
  expect(snapshot.turns.map((turn) => [turn.agent, turn.status, turn.text])).toEqual([
    ['a', 'completed', 'accept'],
    ['b', 'completed', 'accept'],
    ['a', 'completed', 'accept'],
  ]);
  expect(snapshot.requests.map((request) => request.status)).toEqual(['resolved', 'resolved', 'resolved']);
  expect(snapshot.agents).toEqual([
    { name: 'a', adapter: 'fake', sessionId: 's-1', busy: false },
    { name: 'b', adapter: 'fake', sessionId: 's-1', busy: false },
  ]);

  // The events alone give the same state, even applied twice or from the middle on.
  const copy = replica();
  for (const event of [...first, ...first.slice(5)]) copy.apply(event);
  expect(copy.snapshot()).toEqual(snapshot);
});

test('a client catches up from its cursor, and is told when the log no longer reaches it', async () => {
  const engine = open();
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  engine.addAgent({
    name: 'a',
    adapter: { ...asker, open: () => ({ alive: true, runTurn: async () => ({ text: 'ok', isError: false }), interrupt() {}, close() {} }) },
  });
  await engine.ask(USER, 'a', 'one');
  const cursor = events.at(-1)!.seq;
  await engine.ask(USER, 'a', 'two');

  expect(engine.eventsAfter(cursor)).toEqual(events.filter((event) => event.seq > cursor));
  expect(engine.eventsAfter(events.at(-1)!.seq)).toEqual([]);

  const before = engine.snapshot();
  engine.pruneEvents(2);
  expect(engine.eventsAfter(cursor)).toBeUndefined();
  expect(engine.eventsAfter(before.seq - 2)).toHaveLength(2);
  // Pruning the log changes neither the state nor the numbering.
  expect(engine.snapshot()).toEqual(before);
  await engine.ask(USER, 'a', 'three');
  expect(events.at(-1)!.seq).toBe(engine.snapshot().seq);
  expect(engine.snapshot().seq).toBeGreaterThan(before.seq);
});

test('the state survives a clean stop', async () => {
  const dbPath = join(tempDir(), 'state.db');
  const first = open({ dbPath, approvals: true });
  first.on((event) => {
    const asked = approvalAsked(event);
    if (asked) first.resolveApproval(asked.id, { type: 'accept' });
  });
  first.addAgent({ name: 'a', adapter: asker });
  await first.ask(USER, 'a', 'one');
  const saved = first.snapshot();
  await first.stop();

  const second = open({ dbPath });
  expect(second.recovered).toEqual({ turns: [], requests: [], messages: [], tasks: [] });
  expect(second.snapshot()).toEqual(saved);
  second.addAgent({ name: 'a', adapter: asker });
  expect(second.sessions()).toEqual({ a: 's-1' });
  // Ids and sequence numbers go on from where they were.
  await second.ask(USER, 'a', 'two').catch(() => {});
  const after = second.snapshot();
  expect(after.turns.map((turn) => turn.id)).toEqual([1, 2]);
  expect(after.seq).toBeGreaterThan(saved.seq);
});

test('after a crash mid-turn the turn shows as interrupted and the conversation continues', async () => {
  const dir = tempDir();
  const dbPath = join(dir, 'state.db');
  const child = spawn(process.execPath, [fixture('crash-run.ts'), dbPath, dir], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((ready, failed) => {
    child.stdout.on('data', (chunk: Buffer) => String(chunk).includes('ready') && ready());
    child.on('exit', (code) => failed(new Error(`the run ended by itself with code ${code}`)));
  });
  child.removeAllListeners('exit');
  const exited = new Promise((res) => child.on('exit', res));
  child.kill('SIGKILL');
  await exited;

  const engine = open({ dbPath, workDir: dir });
  const { recovered } = engine;
  expect(recovered.turns).toMatchObject([
    { id: 2, agent: 'a', status: 'interrupted', text: 'interrupted by a restart', failure: { kind: 'interrupted' } },
  ]);
  expect(recovered.requests).toMatchObject([{ agent: 'a', turn: 2, status: 'expired', tool: 'Bash' }]);
  expect(recovered.messages).toMatchObject([{ to: 'a', text: 'pid', status: 'dropped' }]);

  const snapshot = engine.snapshot();
  expect(snapshot.turns.map((turn) => turn.status)).toEqual(['completed', 'interrupted']);
  expect(snapshot.agents).toMatchObject([{ name: 'a', sessionId: 'session-1', busy: false }]);
  // The recovery is in the log too, for clients that were connected before the crash.
  const log = engine.eventsAfter(0)!;
  expect(log.map((event) => event.seq)).toEqual(log.map((_, i) => i + 1));
  expect(log.slice(-4).map((event) => event.type)).toEqual(['turn', 'request', 'message', 'agent']);

  await engine.start();
  engine.addAgent({ name: 'a', adapter: new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs')]) });
  expect(await engine.ask(USER, 'a', 'resume')).toBe('session-1');
  expect(engine.snapshot().turns.at(-1)).toMatchObject({ id: 3, status: 'completed' });
});

test('after a crash in the first turn of an ACP agent, its conversation is continued with resume or load', async () => {
  const dir = tempDir();
  const dbPath = join(dir, 'state.db');
  const child = spawn(process.execPath, [fixture('acp-crash-run.ts'), dbPath, dir], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((ready, failed) => {
    child.stdout.on('data', (chunk: Buffer) => String(chunk).includes('ready') && ready());
    child.on('exit', (code) => failed(new Error(`the run ended by itself with code ${code}`)));
  });
  child.removeAllListeners('exit');
  const exited = new Promise((res) => child.on('exit', res));
  child.kill('SIGKILL');
  await exited;

  for (const [flags, method] of [
    [[], 'session/resume'],
    [['--no-resume'], 'session/load'],
  ] as const) {
    const engine = open({ dbPath, workDir: dir });
    expect(engine.snapshot().agents).toMatchObject([{ name: 'a', adapter: 'fake-acp', sessionId: 'sess-1' }]);
    expect(engine.snapshot().turns[0]).toMatchObject({ status: 'interrupted', sessionId: 'sess-1' });
    const log = join(dir, `${method.replace('/', '-')}.log`);
    engine.addAgent({
      name: 'a',
      adapter: new AcpAdapter('fake-acp', { command: process.execPath, args: [fixture('fake-acp.mjs'), `--stdin-log=${log}`, ...flags] }),
    });
    expect(await engine.ask(USER, 'a', 'ok')).toBe('ok');
    const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { method?: string; params?: { sessionId?: string } });
    expect(lines.filter((line) => line.method === method).map((line) => line.params?.sessionId)).toEqual(['sess-1']);
    expect(lines.some((line) => line.method === 'session/new')).toBe(false);
    // One conversation: the one the crash left.
    expect(engine.snapshot().conversations.map((conversation) => conversation.sessionId)).toEqual(['sess-1']);
    await engine.stop();
  }
}, 60_000);

const schemaOf = (dbPath: string): string | undefined => {
  const db = new DatabaseSync(dbPath);
  try {
    const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'meta'").get();
    return hasMeta ? (db.prepare("SELECT value FROM meta WHERE key = 'schema'").get()?.value as string) : undefined;
  } finally {
    db.close();
  }
};

/** A state file as 0.2.0 wrote it: no `meta` table. */
function writeOldFormat(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE records (type TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (type, id));
    CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL);
  `);
  const agent = JSON.stringify({ name: 'a', adapter: 'fake', role: 'old', sessionId: 's-old', busy: false });
  const message = JSON.stringify({ id: 1, ts: 1, from: USER, to: 'a', kind: 'send', text: 'hi', status: 'started', turn: 1 });
  const turn = JSON.stringify({ id: 1, agent: 'a', messageId: 1, status: 'completed', startedAt: 1, endedAt: 2, text: 'ok' });
  for (const [type, id, data] of [
    ['agent', 'a', agent],
    ['message', '1', message],
    ['turn', '1', turn],
  ]) {
    db.prepare('INSERT INTO records (type, id, data) VALUES (?, ?, ?)').run(type, id, data);
    db.prepare('INSERT INTO events (ts, type, data) VALUES (?, ?, ?)').run(1, type, data);
  }
  db.close();
}

/**
 * What a state file holds: every row of every table, and the journal mode. Read
 * only, so that a pending WAL stays pending.
 */
const contents = (dbPath: string) => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => row.name as string);
    return {
      journal: db.prepare('PRAGMA journal_mode').get()?.journal_mode,
      tables: Object.fromEntries(tables.map((name) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()])),
    };
  } finally {
    db.close();
  }
};

test('a state file of 0.2.0 opens, is stamped with its version and keeps its records', async () => {
  const dbPath = join(tempDir(), 'state.db');
  writeOldFormat(dbPath);
  expect(schemaOf(dbPath)).toBeUndefined();

  const engine = open({ dbPath });
  expect(schemaOf(dbPath)).toBe(String(SCHEMA_VERSION));
  const snapshot = engine.snapshot();
  // The conversation the agent was in goes into its history, as the engine opens.
  expect(snapshot.seq).toBe(4);
  expect(snapshot.agents).toEqual([{ name: 'a', adapter: 'fake', role: 'old', sessionId: 's-old', busy: false }]);
  expect(snapshot.turns).toMatchObject([{ id: 1, status: 'completed', text: 'ok' }]);
  expect(snapshot.conversations).toMatchObject([{ id: 1, agent: 'a', adapter: 'fake', sessionId: 's-old' }]);
  expect(engine.eventsAfter(0)).toHaveLength(4);

  // The agent comes back with its conversation, and now with its adapter's capabilities.
  engine.addAgent({ name: 'a', adapter: { ...asker, capabilities: { approvals: true } } });
  expect(engine.snapshot().agents[0]).toMatchObject({ sessionId: 's-old', capabilities: { approvals: true } });
  expect(engine.snapshot().seq).toBe(5);
});

test('a state file of a newer engine is refused without changing what it holds', async () => {
  const dbPath = join(tempDir(), 'state.db');
  const first = open({ dbPath });
  first.addAgent({ name: 'a', adapter: asker });
  await first.stop();
  const db = new DatabaseSync(dbPath);
  db.prepare("UPDATE meta SET value = ? WHERE key = 'schema'").run(String(SCHEMA_VERSION + 1));
  db.close();
  const before = contents(dbPath);
  // The id of the state too, which says what outside the file is this state's (its attachments).
  expect(before.tables.meta).toEqual([
    { key: 'schema', value: String(SCHEMA_VERSION + 1) },
    { key: 'state_id', value: expect.stringMatching(/^[0-9a-f]{16}$/) },
  ]);

  expect(() => new Engine({ dbPath })).toThrow(/newer version of the engine/);
  expect(contents(dbPath)).toEqual(before);
});

test('a state file of a newer engine that crashed is refused without changing what it holds', async () => {
  const dbPath = join(tempDir(), 'state.db');
  const child = spawn(process.execPath, [fixture('newer-state.ts'), dbPath], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise<void>((ready, failed) => {
    child.stdout.on('data', (chunk: Buffer) => String(chunk).includes('ready') && ready());
    child.on('exit', (code) => failed(new Error(`the run ended by itself with code ${code}`)));
  });
  child.removeAllListeners('exit');
  const exited = new Promise((res) => child.on('exit', res));
  child.kill('SIGKILL');
  await exited;
  const before = contents(dbPath);
  // What the newer engine wrote is only in the WAL yet.
  expect(statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);
  expect(before.tables.records).toHaveLength(1);
  // The id of the state too, which says what outside the file is this state's (its attachments).
  expect(before.tables.meta).toEqual([
    { key: 'schema', value: String(SCHEMA_VERSION + 1) },
    { key: 'state_id', value: expect.stringMatching(/^[0-9a-f]{16}$/) },
  ]);

  // SQLite may fold the WAL into the file on close; what the file holds does not change.
  expect(() => new Engine({ dbPath })).toThrow(/newer version of the engine/);
  expect(contents(dbPath)).toEqual(before);
});

test('the version is decided under the write lock: a file migrated meanwhile is refused, not stamped back', () => {
  const dbPath = join(tempDir(), 'state.db');
  new Store(dbPath).close();
  const newer: Migration = (db) => db.exec('CREATE TABLE extra (x TEXT)');

  expect(
    () => new Store(dbPath, { beforeLock: () => new Store(dbPath, { migrations: [newer] }).close() }),
  ).toThrow(/newer version of the engine/);
  expect(schemaOf(dbPath)).toBe('2');
});

test('a refused or failed open leaves the journal mode of the file as it was', () => {
  const dbPath = join(tempDir(), 'state.db');
  writeOldFormat(dbPath);
  const journal = () => {
    const db = new DatabaseSync(dbPath);
    try {
      return db.prepare('PRAGMA journal_mode').get()?.journal_mode;
    } finally {
      db.close();
    }
  };
  expect(journal()).toBe('delete');
  const broken: Migration = () => {
    throw new Error('migration bug');
  };
  expect(() => new Store(dbPath, { migrations: [broken] })).toThrow('migration bug');
  expect(journal()).toBe('delete');
  new Store(dbPath).close();
  expect(journal()).toBe('wal');
});

test('migrations run once, in order; one that reshapes records clears the log but not the numbering', () => {
  const dbPath = join(tempDir(), 'state.db');
  writeOldFormat(dbPath);
  const calls: string[] = [];
  const addColumn: Migration = (db) => {
    calls.push('addColumn');
    db.exec('CREATE TABLE extra (x TEXT)');
  };
  const renameRole: Migration = (db) => {
    calls.push('renameRole');
    for (const row of db.prepare("SELECT id, data FROM records WHERE type = 'agent'").all()) {
      const { role, ...rest } = JSON.parse(row.data as string) as { role?: string };
      db.prepare("UPDATE records SET data = ? WHERE type = 'agent' AND id = ?").run(
        JSON.stringify({ ...rest, purpose: role }),
        row.id as string,
      );
    }
    return { recordsReshaped: true };
  };
  const migrations = [addColumn, renameRole];

  const store = new Store(dbPath, { migrations });
  expect(calls).toEqual(['addColumn', 'renameRole']);
  expect(store.schemaVersion).toBe(3);
  expect(store.all('agent')).toEqual([{ name: 'a', adapter: 'fake', purpose: 'old', sessionId: 's-old', busy: false }]);
  expect(store.lastSeq()).toBe(3);
  // Any cursor from before the migration, even the latest, gets a snapshot: the records changed shape.
  expect(store.eventsAfter(1)).toBeUndefined();
  expect(store.eventsAfter(3)).toBeUndefined();
  const [event] = store.put([{ type: 'turn', record: { id: 2, agent: 'a', messageId: 1, status: 'running', startedAt: 3 } }]);
  expect(event!.seq).toBe(4);
  expect(store.eventsAfter(3)).toBeUndefined();
  expect(store.eventsAfter(4)).toEqual([]);
  store.close();

  const again = new Store(dbPath, { migrations });
  expect(again.eventsAfter(3)).toBeUndefined();
  expect(again.eventsAfter(4)).toEqual([]);
  again.close();
  expect(calls).toHaveLength(2);
  expect(schemaOf(dbPath)).toBe('3');
});

test('a migration that fails leaves the file as it was', () => {
  const dbPath = join(tempDir(), 'state.db');
  writeOldFormat(dbPath);
  const reshape: Migration = (db) => {
    db.exec("UPDATE records SET data = '{}'");
    db.exec('DELETE FROM events');
    return { recordsReshaped: true };
  };
  const broken: Migration = () => {
    throw new Error('migration bug');
  };

  expect(() => new Store(dbPath, { migrations: [reshape, broken] })).toThrow('migration bug');
  expect(schemaOf(dbPath)).toBeUndefined();

  const store = new Store(dbPath);
  expect(store.all('agent')).toEqual([{ name: 'a', adapter: 'fake', role: 'old', sessionId: 's-old', busy: false }]);
  expect(store.eventsAfter(0)).toHaveLength(3);
  store.close();
  expect(schemaOf(dbPath)).toBe('1');
});

test('a reader that holds the file when the store switches to WAL does not undo a finished open', () => {
  const dbPath = join(tempDir(), 'state.db');
  writeOldFormat(dbPath);
  const reader = new DatabaseSync(dbPath);
  try {
    const store = new Store(dbPath, {
      migrations: [(db) => db.exec('CREATE TABLE extra (x TEXT)')],
      afterCommit: () => {
        reader.exec('BEGIN');
        reader.prepare('SELECT COUNT(*) FROM records').get();
      },
    });
    expect(store.schemaVersion).toBe(2);
    expect(store.all('agent')).toHaveLength(1);
    reader.exec('COMMIT');
    store.close();
  } finally {
    reader.close();
  }
  expect(schemaOf(dbPath)).toBe('2');
});

test('a reshaping migration with no event before it still sends a client at cursor 0 to a snapshot', () => {
  const dbPath = join(tempDir(), 'state.db');
  new Store(dbPath).close();
  const seed: Migration = (db) => {
    db.prepare('INSERT INTO records (type, id, data) VALUES (?, ?, ?)').run(
      'agent',
      'a',
      JSON.stringify({ name: 'a', adapter: 'fake', busy: false }),
    );
  };
  const reshape: Migration = (db) => {
    db.exec(`UPDATE records SET data = json_set(data, '$.kind', 'fake')`);
    return { recordsReshaped: true };
  };
  const store = new Store(dbPath, { migrations: [seed, reshape] });
  expect(store.lastSeq()).toBe(0);
  expect(store.eventsAfter(0)).toBeUndefined();
  store.close();
});

test('a writer that holds the file right after the commit cannot leave the open half done', () => {
  const dbPath = join(tempDir(), 'state.db');
  writeOldFormat(dbPath);
  const other = new DatabaseSync(dbPath);
  let store: Store | undefined;
  try {
    store = new Store(dbPath, {
      migrations: [() => ({ recordsReshaped: true })],
      afterCommit: () => other.exec('BEGIN EXCLUSIVE'),
    });
    other.exec('COMMIT');
    expect(store.schemaVersion).toBe(2);
    expect(store.eventsAfter(3)).toBeUndefined();
    expect(store.all('agent')).toHaveLength(1);
  } finally {
    store?.close();
    other.close();
  }
  expect(schemaOf(dbPath)).toBe('2');
});

test('a queue left behind with its order, and a held agent, recover like any other', async () => {
  const dbPath = join(tempDir(), 'state.db');
  // What a crash leaves: a held agent and its queue, in an order the user changed.
  const store = new Store(dbPath);
  store.put([
    { type: 'agent', record: { name: 'a', adapter: 'fake', busy: false, held: true } },
    { type: 'message', record: { id: 1, ts: 1, from: USER, to: 'a', kind: 'ask', text: 'second', status: 'queued', order: 2 } },
    { type: 'message', record: { id: 2, ts: 2, from: USER, to: 'a', kind: 'ask', text: 'first', status: 'queued', order: 0.5 } },
  ]);
  store.close();

  const engine = open({ dbPath, approvals: true });
  expect(engine.recovered.messages).toMatchObject([
    { id: 1, status: 'dropped', order: 2 },
    { id: 2, status: 'dropped', order: 0.5 },
  ]);
  expect(engine.snapshot().agents[0]!.held).toBeUndefined();
  engine.addAgent({ name: 'a', adapter: asker });
  engine.on((event) => {
    const asked = approvalAsked(event);
    if (asked) engine.resolveApproval(asked.id, { type: 'accept' });
  });
  // Nothing holds it: a new message runs, and gets the next ids.
  expect(await engine.ask(USER, 'a', 'go')).toBe('accept');
  expect(engine.snapshot().messages.at(-1)).toMatchObject({ id: 3, status: 'started', order: 1 });
});

/**
 * A turn that runs until its session is closed, can be steered, and says "hi"
 * when told to; it records which sessions are still open.
 */
function holding() {
  const open = new Set<object>();
  const turns: Array<{ emit: (event: AdapterEvent) => void }> = [];
  const adapter: AgentAdapter = {
    kind: 'fake',
    capabilities: { steer: true, interrupt: true },
    open: () => {
      let finish: ((result: TurnResult) => void) | undefined;
      const session = {
        alive: true,
        runTurn: (_prompt: string, onEvent: (event: AdapterEvent) => void) =>
          new Promise<TurnResult>((res) => {
            finish = res;
            turns.push({ emit: onEvent });
          }),
        steer: async () => finish !== undefined,
        interrupt: () => finish?.({ text: 'interrupted', isError: true, interrupted: true }),
        close: () => {
          open.delete(session);
          finish?.({ text: 'closed', isError: true });
        },
      };
      open.add(session);
      return session;
    },
  };
  return { adapter, open, turns };
}

/** Makes the engine's writes of what `when` matches fail, as a full disk would. */
function failWrites(dbPath: string, when: string): () => void {
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TRIGGER fail_writes BEFORE INSERT ON records WHEN ${when} BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  db.close();
  return () => {
    const again = new DatabaseSync(dbPath);
    again.exec('DROP TRIGGER fail_writes');
    again.close();
  };
}

async function failsWholly(engine: Engine, open: Set<object>, failures: unknown[]) {
  await engine.stop();
  expect(engine.failure).toBeInstanceOf(StateFailure);
  expect(engine.failure!.message).toMatch(/state could not be saved: disk full/);
  expect(failures).toEqual([engine.failure]);
  expect(open.size).toBe(0);
  expect(() => engine.submit('a', 'more')).toThrow(/state could not be saved/);
  expect(() => engine.addAgent({ name: 'b', adapter: asker })).toThrow(/state could not be saved/);
  expect(engine.interrupt()).toBe(0);
}

test('a write that fails as a turn starts shuts the engine down, and the file recovers', async () => {
  const dbPath = join(tempDir(), 'state.db');
  const failures: unknown[] = [];
  const engine = open({ dbPath, onFailure: (failure) => failures.push(failure) });
  const { adapter, open: sessions, turns } = holding();
  engine.addAgent({ name: 'a', adapter });
  const healed = failWrites(dbPath, `NEW.type = 'turn' AND json_extract(NEW.data, '$.status') = 'running'`);
  await expect(engine.ask(USER, 'a', 'go')).rejects.toBeInstanceOf(StateFailure);
  await failsWholly(engine, sessions, failures);
  expect(turns).toHaveLength(0);
  healed();
  const reopened = open({ dbPath });
  expect(reopened.recovered.messages).toMatchObject([{ text: 'go', status: 'dropped' }]);
});

test('a write that fails as a message steers into a turn shuts the engine down; nobody is left waiting', async () => {
  const dbPath = join(tempDir(), 'state.db');
  const failures: unknown[] = [];
  const engine = open({ dbPath, onFailure: (failure) => failures.push(failure) });
  const { adapter, open: sessions, turns } = holding();
  engine.addAgent({ name: 'a', adapter });
  const first = engine.ask(USER, 'a', 'go').catch((error: Error) => error);
  while (turns.length === 0) await new Promise((res) => setTimeout(res, 5));
  const healed = failWrites(dbPath, `NEW.type = 'message' AND json_extract(NEW.data, '$.text') = 'steer me'`);
  const steered = engine.ask(USER, 'a', 'steer me', 'steer').catch((error: Error) => error);
  expect(await steered).toBeInstanceOf(StateFailure);
  expect(await first).toBeInstanceOf(StateFailure);
  await failsWholly(engine, sessions, failures);
  healed();
  const reopened = open({ dbPath });
  expect(reopened.recovered.turns).toMatchObject([{ status: 'interrupted' }]);
});

test('a write that fails in the middle of a turn shuts the engine down; the asker hears why', async () => {
  const dbPath = join(tempDir(), 'state.db');
  const failures: unknown[] = [];
  const engine = open({ dbPath, onFailure: (failure) => failures.push(failure) });
  const { adapter, open: sessions, turns } = holding();
  engine.addAgent({ name: 'a', adapter });
  const asked = engine.ask(USER, 'a', 'go').catch((error: Error) => error);
  while (turns.length === 0) await new Promise((res) => setTimeout(res, 5));
  const healed = failWrites(dbPath, `NEW.type = 'item'`);
  turns[0]!.emit({ type: 'text', text: 'hi' });
  expect(await asked).toBeInstanceOf(StateFailure);
  await failsWholly(engine, sessions, failures);
  healed();
  const reopened = open({ dbPath });
  expect(reopened.recovered.turns).toMatchObject([{ status: 'interrupted' }]);
});

/**
 * Asks to use "Bash" with the input written as JSON on the prompt's last line,
 * and answers with the decision. "new" instead starts another conversation, as `/clear` does.
 */
function keyed(): AgentAdapter {
  return {
    kind: 'fake',
    open: (input) => {
      let session = input.sessionId ?? 's-1';
      return {
        alive: true,
        async runTurn(prompt, onEvent) {
          const line = prompt.split('\n').at(-1)!;
          if (line === 'new') session = `${session}+`;
          onEvent({ type: 'session', sessionId: session });
          if (line === 'new') return { text: 'new conversation', isError: false };
          const decision = await input.requestApproval!('Bash', JSON.parse(line));
          return { text: decision.type, isError: false };
        },
        interrupt() {},
        close() {},
      };
    },
  };
}

describe('what was accepted for the session', () => {
  async function start(dbPath: string) {
    const engine = open({ dbPath, approvals: true });
    engine.addAgent({ name: 'a', adapter: keyed() });
    const asked: string[] = [];
    engine.on((event) => {
      const request = approvalAsked(event);
      if (!request) return;
      asked.push(JSON.stringify(request.input));
      engine.resolveApproval(request.id, { type: 'acceptForSession' });
    });
    return { engine, asked };
  }

  test('holds within the process, for the same input whatever the order of its keys, and is never stored', async () => {
    const dbPath = join(tempDir(), 'state.db');
    const first = await start(dbPath);
    expect(await first.engine.ask(USER, 'a', '{"command":"ls","cwd":"/w"}')).toBe('acceptForSession');
    expect(await first.engine.ask(USER, 'a', '{"cwd":"/w","command":"ls"}')).toBe('accept');
    expect(first.asked).toHaveLength(1);
    await first.engine.stop();
    const store = new Store(dbPath);
    expect(store.all('allowed' as 'agent')).toEqual([]);
    store.close();

    // A restart continues the conversation, and asks again.
    const second = await start(dbPath);
    expect(await second.engine.ask(USER, 'a', '{"command":"ls","cwd":"/w"}')).toBe('acceptForSession');
    expect(second.asked).toHaveLength(1);
  });

  test('an allowed record left in the file by an earlier build of this branch is ignored', async () => {
    const dbPath = join(tempDir(), 'state.db');
    const first = await start(dbPath);
    await first.engine.ask(USER, 'a', '{"command":"pwd"}');
    await first.engine.stop();
    const db = new DatabaseSync(dbPath);
    db.prepare("INSERT INTO records (type, id, data) VALUES ('allowed', 'a', ?)").run(
      JSON.stringify({ agent: 'a', sessionId: 's-1', allowed: [{ tool: 'Bash', input: { command: 'ls' } }] }),
    );
    db.close();
    const second = await start(dbPath);
    expect(second.engine.snapshot()).not.toHaveProperty('allowed');
    await second.engine.ask(USER, 'a', '{"command":"ls"}');
    expect(second.asked).toEqual(['{"command":"ls"}']);
  });

  test('is forgotten with the conversation: resetSession and a new conversation', async () => {
    const { engine, asked } = await start(join(tempDir(), 'state.db'));
    await engine.ask(USER, 'a', '{"command":"ls"}');
    expect(engine.resetSession('a')).toBe(true);
    await engine.ask(USER, 'a', '{"command":"ls"}');
    expect(asked).toHaveLength(2);
    // The CLI started another conversation (`/clear`) in the same process.
    await engine.ask(USER, 'a', '{"command":"ls"}');
    expect(asked).toHaveLength(2);
    expect(await engine.ask(USER, 'a', 'new')).toBe('new conversation');
    await engine.ask(USER, 'a', '{"command":"ls"}');
    expect(asked).toHaveLength(3);
  });
});

test('an agent added again with other modes forgets what its last session said of them', async () => {
  const dbPath = join(tempDir(), 'state.db');
  const reporting: AgentAdapter = {
    kind: 'fake',
    capabilities: { modes: ['approval-required', 'full-access'] },
    open: (input) => {
      input.onStatus?.({ mode: input.mode, permissionMode: `cli-${input.mode}`, model: 'm' });
      return { alive: true, runTurn: async () => ({ text: 'ok', isError: false }), interrupt() {}, close() {} };
    },
  };
  const first = open({ dbPath });
  first.addAgent({ name: 'a', adapter: reporting, mode: 'full-access' });
  await first.ask(USER, 'a', 'hi');
  expect(first.snapshot().agents[0]!.status).toEqual({ mode: 'full-access', permissionMode: 'cli-full-access', model: 'm' });
  await first.stop();

  const same = open({ dbPath });
  same.addAgent({ name: 'a', adapter: reporting, mode: 'full-access' });
  expect(same.snapshot().agents[0]).toMatchObject({ mode: 'full-access', status: { mode: 'full-access' } });
  await same.stop();

  const other = open({ dbPath });
  other.addAgent({ name: 'a', adapter: reporting, mode: 'approval-required' });
  expect(other.snapshot().agents[0]!.status).toEqual({ model: 'm' });
  await other.ask(USER, 'a', 'hi');
  expect(other.snapshot().agents[0]!.status).toMatchObject({ mode: 'approval-required' });
});


/** Starts a new conversation at every turn whose last line is "new"; reports it at once. */
function conversing(): AgentAdapter {
  let next = 0;
  return {
    kind: 'fake',
    capabilities: { resume: true, fork: true },
    open: (input) => {
      let session = input.sessionId;
      return {
        alive: true,
        async runTurn(prompt, onEvent) {
          const line = prompt.split('\n').at(-1)!;
          if (!session || line === 'new') {
            session = input.forkFrom && !session ? `${input.forkFrom}+fork` : `s-${++next}`;
            onEvent({ type: 'session', sessionId: session });
          }
          return { sessionId: session, text: session, isError: false };
        },
        interrupt() {},
        close() {},
      };
    },
  };
}

test('the history of conversations, titles and a fork waiting to be made survive a restart', async () => {
  const dbPath = join(tempDir(), 'state.db');
  const first = open({ dbPath });
  first.addAgent({ name: 'a', adapter: conversing() });
  await first.ask(USER, 'a', 'hello there');
  first.resetSession('a');
  await first.ask(USER, 'a', 'second talk');
  first.renameSession('a', 's-1', 'Named');
  first.forkAgent('a', { name: 'b' });
  const before = first.snapshot().conversations;
  await first.stop();

  const second = open({ dbPath });
  expect(second.snapshot().conversations).toEqual(before);
  expect(before).toMatchObject([
    { agent: 'a', sessionId: 's-1', title: 'Named' },
    { agent: 'a', sessionId: 's-2', title: 'second talk' },
  ]);
  // Added again (as `strelay serve` does on its way up), each agent goes on where it was.
  second.addAgent({ name: 'a', adapter: conversing() });
  second.addAgent({ name: 'b', adapter: conversing() });
  expect(second.agentRecord('b')).toMatchObject({ forkFrom: { agent: 'a', sessionId: 's-2' } });
  second.switchSession('a', 's-1');
  expect(await second.ask(USER, 'a', 'go on')).toBe('s-1');
  expect(await second.ask(USER, 'b', 'go on')).toBe('s-2+fork');
  expect(second.snapshot().conversations.find((conversation) => conversation.agent === 'b')).toMatchObject({
    sessionId: 's-2+fork',
    forkedFrom: { agent: 'a', sessionId: 's-2' },
  });
});

test('a state file of 0.6.0 gets a conversation record for each agent in one, from the turns that ran in it', async () => {
  const dbPath = join(tempDir(), 'state.db');
  // As 0.6.0 left it: an agent in a conversation, no conversation records.
  const store = new Store(dbPath);
  store.put([
    { type: 'agent', record: { name: 'a', adapter: 'fake', sessionId: 's-old', busy: false } },
    { type: 'agent', record: { name: 'b', adapter: 'fake', busy: false, removed: true, sessionId: 's-b' } },
    { type: 'agent', record: { name: 'c', adapter: 'fake', busy: false } },
    { type: 'message', record: { id: 1, ts: 1, from: 'b', to: 'a', kind: 'ask', text: 'from b', status: 'started', turn: 1 } },
    { type: 'message', record: { id: 2, ts: 2, from: USER, to: 'a', kind: 'ask', text: '/compact', status: 'started', turn: 2 } },
    { type: 'message', record: { id: 3, ts: 3, from: USER, to: 'a', kind: 'ask', text: 'the  first\nwords', status: 'started', turn: 3 } },
    { type: 'turn', record: { id: 1, agent: 'a', messageId: 1, sessionId: 's-old', status: 'completed', startedAt: 1000, endedAt: 1100 } },
    { type: 'turn', record: { id: 2, agent: 'a', messageId: 2, sessionId: 's-old', status: 'completed', startedAt: 2000, endedAt: 2100 } },
    { type: 'turn', record: { id: 3, agent: 'a', messageId: 3, sessionId: 's-old', status: 'completed', startedAt: 3000, endedAt: 3100 } },
  ]);
  store.close();

  const engine = open({ dbPath });
  expect(engine.snapshot().conversations).toEqual([
    { id: 1, agent: 'a', adapter: 'fake', sessionId: 's-old', title: 'the first words', createdAt: 1000, lastUsedAt: 3100, used: 1 },
    { id: 2, agent: 'b', adapter: 'fake', sessionId: 's-b', createdAt: expect.any(Number), lastUsedAt: expect.any(Number), used: 2 },
  ]);
  // Not a migration: the version stays, and opening again adds nothing.
  expect(schemaOf(dbPath)).toBe(String(SCHEMA_VERSION));
  const seq = engine.snapshot().seq;
  await engine.stop();
  const again = open({ dbPath });
  expect(again.snapshot().seq).toBe(seq);
  expect(again.snapshot().conversations).toHaveLength(2);
});

test('a write of the conversation that fails leaves the agent where it was: both go in one write', async () => {
  const dbPath = join(tempDir(), 'state.db');
  const failures: unknown[] = [];
  const engine = open({ dbPath, onFailure: (failure) => failures.push(failure) });
  engine.addAgent({ name: 'a', adapter: conversing() });
  await engine.ask(USER, 'a', 'one');
  const healed = failWrites(dbPath, `NEW.type = 'conversation' AND json_extract(NEW.data, '$.sessionId') = 's-2'`);
  await expect(engine.ask(USER, 'a', 'new')).rejects.toBeInstanceOf(StateFailure);
  await engine.stop();
  expect(failures).toHaveLength(1);
  healed();
  const reopened = open({ dbPath });
  expect(reopened.agentRecord('a')!.sessionId).toBe('s-1');
  expect(reopened.snapshot().conversations.map((conversation) => conversation.sessionId)).toEqual(['s-1']);
});

test('a fork that fails to be written leaves no agent behind, and the origin as it was', async () => {
  const dbPath = join(tempDir(), 'state.db');
  const engine = open({ dbPath, onFailure: () => {} });
  engine.addAgent({ name: 'a', adapter: conversing() });
  await engine.ask(USER, 'a', 'one');
  engine.resetSession('a');
  await engine.ask(USER, 'a', 'two');
  const healed = failWrites(dbPath, `NEW.type = 'agent' AND json_extract(NEW.data, '$.name') = 'b'`);
  engine.forkAgent('a', { name: 'b' });
  await engine.stop();
  healed();
  const reopened = open({ dbPath });
  expect(reopened.agentRecord('b')).toBeUndefined();
  expect(reopened.agentRecord('a')!.sessionId).toBe('s-2');
});

test('records and events of a type the contract does not know are left out of the snapshot and of the catch-up', async () => {
  const dbPath = join(tempDir(), 'state.db');
  const first = open({ dbPath });
  first.addAgent({ name: 'a', adapter: keyed() });
  await first.stop();
  // As a build of task 13 before its fourth review left them.
  const db = new DatabaseSync(dbPath);
  const data = JSON.stringify({ agent: 'a', sessionId: 's-1', allowed: [{ tool: 'Bash', input: { command: 'ls' } }] });
  db.prepare("INSERT INTO records (type, id, data) VALUES ('allowed', 'a', ?)").run(data);
  db.prepare("INSERT INTO events (ts, type, data) VALUES (0, 'allowed', ?)").run(data);
  db.close();
  const engine = open({ dbPath });
  expect(engine.eventsAfter(0)!.map((event) => event.type)).not.toContain('allowed');
  expect(engine.eventsAfter(0)!.length).toBeGreaterThan(0);
  expect(Object.keys(engine.snapshot())).not.toContain('allowed');
});

test('a turn cut by a crash keeps the conversation it ran in', async () => {
  const dbPath = join(tempDir(), 'state.db');
  const engine = open({ dbPath });
  let hold: ((result: TurnResult) => void) | undefined;
  engine.addAgent({
    name: 'a',
    adapter: {
      kind: 'fake',
      open: () => ({
        alive: true,
        runTurn(_prompt, onEvent) {
          onEvent({ type: 'session', sessionId: 's-crash' });
          onEvent({ type: 'text', text: 'working' });
          return new Promise<TurnResult>((res) => (hold = res));
        },
        interrupt() {},
        close() {
          hold?.({ text: 'closed', isError: true });
        },
      }),
    },
  });
  void engine.ask(USER, 'a', 'go').catch(() => {});
  while (!hold) await new Promise((res) => setTimeout(res, 5));
  // Another engine opens the file as it is now, as the next run after a crash would.
  const after = new Engine({ dbPath });
  try {
    expect(after.recovered.turns).toMatchObject([{ status: 'interrupted', sessionId: 's-crash' }]);
  } finally {
    await after.stop();
  }
});

test('a queue waiting for an old process gives up when a failed write stops the engine, without closing it again', async () => {
  const dbPath = join(tempDir(), 'state.db');
  const engine = new Engine({ dbPath, exitCapMs: 50, onFailure: () => {} });
  engines.push(engine);
  let closes = 0;
  const adapter: AgentAdapter = {
    kind: 'never-exits',
    open: () => ({
      alive: true,
      exited: new Promise<void>(() => {}),
      runTurn: () => Promise.resolve({ text: 'ok', isError: false }),
      interrupt() {},
      close() {
        closes++;
      },
    }),
  };
  engine.addAgent({ name: 'a', adapter });
  await engine.ask(USER, 'a', 'one');
  engine.removeAgent('a');
  engine.restoreAgent('a', adapter);
  const waiting = engine.ask(USER, 'a', 'two').catch((error: Error) => error.message);
  await new Promise((res) => setTimeout(res, 20));
  const healed = failWrites(dbPath, `NEW.type = 'agent'`);
  engine.setPeers('a', []);
  await engine.stop();
  healed();
  expect(engine.failure).toBeInstanceOf(StateFailure);
  expect(await waiting).toMatch(/state could not be saved/);
  expect(closes).toBe(1);
});

describe('tasks across runs (task 15)', () => {
  /** The bridge of the live session of `agent`, as its CLI would reach it. */
  function bridgeOf(engine: Engine, agent: string): BridgeCaller {
    const internal = engine as unknown as {
      agents: Map<string, { context?: { secret: string } }>;
      callerFor(secret: string): BridgeCaller | undefined;
    };
    return internal.callerFor(internal.agents.get(agent)!.context!.secret)!;
  }

  /**
   * Agents that delegate what their message says ("delegate <task>" to a new
   * child, "to <agent> <task>" to a peer), hang on "hang", and answer the rest.
   */
  function delegating(engine: () => Engine): AgentAdapter {
    return {
      kind: 'fake',
      open: (input) => {
        let stop: (() => void) | undefined;
        const session = {
          alive: true,
          async runTurn(prompt: string, onEvent: (event: AdapterEvent) => void): Promise<TurnResult> {
            onEvent({ type: 'session', sessionId: `s-${input.agent}` });
            const body = prompt.split('\n').slice(1).join('\n');
            const [verb, ...rest] = body.split(' ');
            if (verb === 'hang') {
              await new Promise<void>((res) => (stop = res));
              return { text: 'interrupted', isError: true, interrupted: true };
            }
            try {
              if (verb === 'delegate') bridgeOf(engine(), input.agent).delegate({ task: rest.join(' ') });
              if (verb === 'to') bridgeOf(engine(), input.agent).delegate({ task: rest.slice(1).join(' '), agent: rest[0] });
            } catch (error) {
              return { text: (error as Error).message, isError: false };
            }
            return { text: `did ${body}`, isError: false };
          },
          interrupt: () => stop?.(),
          close: () => {
            session.alive = false;
            stop?.();
          },
        };
        return session;
      },
    };
  }

  test('tasks survive a restart; one that was running is interrupted, and wakes nobody', async () => {
    const dbPath = join(tempDir(), 'state.db');
    const engine = open({ dbPath });
    const adapter = delegating(() => engine);
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter });
    await engine.ask(USER, 'a', 'to b sum');
    await engine.idle();
    // One more that is still running when the next run opens the file.
    engine.delegate('b', 'hang');
    await new Promise((res) => setTimeout(res, 20));
    const after = new Engine({ dbPath });
    try {
      expect(after.recovered.tasks).toMatchObject([
        { id: 2, from: 'user', to: 'b', status: 'interrupted', result: 'interrupted by a restart', failure: { kind: 'interrupted' } },
      ]);
      const tasks = after.snapshot().tasks;
      expect(tasks.map((task) => [task.from, task.to, task.status, task.result, task.delivered])).toEqual([
        ['a', 'b', 'completed', 'did sum', true],
        ['user', 'b', 'interrupted', 'interrupted by a restart', false],
      ]);
      // The wake-up of the first is in the record, and nothing new was queued for anyone.
      expect(after.snapshot().messages.filter((message) => message.kind === 'task_result').map((message) => message.status)).toEqual([
        'started',
      ]);
      expect(after.snapshot().messages.filter((message) => message.status === 'queued')).toEqual([]);
    } finally {
      await after.stop();
    }
  });

  test('after a restart, children keep their parent: the limits count them, and new names skip theirs', async () => {
    const dbPath = join(tempDir(), 'state.db');
    const first = open({ dbPath, maxChildren: 2, maxDepth: 1 });
    const adapter1 = delegating(() => first);
    first.addAgent({ name: 'a', adapter: adapter1 });
    await first.ask(USER, 'a', 'delegate x');
    await first.idle();
    expect(first.agentRecord('a-1')).toMatchObject({ parent: 'a', peers: ['a'] });
    await first.stop();

    const second = open({ dbPath, maxChildren: 2, maxDepth: 1 });
    const adapter2 = delegating(() => second);
    // As `strelay serve` brings back the agents it knows: from their records.
    for (const record of second.snapshot().agents) {
      second.addAgent({ name: record.name, adapter: adapter2, peers: record.peers, role: record.role });
    }
    expect(second.agentRecord('a-1')!.parent).toBe('a');
    // a-1 is at depth 1 already: it makes no child.
    expect(await second.ask(USER, 'a-1', 'delegate y')).toMatch(/would be 2 levels below .* the limit is 1/);
    // a has one child; one more fits, then no more.
    expect(await second.ask(USER, 'a', 'delegate z')).toBe('did delegate z');
    expect(second.agentRecord('a-2')!.parent).toBe('a');
    expect(await second.ask(USER, 'a', 'delegate w')).toMatch(/already have 2 helpers/);
    // Removing a takes its children, those of the earlier run included.
    second.removeAgent('a');
    expect([second.hasAgent('a-1'), second.hasAgent('a-2')]).toEqual([false, false]);
  });

  test('a delegation is one write: if it fails, neither the child, nor the message, nor the task stays', async () => {
    const dbPath = join(tempDir(), 'state.db');
    const failures: unknown[] = [];
    const engine = open({ dbPath, onFailure: (failure) => failures.push(failure) });
    const adapter = delegating(() => engine);
    engine.addAgent({ name: 'a', adapter, peers: [] });
    const healed = failWrites(dbPath, `NEW.type = 'task'`);
    await expect(engine.ask(USER, 'a', 'delegate x')).rejects.toBeInstanceOf(StateFailure);
    await engine.stop();
    expect(failures).toHaveLength(1);
    healed();
    const after = open({ dbPath });
    const snapshot = after.snapshot();
    expect(snapshot.agents.map((agent) => [agent.name, agent.peers])).toEqual([['a', []]]);
    expect(snapshot.tasks).toEqual([]);
    expect(snapshot.messages.map((message) => message.kind)).toEqual(['ask']);
  });

  test('the end of a task and its wake-up are one write', async () => {
    const dbPath = join(tempDir(), 'state.db');
    const engine = open({ dbPath, onFailure: () => {} });
    const adapter = delegating(() => engine);
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter });
    const healed = failWrites(dbPath, `NEW.type = 'message' AND json_extract(NEW.data, '$.kind') = 'task_result'`);
    // a may have ended its turn before b's write failed, or not: either way the engine stops.
    await engine.ask(USER, 'a', 'to b sum').catch(() => {});
    await engine.idle();
    await engine.stop();
    expect(engine.failure).toBeInstanceOf(StateFailure);
    healed();
    const after = open({ dbPath });
    // The turn of b, its task and a's wake-up went (or not) together: the task ends only by the recovery.
    expect(after.recovered.tasks.map((task) => task.status)).toEqual(['interrupted']);
    expect(after.recovered.turns.map((turn) => turn.agent)).toContain('b');
    expect(after.snapshot().messages.filter((message) => message.kind === 'task_result')).toEqual([]);
  });

  describe('what the fourth review of task 15 found', () => {
    test('1. a pending approval is let go with the refusal, its expiry written or not', async () => {
      const dbPath = join(tempDir(), 'state.db');
      const engine = open({ dbPath, approvals: true, onFailure: () => {} });
      let decided: ApprovalDecision | undefined;
      engine.addAgent({
        name: 'a',
        adapter: {
          kind: 'fake',
          open: (input) => {
            let stop: (() => void) | undefined;
            return {
              alive: true,
              async runTurn() {
                const asked = input.requestApproval!('Bash', { command: 'ls' }).then((decision) => (decided = decision));
                await new Promise<void>((res) => (stop = res));
                await asked.catch(() => {});
                return { text: 'closed', isError: true };
              },
              interrupt: () => stop?.(),
              close: () => stop?.(),
            };
          },
        },
      });
      const asked = engine.ask(USER, 'a', 'go').catch((error: Error) => error);
      await new Promise((res) => setTimeout(res, 20));
      expect(engine.snapshot().requests.map((request) => request.status)).toEqual(['pending']);
      failWrites(dbPath, `NEW.type = 'request' AND json_extract(NEW.data, '$.status') = 'expired'`);
      expect(() => engine.removeAgent('a')).toThrow(StateFailure);
      expect(await asked).toBeInstanceOf(StateFailure);
      await engine.stop();
      expect(decided).toEqual({ type: 'decline', message: 'the turn ended' });
    });

    /** An agent whose steer is taken at once, and which says where it read the text when the test says so. */
    function steerable() {
      const said: { read?: () => void } = {};
      const adapter: AgentAdapter = {
        kind: 'fake',
        capabilities: { steer: true },
        open: () => {
          let stop: (() => void) | undefined;
          let emit: ((event: AdapterEvent) => void) | undefined;
          return {
            alive: true,
            runTurn: (_prompt: string, onEvent: (event: AdapterEvent) => void) => {
              emit = onEvent;
              return new Promise<TurnResult>((res) => (stop = () => res({ text: 'stopped', isError: true, interrupted: true })));
            },
            steer: async (_text: string, id: string) => {
              said.read = () => emit?.({ type: 'steered', id });
              return true;
            },
            interrupt: () => stop?.(),
            close: () => stop?.(),
          };
        },
      };
      return { adapter, said };
    }

    test('3. the acceptance of a steer is one write when the promise comes first: the message, and its item, or neither', async () => {
      const dbPath = join(tempDir(), 'state.db');
      const engine = open({ dbPath, onFailure: () => {} });
      const { adapter, said } = steerable();
      engine.addAgent({ name: 'a', adapter });
      const asked = engine.ask(USER, 'a', 'go').catch(() => {});
      await new Promise((res) => setTimeout(res, 20));
      const sent = engine.dispatch('a', 'more', { mode: 'steer' }).catch((error: Error) => error);
      await new Promise((res) => setTimeout(res, 20));
      // Taken by the adapter, nothing of it is stored as in the turn yet.
      const queued = engine.snapshot().messages.find((message) => message.text === 'more')!;
      expect(queued.status).toBe('queued');
      failWrites(dbPath, `NEW.type = 'item'`);
      said.read!();
      expect(await sent).toBeInstanceOf(StateFailure);
      await engine.stop();
      await asked;
      const db = new DatabaseSync(dbPath);
      const stored = JSON.parse((db.prepare("SELECT data FROM records WHERE type = 'message' AND id = ?").get(String(queued.id)) as { data: string }).data);
      const items = db.prepare("SELECT COUNT(*) AS n FROM records WHERE type = 'item'").get() as { n: number };
      db.close();
      expect(stored.status).toBe('queued');
      expect(stored.steered).toBeUndefined();
      expect(items.n).toBe(0);
    });

    test('3. taken with no word of where it was read, it is written once, as the turn ends', async () => {
      const dbPath = join(tempDir(), 'state.db');
      const engine = open({ dbPath });
      const { adapter } = steerable();
      engine.addAgent({ name: 'a', adapter });
      const events: EngineEvent[] = [];
      engine.on((event) => events.push(event));
      const asked = engine.ask(USER, 'a', 'go').catch(() => {});
      await new Promise((res) => setTimeout(res, 20));
      const sent = engine.dispatch('a', 'more', { mode: 'steer' });
      await new Promise((res) => setTimeout(res, 20));
      engine.interrupt('a');
      expect(await sent).toMatchObject({ delivery: 'steered', message: { status: 'started', steered: true } });
      await asked;
      const writes = events.flatMap((event) => (event.type === 'message' && event.record.text === 'more' ? [event.record] : []));
      expect(writes.map((record) => record.status)).toEqual(['queued', 'started']);
      expect(events.some((event) => event.type === 'item' && event.record.event.type === 'message')).toBe(false);
    });
  });

  describe('what the third review of task 15 found', () => {
    test('1. once a write failed, a deferred interrupt reaches no adapter', async () => {
      const dbPath = join(tempDir(), 'state.db');
      const engine = open({ dbPath, onFailure: () => {} });
      const base = delegating(() => engine);
      let interrupts = 0;
      const adapter: AgentAdapter = {
        ...base,
        open: (input) => {
          const session = base.open(input);
          const interrupt = session.interrupt.bind(session);
          return Object.assign(session, { interrupt: () => (interrupts++, interrupt()) });
        },
      };
      engine.addAgent({ name: 'a', adapter });
      engine.addAgent({ name: 'b', adapter });
      await engine.ask(USER, 'a', 'to b hang');
      // b is in its task; a is idle.
      await new Promise((res) => setTimeout(res, 20));
      const [task] = engine.snapshot().tasks;
      // The cancel is written; the wake-up of a then fails to start its turn.
      failWrites(dbPath, `NEW.type = 'turn' AND json_extract(NEW.data, '$.status') = 'running'`);
      await expect(engine.cancelTask(task!.id)).rejects.toBeInstanceOf(StateFailure);
      expect(interrupts).toBe(0);
      await engine.stop();
    });

    test('2. dispatch does not answer with a drop that could not be written', async () => {
      const dbPath = join(tempDir(), 'state.db');
      const engine = open({ dbPath, onFailure: () => {} });
      let refuse!: (taken: boolean) => void;
      engine.addAgent({
        name: 'a',
        adapter: {
          kind: 'fake',
          capabilities: { steer: true },
          open: () => {
            let stop: (() => void) | undefined;
            return {
              alive: true,
              runTurn: () => new Promise<TurnResult>((res) => (stop = () => res({ text: 'closed', isError: true }))),
              steer: () => new Promise<boolean>((res) => (refuse = res)),
              interrupt: () => stop?.(),
              close: () => stop?.(),
            };
          },
        },
      });
      const asked = engine.ask(USER, 'a', 'go').catch(() => {});
      await new Promise((res) => setTimeout(res, 20));
      const sent = engine.dispatch('a', 'more', { mode: 'steer' });
      await new Promise((res) => setTimeout(res, 5));
      failWrites(dbPath, `NEW.type = 'message' AND json_extract(NEW.data, '$.status') = 'dropped'`);
      expect(() => engine.removeAgent('a')).toThrow(StateFailure);
      refuse(false);
      await expect(sent).rejects.toBeInstanceOf(StateFailure);
      await engine.stop();
      await asked;
    });
  });

  describe('what the second review of task 15 found', () => {
    test('5. a cancel whose write failed reaches no adapter', async () => {
      const dbPath = join(tempDir(), 'state.db');
      const engine = open({ dbPath, onFailure: () => {} });
      const base = delegating(() => engine);
      let interrupts = 0;
      const adapter: AgentAdapter = {
        ...base,
        open: (input) => {
          const session = base.open(input);
          const interrupt = session.interrupt.bind(session);
          return Object.assign(session, { interrupt: () => (interrupts++, interrupt()) });
        },
      };
      engine.addAgent({ name: 'b', adapter });
      const task = engine.delegate('b', 'hang');
      await new Promise((res) => setTimeout(res, 20));
      failWrites(dbPath, `NEW.type = 'task' AND json_extract(NEW.data, '$.status') = 'cancelled'`);
      await expect(engine.cancelTask(task.id)).rejects.toBeInstanceOf(StateFailure);
      expect(interrupts).toBe(0);
      await engine.stop();
    });

    test('7. a refused delegation whose refusal could not be written throws the failure', async () => {
      const dbPath = join(tempDir(), 'state.db');
      const engine = open({ dbPath, onFailure: () => {} });
      failWrites(dbPath, `NEW.type = 'message'`);
      expect(() => engine.delegate('nobody', 'x')).toThrow(StateFailure);
    });

    test('9. dispatch does not answer steered when the acceptance of the steer could not be written', async () => {
      const dbPath = join(tempDir(), 'state.db');
      const engine = open({ dbPath, onFailure: () => {} });
      const { adapter } = holding();
      engine.addAgent({ name: 'a', adapter });
      const asked = engine.ask(USER, 'a', 'go').catch(() => {});
      await new Promise((res) => setTimeout(res, 20));
      failWrites(dbPath, `NEW.type = 'message' AND json_extract(NEW.data, '$.steered') = 1`);
      const sent = engine.dispatch('a', 'more', { mode: 'steer' });
      await new Promise((res) => setTimeout(res, 5));
      // Taken, it is stored as in the turn as the turn ends: that write fails.
      engine.interrupt('a');
      await expect(sent).rejects.toBeInstanceOf(StateFailure);
      await engine.stop();
      await asked;
    });

    // Revised with task 21: nothing of a session is written before it opens, so the first write of its status
    // comes right after open(); one that fails closes the session, and no turn runs in it.
    test('10. a session whose first write fails is closed and runs nothing', async () => {
      const dbPath = join(tempDir(), 'state.db');
      const engine = open({ dbPath, onFailure: () => {} });
      let opened = 0;
      let closed = 0;
      let ran = 0;
      engine.addAgent({
        name: 'a',
        mode: 'auto-accept-edits',
        adapter: {
          kind: 'fake',
          capabilities: { modes: ['approval-required', 'auto-accept-edits'] },
          open: () => {
            opened++;
            return {
              alive: true,
              runTurn: async () => (ran++, { text: 'ok', isError: false }),
              interrupt() {},
              close: () => void closed++,
            };
          },
        },
      });
      failWrites(dbPath, `NEW.type = 'agent' AND json_extract(NEW.data, '$.status.mode') IS NOT NULL`);
      await expect(engine.ask(USER, 'a', 'go')).rejects.toBeInstanceOf(StateFailure);
      await engine.stop();
      expect([opened, closed, ran]).toEqual([1, 1, 0]);
    });
  });

  describe('what the review of task 15 found', () => {
    test('1. a delegation whose turn could not be recorded as started throws the failure', async () => {
      const dbPath = join(tempDir(), 'state.db');
      const engine = open({ dbPath, onFailure: () => {} });
      engine.addAgent({ name: 'b', adapter: delegating(() => engine) });
      failWrites(dbPath, `NEW.type = 'turn'`);
      expect(() => engine.delegate('b', 'sum')).toThrow(StateFailure);
    });

    test('1. cancelling a task whose cancel could not be written rejects with the failure, and nothing says cancelled', async () => {
      const dbPath = join(tempDir(), 'state.db');
      const engine = open({ dbPath, onFailure: () => {} });
      const adapter = delegating(() => engine);
      engine.addAgent({ name: 'b', adapter });
      const busy = engine.ask(USER, 'b', 'hang').catch(() => {});
      const task = engine.delegate('b', 'sum');
      const healed = failWrites(dbPath, `NEW.type = 'task' AND json_extract(NEW.data, '$.status') = 'cancelled'`);
      await expect(engine.cancelTask(task.id)).rejects.toBeInstanceOf(StateFailure);
      await engine.stop();
      await busy;
      healed();
      const after = open({ dbPath });
      expect(after.recovered.tasks.map((record) => [record.id, record.status])).toEqual([[task.id, 'interrupted']]);
      expect(after.snapshot().messages.find((message) => message.id === task.messageId)!.status).toBe('dropped');
    });

    test('6. an interrupt with tasks is one write: if it fails, neither the hold nor any cancel stays', async () => {
      const dbPath = join(tempDir(), 'state.db');
      const engine = open({ dbPath, onFailure: () => {} });
      const adapter = delegating(() => engine);
      engine.addAgent({ name: 'a', adapter });
      engine.addAgent({ name: 'b', adapter });
      const busy = engine.ask(USER, 'b', 'hang').catch(() => {});
      // a's turn hands two tasks to b, which is busy, and then hangs.
      const internal = engine as unknown as { agents: Map<string, { current?: unknown }> };
      const turn = engine.ask(USER, 'a', 'to b two').catch(() => {});
      await turn;
      const first = engine.ask(USER, 'a', 'hang').catch(() => {});
      await new Promise((res) => setTimeout(res, 20));
      expect(internal.agents.get('a')!.current).toBeDefined();
      // Two queued tasks of the running turn of a.
      const caller = bridgeOf(engine, 'a');
      caller.delegate({ task: 'one', agent: 'b' });
      caller.delegate({ task: 'two', agent: 'b' });
      const [, one, two] = engine.snapshot().tasks;
      failWrites(dbPath, `NEW.type = 'task' AND json_extract(NEW.data, '$.id') = ${two!.id} AND json_extract(NEW.data, '$.status') = 'cancelled'`);
      expect(() => engine.interrupt('a', { hold: true, tasks: true })).toThrow(StateFailure);
      await engine.stop();
      await Promise.all([busy, first]);
      const db = new DatabaseSync(dbPath);
      const stored = (type: string, id: string) =>
        JSON.parse((db.prepare('SELECT data FROM records WHERE type = ? AND id = ?').get(type, id) as { data: string }).data);
      expect(stored('agent', 'a').held).toBeUndefined();
      expect([stored('task', String(one!.id)).status, stored('task', String(two!.id)).status]).toEqual(['running', 'running']);
      db.close();
    });

    test('6. removing an agent and its children is one write', async () => {
      const dbPath = join(tempDir(), 'state.db');
      const engine = open({ dbPath, onFailure: () => {} });
      engine.addAgent({ name: 'a', adapter: delegating(() => engine) });
      await engine.ask(USER, 'a', 'delegate x');
      await engine.idle();
      failWrites(dbPath, `NEW.type = 'agent' AND NEW.id = 'a-1' AND json_extract(NEW.data, '$.removed') = 1`);
      expect(() => engine.removeAgent('a')).toThrow(StateFailure);
      await engine.stop();
      const db = new DatabaseSync(dbPath);
      const removed = db
        .prepare("SELECT id FROM records WHERE type = 'agent' AND json_extract(data, '$.removed') = 1")
        .all()
        .map((row) => row.id);
      db.close();
      expect(removed).toEqual([]);
    });
  });
});
