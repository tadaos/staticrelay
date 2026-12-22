import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect as connectTcp, createServer as createNetServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import WebSocket from 'ws';
import { checkAnswers, Engine } from '../src/engine.ts';
import {
  PROTOCOL_VERSION,
  type Command,
  type CommandResult,
  type Methods,
  type ServerFrame,
  type StreamItem,
} from '../src/protocol.ts';
import {
  COMMAND_PERMISSIONS,
  METHOD_PERMISSIONS,
  startServer,
  type EngineServer,
  type RemoteLimits,
  type ServerOptions,
} from '../src/server.ts';
import type { AgentAdapter, ClientPermission, EngineEvent } from '../src/types.ts';
import { bridged, until } from './bridged.ts';

const TOKEN = 'owner-token';

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** Asks for an approval in every turn and answers with what was decided. */
const asker: AgentAdapter = {
  kind: 'asker',
  capabilities: { approvals: true },
  open: (input) => ({
    alive: true,
    async runTurn(prompt, onEvent) {
      onEvent({ type: 'session', sessionId: `s-${input.agent}` });
      const decision = await input.requestApproval!('Bash', { command: prompt });
      return { text: decision.type, isError: false };
    },
    interrupt() {},
    close() {},
  }),
};

type Client = Awaited<ReturnType<typeof open>>;

/** A client on any listener (the `ws` one, which can send an Origin). Its requests reject with the error frame. */
async function open(port: number, options: { origin?: string } = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`, options.origin ? { origin: options.origin } : {});
  closers.push(() => socket.terminate());
  await new Promise((res, rej) => {
    socket.once('open', res);
    socket.once('error', rej);
  });
  const waiting = new Map<number, { res: (value: unknown) => void; rej: (error: unknown) => void }>();
  const stream: StreamItem[] = [];
  const frames: string[] = [];
  let nextId = 1;
  socket.on('message', (data) => {
    frames.push(String(data));
    const frame = JSON.parse(String(data)) as ServerFrame;
    if ('stream' in frame) {
      if (frame.stream === 'events') stream.push(frame.item);
    } else if ('error' in frame) waiting.get(frame.id as number)?.rej(frame.error);
    else waiting.get(frame.id as number)?.res(frame.result);
  });
  const closed = new Promise<number>((res) => socket.once('close', (code) => res(code)));
  const call = <M extends keyof Methods>(method: M, params: Methods[M]['params']) =>
    new Promise<Methods[M]['result']>((res, rej) => {
      const id = nextId++;
      waiting.set(id, { res: res as (value: unknown) => void, rej });
      socket.send(JSON.stringify({ id, method, params }));
    });
  let commands = 0;
  return {
    socket,
    stream,
    frames,
    closed,
    call,
    /** What a call came to: its result, its error, or `closed` when the connection closed first. */
    outcome: (promise: Promise<unknown>) =>
      Promise.race([promise.then((result) => ({ result }), (error: unknown) => ({ error })), closed.then(() => 'closed' as const)]),
    command: (command: Command, commandId = `c-${commands++}`) =>
      call('command', { commandId, command }) as Promise<CommandResult>,
    events: () => stream.flatMap((item) => (item.kind === 'event' ? [item.event] : [])),
  };
}

interface Setup {
  engine?: Engine;
  limits?: Partial<RemoteLimits>;
  ttl?: number;
  remote?: Partial<NonNullable<ServerOptions['remote']>>;
  random?: ServerOptions['random'];
  /** Real time instead of the test's clock. */
  realTime?: boolean;
}

async function setup(given: Setup = {}) {
  const clock = { now: 1_700_000_000_000 };
  const engine = given.engine ?? new Engine({ approvals: true, workDir: scratch() });
  const server = await startServer(engine, {
    token: TOKEN,
    adapters: { asker: () => asker },
    remote: { transport: 'proxy', ...given.remote },
    ...(given.realTime ? {} : { now: () => clock.now }),
    random: given.random,
    remoteLimits: given.limits,
    clientTtlMs: given.ttl,
  });
  closers.push(() => engine.stop(), () => server.close());
  const owner = await open(server.port);
  await owner.call('auth', { token: TOKEN });
  return { engine, server, clock, owner };
}

/** The owner invites, a new device redeems the code. */
async function pair(ctx: { server: EngineServer; owner: Client }, params: Methods['client.invite']['params'] = {}) {
  const { code } = await ctx.owner.call('client.invite', params);
  const device = await open(ctx.server.remotePort!);
  const welcome = await device.call('auth', { pairingCode: code, protocol: PROTOCOL_VERSION });
  return { device, welcome, token: welcome.issuedToken!, code };
}

async function reconnect(server: EngineServer, token: string) {
  const device = await open(server.remotePort!);
  const welcome = await device.call('auth', { token });
  return { device, welcome };
}

test('without remote the server is the local one only: no second port, no invites', async () => {
  const engine = new Engine({ workDir: scratch() });
  const server = await startServer(engine, { token: TOKEN, adapters: {} });
  closers.push(() => engine.stop(), () => server.close());
  expect(server.remotePort).toBeUndefined();
  const owner = await open(server.port);
  expect(await owner.call('auth', { token: TOKEN })).not.toHaveProperty('client');
  await expect(owner.call('client.invite', {})).rejects.toMatchObject({ code: 'rejected' });
  expect(await owner.call('client.list', {})).toEqual({ clients: [] });
});

test('the remote listener is a second port on 127.0.0.1 of the same engine; it serves no HTTP, the MCP bridge included', async () => {
  const { server } = await setup();
  expect(server.remotePort).toBeGreaterThan(0);
  expect(server.remotePort).not.toBe(server.port);
  expect((await fetch(`http://127.0.0.1:${server.remotePort}/mcp/anything`)).status).toBe(426);
});

