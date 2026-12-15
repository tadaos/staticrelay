import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { Engine } from '../src/engine.ts';
import type { JsonSchema } from '../src/schema.ts';
import { startServer } from '../src/server.ts';
import { USER, type EngineEvent, type TaskRecord } from '../src/types.ts';
import { bridged, callTool, until, type ToolAnswer, type TurnContext } from './bridged.ts';

const dirs: string[] = [];
const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function open(options: ConstructorParameters<typeof Engine>[0] = {}) {
  const workDir = mkdtempSync(join(tmpdir(), 'strelay-'));
  dirs.push(workDir);
  const engine = new Engine({ workDir, ...options });
  closers.push(() => engine.stop());
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  await engine.start();
  return { engine, events };
}

const SCHEMA: JsonSchema = {
  type: 'object',
  properties: { n: { type: 'integer' }, note: { type: 'string' } },
  required: ['n'],
  additionalProperties: false,
};

const tasksOf = (events: EngineEvent[]) => {
  const last = new Map<number, TaskRecord>();
  for (const event of events) if (event.type === 'task') last.set(event.record.id, event.record);
  return [...last.values()];
};

/** The last line of the message, before any part the engine adds after it. */
const lineOf = (prompt: string) => prompt.split('\n\n[structured output]')[0]!.split('\n').at(-1)!;

