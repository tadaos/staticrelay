// Work that goes through every agent (or every record of a write) must grow with their number, not its square.
// Counted, not timed: each test counts what the engine reads or moves, so a slow machine cannot fail it and a
// quadratic path cannot pass it.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { Engine } from '../src/engine.ts';
import { Store } from '../src/store.ts';
import type { AgentAdapter, EngineEvent, RecordChange } from '../src/types.ts';

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-scale-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

function engineFor(options: ConstructorParameters<typeof Engine>[0] = {}): Engine {
  const engine = new Engine({ workDir: scratch(), ...options });
  closers.push(() => engine.stop());
  return engine;
}

/** A state file holding `changes`, written as one list. */
function stateWith(changes: RecordChange[]): string {
  const dbPath = join(scratch(), 'state.db');
  const store = new Store(dbPath);
  store.put(changes);
  store.close();
  return dbPath;
}

/** Counts the records `engine` reads from its state from now on. */
function countReads(engine: Engine): () => number {
  const store = (engine as unknown as { store: Store }).store;
  let read = 0;
  const all = store.all.bind(store);
  const get = store.get.bind(store);
  store.all = <T>(type: Parameters<Store['all']>[0]): T[] => {
    const records = all<T>(type);
    read += records.length;
    return records;
  };
  store.get = <T>(type: Parameters<Store['get']>[0], id: string): T | undefined => {
    const record = get<T>(type, id);
    if (record !== undefined) read++;
    return record;
  };
  return () => read;
}

/** A map that counts the entries every walk over it yields. */
class CountingMap<K, V> extends Map<K, V> {
  walked = 0;
  private *counted<T>(entries: Iterable<T>): Generator<T> {
    for (const entry of entries) {
      this.walked++;
      yield entry;
    }
  }
  override [Symbol.iterator](): MapIterator<[K, V]> {
    return this.counted(super[Symbol.iterator]()) as MapIterator<[K, V]>;
  }
  override entries(): MapIterator<[K, V]> {
    return this.counted(super.entries()) as MapIterator<[K, V]>;
  }
  override keys(): MapIterator<K> {
    return this.counted(super.keys()) as MapIterator<K>;
  }
  override values(): MapIterator<V> {
    return this.counted(super.values()) as MapIterator<V>;
  }
  override forEach(run: (value: V, key: K, map: Map<K, V>) => void): void {
    for (const [key, value] of this.entries()) run(value, key, this);
  }
}

/** An adapter whose turns never end: they stay running until the engine stops. */
const waiting: AgentAdapter = {
  kind: 'fake',
  open: () => ({ alive: true, runTurn: () => new Promise(() => {}), interrupt() {}, close() {} }),
};

test('the events of one write of very many records reach the listeners with work linear in their number', async () => {
  // A catalog change over every agent of a kind writes one record for each: the outbox gets them all at once.
  const COUNT = 4_000;
  const dbPath = stateWith(
    Array.from({ length: COUNT }, (_, i) => ({
      type: 'agent' as const,
      record: { name: `a${i}`, adapter: 'fake', model: 'alpha', busy: false, removed: true, status: { modelKnown: true } },
    })),
  );
  const engine = engineFor({ dbPath });
  // Every element the outbox moves goes through the proxy: a `shift()` per entry moves all the others each time.
  let moved = 0;
  const outbox = (engine as unknown as { outbox: unknown[] }).outbox;
  (engine as unknown as { outbox: unknown[] }).outbox = new Proxy(outbox, {
    get(target, key, receiver) {
      moved++;
      return Reflect.get(target, key, receiver);
    },
    set(target, key, value, receiver) {
      moved++;
      return Reflect.set(target, key, value, receiver);
    },
    deleteProperty(target, key) {
      moved++;
      return Reflect.deleteProperty(target, key);
    },
  });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  const adapter: AgentAdapter = { ...waiting, capabilities: { models: true }, listModels: async () => [{ id: 'beta' }] };
  await engine.refreshModels(adapter);
  await new Promise((resolve) => setImmediate(resolve));
  expect(events.filter((event) => event.type === 'agent')).toHaveLength(COUNT);
  expect(events.map((event) => event.seq)).toEqual([...events.map((event) => event.seq)].sort((a, b) => a - b));
  // Linear is a few touches per entry; one shift per entry would be about COUNT² (16 million).
  expect(moved).toBeLessThan(50 * COUNT);
});

test('adding back, and retiring, the agents of an earlier run reads each record a bounded number of times', () => {
  // What `strelay run` does at its start: every agent of the state, one by one.
  const COUNT = 1_000;
  const names = Array.from({ length: COUNT }, (_, i) => `a${i}`);
  const dbPath = stateWith([
    ...names.map((name, i) => ({ type: 'agent' as const, record: { name, adapter: 'fake', busy: false, sessionId: `s${i}` } })),
    ...names.map((name, i) => ({
      type: 'conversation' as const,
      record: { id: i + 1, agent: name, adapter: 'fake', sessionId: `s${i}`, createdAt: 1, lastUsedAt: 1, used: i + 1 },
    })),
    ...names.map((name) => ({ type: 'commands' as const, record: { agent: name, commands: [{ name: 'help', description: 'Help' }] } })),
  ]);
  const engine = engineFor({ dbPath });
  const reads = countReads(engine);
  const internals = engine as unknown as { conversations: Map<number, unknown> };
  const conversations = new CountingMap(internals.conversations);
  internals.conversations = conversations;
  const half = COUNT / 2;
  for (const name of names.slice(0, half)) engine.addAgent({ name, adapter: waiting });
  for (const name of names.slice(half)) expect(engine.retireAgent(name)).toBe(true);
  const agents = engine.snapshot().agents;
  expect(agents.filter((agent) => !agent.removed).map((agent) => agent.sessionId)).toEqual(names.slice(0, half).map((_, i) => `s${i}`));
  expect(agents.filter((agent) => agent.removed)).toHaveLength(half);
  // `snapshot` reads every record once; the rest is a few per agent. Reading them all for each would be COUNT².
  expect(reads()).toBeLessThan(20 * COUNT);
  expect(conversations.walked).toBeLessThan(20 * COUNT);
});

