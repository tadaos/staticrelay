import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { Engine } from '../src/engine.ts';
import type { Command, ServerFrame } from '../src/protocol.ts';
import { startServer } from '../src/server.ts';
import type { EngineEvent } from '../src/types.ts';
import { bridged, until, type ToolAnswer } from './bridged.ts';

const TOKEN = 'test-token';
const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** A server over an engine whose agent "a" runs `script`, and a client that keeps every frame it got, raw. */
async function setup(script: Parameters<typeof bridged>[0]) {
  const workDir = mkdtempSync(join(tmpdir(), 'strelay-'));
  closers.push(() => rmSync(workDir, { recursive: true, force: true }));
  const engine = new Engine({ approvals: true, secretRequests: true, workDir, dbPath: join(workDir, 'state.db') });
  await engine.start();
  const { adapter } = bridged(script);
  const server = await startServer(engine, { token: TOKEN, adapters: { fake: () => adapter } });
  closers.push(() => engine.stop(), () => server.close());

  const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  closers.push(() => socket.close());
  const raw: string[] = [];
  const events: EngineEvent[] = [];
  const waiting = new Map<number, (frame: ServerFrame) => void>();
  socket.onmessage = (message) => {
    const text = String(message.data);
    raw.push(text);
    const frame = JSON.parse(text) as ServerFrame;
    if ('stream' in frame) {
      if (frame.stream === 'events' && frame.item.kind === 'event') events.push(frame.item.event);
    } else waiting.get(frame.id as number)?.(frame);
  };
  let next = 1;
  const call = (method: string, params: unknown) =>
    new Promise<ServerFrame>((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      socket.send(JSON.stringify({ id, method, params }));
    });
  const command = (command: Command, commandId: string = randomUUID()) => call('command', { commandId, command });
  await call('auth', { token: TOKEN });
  await call('subscribe', {});
  await command({ type: 'agent.add', agent: { name: 'a', adapter: 'fake' } });
  return { engine, raw, events, command, workDir };
}

test('request.secret gives the value; it is in no frame, and a repeated commandId does not keep it', async () => {
  const answers: ToolAnswer[] = [];
  const value = `value-${randomUUID()}`;
  const { raw, events, command } = await setup(async ({ tool }) => {
    answers.push(await tool('request_secret', { label: 'api key', reason: 'to call the api' }));
    answers.push(await tool('request_secret', { label: 'pin', reason: 'to unlock' }));
    return { text: 'done', isError: false };
  });
  await command({ type: 'message.send', to: 'a', text: 'go' });
  const pending = () =>
    events.flatMap((event) => (event.type === 'request' && event.record.status === 'pending' ? [event] : []));
  await until(() => pending().length === 1);
  const first = pending()[0]!.record;
  expect(first).toMatchObject({ kind: 'secret', label: 'api key', reason: 'to call the api' });
  // Not a value: refused as malformed, and the request is still open.
  expect(await command({ type: 'request.secret', requestId: first.id, value: '' })).toMatchObject({ error: { code: 'bad_request' } });
  expect(await command({ type: 'request.answer', requestId: first.id, answers: { x: ['y'] } })).toMatchObject({
    error: { code: 'rejected' },
  });
  expect(await command({ type: 'request.secret', requestId: first.id, value }, 'same-id')).toMatchObject({
    result: { type: 'request.secret' },
  });
  // The same id again: the first outcome, nothing run again, the value nowhere in it.
  expect(await command({ type: 'request.secret', requestId: first.id, value: 'other' }, 'same-id')).toMatchObject({
    result: { type: 'request.secret' },
  });
  expect(await command({ type: 'request.secret', requestId: first.id, value }, 'another-id')).toMatchObject({
    error: { code: 'already_settled' },
  });
  await until(() => pending().length === 2);
  // Refused as a question is.
  expect(await command({ type: 'request.answer', requestId: pending()[1]!.record.id, answers: null })).toMatchObject({
    result: { type: 'request.answer' },
  });
  await until(() => events.some((event) => event.type === 'turn' && event.record.status === 'completed'));
  expect(answers.map((answer) => answer.isError)).toEqual([false, true]);
  expect(answers[0]!.text).not.toContain(value);
  expect(raw.join('\n')).not.toContain(value);
  expect(events.filter((event) => event.type === 'request' && event.record.status === 'resolved').map((event) => event.record)).toMatchObject([
    { kind: 'secret', provided: true },
    { kind: 'secret', provided: false },
  ]);
});

test('message.send with an outputSchema: the turn keeps the output; an unsupported schema is rejected', async () => {
  const { events, command } = await setup(async ({ tool }) => {
    await tool('submit_output', { json: '{"ok": true}' });
    return { text: 'done', isError: false };
  });
  const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
  expect(
    await command({ type: 'message.send', to: 'a', text: 'go', outputSchema: { type: 'string', format: 'email' } }),
  ).toMatchObject({ error: { code: 'rejected', message: expect.stringMatching(/"format" is not supported/) } });
  expect(await command({ type: 'message.send', to: 'a', text: 'go', mode: 'steer', outputSchema: schema })).toMatchObject({
    result: { type: 'message.send', delivery: 'started' },
  });
  await until(() => events.some((event) => event.type === 'turn' && event.record.status === 'completed'));
  const message = events.find((event) => event.type === 'message')!.record;
  expect(message).toMatchObject({ outputSchema: schema });
  const ended = events.find((event) => event.type === 'turn' && event.record.status === 'completed')!.record;
  expect(ended).toMatchObject({ output: { ok: true } });
});
