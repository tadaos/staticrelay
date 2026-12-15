// What the second review of task 19 (part B, secret requests) found, one test each.
import { EventEmitter } from 'node:events';
import { request } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { Engine } from '../src/engine.ts';
import { terminalReader, type TerminalInput } from '../src/terminal.ts';
import { USER, type EngineEvent, type SessionInput, type TurnResult } from '../src/types.ts';
import { bridged, until } from './bridged.ts';

const commands = vi.hoisted(() => ({ hang: false, options: [] as Array<Record<string, unknown>> }));

vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  return {
    ...real,
    execFileSync: (file: string, args: string[], options: Record<string, unknown>) => {
      commands.options.push(options);
      if (commands.hang) throw Object.assign(new Error(`spawnSync ${file} ETIMEDOUT`), { code: 'ETIMEDOUT' });
      return real.execFileSync(file, args, options as never);
    },
  };
});

const dirs: string[] = [];
const engines: Engine[] = [];
afterEach(async () => {
  commands.hang = false;
  commands.options.length = 0;
  for (const engine of engines.splice(0)) await engine.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function open(options: ConstructorParameters<typeof Engine>[0] = {}) {
  const workDir = mkdtempSync(join(tmpdir(), 'strelay-'));
  dirs.push(workDir);
  const engine = new Engine({ workDir, approvals: true, secretRequests: true, ...options });
  engines.push(engine);
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  await engine.start();
  return { engine, events, workDir };
}

/** A tool call over HTTP whose headers go out now and whose body goes out on `send`. */
function slowCall(url: string, name: string, args: Record<string, unknown>) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const req = request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'content-length': Buffer.byteLength(body) },
  });
  const answer = new Promise<string>((resolve, reject) => {
    req.on('response', (res) => {
      let text = '';
      res.on('data', (chunk: Buffer) => (text += chunk.toString()));
      res.on('end', () => resolve(text));
    });
    req.on('error', reject);
  });
  req.flushHeaders();
  return { send: () => req.end(body), answer };
}

test('N1: calls whose headers came while the agent was idle act in no turn: no secret request, output or task in the next one', async () => {
  const { engine, events } = await open();
  const releases: Array<() => void> = [];
  const { adapter, opened } = bridged(
    () => new Promise<TurnResult>((resolve) => releases.push(() => resolve({ text: 'done', isError: false }))),
  );
  engine.addAgent({ name: 'a', adapter });
  engine.addAgent({ name: 'b', adapter });
  const first = engine.ask(USER, 'a', 'one');
  await until(() => releases.length === 1);
  releases[0]!();
  await first;
  const url = opened[0]!.mcp.url;
  const calls = [
    slowCall(url, 'request_secret', { label: 'k', reason: 'r' }),
    slowCall(url, 'submit_output', { json: '{"n": 1}' }),
    slowCall(url, 'delegate', { task: 'x', agent: 'b' }),
  ];
  await new Promise((resolve) => setTimeout(resolve, 50));
  const second = engine.ask(USER, 'a', 'two', 'queue', { outputSchema: { type: 'object' } }).catch((error: Error) => error);
  await until(() => releases.length === 2);
  for (const call of calls) call.send();
  for (const call of calls) expect(await call.answer).toMatch(/no turn was running when this call came in/);
  releases[1]!();
  await second;
  expect(events.some((event) => event.type === 'request' || event.type === 'task')).toBe(false);
});