test('only the proxy transport and full origins are taken; a listener that fails to start leaves nothing up', async () => {
  const engine = new Engine({ workDir: scratch() });
  closers.push(() => engine.stop());
  await expect(startServer(engine, { token: TOKEN, adapters: {}, remote: { transport: 'tls' } as never })).rejects.toThrow(/proxy/);
  for (const origin of ['*', 'null', 'https://*.example.com', 'https://example.com/path']) {
    await expect(startServer(engine, { token: TOKEN, adapters: {}, remote: { transport: 'proxy', origins: [origin] } })).rejects.toThrow(
      /origins/,
    );
  }
  // The remote port is taken: the local listener, already up, goes down again.
  const busy = createNetServer();
  await new Promise<void>((res) => busy.listen(0, '127.0.0.1', res));
  closers.push(() => new Promise<void>((res) => busy.close(() => res())));
  const free = createNetServer();
  await new Promise<void>((res) => free.listen(0, '127.0.0.1', res));
  const localPort = (free.address() as { port: number }).port;
  await new Promise<void>((res) => free.close(() => res()));
  await expect(
    startServer(engine, {
      token: TOKEN,
      adapters: {},
      port: localPort,
      remote: { transport: 'proxy', port: (busy.address() as { port: number }).port },
    }),
  ).rejects.toThrow();
  await expect(open(localPort)).rejects.toThrow();
});

test('a browser page is let in only from an origin given; clients without Origin always', async () => {
  const { server } = await setup({ remote: { origins: ['https://app.example.com'] } });
  await expect(open(server.remotePort!, { origin: 'https://evil.example.com' })).rejects.toThrow(/403/);
  await open(server.remotePort!, { origin: 'https://app.example.com' });
  await open(server.remotePort!);
});

test('pairing: the code gives a credential once, with read by default; the device reconnects with it', async () => {
  const ctx = await setup();
  const before = Date.now();
  const { code, expiresAt } = await ctx.owner.call('client.invite', { label: 'phone' });
  expect(code).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$/);
  expect(expiresAt).toBe(ctx.clock.now + 5 * 60_000);
  expect(before).toBeGreaterThan(0);

  const device = await open(ctx.server.remotePort!);
  // Typed by a person: lower case, with a hyphen.
  const welcome = await device.call('auth', { pairingCode: `${code.slice(0, 4).toLowerCase()}-${code.slice(4)}`, label: 'my device' });
  expect(welcome).toMatchObject({ ok: true, protocol: PROTOCOL_VERSION, adapters: { asker: { approvals: true } } });
  // The owner's label wins over the device's.
  expect(welcome.client).toEqual({
    id: expect.any(String),
    label: 'phone',
    permissions: ['read'],
    createdAt: ctx.clock.now,
    expiresAt: ctx.clock.now + 30 * 24 * 60 * 60_000,
  });
  expect(welcome.issuedToken).toMatch(/^sr1\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}$/);
  expect(welcome.issuedToken!.split('.')[1]).toBe(welcome.client!.id);
  // Already authenticated: it reads at once.
  expect(await device.call('subscribe', {})).toMatchObject({ mode: 'snapshot' });

  // Spent.
  const again = await open(ctx.server.remotePort!);
  await expect(again.call('auth', { pairingCode: code })).rejects.toEqual({ code: 'unauthorized', message: 'authentication failed' });
  expect(await again.closed).toBe(4401);

  const back = await reconnect(ctx.server, welcome.issuedToken!);
  expect(back.welcome.client).toEqual(welcome.client);
  expect(back.welcome).not.toHaveProperty('issuedToken');
  expect(await ctx.owner.call('client.list', {})).toEqual({ clients: [welcome.client] });
});

test('codes come from the randomness given, and a wrong, expired, cancelled or replaced code all fail alike', async () => {
  let fill = 0;
  const ctx = await setup({ random: (size) => Buffer.alloc(size, fill++) });
  const first = await ctx.owner.call('client.invite', {});
  expect(first.code).toBe('22222222');
  const refused = async (pairingCode: string) => {
    const device = await open(ctx.server.remotePort!);
    await expect(device.call('auth', { pairingCode })).rejects.toEqual({ code: 'unauthorized', message: 'authentication failed' });
    expect(await device.closed).toBe(4401);
  };
  // Replaced: a new invite makes the earlier code worthless.
  const second = await ctx.owner.call('client.invite', {});
  expect(second.code).toBe('33333333');
  await refused(first.code);
  // Cancelled.
  expect(await ctx.owner.call('client.inviteCancel', {})).toEqual({ cancelled: true });
  expect(await ctx.owner.call('client.inviteCancel', {})).toEqual({ cancelled: false });
  await refused(second.code);
  // Expired.
  const third = await ctx.owner.call('client.invite', {});
  ctx.clock.now += 5 * 60_000;
  await refused(third.code);
  // Not even of the form.
  await ctx.owner.call('client.invite', {});
  await refused('0000');
  expect(await ctx.owner.call('client.list', {})).toEqual({ clients: [] });
});

test('five wrong codes block the invite, even from new connections; then only a new invite pairs', async () => {
  const ctx = await setup();
  const { code } = await ctx.owner.call('client.invite', {});
  const wrong = code === 'ZZZZZZZZ' ? 'YYYYYYYY' : 'ZZZZZZZZ';
  for (let i = 0; i < 5; i++) {
    const device = await open(ctx.server.remotePort!);
    await expect(device.call('auth', { pairingCode: wrong })).rejects.toMatchObject({ code: 'unauthorized' });
  }
  const late = await open(ctx.server.remotePort!);
  await expect(late.call('auth', { pairingCode: code })).rejects.toMatchObject({ code: 'unauthorized' });
  ctx.clock.now += 60_000;
  const { welcome } = await pair(ctx);
  expect(welcome.issuedToken).toBeDefined();
});

test('a client of another protocol is refused before the code is spent', async () => {
  const ctx = await setup();
  const { code } = await ctx.owner.call('client.invite', {});
  const old = await open(ctx.server.remotePort!);
  await expect(old.call('auth', { pairingCode: code, protocol: PROTOCOL_VERSION + 1 })).rejects.toMatchObject({ code: 'incompatible' });
  expect(await old.closed).toBe(4426);
  const device = await open(ctx.server.remotePort!);
  expect((await device.call('auth', { pairingCode: code })).issuedToken).toBeDefined();
});

