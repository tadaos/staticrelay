import { afterEach, expect, test } from 'vitest';
import { Engine } from '../src/engine.ts';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROTOCOL_VERSION,
  type Command,
  type CommandResult,
  type Methods,
  type ServerFrame,
  type StreamItem,
} from '../src/protocol.ts';
import { startServer, type EngineServer } from '../src/server.ts';
import { Store } from '../src/store.ts';
import { AcpAdapter } from '../src/adapters/acp.ts';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import {
  USER,
  type AgentAdapter,
  type EngineEvent,
  type RequestRecord,
  type SessionInput,
  type Snapshot,
  type TextDelta,
} from '../src/types.ts';

const TOKEN = 'test-token';

/** A folder for a test, removed after everything else of the test is closed. */
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  // Closers run last first: pushed before the engine's, this one runs after it stopped.
  closers.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** Asks for an approval in every turn and answers with what was decided. */
const asker: AgentAdapter = {
  kind: 'asker',
  capabilities: { approvals: true, interrupt: false },
  open: (input) => ({
    alive: true,
    async runTurn(prompt, onEvent) {
      onEvent({ type: 'session', sessionId: `s-${input.agent}` });
      onEvent({ type: 'text', text: 'let me check' });
      const decision = await input.requestApproval!('Bash', { command: prompt.split('\n').at(-1) });
      onEvent({ type: 'text', text: `it was ${decision.type}` });
      return { text: decision.type, isError: false };
    },
    interrupt() {},
    close() {},
  }),
};

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** An adapter that declares nothing. */
const silent: AgentAdapter = { kind: 'silent', open: asker.open };

async function serve(
  adapters: Record<string, () => AgentAdapter> = { asker: () => asker, silent: () => silent },
  engine = new Engine({ approvals: true }),
): Promise<{ engine: Engine; server: EngineServer }> {
  const server = await startServer(engine, { token: TOKEN, adapters });
  closers.push(() => engine.stop(), () => server.close());
  return { engine, server };
}

/** A minimal client: requests with answers, and everything the stream pushed. */
async function connect(server: EngineServer, token: string | null = TOKEN, protocol?: number) {
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
  await new Promise((res, rej) => {
    socket.onopen = res;
    socket.onerror = rej;
  });
  closers.push(() => socket.close());
  const waiting = new Map<number, { res: (value: unknown) => void; rej: (error: unknown) => void }>();
  const stream: StreamItem[] = [];
  const deltas: TextDelta[] = [];
  /** Pieces and items of text in the order they arrived, across both kinds of frame. */
  const arrivals: string[] = [];
  const watchers = new Set<() => void>();
  let nextId = 1;
  socket.onmessage = (message) => {
    const frame = JSON.parse(String(message.data)) as ServerFrame;
    if ('stream' in frame && frame.stream === 'deltas') {
      deltas.push(frame.item);
      arrivals.push(`piece ${frame.item.id}`);
    } else if ('stream' in frame) {
      stream.push(frame.item);
      const event = frame.item.kind === 'event' ? frame.item.event : undefined;
      if (event?.type === 'item' && event.record.event.type === 'text') arrivals.push(`item ${event.record.event.id}`);
      for (const check of watchers) check();
    } else if ('error' in frame) waiting.get(frame.id as number)?.rej(frame.error);
    else waiting.get(frame.id as number)?.res(frame.result);
  };
  const closed = new Promise<number>((res) => {
    socket.onclose = (event) => res(event.code);
  });

  const call = <M extends keyof Methods>(method: M, params: Methods[M]['params']) =>
    new Promise<Methods[M]['result']>((res, rej) => {
      const id = nextId++;
      waiting.set(id, { res: res as (value: unknown) => void, rej });
      socket.send(JSON.stringify({ id, method, params }));
    });
  let commands = 0;
  const client = {
    stream,
    deltas,
    arrivals,
    closed,
    call,
    command: (command: Command, commandId = `c-${Math.random()}-${commands++}`) =>
      call('command', { commandId, command }) as Promise<CommandResult>,
    events: () => stream.flatMap((item) => (item.kind === 'event' ? [item.event] : [])),
    /** Resolves with the first event that matches, already received or yet to come. */
    waitFor<T>(pick: (event: EngineEvent) => T | undefined | false): Promise<T> {
      return new Promise((res) => {
        const check = () => {
          for (const event of client.events()) {
            const found = pick(event);
            if (found) {
              watchers.delete(check);
              res(found);
              return;
            }
          }
        };
        watchers.add(check);
        check();
      });
    },
    drop: () => socket.close(),
  };
  if (token !== null) await call('auth', protocol === undefined ? { token } : { token, protocol });
  return client;
}

const pendingRequest = (event: EngineEvent): RequestRecord | undefined =>
  event.type === 'request' && event.record.status === 'pending' ? event.record : undefined;
const turnDone = (event: EngineEvent) =>
  event.type === 'turn' && event.record.status !== 'running' ? event.record : undefined;

test('a connection must authenticate first, with the right token', async () => {
  const { server } = await serve();

  const stranger = await connect(server, null);
  await expect(stranger.call('subscribe', {})).rejects.toMatchObject({ code: 'unauthorized' });
  expect(await stranger.closed).toBe(4401);

  const guesser = await connect(server, null);
  await expect(guesser.call('auth', { token: 'wrong' })).rejects.toMatchObject({ code: 'unauthorized' });
  expect(await guesser.closed).toBe(4401);
});

test('auth answers with the protocol, the package version and what each adapter does', async () => {
  const { server } = await serve();
  const client = await connect(server, null);
  const version = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string })
    .version;
  expect(await client.call('auth', { token: TOKEN, protocol: PROTOCOL_VERSION })).toEqual({
    ok: true,
    protocol: PROTOCOL_VERSION,
    version,
    adapters: { asker: { approvals: true, interrupt: false }, silent: {} },
    secretRequests: false,
  });
  await client.call('subscribe', {});
});

test('a factory that throws keeps only its adapter out; a name like __proto__ is listed as any other', async () => {
  const { server } = await serve({
    asker: () => asker,
    missing: () => {
      throw new Error('cli not installed');
    },
    ['__proto__']: () => silent,
  });
  const client = await connect(server, null);
  const { adapters } = await client.call('auth', { token: TOKEN });
  expect(Object.keys(adapters)).toEqual(['asker', '__proto__']);
  expect(Object.hasOwn(adapters, '__proto__')).toBe(true);
  expect(adapters['__proto__']).toEqual({});
  await expect(
    client.command({ type: 'agent.add', agent: { name: 'm', adapter: 'missing' } }),
  ).rejects.toMatchObject({ code: 'rejected', message: expect.stringContaining('cli not installed') });
  await client.command({ type: 'agent.add', agent: { name: 'p', adapter: '__proto__' } });
});

test('an ACP profile is an adapter of the server by its name; a client chooses it, never its command', async () => {
  const fake = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url));
  const { server } = await serve({ 'fake-acp': () => new AcpAdapter('fake-acp', { command: process.execPath, args: [fake] }) });
  const client = await connect(server, null);
  const { adapters } = await client.call('auth', { token: TOKEN });
  expect(adapters).toEqual({ 'fake-acp': { interrupt: true, approvals: true, reasoning: true, streaming: true } });
  for (const options of [{ command: 'evil' }, { args: ['x'] }, { env: { A: '1' } }]) {
    await expect(
      client.command({ type: 'agent.add', agent: { name: 'x', adapter: 'fake-acp', options } }),
    ).rejects.toMatchObject({ code: 'rejected', message: expect.stringContaining('takes no option') });
  }
  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'fake-acp', options: { acpMode: 'build' } } });
  await expect(
    client.command({ type: 'agent.update', name: 'a', options: { command: 'evil' } }),
  ).rejects.toMatchObject({ code: 'rejected' });
});

test('a client that speaks another protocol is refused and disconnected; one that does not say is let in', async () => {
  const { server } = await serve();

  const old = await connect(server, null);
  await expect(old.call('auth', { token: TOKEN, protocol: PROTOCOL_VERSION + 1 })).rejects.toMatchObject({
    code: 'incompatible',
    message: expect.stringMatching(new RegExp(`${PROTOCOL_VERSION + 1}.*${PROTOCOL_VERSION}`)),
  });
  expect(await old.closed).toBe(4426);

  const unstated = await connect(server);
  expect(await unstated.call('subscribe', {})).toMatchObject({ mode: 'snapshot' });
});

