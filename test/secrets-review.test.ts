// What the review of task 19 (part B, secret requests) found, one test each.
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { BridgeCaller } from '../src/bridge.ts';
import { Engine } from '../src/engine.ts';
import { startServer } from '../src/server.ts';
import { terminalReader, type TerminalInput } from '../src/terminal.ts';
import { USER, type EngineEvent, type RequestRecord, type SessionInput } from '../src/types.ts';
import { bridged, until, type ToolAnswer } from './bridged.ts';

const dirs: string[] = [];
const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  dirs.push(dir);
  return dir;
};

async function open(options: ConstructorParameters<typeof Engine>[0] = {}) {
  const workDir = options.workDir ?? tempDir();
  const engine = new Engine({ approvals: true, secretRequests: true, ...options, workDir });
  closers.push(() => engine.stop());
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  await engine.start();
  return { engine, events, workDir };
}

type Secret = Extract<RequestRecord, { kind: 'secret' }>;
const pendingSecrets = (events: EngineEvent[]): Secret[] =>
  events.flatMap((event) =>
    event.type === 'request' && event.record.kind === 'secret' && event.record.status === 'pending' ? [event.record] : [],
  );
const secretFiles = (workDir: string): string[] => {
  const root = join(workDir, 'secrets');
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((dir) => readdirSync(join(root, dir)).map((file) => join(root, dir, file)));
};
const pathIn = (answer: ToolAnswer) => /in the file (\S+)\. Use it/.exec(answer.text)?.[1];