test('a task of the user with a schema: the output goes to the turn and to the task', async () => {
  const { engine, events } = await open();
  const prompts: string[] = [];
  const { adapter } = bridged(async ({ prompt, tool }) => {
    prompts.push(prompt);
    const line = lineOf(prompt);
    if (line !== 'nothing') await tool('submit_output', { json: line });
    return { text: 'done', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  const task = engine.delegate('a', '{"n": 4}', { outputSchema: SCHEMA });
  await engine.idle();
  expect(prompts[0]).toContain('kind=task');
  expect(prompts[0]).toContain(JSON.stringify(SCHEMA));
  expect(engine.snapshot().messages.find((message) => message.id === task.messageId)).toMatchObject({ kind: 'task', outputSchema: SCHEMA });
  expect(tasksOf(events).find((record) => record.id === task.id)).toMatchObject({ status: 'completed', result: 'done', output: { n: 4 } });
  expect(engine.snapshot().turns.at(-1)).toMatchObject({ status: 'completed', output: { n: 4 } });

  // Without a valid one, the task fails as output.
  const failing = engine.delegate('a', 'nothing', { outputSchema: SCHEMA });
  await engine.idle();
  const ended = tasksOf(events).find((record) => record.id === failing.id)!;
  expect(ended).toMatchObject({ status: 'failed', failure: { kind: 'output', sessionReusable: true } });
  expect(ended.result).toMatch(/without the structured output/);
  expect('output' in ended).toBe(false);
});

test('an unsupported schema of a task is refused before anything is stored, from the user and from an agent', async () => {
  const { engine, events } = await open();
  const answers: ToolAnswer[] = [];
  const { adapter } = bridged(async ({ prompt, tool }) => {
    if (lineOf(prompt) === 'delegate') {
      answers.push(await tool('delegate', { task: 'x', agent: 'b', outputSchema: { type: 'string', pattern: 'a' } }));
      answers.push(await tool('delegate', { task: 'x', agent: 'b', outputSchema: [] }));
      let deep: JsonSchema = { type: 'string' };
      for (let i = 0; i < 40; i++) deep = { type: 'array', items: deep };
      answers.push(await tool('delegate', { task: 'x', agent: 'b', outputSchema: deep }));
    }
    return { text: 'ok', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  engine.addAgent({ name: 'b', adapter });
  expect(() => engine.delegate('b', 'x', { outputSchema: { $ref: '#' } })).toThrow(/"\$ref" is not supported/);
  expect(() => engine.delegate('b', 'x', { outputSchema: { description: 'x'.repeat(256 * 1024) } })).toThrow(/the most is 262144/);
  await engine.ask(USER, 'a', 'delegate');
  expect(answers.map((answer) => answer.isError)).toEqual([true, true, true]);
  expect(answers[0]!.text).toMatch(/"pattern" is not supported/);
  expect(answers[2]!.text).toMatch(/nest more than 32/);
  expect(events.filter((event) => event.type === 'task')).toEqual([]);
  expect(events.filter((event) => event.type === 'message' && event.record.kind === 'task')).toEqual([]);
});

test('a task an agent delegates with a schema: the wake-up carries the output as JSON, cut at 16 KiB; task_status gives it whole', async () => {
  const { engine } = await open();
  const prompts: string[] = [];
  let status: ToolAnswer | undefined;
  let taskId = 0;
  const big = 'y'.repeat(20 * 1024);
  const { adapter } = bridged(async ({ prompt, tool }: TurnContext) => {
    prompts.push(prompt);
    if (prompt.includes('kind=task_result')) {
      status = await tool('task_status', { taskId });
      return { text: 'woken', isError: false };
    }
    if (prompt.includes('kind=task]')) {
      await tool('submit_output', { json: JSON.stringify({ n: 7, note: big }) });
      return { text: 'short answer', isError: false };
    }
    const answer = await tool('delegate', { task: 'count', agent: 'b', outputSchema: SCHEMA });
    taskId = JSON.parse(answer.text).taskId;
    return { text: 'delegated', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  engine.addAgent({ name: 'b', adapter });
  await engine.ask(USER, 'a', 'go');
  await until(() => status !== undefined);
  await engine.idle();
  const wake = prompts.find((prompt) => prompt.includes('kind=task_result'))!;
  expect(wake).toContain('Completed. Result:\nshort answer\nStructured output (JSON):\n{"n":7,"note":"yyy');
  expect(wake).toContain(`[cut at 16 KiB: task_status ${taskId} gives the whole output]`);
  expect(Buffer.byteLength(wake)).toBeLessThan(18 * 1024);
  expect(JSON.parse(status!.text)).toMatchObject({ id: taskId, status: 'completed', output: { n: 7, note: big } });
});

test('a task with a schema never goes into a running turn, and never runs as a command', async () => {
  const { engine, events } = await open();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const steered: string[] = [];
  const prompts: string[] = [];
  const { adapter } = bridged(async ({ prompt, tool }) => {
    prompts.push(prompt);
    if (lineOf(prompt) === 'hold') await held;
    else await tool('submit_output', { json: '{"n": 1}' });
    return { text: 'ok', isError: false };
  }, { steer: true, commands: true });
  const openSession = adapter.open.bind(adapter);
  adapter.open = (input) => {
    const session = openSession(input);
    session.steer = async (text) => {
      steered.push(text);
      return true;
    };
    session.runCommand = () => {
      throw new Error('a task ran as a command');
    };
    return session;
  };
  engine.addAgent({ name: 'a', adapter });
  const first = engine.ask(USER, 'a', 'hold');
  await until(() => engine.agentRecord('a')!.busy);
  const task = engine.delegate('a', '/compact', { outputSchema: SCHEMA });
  expect(task.status).toBe('running');
  release();
  await first;
  await engine.idle();
  expect(steered).toEqual([]);
  expect(prompts.at(-1)).toContain('kind=task]\n/compact');
  expect(tasksOf(events).find((record) => record.id === task.id)).toMatchObject({ status: 'completed', output: { n: 1 } });
});

test('task.start with an outputSchema in the server; an unsupported one is rejected', async () => {
  const { engine, events } = await open();
  const { adapter } = bridged(async ({ tool }) => {
    await tool('submit_output', { json: '{"n": 2}' });
    return { text: 'ok', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  const server = await startServer(engine, { token: 't', adapters: {} });
  closers.push(() => server.close());
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  closers.push(() => socket.close());
  const waiting = new Map<number, (frame: unknown) => void>();
  socket.onmessage = (message) => {
    const frame = JSON.parse(String(message.data)) as { id?: number };
    if (frame.id !== undefined) waiting.get(frame.id)?.(frame);
  };
  let next = 1;
  const call = (method: string, params: unknown) =>
    new Promise<unknown>((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
  await call('auth', { token: 't' });
  expect(
    await call('command', { commandId: randomUUID(), command: { type: 'task.start', to: 'a', text: 'go', outputSchema: { oneOf: [] } } }),
  ).toMatchObject({ error: { code: 'rejected', message: expect.stringMatching(/"oneOf" is not supported/) } });
  expect(
    await call('command', { commandId: randomUUID(), command: { type: 'task.start', to: 'a', text: 'go', outputSchema: SCHEMA } }),
  ).toMatchObject({ result: { type: 'task.start' } });
  await until(() => tasksOf(events).some((task) => task.status !== 'running'));
  expect(tasksOf(events)).toMatchObject([{ status: 'completed', output: { n: 2 } }]);
});

test('request_secret and submit_output refuse arguments they do not know', async () => {
  const { engine, events } = await open({ approvals: true, secretRequests: true });
  const answers: ToolAnswer[] = [];
  let url = '';
  const { adapter } = bridged(async ({ input, tool }) => {
    url = input.mcp.url;
    answers.push(await tool('request_secret', { label: 'k', reason: 'r', path: '/etc/passwd' }).catch((error: Error) => ({ isError: true, text: error.message })));
    answers.push(await tool('submit_output', { json: '{"n": 1}', schema: {} }).catch((error: Error) => ({ isError: true, text: error.message })));
    return { text: 'ok', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  await engine.ask(USER, 'a', 'go', 'queue', { outputSchema: SCHEMA }).catch(() => {});
  expect(url).not.toBe('');
  expect(answers.map((answer) => answer.isError)).toEqual([true, true]);
  expect(events.some((event) => event.type === 'request')).toBe(false);
  expect(engine.snapshot().turns.at(-1)).toMatchObject({ failure: { kind: 'output' } });
  void callTool;
});

test('removing an agent expires its pending secret request with it and removes the files of its turn', async () => {
  const { engine, events } = await open({ approvals: true, secretRequests: true });
  const answers: ToolAnswer[] = [];
  let path: string | undefined;
  const { adapter } = bridged(async ({ tool }) => {
    const first = await tool('request_secret', { label: 'one', reason: 'r' });
    path = /in the file (\S+)\. Use it/.exec(first.text)?.[1];
    answers.push(await tool('request_secret', { label: 'two', reason: 'r' }));
    return { text: 'ok', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  const asked = engine.ask(USER, 'a', 'go').catch((error: Error) => error.message);
  const pending = () => events.flatMap((event) => (event.type === 'request' && event.record.status === 'pending' ? [event.record] : []));
  await until(() => pending().length === 1);
  engine.provideSecret(pending()[0]!.id, 'v');
  await until(() => pending().length === 2);
  const { existsSync } = await import('node:fs');
  expect(existsSync(path!)).toBe(true);
  const before = events.length;
  engine.removeAgent('a');
  expect(existsSync(path!)).toBe(false);
  await asked;
  await until(() => answers.length === 1);
  expect(answers[0]!.isError).toBe(true);
  const after = events.slice(before);
  const expired = after.findIndex((event) => event.type === 'request' && event.record.id === pending()[1]!.id && event.record.status === 'expired');
  const removed = after.findIndex((event) => event.type === 'agent' && event.record.removed);
  expect(expired).toBeGreaterThanOrEqual(0);
  expect(removed).toBeGreaterThan(expired);
  // One write: the events of the removal follow each other.
  expect(after[removed]!.seq - after[expired]!.seq).toBe(removed - expired);
  expect(engine.provideSecret(pending()[1]!.id, 'late')).toBe(false);
});