test('an agent record carries the capabilities of its adapter', async () => {
  const { engine, server } = await serve();
  const client = await connect(server);
  await client.call('subscribe', {});
  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'asker' } });
  await client.command({ type: 'agent.add', agent: { name: 'b', adapter: 'silent' } });
  expect(await client.waitFor((event) => event.type === 'agent' && event.record.name === 'a' && event.record)).toMatchObject({
    capabilities: { approvals: true, interrupt: false },
  });
  const [a, b] = engine.snapshot().agents;
  expect(a.capabilities).toEqual({ approvals: true, interrupt: false });
  expect(b).not.toHaveProperty('capabilities');
});

test('a client dropped mid-turn catches up from its cursor without losing or repeating events', async () => {
  const { engine, server } = await serve();
  engine.addAgent({ name: 'a', adapter: asker });

  // Connects and gets the picture.
  const first = await connect(server);
  expect(await first.call('subscribe', {})).toEqual({ mode: 'snapshot', seq: engine.snapshot().seq });
  const snapshot = (first.stream[0] as { kind: 'snapshot'; snapshot: Snapshot }).snapshot;
  expect(snapshot.agents).toMatchObject([{ name: 'a', busy: false }]);

  // Sends a message; the turn stops at an approval.
  const sent = await first.command({ type: 'message.send', to: 'a', text: 'ls' });
  expect(sent).toMatchObject({ type: 'message.send', messageId: 1 });
  const request = await first.waitFor(pendingRequest);
  expect(request).toMatchObject({ agent: 'a', kind: 'approval', tool: 'Bash', input: { command: 'ls' } });

  // Goes away in the middle of the turn; the turn is finished through another client.
  const seen = first.events();
  const cursor = seen.at(-1)!.seq;
  first.drop();
  await first.closed;
  const other = await connect(server);
  await other.call('subscribe', { afterSequence: cursor });
  await other.command({ type: 'request.resolve', requestId: request.id, decision: { type: 'accept' } });
  await other.waitFor(turnDone);

  // Comes back with its cursor.
  const again = await connect(server);
  const resumed = await again.call('subscribe', { afterSequence: cursor });
  expect(resumed).toEqual({ mode: 'events', seq: engine.snapshot().seq });
  expect(again.stream.every((item) => item.kind === 'event')).toBe(true);

  // Before and after the drop together: exactly the log, once each, in order.
  const all = [...seen, ...again.events()];
  expect(all).toEqual(engine.eventsAfter(snapshot.seq));
  expect(all.map((event) => event.seq)).toEqual(all.map((_, i) => snapshot.seq + 1 + i));
  expect(again.events().some((event) => turnDone(event)?.text === 'accept')).toBe(true);

  // And it keeps receiving what happens next.
  await again.command({ type: 'message.send', to: 'a', text: 'pwd' });
  expect(await again.waitFor((event) => event.seq > resumed.seq && pendingRequest(event))).toMatchObject({
    input: { command: 'pwd' },
  });
});

test('every client gets the same events; the first answer to a request wins', async () => {
  const { engine, server } = await serve();
  engine.addAgent({ name: 'a', adapter: asker });
  const one = await connect(server);
  const two = await connect(server);
  await one.call('subscribe', {});
  await two.call('subscribe', {});

  // The same command id runs once, whoever repeats it.
  const send: Command = { type: 'message.send', to: 'a', text: 'ls' };
  const sent = await one.command(send, 'send-1');
  expect(await one.command(send, 'send-1')).toEqual(sent);
  expect(await two.command(send, 'send-1')).toEqual(sent);

  const request = await one.waitFor(pendingRequest);
  await two.waitFor(pendingRequest);
  const resolve: Command = { type: 'request.resolve', requestId: request.id, decision: { type: 'decline' } };
  await one.command(resolve);
  await expect(two.command({ ...resolve, decision: { type: 'accept' } })).rejects.toMatchObject({
    code: 'already_settled',
    message: expect.stringContaining(`request ${request.id}`),
  });

  expect(await one.waitFor(turnDone)).toMatchObject({ text: 'decline' });
  await two.waitFor(turnDone);
  await engine.idle();
  expect(engine.snapshot().messages).toHaveLength(1);
  expect(two.events()).toEqual(one.events());
});

test('clients manage agents, and what the engine refuses comes back as an error', async () => {
  const { engine, server } = await serve();
  const client = await connect(server);
  await client.call('subscribe', {});

  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'asker', role: 'first' } });
  await client.command({ type: 'agent.add', agent: { name: 'b', adapter: 'asker', peers: [] } });
  await expect(
    client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'asker' } }),
  ).rejects.toMatchObject({ code: 'rejected', message: expect.stringContaining('already exists') });
  await expect(
    client.command({ type: 'agent.add', agent: { name: 'c', adapter: 'constructor' } }),
  ).rejects.toMatchObject({ code: 'rejected', message: expect.stringContaining('unknown adapter') });
  await expect(client.command({ type: 'message.send', to: 'nobody', text: 'hi' })).rejects.toMatchObject({
    code: 'rejected',
  });
  await expect(client.command({ type: 'explode' } as unknown as Command)).rejects.toMatchObject({
    code: 'bad_request',
  });

  await client.command({ type: 'agent.setPeers', name: 'b', peers: ['a'] });
  expect(engine.peersOf('b').map((peer) => peer.name)).toEqual(['a']);
  await client.command({ type: 'agent.setPeers', name: 'b', peers: null });
  expect(engine.peersOf('b').map((peer) => peer.name)).toEqual(['a', 'user']);

  await client.command({ type: 'agent.update', name: 'b', model: 'big', role: null, options: { effort: 'high' } });
  expect(engine.snapshot().agents[1]).toMatchObject({ name: 'b', model: 'big', options: { effort: 'high' } });
  await expect(client.command({ type: 'agent.update', name: 'nobody', model: 'big' })).rejects.toMatchObject({
    code: 'rejected',
  });

  // Removing an agent in the middle of a turn ends the turn.
  await client.command({ type: 'message.send', to: 'a', text: 'ls' });
  await client.waitFor(pendingRequest);
  await client.command({ type: 'agent.remove', name: 'a' });
  expect(await client.waitFor(turnDone)).toMatchObject({ agent: 'a', status: 'failed', text: 'agent removed' });
  await engine.idle();
  expect(engine.snapshot().agents).toMatchObject([
    { name: 'a', role: 'first', removed: true, busy: false },
    { name: 'b', busy: false },
  ]);
  expect(engine.snapshot().requests).toMatchObject([{ status: 'expired' }]);
  await expect(client.command({ type: 'agent.remove', name: 'a' })).rejects.toMatchObject({ code: 'rejected' });
});

test('a cursor the log no longer reaches gets a snapshot instead', async () => {
  const { engine, server } = await serve();
  engine.addAgent({ name: 'a', adapter: asker });
  engine.addAgent({ name: 'b', adapter: asker });
  engine.pruneEvents(1);

  const client = await connect(server);
  expect(await client.call('subscribe', { afterSequence: 0 })).toEqual({ mode: 'snapshot', seq: 2 });
  expect(client.stream).toMatchObject([{ kind: 'snapshot', snapshot: { seq: 2 } }]);
});

test('after a migration that reshapes records, a client with any older cursor gets a snapshot', async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'strelay-')), 'state.db');
  const old = new Store(dbPath);
  old.put([
    { type: 'agent', record: { name: 'a', adapter: 'asker', busy: false } },
    { type: 'agent', record: { name: 'b', adapter: 'asker', busy: false } },
    { type: 'agent', record: { name: 'c', adapter: 'asker', busy: false } },
  ]);
  old.close();

  const engine = new Engine({ dbPath, approvals: true, migrations: [() => ({ recordsReshaped: true })] });
  const { server } = await serve(undefined, engine);
  const client = await connect(server);
  expect(await client.call('subscribe', { afterSequence: 3 })).toEqual({ mode: 'snapshot', seq: 3 });

  engine.addAgent({ name: 'd', adapter: asker });
  const later = await connect(server);
  expect(await later.call('subscribe', { afterSequence: 4 })).toEqual({ mode: 'events', seq: 4 });
});

/**
 * Each turn writes `count` blocks: a piece of `pieceSize` characters, then a
 * text item of `itemSize` characters with the same id.
 */
function writer(count: number, pieceSize: number, itemSize: number): AgentAdapter {
  return {
    kind: 'writer',
    open: () => ({
      alive: true,
      async runTurn(_prompt, onEvent) {
        for (let i = 0; i < count; i++) {
          onEvent({ type: 'delta', kind: 'text', id: `b${i}`, text: 'x'.repeat(pieceSize) });
          onEvent({ type: 'text', text: `${i}`.padEnd(itemSize, '.'), id: `b${i}` });
          // Lets the server write between blocks, as a real agent would.
          await new Promise((res) => setImmediate(res));
        }
        return { text: 'written', isError: false };
      },
      interrupt() {},
      close() {},
    }),
  };
}

