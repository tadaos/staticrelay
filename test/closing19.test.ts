// What the closing review of task 19 found, one test each.
import { EventEmitter } from 'node:events';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { BridgeCaller } from '../src/bridge.ts';
import { Engine, type UserAskSession } from '../src/engine.ts';
import { checkSchema, type JsonSchema } from '../src/schema.ts';
import { terminalReader, type TerminalInput } from '../src/terminal.ts';
import { USER, type EngineEvent, type SessionInput, type TurnResult } from '../src/types.ts';
import { bridged, until } from './bridged.ts';

const dirs: string[] = [];
const engines: Engine[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function open(options: ConstructorParameters<typeof Engine>[0] = {}) {
  const workDir = mkdtempSync(join(tmpdir(), 'strelay-'));
  dirs.push(workDir);
  const engine = new Engine({ workDir, ...options });
  engines.push(engine);
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  await engine.start();
  return { engine, events };
}

const NUMBER: JsonSchema = { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] };

function holding() {
  const releases: Array<() => void> = [];
  const prompts: string[] = [];
  const { adapter, opened } = bridged(({ prompt }) => {
    prompts.push(prompt);
    return new Promise<TurnResult>((resolve) => releases.push(() => resolve({ text: 'done', isError: false })));
  });
  return { adapter, opened, releases, prompts };
}

test('1: what submit, dispatch, delegate and cancelTask return is a copy: changing it changes nothing of the engine', async () => {
  const { engine } = await open();
  const { adapter, opened, releases, prompts } = holding();
  engine.addAgent({ name: 'a', adapter });
  const hold = engine.ask(USER, 'a', 'hold');
  await until(() => releases.length === 1);
  const submitted = engine.submit('a', 'one', 'ask', 'queue', undefined, { outputSchema: NUMBER });
  submitted.outputSchema = {};
  submitted.text = 'changed';
  const { message } = await engine.dispatch('a', 'two', { outputSchema: NUMBER });
  message.outputSchema = { type: 'string' };
  const task = engine.delegate('a', 'three', { outputSchema: NUMBER });
  task.text = 'changed';
  const queued = engine.snapshot().messages.filter((record) => record.status === 'queued');
  expect(queued.map((record) => [record.text, record.outputSchema])).toEqual([
    ['one', NUMBER],
    ['two', NUMBER],
    ['three', NUMBER],
  ]);
  releases[0]!();
  await hold;
  await until(() => releases.length === 2);
  expect(prompts[1]).toContain('one');
  expect(prompts[1]).toContain(JSON.stringify(NUMBER));
  const caller = (engine as unknown as { callerFor(secret: string): BridgeCaller }).callerFor(
    new URL(opened[0]!.mcp.url).pathname.split('/').at(-1)!,
  );
  expect(caller.submitOutput('{"n": 1}')).toMatch(/accepted/);
  releases[1]!();
  await until(() => releases.length === 3);
  releases[2]!();
  await until(() => releases.length === 4);
  const cancelled = engine.cancelTask(task.id);
  releases[3]!();
  const ended = await cancelled;
  ended.text = 'changed';
  await engine.idle();
  expect(engine.snapshot().tasks?.[0]).toMatchObject({ text: 'three' });
});

test('2: an ask to the user whose headers came between turns opens no question in the next turn', async () => {
  const sessions: Array<UserAskSession | undefined> = [];
  const answers: unknown[] = [];
  const { engine, events } = await open({
    approvals: true,
    onUserAsk: async (_from, _text, session) => {
      sessions.push(session);
      answers.push(await session?.askUser([{ id: 'q', question: 'why?', options: [] }]));
      return 'nothing';
    },
  });
  const { adapter, opened, releases } = holding();
  engine.addAgent({ name: 'a', adapter });
  const first = engine.ask(USER, 'a', 'one');
  await until(() => releases.length === 1);
  releases[0]!();
  await first;
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'ask', arguments: { agent: USER, message: 'hi' } } });
  const req = request(opened[0]!.mcp.url, {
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
  await new Promise((resolve) => setTimeout(resolve, 50));
  const second = engine.ask(USER, 'a', 'two');
  await until(() => releases.length === 2);
  req.end(body);
  expect(await answer).toContain('nothing');
  expect(answers).toEqual([undefined]);
  expect(events.some((event) => event.type === 'request')).toBe(false);
  releases[1]!();
  await second;
});

/** A terminal in raw mode, or a pipe, as far as the reader can tell. */
function fakeInput(tty: boolean) {
  const input = new EventEmitter() as EventEmitter & TerminalInput;
  input.isTTY = tty;
  if (tty) input.setRawMode = () => input;
  input.resume = () => input;
  input.pause = () => input;
  return input;
}

test('3: a terminal that cannot be put back goes to onFailure; nothing is thrown up the stream', async () => {
  const input = fakeInput(true);
  input.setRawMode = (raw: boolean) => {
    if (!raw) throw new Error('gone');
    return input;
  };
  const failures: unknown[] = [];
  const interrupts: number[] = [];
  const reader = terminalReader(input, () => interrupts.push(1), (error) => failures.push(error));
  const read = reader.hiddenLine();
  expect(() => input.emit('data', 'a\u0003')).not.toThrow();
  expect(await read).toBeUndefined();
  expect(failures).toHaveLength(1);
  // The run ends through onFailure; the interrupt is not run besides.
  expect(interrupts).toEqual([]);
  reader.close();
});

test('4a: a hidden read from a pipe can be cancelled: the next line goes to the next read', async () => {
  const input = fakeInput(false);
  const reader = terminalReader(input);
  const hidden = reader.hiddenLine();
  expect(reader.cancelHidden()).toBe(true);
  expect(await hidden).toBeUndefined();
  input.emit('data', 'next\n');
  expect(await reader.nextLine()).toBe('next');
  reader.close();
});

test('4b: cancelling in the middle of a character leaves nothing of it for the next line', async () => {
  const input = fakeInput(true);
  const reader = terminalReader(input);
  const hidden = reader.hiddenLine();
  input.emit('data', Buffer.from('ç', 'utf8').subarray(0, 1));
  expect(reader.cancelHidden()).toBe(true);
  expect(await hidden).toBeUndefined();
  input.emit('data', Buffer.from('next\r'));
  expect(await reader.nextLine()).toBe('next');
  reader.close();
});

test('5: a schema error for a number that is not finite cuts the path, never the reason', () => {
  let schema: Record<string, unknown> = { default: Infinity };
  for (let i = 0; i < 8; i++) schema = { properties: { [`${'k'.repeat(79)}${i}`]: schema } };
  let message = '';
  try {
    checkSchema(schema);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toMatch(/: Infinity is not a finite number$/);
  expect(message.length).toBeLessThanOrEqual(300);
});