test('two redemptions of one code at once register one device', async () => {
  const ctx = await setup();
  const { code } = await ctx.owner.call('client.invite', {});
  const one = await open(ctx.server.remotePort!);
  const two = await open(ctx.server.remotePort!);
  const outcomes = await Promise.all([
    one.outcome(one.call('auth', { pairingCode: code })),
    two.outcome(two.call('auth', { pairingCode: code })),
  ]);
  expect(outcomes.filter((outcome) => typeof outcome === 'object' && 'result' in outcome)).toHaveLength(1);
  expect((await ctx.owner.call('client.list', {})).clients).toHaveLength(1);
});

test('each listener refuses the other credential, and a credential that is not one', async () => {
  const ctx = await setup();
  const { token } = await pair(ctx);
  const onRemote = await open(ctx.server.remotePort!);
  await expect(onRemote.call('auth', { token: TOKEN })).rejects.toMatchObject({ code: 'unauthorized' });
  expect(await onRemote.closed).toBe(4401);
  const onLocal = await open(ctx.server.port);
  await expect(onLocal.call('auth', { token })).rejects.toMatchObject({ code: 'unauthorized' });
  const both = await open(ctx.server.remotePort!);
  await expect(both.call('auth', { token, pairingCode: 'ABCDEFGH' } as never)).rejects.toMatchObject({ code: 'unauthorized' });
  // The right id with another secret.
  const forged = await open(ctx.server.remotePort!);
  await expect(forged.call('auth', { token: `${token.slice(0, -4)}AAAA` })).rejects.toMatchObject({ code: 'unauthorized' });
  const stranger = await open(ctx.server.remotePort!);
  await expect(stranger.call('subscribe', {})).rejects.toMatchObject({ code: 'unauthorized' });
});

test('the code, the credential and its digest never reach a snapshot, an event, a list or the state file', async () => {
  const dir = scratch();
  const engine = new Engine({ approvals: true, workDir: dir, dbPath: join(dir, 'state.db') });
  const ctx = await setup({ engine });
  await ctx.owner.call('subscribe', {});
  const { token, code, welcome } = await pair(ctx);
  const digest = engine.pairedClientRecord(welcome.client!.id)!.tokenDigest;
  const secret = token.split('.')[2]!;
  await ctx.owner.command({ type: 'agent.add', agent: { name: 'a', adapter: 'asker' } });
  const seen = [
    JSON.stringify(engine.snapshot()),
    JSON.stringify(engine.eventsAfter(0)),
    // What the owner's connection was pushed: the code is only in the answer to its own invite.
    JSON.stringify(ctx.owner.stream),
    JSON.stringify(await ctx.owner.call('client.list', {})),
  ].join('\n');
  for (const hidden of [token, secret, code, digest]) expect(seen).not.toContain(hidden);
  await ctx.server.close();
  await engine.stop();
  const stored = ['state.db', 'state.db-wal']
    .map((name) => {
      try {
        return readFileSync(join(dir, name)).toString('latin1');
      } catch {
        return '';
      }
    })
    .join('');
  expect(stored).toContain(digest);
  for (const hidden of [token, secret, code]) expect(stored).not.toContain(hidden);
});

test('a credential survives a restart; the invite does not', async () => {
  const dir = scratch();
  const dbPath = join(dir, 'state.db');
  const first = await setup({ engine: new Engine({ workDir: dir, dbPath }) });
  const { token, welcome } = await pair(first);
  const { code } = await first.owner.call('client.invite', {});
  await first.server.close();
  await first.engine.stop();

  const second = await setup({ engine: new Engine({ workDir: dir, dbPath }) });
  const back = await reconnect(second.server, token);
  expect(back.welcome.client).toEqual(welcome.client);
  const late = await open(second.server.remotePort!);
  await expect(late.call('auth', { pairingCode: code })).rejects.toMatchObject({ code: 'unauthorized' });
});

test('a pairing whose write fails gives no credential; the engine stops and takes the server down', async () => {
  const dir = scratch();
  const dbPath = join(dir, 'state.db');
  const engine = new Engine({ workDir: dir, dbPath });
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TRIGGER fail_writes BEFORE INSERT ON records WHEN NEW.type = 'paired_client' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  db.close();
  const ctx = await setup({ engine });
  const { code } = await ctx.owner.call('client.invite', {});
  const device = await open(ctx.server.remotePort!);
  await expect(device.call('auth', { pairingCode: code })).rejects.toEqual({ code: 'unauthorized', message: 'authentication failed' });
  expect(device.frames.join('')).not.toContain('sr1.');
  expect(await ctx.owner.closed).toBeGreaterThan(0);
  expect(engine.failure).toBeDefined();
  expect(engine.pairedClients()).toEqual([]);
});