/** A client on the `ws` package, whose socket can stop reading to play a slow reader. */
async function slowClient(server: EngineServer) {
  const { WebSocket: Ws } = await import('ws');
  const socket = new Ws(`ws://127.0.0.1:${server.port}`);
  await new Promise((res, rej) => socket.once('open', res).once('error', rej));
  closers.push(() => socket.terminate());
  const events: EngineEvent[] = [];
  const deltas: TextDelta[] = [];
  const snapshots: Snapshot[] = [];
  const answers = new Map<number, (frame: ServerFrame) => void>();
  socket.on('message', (data) => {
    const frame = JSON.parse(String(data)) as ServerFrame;
    if ('stream' in frame && frame.stream === 'deltas') deltas.push(frame.item);
    else if ('stream' in frame && frame.item.kind === 'event') events.push(frame.item.event);
    else if ('stream' in frame && frame.item.kind === 'snapshot') snapshots.push(frame.item.snapshot);
    else if ('id' in frame) answers.get(frame.id as number)?.(frame);
  });
  const closed = new Promise<number>((res) => socket.once('close', (code) => res(code)));
  let nextId = 1;
  const call = (method: string, params: unknown) =>
    new Promise<ServerFrame>((res) => {
      const id = nextId++;
      answers.set(id, res);
      socket.send(JSON.stringify({ id, method, params }));
    });
  await call('auth', { token: TOKEN });
  // `_socket` is the TCP socket under the WebSocket; pausing it stops reading.
  const tcp = (socket as unknown as { _socket: { pause(): void; resume(): void } })._socket;
  return { socket, events, deltas, snapshots, closed, call, pause: () => tcp.pause(), resume: () => tcp.resume() };
}

test('only a client that asks for pieces of text gets them, before the item that ends each block', async () => {
  const { engine, server } = await serve({ writer: () => writer(3, 10, 5) });
  engine.addAgent({ name: 'w', adapter: writer(3, 10, 5) });
  const wants = await connect(server);
  const plain = await connect(server);
  await wants.call('subscribe', { deltas: true });
  await plain.call('subscribe', {});
  await wants.command({ type: 'message.send', to: 'w', text: 'go' });
  await wants.waitFor(turnDone);
  await plain.waitFor(turnDone);

  expect(wants.deltas).toEqual(
    [0, 1, 2].map((i) => ({ agent: 'w', turn: 1, kind: 'text', id: `b${i}`, text: 'x'.repeat(10) })),
  );
  expect(wants.arrivals).toEqual(['piece b0', 'item b0', 'piece b1', 'item b1', 'piece b2', 'item b2']);
  expect(plain.deltas).toEqual([]);
  // Both got the same events, pieces or not.
  expect(wants.events()).toEqual(plain.events());
});

test('a connection that falls behind loses pieces of text but still gets every item', async () => {
  const blocks = 40;
  const engine = new Engine({ approvals: true });
  const server = await startServer(engine, { token: TOKEN, adapters: {}, deltaBufferLimit: 64 * 1024 });
  closers.push(() => engine.stop(), () => server.close());
  engine.addAgent({ name: 'w', adapter: writer(blocks, 512 * 1024, 10) });

  const slow = await slowClient(server);
  await slow.call('subscribe', { deltas: true });
  slow.pause();
  await engine.ask(USER, 'w', 'go');
  slow.resume();
  await new Promise<void>((res) => {
    const check = () => (slow.events.some((event) => turnDone(event)) ? res() : setTimeout(check, 10));
    check();
  });

  const written = slow.events.flatMap((event) => (event.type === 'item' ? [event.record] : []));
  expect(written).toHaveLength(blocks);
  expect(slow.deltas.length).toBeGreaterThan(0);
  expect(slow.deltas.length).toBeLessThan(blocks);
}, 30_000);

test('a connection too far behind is closed, and resuming from its cursor loses no event', async () => {
  const engine = new Engine({ approvals: true });
  const server = await startServer(engine, { token: TOKEN, adapters: {}, bufferLimit: 256 * 1024 });
  closers.push(() => engine.stop(), () => server.close());
  engine.addAgent({ name: 'w', adapter: writer(60, 0, 256 * 1024) });

  const slow = await slowClient(server);
  const answer = await slow.call('subscribe', {});
  const start = (answer as { result: { seq: number } }).result.seq;
  slow.pause();
  await engine.ask(USER, 'w', 'go');
  slow.resume();
  expect(await slow.closed).toBe(4413);
  const cursor = slow.events.at(-1)!.seq;
  expect(cursor).toBeLessThan(engine.snapshot().seq);

  // The catch-up is far larger than the ceiling and still arrives whole.
  const again = await connect(server);
  expect(await again.call('subscribe', { afterSequence: cursor })).toMatchObject({ mode: 'events' });
  const last = engine.snapshot().seq;
  await again.waitFor((event) => event.seq === last);
  const all = [...slow.events, ...again.events()];
  expect(all.map((event) => event.seq)).toEqual(all.map((_, i) => start + 1 + i));
  expect(all).toEqual(engine.eventsAfter(start));
}, 30_000);

/**
 * Makes every server-side socket report `amount` bytes waiting to go out, in
 * place of what the system reports: on Windows the loopback takes in tens of
 * MiB for a client that stopped reading, so the real figure stays near zero.
 */
async function pretendWaiting() {
  const { WebSocket: Ws } = await import('ws');
  const real = Object.getOwnPropertyDescriptor(Ws.prototype, 'bufferedAmount')!;
  const state = { amount: undefined as number | undefined };
  Object.defineProperty(Ws.prototype, 'bufferedAmount', {
    configurable: true,
    get(this: InstanceType<typeof Ws>) {
      return state.amount ?? real.get!.call(this);
    },
  });
  closers.push(() => {
    Object.defineProperty(Ws.prototype, 'bufferedAmount', real);
  });
  return state;
}

test('a subscribe on a connection already over the ceiling closes it instead of earning another catch-up', async () => {
  const waiting = await pretendWaiting();
  const { engine, server } = await startLimited(256 * 1024);
  engine.addAgent({ name: 'a', adapter: asker });

  const client = await connect(server);
  await client.call('subscribe', {});
  waiting.amount = 300 * 1024;
  void client.call('subscribe', {}).catch(() => {});
  expect(await client.closed).toBe(4413);
  expect(client.stream.filter((item) => item.kind === 'snapshot')).toHaveLength(1);
});

test('the exception a subscribe earns covers its own frames only, not what was already waiting', async () => {
  const waiting = await pretendWaiting();
  const { engine, server } = await startLimited(256 * 1024);
  engine.addAgent({ name: 'a', adapter: asker });

  const client = await connect(server);
  // Within the limit, a client may subscribe again.
  waiting.amount = 200 * 1024;
  await client.call('subscribe', {});
  await client.call('subscribe', {});
  // What waited before the subscribe still counts: a little more goes over the limit.
  waiting.amount = 300 * 1024;
  engine.addAgent({ name: 'b', adapter: asker });
  expect(await client.closed).toBe(4413);
});

async function startLimited(bufferLimit: number) {
  const engine = new Engine({ approvals: true });
  const server = await startServer(engine, { token: TOKEN, adapters: {}, bufferLimit });
  closers.push(() => engine.stop(), () => server.close());
  return { engine, server };
}

/** Runs each turn until a message is steered into it ("got: …") or it is interrupted. */
const steerer: AgentAdapter = {
  kind: 'steerer',
  capabilities: { interrupt: true, steer: true },
  open: () => {
    let finish: ((result: { text: string; isError: boolean; interrupted?: boolean }) => void) | undefined;
    return {
      alive: true,
      runTurn: () => new Promise((res) => (finish = res)),
      async steer(text) {
        const end = finish;
        if (!end) return false;
        finish = undefined;
        setImmediate(() => end({ text: `got: ${text.split('\n').at(-1)}`, isError: false }));
        return true;
      },
      interrupt() {
        finish?.({ text: 'interrupted', isError: true, interrupted: true });
        finish = undefined;
      },
      close() {},
    };
  },
};

