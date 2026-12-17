// What the second review of task 19 (part A, structured output) found, one test each.
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { BridgeCaller } from '../src/bridge.ts';
import { Engine } from '../src/engine.ts';
import { checkSchema, validate, type JsonSchema } from '../src/schema.ts';
import { USER, type AgentAdapter, type EngineEvent, type SessionInput, type TurnResult } from '../src/types.ts';
import { bridged, until } from './bridged.ts';
import { turnsEnded } from './helpers.ts';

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

const NUMBER: JsonSchema = { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false };

const callerAt = (engine: Engine, input: SessionInput): BridgeCaller =>
  (engine as unknown as { callerFor(secret: string): BridgeCaller }).callerFor(new URL(input.mcp.url).pathname.split('/').at(-1)!);

/**
 * A tool call to the bridge over HTTP whose headers go out now and whose body
 * goes out when `send` is called, as a slow client's would. Resolves with the raw answer.
 */
function slowCall(url: string, name: string, args: Record<string, unknown>) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return slowRaw(url, body);
}

function slowRaw(url: string, body: string) {
  const req = request(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'content-length': Buffer.byteLength(body),
    },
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

/** Turns that wait until released; each one's session input is kept. */
function holding() {
  const releases: Array<() => void> = [];
  const { adapter, opened } = bridged(
    () => new Promise<TurnResult>((resolve) => releases.push(() => resolve({ text: 'done', isError: false }))),
  );
  return { adapter, opened, releases };
}

test('1: a call whose headers came between turns belongs to no turn: it writes nothing in the next one', async () => {
  const { engine, events } = await open();
  const { adapter, opened, releases } = holding();
  engine.addAgent({ name: 'a', adapter });
  engine.addAgent({ name: 'b', adapter });
  const first = engine.ask(USER, 'a', 'one');
  await until(() => releases.length === 1);
  releases[0]!();
  await first;
  // Between turns: the headers go out now.
  const url = opened[0]!.mcp.url;
  const output = slowCall(url, 'submit_output', { json: '{"n": 3}' });
  const delegated = slowCall(url, 'delegate', { task: 'x', agent: 'b' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  const second = engine.ask(USER, 'a', 'two', 'queue', { outputSchema: NUMBER }).catch((error: Error) => error);
  await until(() => releases.length === 2);
  output.send();
  delegated.send();
  expect(await output.answer).toMatch(/no turn was running when this call came in/);
  expect(await delegated.answer).toMatch(/no turn was running when this call came in/);
  releases[1]!();
  expect(await second).toMatchObject({ kind: 'output' });
  expect(events.some((event) => event.type === 'task' || (event.type === 'turn' && 'output' in event.record))).toBe(false);
});

test('2: once the adapter gave its result, submit_output is refused, before the engine resumes', async () => {
  const { engine, events } = await open();
  let input: SessionInput | undefined;
  let finish!: () => void;
  let running: Promise<TurnResult> | undefined;
  const adapter: AgentAdapter = {
    kind: 'fake',
    open(given) {
      input = given;
      return {
        alive: true,
        runTurn: (_prompt, onEvent) => {
          onEvent({ type: 'session', sessionId: 's-1' });
          running = new Promise<TurnResult>((resolve) => (finish = () => resolve({ text: 'done', isError: false })));
          return running;
        },
        interrupt() {},
        close() {},
      };
    },
  };
  engine.addAgent({ name: 'a', adapter });
  const asked = engine.ask(USER, 'a', 'go', 'queue', { outputSchema: NUMBER }).catch((error: Error) => error);
  await until(() => running !== undefined);
  const caller = callerAt(engine, input!);
  finish();
  await running;
  // The engine has the result but has not resumed its turn yet.
  expect(() => caller.submitOutput('{"n": 1}')).toThrow(/ending or being stopped/);
  expect(() => caller.delegate({ task: 'x', agent: 'a' })).toThrow(/ending or being stopped|yourself/);
  expect(await asked).toMatchObject({ kind: 'output' });
  expect(turnsEnded(events)[0]).toMatchObject({ status: 'failed' });
});

test('3a: a number that is not finite in a schema is refused as it came, at any depth', async () => {
  expect(() => checkSchema({ const: { n: Infinity } })).toThrow(/outputSchema at \$\.const\.n: Infinity is not a finite number/);
  expect(() => checkSchema({ enum: [1, -Infinity] })).toThrow(/\$\.enum\[1\]: -Infinity/);
  expect(() => checkSchema({ minimum: NaN })).toThrow(/\$\.minimum: NaN/);
  expect(() => checkSchema({ default: Infinity })).toThrow(/\$\.default: Infinity/);
  // Through the bridge, as JSON text: 1e309 parses to Infinity.
  const { engine, events } = await open();
  const { adapter, opened, releases } = holding();
  engine.addAgent({ name: 'a', adapter });
  engine.addAgent({ name: 'b', adapter });
  const asked = engine.ask(USER, 'a', 'one');
  await until(() => releases.length === 1);
  const call = slowRaw(
    opened[0]!.mcp.url,
    '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"delegate","arguments":{"task":"x","agent":"b","outputSchema":{"const":{"n":1e309}}}}}',
  );
  call.send();
  expect(await call.answer).toMatch(/Infinity is not a finite number/);
  releases[0]!();
  await asked;
  expect(events.some((event) => event.type === 'task')).toBe(false);
});

test('3b: -0 is taken as 0, and checked as the 0 that is stored', async () => {
  const { engine, events } = await open();
  const { adapter, opened, releases } = holding();
  engine.addAgent({ name: 'a', adapter });
  const asked = engine.ask(USER, 'a', 'go', 'queue', { outputSchema: NUMBER });
  await until(() => releases.length === 1);
  expect(callerAt(engine, opened[0]!).submitOutput('{"n": -0}')).toMatch(/accepted/);
  releases[0]!();
  await asked;
  const stored = events.find((event) => event.type === 'turn' && 'output' in event.record)!.record as { output: { n: number } };
  expect(Object.is(stored.output.n, 0)).toBe(true);
});

test('4: the engine\'s copy of a schema is frozen all the way: what it hands out cannot change it', async () => {
  const { engine } = await open();
  const prompts: string[] = [];
  const { adapter, opened } = bridged(async ({ prompt }) => {
    prompts.push(prompt);
    if (prompt.endsWith('hold')) await new Promise<void>((resolve) => (release = resolve));
    return { text: 'ok', isError: false };
  });
  let release!: () => void;
  engine.addAgent({ name: 'a', adapter });
  const hold = engine.ask(USER, 'a', 'hold');
  await until(() => prompts.length === 1);
  const { message } = await engine.dispatch('a', 'two', { outputSchema: NUMBER });
  const schema = message.outputSchema as { properties: { n: { type: string } } };
  expect(Object.isFrozen(schema) && Object.isFrozen(schema.properties) && Object.isFrozen(schema.properties.n)).toBe(true);
  expect(() => {
    schema.properties.n.type = 'string';
  }).toThrow(TypeError);
  const queued = engine.submit('a', 'three', 'ask', 'queue', undefined, { outputSchema: NUMBER });
  expect(() => {
    (queued.outputSchema as { type: string }).type = 'array';
  }).toThrow(TypeError);
  release();
  await hold;
  await until(() => prompts.length === 3);
  await engine.idle();
  expect(prompts[1]).toContain(JSON.stringify(NUMBER));
  expect(callerAt(engine, opened[0]!)).toBeDefined();
  expect(engine.snapshot().messages.filter((m) => m.outputSchema).map((m) => m.outputSchema)).toEqual([NUMBER, NUMBER]);
});

test('5: every property walked counts against the work bound, also when anyOf walks the same object again', () => {
  const big = Object.fromEntries(Array.from({ length: 8000 }, (_, i) => [`k${i}`, i]));
  const branches = [...Array.from({ length: 40 }, (_, i) => ({ const: { only: i } })), {}];
  expect(validate(big, checkSchema({ anyOf: branches }))).toEqual(['$: the value is too large to check against this schema']);
  // A walk that fits is still taken.
  expect(validate(big, checkSchema({ anyOf: [{ const: { only: 0 } }, {}] }))).toEqual([]);
});

test('6: the path of a schema error has a ceiling, and the keyword and the reason stay', () => {
  let schema: JsonSchema = { type: 'string', pattern: 'x' };
  for (let i = 0; i < 8; i++) schema = { properties: { [`${'p'.repeat(79)}${i}`]: schema } };
  let message = '';
  try {
    checkSchema(schema);
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toMatch(/the keyword "pattern" is not supported$/);
  expect(message.length).toBeLessThanOrEqual(300);
  expect(message).toMatch(/^outputSchema at \$\.properties/);
});