/** A command of each type, as a device would send it; the type makes a new command fail to compile here. */
const SAMPLES: { [K in Command['type']]: Extract<Command, { type: K }> } = {
  'message.send': { type: 'message.send', to: 'a', text: 'hello' },
  'attachment.add': { type: 'attachment.add', name: 'n.txt', mimeType: 'text/plain', data: 'aGk=' },
  'attachment.read': { type: 'attachment.read', id: 'nothing' },
  'message.edit': { type: 'message.edit', messageId: 999, text: 'x' },
  'message.cancel': { type: 'message.cancel', messageId: 999 },
  'message.move': { type: 'message.move', messageId: 999, before: null },
  'message.hold': { type: 'message.hold', messageId: 999 },
  'background.stop': { type: 'background.stop', agent: 'a', id: 'b1' },
  'message.release': { type: 'message.release', messageId: 999 },
  'request.resolve': { type: 'request.resolve', requestId: 999, decision: { type: 'accept' } },
  'request.answer': { type: 'request.answer', requestId: 999, answers: null },
  'request.secret': { type: 'request.secret', requestId: 999, value: 'v' },
  'turn.interrupt': { type: 'turn.interrupt', agent: 'a' },
  'task.start': { type: 'task.start', to: 'a', text: 'x' },
  'task.cancel': { type: 'task.cancel', taskId: 999 },
  'agent.resume': { type: 'agent.resume', name: 'a' },
  'agent.add': { type: 'agent.add', agent: { name: 'b', adapter: 'asker' } },
  'agent.remove': { type: 'agent.remove', name: 'nobody' },
  'agent.setPeers': { type: 'agent.setPeers', name: 'nobody', peers: null },
  'agent.update': { type: 'agent.update', name: 'nobody', model: 'x' },
  'agent.restore': { type: 'agent.restore', name: 'nobody' },
  'agent.fork': { type: 'agent.fork', from: 'nobody', agent: { name: 'c' } },
  'session.reset': { type: 'session.reset', agent: 'nobody' },
  'session.switch': { type: 'session.switch', agent: 'nobody', sessionId: 's' },
  'session.forget': { type: 'session.forget', agent: 'nobody', sessionId: 's' },
  'session.rename': { type: 'session.rename', agent: 'nobody', sessionId: 's', title: 't' },
  'models.refresh': { type: 'models.refresh', adapter: 'asker' },
  'schedule.add': { type: 'schedule.add', agent: 'a', text: 'x', when: { every: 60_000 } as never },
  'schedule.update': { type: 'schedule.update', scheduleId: 999, enabled: false },
  'schedule.remove': { type: 'schedule.remove', scheduleId: 999 },
  'schedule.run': { type: 'schedule.run', scheduleId: 999 },
  'turn.continue': { type: 'turn.continue', agent: 'a' },
  'context.send': { type: 'context.send', from: 'a', to: 'nobody' },
  'context.clear': { type: 'context.clear', agent: 'nobody' },
  'project.add': { type: 'project.add', root: 'nowhere' },
  'project.update': { type: 'project.update', id: 'nothing', title: 't' },
  'project.remove': { type: 'project.remove', id: 'nothing' },
  'agent.moveWorkspace': { type: 'agent.moveWorkspace', name: 'nobody', expected: { cwd: '.' }, target: { cwd: '.' } },
  'worktree.create': { type: 'worktree.create', id: '00000000-0000-4000-8000-000000000000', projectId: 'nothing' },
  'worktree.remove': { type: 'worktree.remove', id: 'nothing' },
  'checkpoint.diff': { type: 'checkpoint.diff', turnId: 999 },
  'checkpoint.restore': { type: 'checkpoint.restore', turnId: 999, point: 'before', id: '00000000-0000-4000-8000-000000000000', expectedRestoreId: null },
  'checkpoint.recover': { type: 'checkpoint.recover', worktreeId: 'nothing', restoreId: 'nothing', action: 'acceptCurrent' },
};

test('the table has a line for every command and method, and keeps administration and secrets with the owner', () => {
  expect(Object.keys(COMMAND_PERMISSIONS).sort()).toEqual(Object.keys(SAMPLES).sort());
  const owners = Object.entries(COMMAND_PERMISSIONS).filter(([, needed]) => needed === 'owner').map(([type]) => type);
  for (const type of ['request.secret', 'agent.add', 'agent.update', 'agent.fork', 'agent.restore', 'task.start', 'turn.interrupt', 'schedule.add', 'schedule.update', 'schedule.remove', 'schedule.run']) {
    expect(owners).toContain(type);
  }
  for (const type of ['turn.continue', 'context.send', 'context.clear']) expect(COMMAND_PERMISSIONS[type as Command['type']]).toBe('owner');
  // Folders, Git and setup on this machine: the owner's. Reading what a turn changed is a read.
  for (const type of ['project.add', 'project.update', 'project.remove', 'agent.moveWorkspace', 'worktree.create', 'worktree.remove', 'checkpoint.restore', 'checkpoint.recover']) {
    expect(COMMAND_PERMISSIONS[type as Command['type']]).toBe('owner');
  }
  expect(COMMAND_PERMISSIONS['checkpoint.diff']).toBe('read');
  expect(Object.entries(METHOD_PERMISSIONS).filter(([method]) => method.startsWith('client.')).every(([, needed]) => needed === 'owner')).toBe(
    true,
  );
});

test.each<[ClientPermission[]]>([[['read']], [['read', 'send']], [['read', 'respond']], [['read', 'send', 'respond']]])(
  'a device with %j: every command passes or is forbidden as the table says',
  async (permissions) => {
    const ctx = await setup({ limits: { requestBurst: 1_000, attachmentsPerMinute: 1_000 } });
    await ctx.owner.command({ type: 'agent.add', agent: { name: 'a', adapter: 'asker' } });
    const { device, welcome } = await pair(ctx, { permissions });
    expect(welcome.client!.permissions).toEqual(permissions);
    for (const [type, command] of Object.entries(SAMPLES)) {
      const needed = COMMAND_PERMISSIONS[type as Command['type']];
      const outcome = await device.outcome(device.command(command));
      const allowed = needed !== 'owner' && permissions.includes(needed);
      if (allowed) expect(outcome, type).not.toMatchObject({ error: { code: 'forbidden' } });
      else expect(outcome, type).toMatchObject({ error: { code: 'forbidden' } });
    }
    await expect(device.call('subscribe', {})).resolves.toMatchObject({ mode: 'snapshot' });
    for (const method of ['client.invite', 'client.inviteCancel', 'client.list', 'client.revoke', 'client.setPermissions'] as const) {
      await expect(device.call(method, { clientId: welcome.client!.id, permissions: ['read'] } as never)).rejects.toMatchObject({
        code: 'forbidden',
      });
    }
    await expect(device.command({ type: 'nothing.such' } as never)).rejects.toMatchObject({ code: 'bad_request' });
    await expect(device.call('nothing.such' as never, {} as never)).rejects.toMatchObject({ code: 'bad_request' });
  },
);

test('send covers messages only: a command of the agent and an interrupting message stay with the owner', async () => {
  const ctx = await setup();
  await ctx.owner.command({ type: 'agent.add', agent: { name: 'a', adapter: 'asker' } });
  const { device } = await pair(ctx, { permissions: ['read', 'send'] });
  await expect(device.command({ type: 'message.send', to: 'a', text: '/compact' })).rejects.toMatchObject({ code: 'forbidden' });
  await expect(device.command({ type: 'message.send', to: 'a', text: 'x', mode: 'interrupt' })).rejects.toMatchObject({
    code: 'forbidden',
  });
  await expect(device.command({ type: 'message.send', to: 'a', text: 'ls' })).resolves.toMatchObject({ delivery: 'started' });
});