test('clients steer messages, edit the queue and hold an agent', async () => {
  const { engine, server } = await serve({ steerer: () => steerer });
  const client = await connect(server);
  await client.call('subscribe', {});
  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'steerer' } });
  const send = (text: string, mode?: 'queue' | 'steer' | 'auto' | 'interrupt') =>
    client.command({ type: 'message.send', to: 'a', text, ...(mode ? { mode } : {}) }) as Promise<
      Extract<CommandResult, { type: 'message.send' }>
    >;
  const messageOf = (id: number) => engine.snapshot().messages.find((message) => message.id === id)!;

  expect(await send('first')).toMatchObject({ delivery: 'started' });
  const one = await send('one');
  const two = await send('two', 'queue');
  expect([one.delivery, two.delivery]).toEqual(['queued', 'queued']);

  await client.command({ type: 'message.edit', messageId: one.messageId, text: 'one, edited' });
  await client.command({ type: 'message.move', messageId: two.messageId, before: one.messageId });
  expect(messageOf(two.messageId).order).toBeLessThan(messageOf(one.messageId).order!);
  await client.command({ type: 'message.cancel', messageId: one.messageId });
  expect(messageOf(one.messageId)).toMatchObject({ status: 'cancelled', text: 'one, edited' });
  for (const command of [
    { type: 'message.edit', messageId: one.messageId, text: 'x' },
    { type: 'message.cancel', messageId: one.messageId },
    { type: 'message.move', messageId: one.messageId, before: null },
  ] as const) {
    await expect(client.command(command)).rejects.toMatchObject({ code: 'already_settled' });
  }
  await expect(client.command({ type: 'message.move', messageId: two.messageId, before: 12345 })).rejects.toMatchObject({
    code: 'rejected',
  });

  // Into the running turn; the same command id again gives the same outcome without sending it twice.
  const steered = await client.command({ type: 'message.send', to: 'a', text: 'steer me', mode: 'steer' }, 'steer-1');
  expect(steered).toMatchObject({ delivery: 'steered' });
  expect(await client.command({ type: 'message.send', to: 'a', text: 'steer me', mode: 'steer' }, 'steer-1')).toEqual(steered);
  expect(await client.waitFor(turnDone)).toMatchObject({ status: 'completed', text: 'got: steer me' });

  // "two" runs now; stopped with hold, the queue behind it waits.
  await client.waitFor((event) => event.type === 'message' && event.record.id === two.messageId && event.record.status === 'started');
  const three = await send('three');
  expect(await client.command({ type: 'turn.interrupt', agent: 'a', hold: true })).toEqual({ type: 'turn.interrupt', interrupted: 1 });
  await client.waitFor((event) => event.type === 'agent' && event.record.held === true);
  await engine.idle();
  expect(messageOf(three.messageId).status).toBe('queued');
  await client.command({ type: 'agent.resume', name: 'a' });
  await client.waitFor((event) => event.type === 'message' && event.record.id === three.messageId && event.record.status === 'started');
  await expect(client.command({ type: 'agent.resume', name: 'nobody' })).rejects.toMatchObject({ code: 'rejected' });
});

test('a command still running is not forgotten, however many finish after it', async () => {
  const handed: string[] = [];
  let release!: (taken: boolean) => void;
  const slow: AgentAdapter = {
    kind: 'slow',
    capabilities: { interrupt: true, steer: true },
    open: () => {
      let finish: ((result: { text: string; isError: boolean; interrupted?: boolean }) => void) | undefined;
      return {
        alive: true,
        runTurn: () => new Promise((res) => (finish = res)),
        steer(text) {
          handed.push(text);
          return new Promise<boolean>((res) => (release = res));
        },
        interrupt: () => finish?.({ text: 'interrupted', isError: true, interrupted: true }),
        close: () => finish?.({ text: 'closed', isError: true }),
      };
    },
  };
  const { server } = await serve({ slow: () => slow });
  const client = await connect(server);
  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'slow' } });
  await client.command({ type: 'message.send', to: 'a', text: 'first' });
  const steer = { type: 'message.send', to: 'a', text: 'steer me', mode: 'steer' } as const;
  const pending = client.command(steer, 'slow-1');
  while (handed.length === 0) await new Promise((res) => setTimeout(res, 5));
  await Promise.all(Array.from({ length: 2001 }, () => client.command({ type: 'turn.interrupt', agent: 'nobody' })));
  const again = client.command(steer, 'slow-1');
  release(true);
  // Taken, it is stored as in the turn when the turn ends (the adapter never says where it read it).
  await client.command({ type: 'turn.interrupt', agent: 'a' });
  expect(await again).toEqual(await pending);
  expect(await pending).toMatchObject({ delivery: 'steered' });
  expect(handed).toHaveLength(1);
});

test('a subscribe while the engine is busy gets every event after its snapshot once, in order', async () => {
  const { engine, server } = await serve({ steerer: () => steerer }, new Engine({ approvals: true, maxTurns: 10_000 }));
  await connect(server).then((setup) => setup.command({ type: 'agent.add', agent: { name: 'a', adapter: 'steerer' } }));
  engine.submit('a', 'running');
  let writing = true;
  const writer = (async () => {
    for (let i = 0; writing && i < 400; i++) {
      engine.submit('a', `queued ${i}`);
      await new Promise((res) => setImmediate(res));
    }
  })();
  const client = await connect(server);
  const { seq } = await client.call('subscribe', {});
  await new Promise((res) => setTimeout(res, 50));
  writing = false;
  await writer;
  await new Promise((res) => setTimeout(res, 50));
  const seqs = client.events().map((event) => event.seq);
  expect(seqs.length).toBeGreaterThan(0);
  expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => seq + 1 + i));
  expect(seqs.at(-1)).toBe(engine.snapshot().seq);
});

test('agents are added and updated with their modes, and auth announces the modes of each adapter', async () => {
  const opened: SessionInput[] = [];
  const moded: AgentAdapter = {
    kind: 'moded',
    capabilities: { modes: ['approval-required', 'full-access'], planMode: true },
    open: (input) => {
      opened.push(input);
      return {
        alive: true,
        runTurn: async () => ({ text: 'ok', isError: false }),
        interrupt() {},
        close() {},
      };
    },
  };
  const { engine, server } = await serve({
    moded: () => moded,
    claude: () => new ClaudeAdapter(),
    codex: () => new CodexAdapter(),
  });
  const client = await connect(server, null);
  const { adapters } = await client.call('auth', { token: TOKEN });
  expect(adapters.moded!.modes).toEqual(['approval-required', 'full-access']);
  expect(adapters.claude!.modes).toEqual(['approval-required', 'auto-accept-edits', 'auto', 'full-access']);
  expect(adapters.codex).toMatchObject({ planMode: true, modes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'] });
  await client.call('subscribe', {});

  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'moded', mode: 'auto', interaction: 'plan' } });
  expect(engine.snapshot().agents[0]).toMatchObject({ name: 'a', mode: 'auto', interaction: 'plan' });
  await client.command({ type: 'message.send', to: 'a', text: 'hi' });
  await client.waitFor(turnDone);
  // Not offered: approval-required, and the status says so.
  expect(opened[0]).toMatchObject({ mode: 'approval-required', interaction: 'plan' });
  expect(engine.snapshot().agents[0]!.status).toMatchObject({ mode: 'approval-required', interaction: 'plan' });

  await client.command({ type: 'agent.update', name: 'a', mode: 'full-access', interaction: null });
  expect(engine.snapshot().agents[0]).toMatchObject({ mode: 'full-access' });
  expect(engine.snapshot().agents[0]).not.toHaveProperty('interaction');
  await engine.ask(USER, 'a', 'again');
  expect(opened[1]).toMatchObject({ mode: 'full-access' });
  expect(opened[1]!.interaction).toBeUndefined();

  await expect(
    client.command({ type: 'agent.update', name: 'a', mode: 'sideways' as 'auto' }),
  ).rejects.toMatchObject({ code: 'rejected', message: expect.stringContaining('unknown mode') });
  await expect(
    client.command({ type: 'agent.add', agent: { name: 'b', adapter: 'moded', interaction: 'muse' as 'plan' } }),
  ).rejects.toMatchObject({ code: 'rejected', message: expect.stringContaining('unknown interaction') });
  await expect(
    client.command({
      type: 'agent.add',
      agent: { name: 'c', adapter: 'claude', mode: 'approval-required', options: { extraArgs: ['--permission-mode=bypassPermissions'] } },
    }),
  ).rejects.toMatchObject({ code: 'rejected', message: expect.stringContaining('extraArgs has --permission-mode') });
  await client.command({ type: 'agent.add', agent: { name: 'x', adapter: 'codex', options: { config: { sandbox_mode: 'danger-full-access' } } } });
  await expect(client.command({ type: 'agent.update', name: 'x', mode: 'approval-required' })).rejects.toMatchObject({
    code: 'rejected',
    message: expect.stringContaining('config has sandbox_mode'),
  });
});