test.runIf(process.platform === 'win32')('1: on Windows the folder of secrets is for the current user alone, and its files inherit that', async () => {
  const { engine, events } = await open();
  let path: string | undefined;
  let release!: () => void;
  const { adapter } = bridged(async ({ tool }) => {
    path = pathIn(await tool('request_secret', { label: 'k', reason: 'r' }));
    await new Promise<void>((resolve) => (release = resolve));
    return { text: 'ok', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  const done = engine.ask(USER, 'a', 'go');
  await until(() => pendingSecrets(events).length === 1);
  engine.provideSecret(pendingSecrets(events)[0]!.id, 'v');
  await until(() => path !== undefined);
  const entries = (target: string) =>
    execFileSync('icacls', [target], { encoding: 'utf8' })
      .split(/\r?\n/)
      .map((line) => line.replace(target, '').trim())
      .filter((line) => line.includes(':('));
  const user = userInfo().username.toLowerCase();
  for (const target of [join(path!, '..'), path!]) {
    const listed = entries(target);
    expect(listed.length).toBeGreaterThan(0);
    // Only the current user: no group of users, no Everyone, no inherited entry.
    for (const entry of listed) expect(entry.toLowerCase()).toContain(`\\${user}:`);
  }
  release();
  await done;
});

test('1: when the folder cannot be kept to the user, no value is written and the request is refused', async () => {
  const { engine, events, workDir } = await open();
  // Where the folder would go is a file: the folder cannot be made, nor restricted.
  writeFileSync(join(workDir, 'secrets'), 'in the way');
  const answers: ToolAnswer[] = [];
  const { adapter } = bridged(async ({ tool }) => {
    answers.push(await tool('request_secret', { label: 'k', reason: 'r' }));
    return { text: 'ok', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  const done = engine.ask(USER, 'a', 'go');
  await until(() => pendingSecrets(events).length === 1);
  expect(() => engine.provideSecret(pendingSecrets(events)[0]!.id, 'v')).toThrow(/the request was refused/);
  await done;
  expect(answers[0]).toMatchObject({ isError: true });
  expect(engine.snapshot().requests).toMatchObject([{ status: 'resolved', provided: false }]);
});

test('2: without secretRequests the tool is refused at once, no secret request is ever made, and auth says so', async () => {
  const { engine, events } = await open({ secretRequests: false });
  const answers: ToolAnswer[] = [];
  const { adapter } = bridged(async ({ tool }) => {
    answers.push(await tool('request_secret', { label: 'k', reason: 'r' }));
    return { text: 'ok', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  await engine.ask(USER, 'a', 'go');
  expect(answers[0]).toMatchObject({ isError: true, text: expect.stringMatching(/does not take secret requests/) });
  expect(events.some((event) => event.type === 'request')).toBe(false);
  expect(engine.secretRequests).toBe(false);

  for (const on of [false, true]) {
    const other = new Engine({ approvals: true, secretRequests: on, workDir: tempDir() });
    closers.push(() => other.stop());
    const server = await startServer(other, { token: 't', adapters: {} });
    closers.push(() => server.close());
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
    closers.push(() => socket.close());
    await new Promise((resolve) => (socket.onopen = resolve));
    const welcome = await new Promise<{ result: { secretRequests?: boolean } }>((resolve) => {
      socket.onmessage = (message) => resolve(JSON.parse(String(message.data)));
      socket.send(JSON.stringify({ id: 1, method: 'auth', params: { token: 't', protocol: 1 } }));
    });
    expect(welcome.result.secretRequests).toBe(on);
  }
});

test('3: with a steer pending after the result, an answer is refused, no file is made, and no request opens', async () => {
  const { engine, events, workDir } = await open();
  let decideSteer: ((ok: boolean) => void) | undefined;
  let finish!: () => void;
  let started = false;
  let input: SessionInput | undefined;
  let openGate!: () => void;
  const gate = new Promise<void>((resolve) => (openGate = resolve));
  const { adapter } = bridged(async ({ tool, input: given }) => {
    input = given;
    started = true;
    await gate;
    void tool('request_secret', { label: 'one', reason: 'r' });
    await new Promise<void>((resolve) => (finish = resolve));
    return { text: 'done', isError: false };
  }, { steer: true });
  const openSession = adapter.open.bind(adapter);
  adapter.open = (given) => {
    const session = openSession(given);
    session.steer = () => new Promise<boolean>((resolve) => (decideSteer = resolve));
    return session;
  };
  engine.addAgent({ name: 'a', adapter });
  const asked = engine.ask(USER, 'a', 'go');
  await until(() => started);
  // Steered before the request comes: the adapter is asked, and does not answer yet.
  const steered = engine.dispatch('a', 'more', { mode: 'steer' });
  await until(() => decideSteer !== undefined);
  openGate();
  await until(() => pendingSecrets(events).length === 1);
  finish();
  await new Promise((resolve) => setTimeout(resolve, 20));
  // The adapter gave its result; the turn still waits for the steer's answer.
  expect(engine.provideSecret(pendingSecrets(events)[0]!.id, 'v')).toBe(false);
  const caller = (engine as unknown as { callerFor(secret: string): BridgeCaller }).callerFor(
    new URL(input!.mcp.url).pathname.split('/').at(-1)!,
  );
  await expect(caller.requestSecret('two', 'r')).rejects.toThrow(/ending or being stopped/);
  expect(secretFiles(workDir)).toEqual([]);
  expect(pendingSecrets(events)).toHaveLength(1);
  decideSteer!(true);
  await steered;
  await asked;
});

test('5: a start removes a secret file older than a turn can last, even under a process id that runs', async () => {
  const workDir = tempDir();
  const live = join(workDir, 'secrets', `${process.pid}-abcdef`);
  mkdirSync(live, { recursive: true });
  writeFileSync(join(live, 'old'), 'v');
  writeFileSync(join(live, 'fresh'), 'v');
  const long = (Date.now() - 60 * 60_000) / 1000;
  utimesSync(join(live, 'old'), long, long);
  await open({ workDir, turnTimeoutMs: 10 * 60_000 });
  expect(existsSync(join(live, 'old'))).toBe(false);
  expect(existsSync(join(live, 'fresh'))).toBe(true);
});

/** A terminal in raw mode, as far as the reader can tell. */
function fakeTerminal(tty = true) {
  const input = new EventEmitter() as EventEmitter & TerminalInput & { modes: boolean[] };
  input.isTTY = tty;
  input.modes = [];
  input.setRawMode = (raw: boolean) => input.modes.push(raw);
  input.resume = () => input;
  input.pause = () => input;
  return input;
}

test('6: the hidden read takes each key as it comes: Enter ends it, backspace takes back, and the line never reaches the lines read after', async () => {
  const input = fakeTerminal();
  const reader = terminalReader(input);
  const secret = reader.hiddenLine();
  input.emit('data', 'ab\u007fc');
  input.emit('data', '\rnext\r\n');
  expect(await secret).toBe('ac');
  expect(input.modes).toEqual([true, false]);
  expect(await reader.nextLine()).toBe('next');
  reader.close();
});

test('6: Ctrl+C refuses at once, puts the terminal back, then lets the usual interrupt run; Ctrl+D and the end refuse', async () => {
  const input = fakeTerminal();
  const order: string[] = [];
  input.setRawMode = (raw: boolean) => order.push(`raw ${raw}`);
  const reader = terminalReader(input, () => order.push('interrupt'));
  const first = reader.hiddenLine();
  input.emit('data', 'abc\u0003');
  expect(await first).toBeUndefined();
  expect(order).toEqual(['raw true', 'raw false', 'interrupt']);

  const second = reader.hiddenLine();
  input.emit('data', 'xy\u0004');
  expect(await second).toBeUndefined();

  const third = reader.hiddenLine();
  input.emit('data', 'zz');
  input.emit('end');
  expect(await third).toBeUndefined();
  expect(order.at(-1)).toBe('raw false');
  expect(await reader.nextLine()).toBeUndefined();
  reader.close();
});

test('6: from a pipe the hidden read is the next line', async () => {
  const input = fakeTerminal(false);
  const reader = terminalReader(input);
  input.emit('data', 'value\nmore\n');
  expect(await reader.hiddenLine()).toBe('value');
  expect(await reader.nextLine()).toBe('more');
  expect(input.modes).toEqual([]);
  reader.close();
});