test('respond decides approvals and questions, but a secret request stays with the owner', async () => {
  const workDir = scratch();
  const engine = new Engine({ approvals: true, secretRequests: true, workDir });
  await engine.start();
  const ctx = await setup({ engine });
  const { adapter } = bridged(async ({ tool }) => {
    const answer = await tool('request_secret', { label: 'token', reason: 'to deploy' });
    return { text: answer.text, isError: false };
  });
  engine.addAgent({ name: 's', adapter, cwd: workDir });
  ctx.engine.addAgent({ name: 'a', adapter: asker, cwd: workDir });
  const { device } = await pair(ctx, { permissions: ['read', 'respond'] });
  await device.call('subscribe', {});
  engine.submit('s', 'go');
  engine.submit('a', 'ls');
  const pending = (kind: string) =>
    device.events().find((event): event is Extract<EngineEvent, { type: 'request' }> =>
      event.type === 'request' && event.record.status === 'pending' && event.record.kind === kind,
    );
  await until(() => pending('secret') !== undefined && pending('approval') !== undefined);
  await expect(device.command({ type: 'request.answer', requestId: pending('secret')!.record.id, answers: null })).rejects.toMatchObject({
    code: 'forbidden',
  });
  await expect(device.command({ type: 'request.secret', requestId: pending('secret')!.record.id, value: 'v' })).rejects.toMatchObject({
    code: 'forbidden',
  });
  await device.command({ type: 'request.resolve', requestId: pending('approval')!.record.id, decision: { type: 'accept' } });
  await until(() => device.events().some((event) => event.type === 'turn' && event.record.agent === 'a' && event.record.status === 'completed'));
  engine.interrupt('s');
});

test('revoking closes every connection of the device at once; nothing more reaches it, and its credential is dead', async () => {
  const ctx = await setup();
  const { device, token, welcome } = await pair(ctx);
  await device.call('subscribe', {});
  const second = await reconnect(ctx.server, token);
  await second.device.call('subscribe', {});
  const other = await pair(ctx);
  await other.device.call('subscribe', {});
  expect(await ctx.owner.call('client.revoke', { clientId: welcome.client!.id })).toEqual({ revoked: true });
  expect(await device.closed).toBe(4401);
  expect(await second.device.closed).toBe(4401);
  await ctx.owner.command({ type: 'agent.add', agent: { name: 'a', adapter: 'asker' } });
  await until(() => other.device.events().some((event) => event.type === 'agent'));
  expect(device.events().some((event) => event.type === 'agent')).toBe(false);
  const late = await open(ctx.server.remotePort!);
  await expect(late.call('auth', { token })).rejects.toMatchObject({ code: 'unauthorized' });
  expect(await ctx.owner.call('client.revoke', { clientId: welcome.client!.id })).toEqual({ revoked: false });
});

test('the engine revoking (the host, through the library) closes the connections too', async () => {
  const ctx = await setup();
  const { device, welcome } = await pair(ctx);
  ctx.engine.revokePairedClient(welcome.client!.id);
  expect(await device.closed).toBe(4401);
});

test('changing permissions closes the connections; the device comes back with the new ones', async () => {
  const ctx = await setup();
  const { device, token, welcome } = await pair(ctx);
  await expect(ctx.owner.call('client.setPermissions', { clientId: welcome.client!.id, permissions: ['send'] as never })).rejects.toMatchObject({
    code: 'bad_request',
  });
  const changed = await ctx.owner.call('client.setPermissions', { clientId: welcome.client!.id, permissions: ['read', 'send'] });
  expect(changed.client.permissions).toEqual(['read', 'send']);
  expect(await device.closed).toBe(4401);
  const back = await reconnect(ctx.server, token);
  expect(back.welcome.client!.permissions).toEqual(['read', 'send']);
  await expect(ctx.owner.call('client.setPermissions', { clientId: 'nobody', permissions: ['read'] })).rejects.toMatchObject({
    code: 'rejected',
  });
});

test('an expired credential is refused, and an open connection of it closes on its next request', async () => {
  const ctx = await setup();
  const { device, token } = await pair(ctx);
  ctx.clock.now += 30 * 24 * 60 * 60_000;
  expect(await device.outcome(device.call('subscribe', {}))).toBe('closed');
  expect(await device.closed).toBe(4401);
  const late = await open(ctx.server.remotePort!);
  await expect(late.call('auth', { token })).rejects.toMatchObject({ code: 'unauthorized' });
});

test('the server closes a connection when its credential expires, by its one timer', async () => {
  const ctx = await setup({ realTime: true, ttl: 300 });
  const { device } = await pair(ctx);
  await device.call('subscribe', {});
  expect(await device.closed).toBe(4401);
});

test('owner invites are checked: known permissions with read, never admin, a one-line label', async () => {
  const ctx = await setup();
  for (const params of [{ permissions: ['admin'] }, { permissions: ['send'] }, { permissions: [] }, { label: 'a\nb' }]) {
    await expect(ctx.owner.call('client.invite', params as never)).rejects.toMatchObject({ code: 'bad_request' });
  }
});