/** Starts a new conversation every turn whose last line is "new"; can fork; answers with the conversation it is in. */
function talker(): AgentAdapter {
  let next = 0;
  return {
    kind: 'talker',
    capabilities: { resume: true, fork: true },
    open: (input) => {
      let session = input.sessionId;
      return {
        alive: true,
        async runTurn(prompt, onEvent) {
          if (!session || prompt.endsWith('\nnew')) {
            session = input.forkFrom && !session ? `${input.forkFrom}+fork` : `t-${++next}`;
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

test('clients go back to, name and forget conversations, restore agents and fork them', async () => {
  const { engine, server } = await serve({ talker, asker: () => asker });
  const client = await connect(server);
  await client.call('subscribe', {});
  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'talker', role: 'first', options: { x: 1 } } });
  await engine.ask(USER, 'a', 'hello');
  await client.command({ type: 'session.reset', agent: 'a' });
  await engine.ask(USER, 'a', 'again');
  const conversation = await client.waitFor((event) => event.type === 'conversation' && event.record.sessionId === 't-2' && event.record.title !== undefined && event.record);
  expect(conversation).toMatchObject({ agent: 'a', adapter: 'talker', title: 'again' });

  await client.command({ type: 'session.switch', agent: 'a', sessionId: 't-1' });
  expect(await engine.ask(USER, 'a', 'go on')).toBe('t-1');
  await client.command({ type: 'session.rename', agent: 'a', sessionId: 't-1', title: 'First talk' });
  await expect(
    client.command({ type: 'session.forget', agent: 'a', sessionId: 't-2', adapter: 'asker' }),
  ).rejects.toMatchObject({ code: 'rejected', message: expect.stringContaining('not in the history') });
  await client.command({ type: 'session.forget', agent: 'a', sessionId: 't-2', adapter: 'talker' });
  expect(engine.snapshot().conversations).toMatchObject([
    { sessionId: 't-1', title: 'First talk' },
    { sessionId: 't-2', forgotten: true },
  ]);
  await expect(client.command({ type: 'session.forget', agent: 'a', sessionId: 't-1' })).rejects.toMatchObject({
    code: 'rejected',
    message: expect.stringContaining('current one'),
  });
  await expect(client.command({ type: 'session.switch', agent: 'a', sessionId: 't-2' })).rejects.toMatchObject({
    code: 'rejected',
  });
  for (const bad of [
    { type: 'session.switch', agent: 'a', sessionId: 7 },
    { type: 'session.rename', agent: 'a', sessionId: 't-1', title: null },
    { type: 'session.forget', agent: ['a'], sessionId: 't-1' },
    { type: 'agent.restore', name: {} },
    { type: 'agent.fork', from: 'a' },
    { type: 'agent.fork', from: 'a', agent: { name: 3 } },
    { type: 'session.forget', agent: 'a', sessionId: 't-1', adapter: 5 },
  ]) {
    await expect(client.command(bad as unknown as Command)).rejects.toMatchObject({ code: 'bad_request' });
  }

  // Forked: what is left out comes from the origin, the adapter included.
  await client.command({ type: 'agent.fork', from: 'a', agent: { name: 'b', role: 'copy' } });
  expect(engine.agentRecord('b')).toMatchObject({
    adapter: 'talker',
    role: 'copy',
    options: { x: 1 },
    forkFrom: { agent: 'a', sessionId: 't-1' },
  });
  expect(await engine.ask(USER, 'b', 'hi')).toBe('t-1+fork');
  // Into another kind of CLI: a new conversation that gets the transcript of the origin's (task 17).
  await client.command({ type: 'agent.fork', from: 'a', agent: { name: 'c', adapter: 'asker' } });
  expect(engine.agentRecord('c')).toMatchObject({ adapter: 'asker', contextFrom: { agent: 'a' } });
  expect(engine.agentRecord('c')).not.toHaveProperty('forkFrom');
  expect(engine.agentRecord('c')?.options).toBeUndefined();
  await client.command({ type: 'agent.remove', name: 'c' });
  await expect(
    client.command({ type: 'agent.fork', from: 'a', agent: { name: 'c', adapter: 'nope' } }),
  ).rejects.toMatchObject({ code: 'rejected', message: expect.stringContaining('unknown adapter') });
  await expect(client.command({ type: 'agent.fork', from: 'a', agent: { name: 'b' } })).rejects.toMatchObject({
    code: 'rejected',
    message: expect.stringContaining('already exists'),
  });

  // Removed and restored, as it was.
  await client.command({ type: 'agent.remove', name: 'a' });
  await expect(client.command({ type: 'agent.fork', from: 'b', agent: { name: 'a' } })).rejects.toMatchObject({
    code: 'rejected',
    message: expect.stringContaining('restore it'),
  });
  await client.command({ type: 'agent.restore', name: 'a' });
  expect(engine.agentRecord('a')).toMatchObject({ role: 'first', options: { x: 1 }, sessionId: 't-1' });
  expect(engine.agentRecord('a')).not.toHaveProperty('removed');
  expect(await engine.ask(USER, 'a', 'back')).toBe('t-1');
  await expect(client.command({ type: 'agent.restore', name: 'a' })).rejects.toMatchObject({
    code: 'rejected',
    message: expect.stringContaining('already exists'),
  });
  await expect(client.command({ type: 'agent.restore', name: 'nobody' })).rejects.toMatchObject({
    code: 'rejected',
    message: expect.stringContaining('unknown agent'),
  });
});

test('an agent whose adapter the server does not have cannot be restored', async () => {
  const engine = new Engine({ approvals: true });
  engine.addAgent({ name: 'a', adapter: talker() });
  engine.removeAgent('a');
  const { server } = await serve({ asker: () => asker }, engine);
  const client = await connect(server);
  await expect(client.command({ type: 'agent.restore', name: 'a' })).rejects.toMatchObject({
    code: 'rejected',
    message: expect.stringContaining('"talker", which this server does not have'),
  });
});

test('task.start, task.cancel and turn.interrupt with tasks', async () => {
  const engine = new Engine();
  /** Hangs until stopped; on "delegate", hands "hang" to a new child first. */
  const worker: AgentAdapter = {
    kind: 'worker',
    capabilities: { interrupt: true },
    open: (input) => {
      let stop: (() => void) | undefined;
      return {
        alive: true,
        runTurn(prompt) {
          const body = prompt.split('\n').slice(1).join('\n');
          if (body === 'quick') return Promise.resolve({ text: 'quick answer', isError: false });
          if (body === 'delegate') {
            const internal = engine as unknown as {
              agents: Map<string, { context?: { secret: string } }>;
              callerFor(secret: string): { delegate(request: { task: string }): unknown } | undefined;
            };
            internal.callerFor(internal.agents.get(input.agent)!.context!.secret)!.delegate({ task: 'hang' });
          }
          return new Promise((res) => (stop = () => res({ text: 'interrupted', isError: true, interrupted: true })));
        },
        interrupt: () => stop?.(),
        close: () => stop?.(),
      };
    },
  };
  const { server } = await serve({ worker: () => worker }, engine);
  const client = await connect(server);
  await client.call('subscribe', {});
  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'worker' } });
  const taskDone = (id: number) => (event: EngineEvent) =>
    event.type === 'task' && event.record.id === id && event.record.status !== 'running' ? event.record : undefined;

  const quick = await client.command({ type: 'task.start', to: 'a', text: 'quick' });
  expect(quick).toEqual({ type: 'task.start', taskId: 1, messageId: expect.any(Number) });
  expect(await client.waitFor(taskDone(1))).toMatchObject({ from: 'user', to: 'a', status: 'completed', result: 'quick answer' });

  const hanging = (await client.command({ type: 'task.start', to: 'a', text: 'hang' })) as { taskId: number };
  await client.waitFor((event) => event.type === 'turn' && event.record.status === 'running' && event.record.id === 2);
  expect(await client.command({ type: 'task.cancel', taskId: hanging.taskId })).toMatchObject({
    type: 'task.cancel',
    task: { id: hanging.taskId, status: 'cancelled' },
  });
  await expect(client.command({ type: 'task.cancel', taskId: 99 })).rejects.toMatchObject({ code: 'rejected', message: 'unknown task 99' });
  await expect(client.command({ type: 'task.start', to: 'nobody', text: 'x' })).rejects.toMatchObject({ code: 'rejected' });
  await expect(client.command({ type: 'task.start', to: 'a', text: '' } as Command)).rejects.toMatchObject({ code: 'bad_request' });
  await expect(
    client.command({ type: 'task.start', to: 'a', text: 'x', attachments: ['0'.repeat(32)] } as unknown as Command),
  ).rejects.toMatchObject({ code: 'bad_request', message: 'a task carries no attachments' });

  // The turn of a delegated "hang" to a-1: interrupted with tasks, both stop.
  await client.command({ type: 'message.send', to: 'a', text: 'delegate' });
  const child = await client.waitFor((event) => (event.type === 'task' && event.record.to === 'a-1' ? event.record : undefined));
  await client.waitFor((event) => event.type === 'turn' && event.record.agent === 'a-1' && event.record.status === 'running');
  expect(await client.command({ type: 'turn.interrupt', agent: 'a', tasks: true })).toEqual({ type: 'turn.interrupt', interrupted: 1 });
  expect(await client.waitFor(taskDone(child.id))).toMatchObject({ status: 'cancelled', child: true });
  await engine.idle();
  expect(engine.snapshot().tasks.map((task) => task.status)).toEqual(['completed', 'cancelled', 'cancelled']);
  expect(engine.snapshot().messages.filter((message) => message.kind === 'task_result')).toEqual([]);
});