test('removing an agent with many children reads the tasks once, not once for each of them', () => {
  const CHILDREN = 200;
  const children = Array.from({ length: CHILDREN }, (_, i) => `c${i}`);
  const dbPath = stateWith([
    { type: 'agent', record: { name: 'boss', adapter: 'fake', busy: false } },
    ...children.map((name) => ({ type: 'agent' as const, record: { name, adapter: 'fake', busy: false, parent: 'boss' } })),
    // Each child delegated a task the restart cut: its removal marks it orphaned.
    ...children.map((name, i) => ({
      type: 'task' as const,
      record: {
        id: i + 1,
        from: name,
        to: 'boss',
        messageId: i + 1,
        text: 'go',
        status: 'interrupted' as const,
        createdAt: 1,
        delivered: false,
        failure: { kind: 'interrupted' as const, sessionReusable: true },
      },
    })),
  ]);
  const engine = engineFor({ dbPath });
  engine.addAgent({ name: 'boss', adapter: waiting });
  for (const name of children) engine.addAgent({ name, adapter: waiting });
  const reads = countReads(engine);
  expect(engine.removeAgent('boss')).toBe(true);
  expect(reads()).toBeLessThan(10 * CHILDREN);
  const tasks = engine.snapshot().tasks;
  expect(tasks.filter((task) => task.orphaned).map((task) => task.from)).toEqual(children);
});

test('continuing every turn a restart cut reads the state once, not once for each agent', async () => {
  const COUNT = 300;
  const names = Array.from({ length: COUNT }, (_, i) => `a${i}`);
  const now = Date.now();
  // A crash with every agent in a turn of its conversation.
  const dbPath = stateWith([
    ...names.map((name, i) => ({ type: 'agent' as const, record: { name, adapter: 'fake', busy: true, sessionId: `s${i}` } })),
    ...names.map((name, i) => ({
      type: 'conversation' as const,
      record: { id: i + 1, agent: name, adapter: 'fake', sessionId: `s${i}`, createdAt: now, lastUsedAt: now, used: i + 1 },
    })),
    ...names.map((name, i) => ({
      type: 'message' as const,
      record: { id: i + 1, kind: 'ask' as const, from: 'user', to: name, text: 'go', ts: now, status: 'started' as const, order: 1 },
    })),
    ...names.map((name, i) => ({
      type: 'turn' as const,
      record: { id: i + 1, agent: name, messageId: i + 1, status: 'running' as const, startedAt: now, sessionId: `s${i}`, conversation: i + 1 },
    })),
  ]);
  const engine = engineFor({ dbPath, autoContinue: true });
  for (const name of names) engine.addAgent({ name, adapter: waiting });
  const reads = countReads(engine);
  await engine.start();
  const continued = engine.snapshot().messages.filter((message) => message.kind === 'continuation');
  expect(continued.map((message) => message.to)).toEqual(names);
  // Every turn, message and task once, then a few records per continuation; once per agent would be COUNT².
  expect(reads()).toBeLessThan(40 * COUNT);
});

test('a restart that has more records to close than fit in the arguments of a call opens', () => {
  // More than a call can take spread into its arguments (about 120 thousand here).
  const COUNT = 150_000;
  const dbPath = stateWith(
    Array.from({ length: COUNT }, (_, i) => ({
      type: 'agent' as const,
      record: { name: `a${i}`, adapter: 'fake', busy: true, removed: true },
    })),
  );
  const engine = engineFor({ dbPath });
  expect(engine.snapshot().agents.filter((agent) => agent.busy)).toHaveLength(0);
}, 60_000);

test('opening a state with many checkpoints reads only those a crash left pending; finding who works in a worktree reads by an index', () => {
  const COUNT = 2_000;
  const ready = { status: 'ready' as const, ref: 'refs/x', commit: 'c', at: 1 };
  const changes: RecordChange[] = [];
  for (let id = 1; id <= COUNT; id++) {
    changes.push({ type: 'checkpoint', record: { id, agent: 'a', worktreeId: 'w', before: ready, after: id === COUNT ? { status: 'pending' } : ready } });
  }
  const dbPath = stateWith(changes);
  const read: string[] = [];
  const all = Store.prototype.all;
  Store.prototype.all = function <T>(this: Store, type: Parameters<Store['all']>[0]): T[] {
    read.push(type);
    return all.call(this, type) as T[];
  };
  let engine: Engine;
  try {
    engine = engineFor({ dbPath });
  } finally {
    Store.prototype.all = all;
  }
  expect(read).not.toContain('checkpoint');
  const store = (engine as unknown as { store: Store }).store;
  expect(store.get('checkpoint', String(COUNT))).toMatchObject({ after: { status: 'unavailable' } });
  expect(store.pendingCheckpoints()).toEqual([]);
  expect(store.agentsIn('worktreeId', 'w')).toEqual([]);
});