test('commands are remembered per device: a repeat gives the first outcome, another device or the owner never gets it', async () => {
  const ctx = await setup();
  await ctx.owner.command({ type: 'agent.add', agent: { name: 'a', adapter: 'asker' } });
  const one = await pair(ctx, { permissions: ['read', 'send'] });
  const two = await pair(ctx, { permissions: ['read', 'send'] });
  const send = { type: 'message.send', to: 'a', text: 'hi' } as const;
  const first = await one.device.command(send, 'same');
  expect(await one.device.command(send, 'same')).toEqual(first);
  await expect(one.device.command({ ...send, text: 'other' }, 'same')).rejects.toMatchObject({ code: 'bad_request' });
  // Across a reconnection of the same credential too.
  const again = await reconnect(ctx.server, one.token);
  expect(await again.device.command(send, 'same')).toEqual(first);
  const theirs = (await two.device.command(send, 'same')) as { messageId: number };
  expect(theirs.messageId).not.toBe((first as { messageId: number }).messageId);
  const owners = (await ctx.owner.command(send, 'same')) as { messageId: number };
  expect([theirs.messageId, (first as { messageId: number }).messageId]).not.toContain(owners.messageId);
  // A refusal is not remembered: once allowed, the same id runs.
  const reader = await pair(ctx);
  await expect(reader.device.command(send, 'later')).rejects.toMatchObject({ code: 'forbidden' });
  await ctx.owner.call('client.setPermissions', { clientId: reader.welcome.client!.id, permissions: ['read', 'send'] });
  const back = await reconnect(ctx.server, reader.token);
  await expect(back.device.command(send, 'later')).resolves.toMatchObject({ type: 'message.send' });
});

test('authentication attempts are limited per address and per minute, behind a proxy too', async () => {
  const ctx = await setup();
  for (let i = 0; i < 10; i++) {
    const guesser = await open(ctx.server.remotePort!);
    await expect(guesser.call('auth', { pairingCode: 'ZZZZZZZZ' })).rejects.toMatchObject({ code: 'unauthorized' });
  }
  const eleventh = await open(ctx.server.remotePort!);
  await expect(eleventh.call('auth', { pairingCode: 'ZZZZZZZZ' })).rejects.toMatchObject({ code: 'rate_limited' });
  expect(await eleventh.closed).toBe(4429);
  // Even with the right code: the owner keeps the local way, and the minute passes.
  const { code } = await ctx.owner.call('client.invite', {});
  const blocked = await open(ctx.server.remotePort!);
  await expect(blocked.call('auth', { pairingCode: code })).rejects.toMatchObject({ code: 'rate_limited' });
  ctx.clock.now += 60_000;
  const device = await open(ctx.server.remotePort!);
  expect((await device.call('auth', { pairingCode: code })).issuedToken).toBeDefined();
});

test('requests of a device are limited, subscriptions and attachments more; the bucket refills with time', async () => {
  const ctx = await setup({ limits: { requestBurst: 3, subscribesPerMinute: 2 } });
  const { device } = await pair(ctx);
  await device.call('subscribe', {});
  await device.call('subscribe', {});
  await expect(device.call('subscribe', {})).rejects.toMatchObject({ code: 'rate_limited' });
  await expect(device.command(SAMPLES['attachment.read'])).rejects.toMatchObject({ code: 'rate_limited' });
  ctx.clock.now += 1_000;
  await expect(device.command(SAMPLES['attachment.read'])).rejects.toMatchObject({ code: 'rejected' });
  await expect(device.command(SAMPLES['attachment.read'])).rejects.toMatchObject({ code: 'rate_limited' });
  // Still open: a limit is not a reason to disconnect.
  ctx.clock.now += 60_000;
  await expect(device.call('subscribe', {})).resolves.toMatchObject({ mode: 'snapshot' });
});

test('connections are capped: strangers waiting, connections per device; a large frame before auth closes', async () => {
  const ctx = await setup({ limits: { unauthenticatedSockets: 2, socketsPerClient: 2 } });
  const { token } = await pair(ctx);
  await reconnect(ctx.server, token);
  const third = await open(ctx.server.remotePort!);
  await expect(third.call('auth', { token })).rejects.toMatchObject({ code: 'rate_limited' });
  await third.closed;
  const waiting = [await open(ctx.server.remotePort!), await open(ctx.server.remotePort!)];
  await expect(open(ctx.server.remotePort!)).rejects.toThrow(/503/);
  waiting[0]!.socket.send(JSON.stringify({ id: 1, method: 'auth', params: { token: 'x'.repeat(5_000) } }));
  expect(await waiting[0]!.closed).toBe(1009);
});

test('a stranger has 10 s to authenticate, as on the local listener', async () => {
  const engine = new Engine({ workDir: scratch() });
  const server = await startServer(engine, { token: TOKEN, adapters: {}, authTimeoutMs: 100, remote: { transport: 'proxy' } });
  closers.push(() => engine.stop(), () => server.close());
  const stranger = await open(server.remotePort!);
  expect(await stranger.closed).toBe(4401);
});

test('stopping the engine closes both listeners and every connection; close is the same promise every time', async () => {
  const ctx = await setup();
  const { device } = await pair(ctx);
  const waiting = await open(ctx.server.remotePort!);
  await ctx.engine.stop();
  await Promise.all([device.closed, waiting.closed, ctx.owner.closed]);
  expect(ctx.server.close()).toBe(ctx.server.close());
  await ctx.server.close();
  await expect(open(ctx.server.remotePort!)).rejects.toThrow();
  await expect(open(ctx.server.port)).rejects.toThrow();
});

test('closing leaves no timer behind', async () => {
  const timers = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
  const before = timers();
  const ctx = await setup();
  await pair(ctx);
  await open(ctx.server.remotePort!);
  await ctx.server.close();
  await ctx.engine.stop();
  await new Promise((res) => setTimeout(res, 20));
  expect(timers()).toBeLessThanOrEqual(before);
});

// The review of task 23: one test per finding.