test('N2: with the option off no new secret request is made, and one of an earlier run with it on stays in the history', async () => {
  const dbPath = join(mkdtempSync(join(tmpdir(), 'strelay-')), 'state.db');
  dirs.push(join(dbPath, '..'));
  const on = await open({ dbPath });
  let input: SessionInput | undefined;
  const { adapter } = bridged(async ({ tool, input: given }) => {
    input = given;
    await tool('request_secret', { label: 'k', reason: 'r' });
    return { text: 'ok', isError: false };
  });
  on.engine.addAgent({ name: 'a', adapter });
  const asked = on.engine.ask(USER, 'a', 'go');
  await until(() => on.events.some((event) => event.type === 'request'));
  on.engine.answerQuestion(on.events.find((event) => event.type === 'request')!.record.id as number, undefined);
  await asked;
  expect(input!.instructions).toContain('request_secret');
  await on.engine.stop();

  const off = await open({ dbPath, secretRequests: false });
  expect(off.engine.snapshot().requests).toMatchObject([{ kind: 'secret', status: 'resolved', provided: false }]);
  off.engine.addAgent({ name: 'a', adapter });
  await off.engine.ask(USER, 'a', 'go');
  expect(off.events.some((event) => event.type === 'request')).toBe(false);
  // N7a: not announced to the agent when the host does not take them.
  expect(input!.instructions).not.toContain('request_secret');
});

test.runIf(process.platform === 'win32')('N3: whoami and icacls have a deadline; past it nothing is written and the request is refused', async () => {
  const { engine, events, workDir } = await open();
  const { adapter } = bridged(async ({ tool }) => {
    await tool('request_secret', { label: 'k', reason: 'r' });
    return { text: 'ok', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  const asked = engine.ask(USER, 'a', 'go');
  await until(() => events.some((event) => event.type === 'request'));
  commands.hang = true;
  const id = events.find((event) => event.type === 'request')!.record.id as number;
  expect(() => engine.provideSecret(id, 'v')).toThrow(/ETIMEDOUT.*the request was refused/);
  await asked;
  expect(commands.options.every((options) => options.timeout === 10_000)).toBe(true);
  expect(commands.options.length).toBeGreaterThan(0);
  expect(engine.snapshot().requests).toMatchObject([{ status: 'resolved', provided: false }]);
  const root = join(workDir, 'secrets');
  expect(existsSync(root) ? readdirSync(root) : []).toEqual([]);
});

/** A terminal in raw mode, as far as the reader can tell. */
function fakeTerminal() {
  const input = new EventEmitter() as EventEmitter & TerminalInput;
  input.isTTY = true;
  input.setRawMode = () => input;
  input.resume = () => input;
  input.pause = () => input;
  return input;
}

test('N5: a character of several bytes split between chunks reaches the hidden read whole', async () => {
  const input = fakeTerminal();
  const reader = terminalReader(input);
  const secret = reader.hiddenLine();
  const bytes = Buffer.from('paçss\r', 'utf8');
  // "ç" is two bytes: split between the first and the second chunk.
  input.emit('data', bytes.subarray(0, 3));
  input.emit('data', bytes.subarray(3));
  expect(await secret).toBe('paçss');
  reader.close();
});

test('N6: a hidden read settles even when the terminal cannot be put back, and one cancelled ends at once', async () => {
  const input = fakeTerminal();
  const modes: boolean[] = [];
  input.setRawMode = (raw: boolean) => {
    modes.push(raw);
    if (!raw && modes.length === 2) throw new Error('the terminal went away');
    return input;
  };
  const failures: unknown[] = [];
  const reader = terminalReader(input, () => {}, (error) => failures.push(error));
  const first = reader.hiddenLine();
  // The failure goes to onFailure, not up the input's stream (closing review, item 3).
  expect(() => input.emit('data', 'x\r')).not.toThrow();
  expect(await first).toBe('x');
  expect(failures).toMatchObject([{ message: 'the terminal went away' }]);

  const second = reader.hiddenLine();
  input.emit('data', 'typed but not sent');
  expect(reader.cancelHidden()).toBe(true);
  expect(await second).toBeUndefined();
  expect(modes.at(-1)).toBe(false);
  expect(reader.cancelHidden()).toBe(false);
  // What was typed for it does not become the next line.
  input.emit('data', 'next\r');
  expect(await reader.nextLine()).toBe('next');
  reader.close();
});