test('message.send refuses the kinds only the engine makes', async () => {
  const { server, engine } = await serve();
  const client = await connect(server);
  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'asker' } });
  for (const kind of ['task', 'task_result']) {
    await expect(
      client.command({ type: 'message.send', to: 'a', text: 'x', kind } as unknown as Command),
    ).rejects.toMatchObject({ code: 'rejected', message: expect.stringContaining(`not "${kind}"`) });
  }
  expect(engine.snapshot().messages).toEqual([]);
});

test('attachments: add, send with a message, read back', async () => {
  const echo: AgentAdapter = {
    kind: 'echo',
    capabilities: { attachments: { images: true } },
    open: () => ({
      alive: true,
      async runTurn(prompt, _onEvent, attachments) {
        return { text: `${prompt.split('\n').at(-1)} with ${attachments?.length ?? 0} inline`, isError: false };
      },
      interrupt() {},
      close() {},
    }),
  };
  const workDir = scratch();
  const { server } = await serve({ echo: () => echo }, new Engine({ workDir }));
  const client = await connect(server);
  await client.call('auth', { token: TOKEN });
  await client.call('subscribe', {});
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const added = await client.command({ type: 'attachment.add', name: '../cat.png', mimeType: 'image/png', data: png.toString('base64') });
  expect(added).toEqual({
    type: 'attachment.add',
    attachment: { id: expect.stringMatching(/^[0-9a-f]{32}$/), kind: 'image', name: '../cat.png', mimeType: 'image/png', size: png.length },
  });
  const { attachment } = added as Extract<CommandResult, { type: 'attachment.add' }>;
  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'echo' } });
  const sent = await client.command({ type: 'message.send', to: 'a', text: 'look', attachments: [attachment.id] });
  expect(sent).toMatchObject({ type: 'message.send', delivery: 'started' });
  const answered = await client.waitFor((event) => event.type === 'turn' && event.record.status === 'completed' && event.record);
  expect(answered.text).toBe('look with 1 inline');
  const message = client.events().flatMap((event) => (event.type === 'message' && event.record.text === 'look' ? [event.record] : [])).at(-1);
  expect(message!.attachments).toEqual([{ ...attachment, delivery: 'inline' }]);

  // What comes back is what was sent.
  const read = await client.command({ type: 'attachment.read', id: attachment.id }, 'same');
  expect(read).toEqual({ type: 'attachment.read', attachment, data: png.toString('base64') });
  // A read is never remembered: with the file gone, the same commandId reads again, and fails.
  const folder = join(workDir, 'attachments', readdirSync(join(workDir, 'attachments'))[0]!);
  rmSync(join(folder, `${attachment.id}.png`));
  await expect(client.command({ type: 'attachment.read', id: attachment.id }, 'same')).rejects.toMatchObject({
    code: 'rejected',
    message: /is gone/,
  });

  await expect(client.command({ type: 'attachment.read', id: '../../x' })).rejects.toMatchObject({ code: 'rejected', message: /invalid attachment id/ });
  await expect(client.command({ type: 'attachment.read', id: '' })).rejects.toMatchObject({ code: 'bad_request' });
  await expect(client.command({ type: 'message.send', to: 'a', text: 'x', attachments: ['0'.repeat(32)] })).rejects.toMatchObject({
    code: 'rejected',
    message: /unknown attachment/,
  });
  await expect(client.command({ type: 'attachment.add', name: 'x', mimeType: 'image/png', data: 'not base64!' })).rejects.toMatchObject({
    code: 'bad_request',
  });
  await expect(client.command({ type: 'attachment.add', name: 'x', mimeType: 'image/png', data: 'aGVsbG8=' })).rejects.toMatchObject({
    code: 'rejected',
    message: /not of the type/,
  });
});

test('attachments: a size past the limit is refused before it is decoded; a frame past the limit closes the connection', async () => {
  const engine = new Engine({ workDir: scratch(), attachments: { maxImageBytes: 100, maxFileBytes: 20 * 1024 * 1024 } });
  const decoded: unknown[] = [];
  const add = engine.addAttachment.bind(engine);
  engine.addAttachment = (input) => {
    decoded.push(input.data.length);
    return add(input);
  };
  const server = await startServer(engine, { token: TOKEN, adapters: {}, maxFrameBytes: 64 * 1024 });
  closers.push(() => engine.stop(), () => server.close());
  const client = await connect(server);
  await client.call('auth', { token: TOKEN });
  // The limit of the type it says it is, image or file, before anything is decoded.
  await expect(
    client.command({ type: 'attachment.add', name: 'x', mimeType: 'image/png', data: Buffer.alloc(150).toString('base64') }),
  ).rejects.toMatchObject({ code: 'rejected', message: /type image\/png may have at most 100 bytes; this one has 150/ });
  await expect(
    client.command({ type: 'attachment.add', name: 'x', mimeType: 'IMAGE/PNG; x=y', data: Buffer.alloc(101).toString('base64') }),
  ).rejects.toMatchObject({ code: 'rejected', message: /at most 100 bytes; this one has 101/ });
  await expect(
    client.command({ type: 'attachment.add', name: 'x', mimeType: 'not a type', data: 'AAAA' }),
  ).rejects.toMatchObject({ code: 'rejected', message: /is not a MIME type/ });
  expect(decoded).toEqual([]);
  expect(await client.command({ type: 'attachment.add', name: 'x', mimeType: 'text/plain', data: Buffer.alloc(200).toString('base64') })).toMatchObject({
    attachment: { size: 200 },
  });
  expect(decoded).toEqual([200]);
  // A frame larger than the server takes is never read: the connection closes.
  client.command({ type: 'attachment.add', name: 'x', mimeType: 'text/plain', data: 'A'.repeat(70 * 1024) }).catch(() => {});
  expect(await client.closed).toBe(1009);
});

test('attachments: the default frame limit fits the largest attachment in base64', async () => {
  const engine = new Engine({ workDir: scratch(), attachments: { maxImageBytes: 1024, maxFileBytes: 24 * 1024 * 1024 } });
  const server = await startServer(engine, { token: TOKEN, adapters: {} });
  closers.push(() => engine.stop(), () => server.close());
  const client = await connect(server);
  await client.call('auth', { token: TOKEN });
  // 24 MiB is 32 MiB in base64: past the old 16 MiB limit of a frame.
  const data = Buffer.alloc(24 * 1024 * 1024, 7).toString('base64');
  expect(await client.command({ type: 'attachment.add', name: 'big.bin', mimeType: 'application/octet-stream', data })).toMatchObject({
    attachment: { size: 24 * 1024 * 1024 },
  });
});

test('attachments: long fields are refused before anything reads them, and no refusal repeats a long value of the client, nor keeps it', async () => {
  const engine = new Engine({ workDir: scratch(), attachments: { maxImageBytes: 100, maxFileBytes: 100 } });
  const server = await startServer(engine, { token: TOKEN, adapters: { silent: () => silent } });
  closers.push(() => engine.stop(), () => server.close());
  const client = await connect(server);
  await client.call('auth', { token: TOKEN });
  const long = 'x'.repeat(64 * 1024);
  const refusal = (command: Command, commandId?: string) =>
    client.command(command, commandId).then(
      () => {
        throw new Error('it was not refused');
      },
      (error: { code: string; message: string }) => error,
    );

  expect(await refusal({ type: 'attachment.add', name: 'a', mimeType: long, data: 'AAAA' })).toEqual({
    code: 'bad_request',
    message: 'mimeType must be a string of at most 127 characters',
  });
  expect(await refusal({ type: 'attachment.add', name: 'n'.repeat(256), mimeType: 'text/plain', data: 'AAAA' })).toMatchObject({
    code: 'bad_request',
    message: /name must be a string of at most 255 characters/,
  });
  // 127 characters pass the length; the type that is echoed in the size refusal is cut short.
  const typed = `image/${'p'.repeat(121)}`;
  const tooLarge = await refusal({ type: 'attachment.add', name: 'a', mimeType: typed, data: Buffer.alloc(200, 1).toString('base64') });
  expect(tooLarge.message.length).toBeLessThan(200);
  expect(tooLarge.message).toMatch(/at most/);

  // Whatever the engine or the server refuses repeats at most a short cut of what the client sent,
  // and the memory of commands keeps no more than that.
  const cases: Command[] = [
    { type: 'message.send', to: long, text: 'x' },
    { type: 'agent.add', agent: { name: 'a', adapter: long } },
    { type: 'agent.add', agent: { name: long + ' !', adapter: 'silent' } },
    { type: 'agent.remove', name: long },
    { type: 'session.switch', agent: long, sessionId: long },
    { type: 'message.cancel', messageId: long as unknown as number },
    { type: 'request.answer', requestId: long as unknown as number, answers: null },
    { type: long } as unknown as Command,
  ];
  for (const [i, command] of cases.entries()) {
    const first = await refusal(command, `long-${i}`);
    expect(first.message.length).toBeLessThan(300);
    expect(await refusal(command, `long-${i}`)).toEqual(first);
  }
  const unknownMethod = await new Promise<{ message: string }>((res) => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
    closers.push(() => socket.close());
    socket.onopen = () => {
      socket.send(JSON.stringify({ id: 1, method: 'auth', params: { token: TOKEN } }));
      socket.send(JSON.stringify({ id: 2, method: long, params: {} }));
    };
    socket.onmessage = (message) => {
      const frame = JSON.parse(String(message.data)) as { id: number; error?: { message: string } };
      if (frame.id === 2) res(frame.error!);
    };
  });
  expect(unknownMethod.message.length).toBeLessThan(300);
});