test('review 1: message.send checks the type of every field, on both listeners, before the engine classifies or stores anything', async () => {
  const ctx = await setup();
  await ctx.owner.command({ type: 'agent.add', agent: { name: 'a', adapter: 'asker' } });
  const { device } = await pair(ctx, { permissions: ['read', 'send', 'respond'] });
  const bad = [
    { text: 5 },
    { text: { toString: '/compact' } },
    { text: null },
    { text: ['/compact'] },
    { to: 7 },
    { attachments: 'id' },
    { attachments: [1] },
    { outputSchema: 'x' },
  ];
  for (const client of [ctx.owner, device]) {
    for (const fields of bad) {
      const command = { type: 'message.send', to: 'a', text: 'hi', ...fields } as unknown as Command;
      await expect(client.command(command), JSON.stringify(fields)).rejects.toMatchObject({ code: 'bad_request' });
    }
    // These the engine refuses itself, before anything is stored, as it always did.
    for (const fields of [{ kind: 5 }, { kind: 'task' }, { mode: 'never' }, { mode: null }]) {
      const command = { type: 'message.send', to: 'a', text: 'hi', ...fields } as unknown as Command;
      await expect(client.command(command), JSON.stringify(fields)).rejects.toMatchObject({ code: 'rejected' });
    }
    for (const command of [
      { type: 'request.resolve', requestId: 'x', decision: { type: 'accept' } },
      { type: 'request.answer', requestId: 1.5, answers: null },
      { type: 'request.answer', requestId: 1, answers: { q: 'not a list' } },
      { type: 'request.answer', requestId: 1, answers: [] },
      { type: 'attachment.read', id: 5 },
    ]) {
      await expect(client.command(command as unknown as Command), JSON.stringify(command)).rejects.toMatchObject({
        code: 'bad_request',
      });
    }
  }
  expect(ctx.engine.snapshot().messages).toEqual([]);
  // The library refuses too, before anything is stored.
  await expect(ctx.engine.dispatch('a', 5 as never)).rejects.toThrow(/string/);
  expect(ctx.engine.snapshot().messages).toEqual([]);
});

test('review 2: a decision that is not one is refused and leaves the request pending, on both listeners and in the engine', async () => {
  const ctx = await setup();
  await ctx.owner.command({ type: 'agent.add', agent: { name: 'a', adapter: 'asker' } });
  await ctx.owner.call('subscribe', {});
  const { device } = await pair(ctx, { permissions: ['read', 'respond'] });
  ctx.engine.submit('a', 'ls');
  const request = await (async () => {
    await until(() => ctx.owner.events().some((event) => event.type === 'request' && event.record.status === 'pending'));
    return ctx.owner.events().find((event) => event.type === 'request')!.record as { id: number };
  })();
  for (const client of [ctx.owner, device]) {
    for (const decision of [null, {}, { type: 'nope' }, { type: 'decline', message: 5 }, 'accept']) {
      await expect(
        client.command({ type: 'request.resolve', requestId: request.id, decision } as unknown as Command),
        JSON.stringify(decision),
      ).rejects.toMatchObject({ code: 'bad_request' });
    }
  }
  expect(() => ctx.engine.resolveApproval(request.id, { type: 'bogus' } as never)).toThrow(/decision/);
  expect(ctx.engine.pendingRequestKind(request.id)).toBe('approval');
  // Still answerable, and what is stored is the decision alone.
  await device.command({ type: 'request.resolve', requestId: request.id, decision: { type: 'decline', message: 'no', extra: 'x' } as never });
  await until(() => ctx.owner.events().some((event) => event.type === 'request' && event.record.status === 'resolved'));
  const resolved = ctx.owner.events().findLast((event) => event.type === 'request')!.record as { decision: unknown };
  expect(resolved.decision).toEqual({ type: 'decline', message: 'no' });
});

test('review 3: once an authentication fails, frames still in the receiver are not handled', async () => {
  const ctx = await setup();
  const { code } = await ctx.owner.call('client.invite', {});
  const wrong = code === 'ZZZZZZZZ' ? 'YYYYYYYY' : 'ZZZZZZZZ';
  const device = await open(ctx.server.remotePort!);
  // Both in one go: the second is already in the server's receiver when the first fails.
  device.socket.send(JSON.stringify({ id: 1, method: 'auth', params: { pairingCode: wrong } }));
  device.socket.send(JSON.stringify({ id: 2, method: 'auth', params: { pairingCode: code } }));
  expect(await device.closed).toBe(4401);
  expect(device.frames.map((frame) => JSON.parse(frame).id)).toEqual([1]);
  // The code was not spent there.
  const next = await open(ctx.server.remotePort!);
  expect((await next.call('auth', { pairingCode: code })).issuedToken).toBeDefined();

  const owner = await open(ctx.server.port);
  owner.socket.send(JSON.stringify({ id: 1, method: 'auth', params: { token: 'wrong' } }));
  owner.socket.send(JSON.stringify({ id: 2, method: 'auth', params: { token: TOKEN } }));
  expect(await owner.closed).toBe(4401);
  expect(owner.frames.map((frame) => JSON.parse(frame).id)).toEqual([1]);
});

test('review 4: repeating an upload with its commandId gives the first answer, not a limit', async () => {
  const ctx = await setup({ limits: { attachmentsPerMinute: 1, concurrentCommands: 1 } });
  const { device } = await pair(ctx, { permissions: ['read', 'send'] });
  const first = await device.command(SAMPLES['attachment.add'], 'up');
  expect(await device.command(SAMPLES['attachment.add'], 'up')).toEqual(first);
  await expect(device.command(SAMPLES['attachment.add'], 'other')).rejects.toMatchObject({ code: 'rate_limited' });
});

test('review 5: a commandId names one command whatever the order of its fields; reads take their id too', async () => {
  const ctx = await setup();
  const { device } = await pair(ctx, { permissions: ['read', 'send'] });
  const { name, mimeType, data } = SAMPLES['attachment.add'];
  const first = (await device.command({ type: 'attachment.add', name, mimeType, data }, 'up')) as { attachment: { id: string } };
  expect(await device.command({ data, mimeType, name, type: 'attachment.add' } as Command, 'up')).toEqual(first);
  await expect(device.command({ type: 'attachment.read', id: first.attachment.id }, 'up')).rejects.toMatchObject({ code: 'bad_request' });
  const read = { type: 'attachment.read', id: first.attachment.id } as const;
  expect(await device.command(read, 'down')).toMatchObject({ data });
  // Read again: it runs again (nothing of the content is kept), and the id stays a read's.
  expect(await device.command(read, 'down')).toMatchObject({ data });
  await expect(device.command(SAMPLES['attachment.add'], 'down')).rejects.toMatchObject({ code: 'bad_request' });
});