test('message.send refuses a null mode or kind; only an absent one takes the default', async () => {
  const { server, engine } = await serve();
  const client = await connect(server);
  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'asker' } });
  for (const field of [{ mode: null }, { kind: null }]) {
    await expect(
      client.command({ type: 'message.send', to: 'a', text: 'x', ...field } as unknown as Command),
    ).rejects.toMatchObject({ code: 'rejected', message: expect.stringMatching(/not "?null"?/) });
  }
  expect(engine.snapshot().messages).toEqual([]);
});

test('clients pass context between agents and move an agent to another adapter', async () => {
  const { engine, server } = await serve({ talker, asker: () => asker, silent: () => silent });
  const client = await connect(server);
  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'talker', options: { x: 1 }, model: 'm' } });
  await client.command({ type: 'agent.add', agent: { name: 'b', adapter: 'silent' } });
  await engine.ask(USER, 'a', 'hello');

  await client.command({ type: 'context.send', from: 'a', to: 'b' });
  expect(engine.agentRecord('b')?.contextFrom).toMatchObject({ agent: 'a' });
  await client.command({ type: 'context.clear', agent: 'b' });
  expect(engine.agentRecord('b')).not.toHaveProperty('contextFrom');
  await expect(client.command({ type: 'context.send', from: 'b', to: 'a' })).rejects.toMatchObject({
    code: 'rejected',
    message: expect.stringContaining('no conversation'),
  });
  await expect(client.command({ type: 'context.clear', agent: 'nobody' })).rejects.toMatchObject({ code: 'rejected' });
  for (const bad of [
    { type: 'context.send', from: 'a' },
    { type: 'context.send', from: null, to: 'b' },
    { type: 'context.send', from: 'a', to: 'b', maxChars: 5 },
    { type: 'context.clear' },
    { type: 'context.clear', agent: 'b', from: 'a' },
    { type: 'agent.update', name: 'a', adapter: null },
    { type: 'agent.update', name: 'a', adapter: 7 },
  ]) {
    await expect(client.command(bad as unknown as Command)).rejects.toMatchObject({ code: 'bad_request' });
  }
  await expect(client.command({ type: 'agent.update', name: 'a', adapter: 'nope' })).rejects.toMatchObject({
    code: 'rejected',
    message: expect.stringContaining('unknown adapter'),
  });
  // A field the server does not know is left alone, as before; the ones it knows apply.
  await client.command({ type: 'agent.update', name: 'b', colour: 'red', role: 'listener' } as unknown as Command);
  expect(engine.agentRecord('b')?.role).toBe('listener');

  await client.command({ type: 'agent.update', name: 'a', adapter: 'asker', options: { y: 2 } });
  const moved = engine.agentRecord('a')!;
  expect(moved).toMatchObject({ adapter: 'asker', options: { y: 2 }, contextFrom: { agent: 'a' } });
  expect(moved.model).toBeUndefined();
  expect(moved.capabilities).toEqual(asker.capabilities);
  expect(engine.snapshot().conversations).toMatchObject([{ agent: 'a', adapter: 'talker', sessionId: 't-1' }]);
});

test('clients register projects, add agents at their roots and move agents between folders', async () => {
  const dir = scratch();
  const engine = new Engine({ approvals: true });
  const server = await startServer(engine, { token: TOKEN, adapters: { silent: () => silent }, baseDir: dir });
  closers.push(() => engine.stop(), () => server.close());
  const client = await connect(server);
  await client.call('subscribe', {});
  const { mkdirSync, realpathSync } = await import('node:fs');
  mkdirSync(join(dir, 'raiz um'));
  mkdirSync(join(dir, 'outra'));
  const root = realpathSync.native(join(dir, 'raiz um'));

  const added = await client.command({ type: 'project.add', root: 'raiz um', setup: { command: 'node', args: ['s.mjs'] } });
  if (added.type !== 'project.add') throw new Error('unexpected');
  const project = added.project;
  expect(project).toMatchObject({ root, title: 'raiz um', setup: { command: 'node', args: ['s.mjs'] } });
  const updated = await client.command({ type: 'project.update', id: project.id, title: 'Um', setup: null });
  expect(updated).toEqual({ type: 'project.update', project: { id: project.id, title: 'Um', root } });
  for (const bad of [
    { type: 'project.add' },
    { type: 'project.add', root: 'x', extra: 1 },
    { type: 'project.add', root: 'x', setup: { command: 'node', args: [1] } },
    { type: 'project.add', root: 'x', setup: 'node s.mjs' },
    { type: 'project.update', id: project.id, root: 'x' },
    { type: 'project.remove' },
    { type: 'agent.moveWorkspace', name: 'a', expected: { cwd: 'x' } },
    { type: 'agent.moveWorkspace', name: 'a', expected: { cwd: 'x' }, target: { cwd: 'y', projectId: 'p' } },
    { type: 'agent.moveWorkspace', name: 'a', expected: { cwd: '.' }, target: { projectId: 7 } },
    { type: 'agent.add', agent: { name: 'b', adapter: 'silent', workspace: { projectId: project.id, colour: 1 } } },
  ]) {
    await expect(client.command(bad as unknown as Command)).rejects.toMatchObject({ code: 'bad_request' });
  }
  await expect(client.command({ type: 'project.add', root: 'raiz um' })).rejects.toMatchObject({
    code: 'rejected',
    message: expect.stringContaining('already the root'),
  });
  await expect(client.command({ type: 'project.add', root: 'nada' })).rejects.toMatchObject({ code: 'rejected' });

  // At the root of the project: no default folder; given with a cwd of another folder, refused.
  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'silent', workspace: { projectId: project.id } } });
  expect(engine.agentRecord('a')).toMatchObject({ cwd: root, workspace: { projectId: project.id } });
  await client.command({ type: 'agent.remove', name: 'a' });
  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'silent' } });
  expect(engine.agentRecord('a')).toMatchObject({ cwd: root, workspace: { projectId: project.id } });
  await client.command({ type: 'agent.remove', name: 'a' });
  await expect(client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'silent', cwd: 'outra' } })).rejects.toMatchObject({
    code: 'rejected',
    message: expect.stringContaining('agent.moveWorkspace'),
  });
  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'silent', cwd: 'raiz um' } });
  // A folder of its own still defaults to the base directory.
  await client.command({ type: 'agent.add', agent: { name: 'b', adapter: 'silent' } });
  expect(engine.agentRecord('b')!.cwd).toBe(dir);

  await expect(client.command({ type: 'project.remove', id: project.id })).rejects.toMatchObject({
    code: 'rejected',
    message: expect.stringContaining('(a)'),
  });
  await expect(
    client.command({ type: 'agent.moveWorkspace', name: 'a', expected: { cwd: 'outra' }, target: { cwd: 'outra' } }),
  ).rejects.toMatchObject({ code: 'rejected', message: expect.stringContaining('not where expected') });
  // The same command id twice, at once: one move.
  const move: Command = { type: 'agent.moveWorkspace', name: 'a', expected: { projectId: project.id }, target: { cwd: 'outra' } };
  const [first, second] = await Promise.all([client.command(move, 'move-1'), client.command(move, 'move-1')]);
  expect(first).toEqual(second);
  expect(first).toMatchObject({ type: 'agent.moveWorkspace', agent: { name: 'a', cwd: realpathSync.native(join(dir, 'outra')) } });
  const removed = await client.command({ type: 'project.remove', id: project.id });
  expect(removed).toMatchObject({ project: { removed: true } });
  // Every change came as an event with its record, and the snapshot has the list.
  await client.waitFor((event) => event.type === 'project' && event.record.removed);
  expect(client.events().filter((event) => event.type === 'project')).toHaveLength(3);
  expect(engine.snapshot().projects).toEqual([{ id: project.id, title: 'Um', root, removed: true }]);
});

test('clients make and remove worktrees; a repeated request gets the same record', { timeout: 60_000 }, async () => {
  const dir = scratch();
  const { execFileSync } = await import('node:child_process');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { randomUUID } = await import('node:crypto');
  const root = join(dir, 'repo');
  mkdirSync(root);
  const gitIn = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: root,
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    });
  gitIn('init', '-q');
  writeFileSync(join(root, 'a.txt'), 'a');
  gitIn('add', '-A');
  gitIn('commit', '-q', '-m', 'one');
  const engine = new Engine({ approvals: true, dbPath: join(dir, 'state.db'), workDir: join(dir, '.relay') });
  const server = await startServer(engine, { token: TOKEN, adapters: { silent: () => silent }, baseDir: dir });
  closers.push(() => engine.stop(), () => server.close());
  const client = await connect(server);
  await client.call('subscribe', {});
  const added = await client.command({ type: 'project.add', root: 'repo' });
  if (added.type !== 'project.add') throw new Error('unexpected');
  const projectId = added.project.id;
  for (const bad of [
    { type: 'worktree.create', projectId },
    { type: 'worktree.create', id: randomUUID(), projectId, runSetup: 'yes' },
    { type: 'worktree.create', id: randomUUID(), projectId, baseRef: '' },
    { type: 'worktree.create', id: randomUUID(), projectId, path: 'x' },
    { type: 'worktree.remove' },
  ]) {
    await expect(client.command(bad as unknown as Command)).rejects.toMatchObject({ code: 'bad_request' });
  }
  await expect(client.command({ type: 'worktree.create', id: randomUUID(), projectId, baseRef: 'nope' })).rejects.toMatchObject({
    code: 'rejected',
    message: expect.stringContaining('does not name a commit'),
  });
  const id = randomUUID();
  const create: Command = { type: 'worktree.create', id, projectId };
  // The same command id at once, and the same request under another command id: one worktree.
  const [first, second, third] = await Promise.all([client.command(create, 'w-1'), client.command(create, 'w-1'), client.command(create, 'w-2')]);
  expect(first).toEqual(second);
  expect(third).toEqual(first);
  expect(first).toMatchObject({ type: 'worktree.create', worktree: { id, status: 'ready', branch: `relay/${id.slice(0, 8)}` } });
  await expect(client.command({ type: 'worktree.create', id, projectId, branch: 'x' })).rejects.toMatchObject({ code: 'rejected' });
  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'silent', workspace: { projectId } } });
  await client.command({ type: 'agent.moveWorkspace', name: 'a', expected: { projectId }, target: { projectId, worktreeId: id } });
  await expect(client.command({ type: 'worktree.remove', id })).rejects.toMatchObject({ code: 'rejected', message: expect.stringContaining('a works in') });
  await client.command({ type: 'agent.moveWorkspace', name: 'a', expected: { projectId, worktreeId: id }, target: { projectId } });
  const removed = await client.command({ type: 'worktree.remove', id });
  expect(removed).toMatchObject({ type: 'worktree.remove', worktree: { id, status: 'removed' } });
  await client.waitFor((event) => event.type === 'worktree' && event.record.status === 'removed');
  expect(client.events().filter((event) => event.type === 'worktree').map((event) => (event.record as { status: string }).status)).toEqual([
    'creating',
    'creating',
    'ready',
    'removing',
    'removed',
  ]);
  expect(engine.snapshot().worktrees).toEqual([expect.objectContaining({ id, status: 'removed' })]);
});

test('clients read the diff of a turn and restore and recover the files of a worktree', { timeout: 90_000 }, async () => {
  const dir = scratch();
  const { execFileSync } = await import('node:child_process');
  const { mkdirSync, writeFileSync, readFileSync } = await import('node:fs');
  const { randomUUID } = await import('node:crypto');
  const root = join(dir, 'repo');
  mkdirSync(root);
  const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync('git', args, {
      cwd,
      env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
    });
  gitIn(root, 'init', '-q');
  gitIn(root, 'config', 'core.autocrlf', 'false');
  writeFileSync(join(root, 'a.txt'), 'a\n');
  gitIn(root, 'add', '-A');
  gitIn(root, 'commit', '-q', '-m', 'one');
  const writer: AgentAdapter = {
    kind: 'writer',
    open: (input) => ({
      alive: true,
      async runTurn(prompt) {
        writeFileSync(join(input.cwd, 'a.txt'), `${prompt.split('\n').at(-1)}\n`);
        return { text: 'wrote', isError: false };
      },
      interrupt() {},
      close() {},
    }),
  };
  const engine = new Engine({ approvals: true, dbPath: join(dir, 'state.db'), workDir: join(dir, '.relay') });
  const server = await startServer(engine, { token: TOKEN, adapters: { writer: () => writer }, baseDir: dir });
  closers.push(() => engine.stop(), () => server.close());
  const client = await connect(server);
  await client.call('subscribe', {});
  const added = await client.command({ type: 'project.add', root: 'repo' });
  if (added.type !== 'project.add') throw new Error('unexpected');
  const projectId = added.project.id;
  const worktreeId = randomUUID();
  await client.command({ type: 'worktree.create', id: worktreeId, projectId });
  await client.command({ type: 'agent.add', agent: { name: 'a', adapter: 'writer', workspace: { projectId } } });
  await client.command({ type: 'agent.moveWorkspace', name: 'a', expected: { projectId }, target: { projectId, worktreeId } });
  await engine.ask(USER, 'a', 'changed');
  const checkpoint = await client.waitFor((event) => event.type === 'checkpoint' && event.record.after.status === 'ready' && event.record);
  const turnId = checkpoint.id;

  // Read twice under one command id: read twice, never remembered.
  const diff = await client.command({ type: 'checkpoint.diff', turnId }, 'diff-1');
  expect(diff).toMatchObject({ type: 'checkpoint.diff', diff: { truncated: false, patch: expect.stringContaining('+changed') } });
  expect(await client.command({ type: 'checkpoint.diff', turnId }, 'diff-1')).toEqual(diff);
  await expect(client.command({ type: 'checkpoint.diff', turnId: 999 })).rejects.toMatchObject({ code: 'rejected', message: expect.stringContaining('no checkpoint') });
  for (const bad of [
    { type: 'checkpoint.diff', turnId: '1' },
    { type: 'checkpoint.restore', turnId, point: 'before', id: randomUUID() },
    { type: 'checkpoint.restore', turnId, point: 'middle', id: randomUUID(), expectedRestoreId: null },
    { type: 'checkpoint.restore', turnId, point: 'before', id: randomUUID(), expectedRestoreId: 7 },
    { type: 'checkpoint.recover', worktreeId, restoreId: 'x', action: 'redo' },
    { type: 'checkpoint.recover', worktreeId, action: 'acceptCurrent' },
  ]) {
    await expect(client.command(bad as unknown as Command)).rejects.toMatchObject({ code: 'bad_request' });
  }
  const id = randomUUID();
  const restore: Command = { type: 'checkpoint.restore', turnId, point: 'before', id, expectedRestoreId: null };
  const [first, again] = await Promise.all([client.command(restore, 'r-1'), client.command(restore, 'r-1')]);
  expect(first).toEqual(again);
  expect(first).toMatchObject({ type: 'checkpoint.restore', worktree: { id: worktreeId, restore: { id, status: 'completed' } } });
  const path = (first as { worktree: { path: string } }).worktree.path;
  expect(readFileSync(join(path, 'a.txt'), 'utf8')).toBe('a\n');
  // A request made before that restore: refused.
  await expect(client.command({ type: 'checkpoint.restore', turnId, point: 'after', id: randomUUID(), expectedRestoreId: null })).rejects.toMatchObject({
    code: 'rejected',
    message: expect.stringContaining('another restore came first'),
  });
  await expect(client.command({ type: 'checkpoint.recover', worktreeId, restoreId: id, action: 'acceptCurrent' })).rejects.toMatchObject({
    code: 'rejected',
    message: expect.stringContaining('not interrupted'),
  });
  // The snapshot has the lists; a restart keeps them.
  const snapshot = engine.snapshot();
  expect(snapshot.checkpoints).toEqual([expect.objectContaining({ id: turnId, agent: 'a', worktreeId })]);
  expect(snapshot.worktrees![0]!.restore).toMatchObject({ id, status: 'completed' });
});