test('review 6: engine.stop() waits for the server to close, and refuses a start still under way', async () => {
  const engine = new Engine({ workDir: scratch() });
  const starting = startServer(engine, { token: TOKEN, adapters: {}, remote: { transport: 'proxy' } });
  const stopped = engine.stop();
  await expect(starting).rejects.toThrow(/engine stopped while the server was starting/);
  await stopped;

  const ctx = await setup();
  await pair(ctx);
  let closed = false;
  void ctx.server.close().then(() => (closed = true));
  // Taken back: the close is the same one the stop starts and waits for.
  const stopping = ctx.engine.stop();
  await stopping;
  expect(closed).toBe(true);
  await expect(open(ctx.server.remotePort!)).rejects.toThrow();

  // The other way round, too: closing the server alone waits on nothing of the engine.
  const other = await setup();
  await other.server.close();
  expect(other.engine.failure).toBeUndefined();
  await other.engine.stop();
});

test('review 7: an invite with permissions null is refused, not given the default', async () => {
  const ctx = await setup();
  await expect(ctx.owner.call('client.invite', { permissions: null } as never)).rejects.toMatchObject({ code: 'bad_request' });
  await expect(ctx.owner.call('client.invite', { label: null } as never)).rejects.toMatchObject({ code: 'bad_request' });
});

// The closing check of task 23.

test('closing 1: a TCP connection that never upgrades holds neither stop nor close, and is ended after its timeout', async () => {
  const engine = new Engine({ workDir: scratch() });
  const server = await startServer(engine, { token: TOKEN, adapters: {}, remote: { transport: 'proxy' }, upgradeTimeoutMs: 200 });
  closers.push(() => engine.stop(), () => server.close());
  const rawTo = async (port: number) => {
    const socket = connectTcp(port, '127.0.0.1');
    closers.push(() => void socket.destroy());
    await new Promise((res) => socket.once('connect', res));
    return new Promise<void>((res) => socket.once('close', () => res()));
  };
  // Ended by the server, with nothing sent.
  await Promise.all([rawTo(server.port), rawTo(server.remotePort!)]);
  // And a close does not wait for them.
  const held = [rawTo(server.port), rawTo(server.remotePort!)];
  await new Promise((res) => setTimeout(res, 20));
  const outcome = await Promise.race([engine.stop().then(() => 'stopped'), new Promise((res) => setTimeout(() => res('held'), 150))]);
  expect(outcome).toBe('stopped');
  await Promise.all(held);
});

test('closing 2: on the local listener a read runs before the memory, as it did: it never gets a write\'s answer', async () => {
  const ctx = await setup();
  const added = (await ctx.owner.command(SAMPLES['attachment.add'], 'same')) as { attachment: { id: string } };
  const read = await ctx.owner.command({ type: 'attachment.read', id: added.attachment.id }, 'same');
  expect(read).toMatchObject({ type: 'attachment.read', data: SAMPLES['attachment.add'].data });
});

test('closing 3: commandIds have at most 128 characters; each device has a memory of its own, and the owner\'s is untouched', async () => {
  const ctx = await setup({ limits: { requestBurst: 10_000 } });
  const { device } = await pair(ctx, { permissions: ['read', 'send'] });
  for (const client of [ctx.owner, device]) {
    await expect(client.command(SAMPLES['attachment.read'], 'x'.repeat(129))).rejects.toMatchObject({ code: 'bad_request' });
    await expect(client.command(SAMPLES['attachment.read'], 'x'.repeat(128))).rejects.toMatchObject({ code: 'rejected' });
  }
  const owners = (await ctx.owner.command(SAMPLES['attachment.add'], 'kept')) as { attachment: { id: string } };
  // More reads than a device remembers: its oldest id is forgotten, and nothing of the owner's.
  for (let i = 0; i < 201; i++) await expect(device.command(SAMPLES['attachment.read'], `r${i}`)).rejects.toMatchObject({ code: 'rejected' });
  await expect(device.command(SAMPLES['attachment.add'], 'r0')).resolves.toMatchObject({ type: 'attachment.add' });
  await expect(device.command(SAMPLES['attachment.add'], 'r200')).rejects.toMatchObject({ code: 'bad_request' });
  expect(await ctx.owner.command(SAMPLES['attachment.add'], 'kept')).toEqual(owners);
});

test('closing 5: an outputSchema that is not a plain object is refused by the server, on both listeners', async () => {
  const ctx = await setup();
  await ctx.owner.command({ type: 'agent.add', agent: { name: 'a', adapter: 'asker' } });
  const { device } = await pair(ctx, { permissions: ['read', 'send'] });
  for (const client of [ctx.owner, device]) {
    for (const outputSchema of [[], true, false]) {
      await expect(
        client.command({ type: 'message.send', to: 'a', text: 'x', outputSchema } as unknown as Command),
      ).rejects.toMatchObject({ code: 'bad_request' });
    }
  }
  expect(ctx.engine.snapshot().messages).toEqual([]);
});

test('closing 6: a number that is not finite is refused before the memory, so it never matches a null remembered there', async () => {
  const ctx = await setup();
  const { device } = await pair(ctx, { permissions: ['read', 'send'] });
  // Remembered with null in a field the command does not use.
  await expect(device.command({ ...SAMPLES['attachment.read'], n: null } as never, 'm')).rejects.toMatchObject({ code: 'rejected' });
  // Written by hand: JSON.stringify would turn the number into null.
  device.socket.send('{"id":900,"method":"command","params":{"commandId":"m","command":{"type":"attachment.read","id":"nothing","n":1e999}}}');
  await until(() => device.frames.some((frame) => JSON.parse(frame).id === 900));
  expect(JSON.parse(device.frames.find((frame) => JSON.parse(frame).id === 900)!).error).toMatchObject({
    code: 'bad_request',
    message: 'numbers must be finite',
  });
});

test('closing 7: answers are checked position by position: a sparse list is refused', () => {
  expect(() => checkAnswers({ q: new Array(1) })).toThrow(/list of strings/);
  expect(() => checkAnswers({ q: ['a', , 'b'] })).toThrow(/list of strings/);
  expect(checkAnswers({ q: ['a', 'b'] })).toEqual({ q: ['a', 'b'] });
  const engine = new Engine({ workDir: scratch() });
  closers.push(() => engine.stop());
  expect(() => engine.answerQuestion(999, { q: new Array(1) })).toThrow(/list of strings/);
});
