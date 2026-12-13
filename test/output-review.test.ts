// What the review of task 19 (part A, structured output) found, one test each.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { BridgeCaller } from '../src/bridge.ts';
import { Engine } from '../src/engine.ts';
import { checkSchema, validate, type JsonSchema } from '../src/schema.ts';
import { USER, type EngineEvent, type SessionInput, type TaskRecord, type TurnResult } from '../src/types.ts';
import { bridged, callTool, until, type ToolAnswer } from './bridged.ts';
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

/** The bridge as the session at `url` reaches it, taken now: what a call that arrives now gets. */
const callerAt = (engine: Engine, input: SessionInput): BridgeCaller =>
  (engine as unknown as { callerFor(secret: string): BridgeCaller }).callerFor(new URL(input.mcp.url).pathname.split('/').at(-1)!);

/** Turns that wait until `release(i)`; each knows its prompt. */
function holding() {
  const releases: Array<() => void> = [];
  const { adapter, opened } = bridged(
    () =>
      new Promise<TurnResult>((resolve) => {
        releases.push(() => resolve({ text: 'done', isError: false }));
      }),
  );
  return { adapter, opened, releases };
}

test('1: a bridge call belongs to the turn it reached the bridge in; once that turn is over it is refused', async () => {
  const { engine, events } = await open({ approvals: true, secretRequests: true });
  const { adapter, opened, releases } = holding();
  engine.addAgent({ name: 'a', adapter });
  engine.addAgent({ name: 'b', adapter });
  const first = engine.ask(USER, 'a', 'one', 'queue', { outputSchema: NUMBER }).catch((error: Error) => error);
  const second = engine.ask(USER, 'a', 'two', 'queue', { outputSchema: NUMBER }).catch((error: Error) => error);
  await until(() => releases.length === 1);
  // Arrived during the first turn, acting during the second.
  const late = callerAt(engine, opened[0]!);
  releases[0]!();
  await first;
  await until(() => releases.length === 2);
  expect(() => late.submitOutput('{"n": 3}')).toThrow(/the turn this call was made in is over/);
  await expect(late.requestSecret('k', 'r')).rejects.toThrow(/the turn this call was made in is over/);
  expect(() => late.delegate({ task: 'x', agent: 'b' })).toThrow(/the turn this call was made in is over/);
  // A call that arrives now belongs to the second turn.
  expect(callerAt(engine, opened[0]!).submitOutput('{"n": 4}')).toMatch(/accepted/);
  releases[1]!();
  await second;
  expect(turnsEnded(events).map((turn) => [turn.status, turn.output])).toEqual([
    ['failed', undefined],
    ['completed', { n: 4 }],
  ]);
  expect(events.some((event) => event.type === 'request' || event.type === 'task')).toBe(false);
});

test('2: a number JSON cannot carry back (1e309) is refused with its path; what is stored is what was checked', async () => {
  expect(validate(JSON.parse('{"n": 1e309}'), NUMBER)).toEqual(['$.n: Infinity is not a finite number']);
  expect(validate(JSON.parse('[1, {"x": [-1e400]}]'), {})).toEqual(['$[1].x[0]: -Infinity is not a finite number']);
  const { engine, events } = await open();
  const answers: ToolAnswer[] = [];
  const { adapter } = bridged(async ({ tool }) => {
    answers.push(await tool('submit_output', { json: '{"n": 1e309}' }));
    return { text: 'done', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  await expect(engine.ask(USER, 'a', 'go', 'queue', { outputSchema: NUMBER })).rejects.toMatchObject({ kind: 'output' });
  expect(answers[0]).toMatchObject({ isError: true, text: expect.stringContaining('$.n: Infinity is not a finite number') });
  expect(events.some((event) => event.type === 'turn' && 'output' in event.record)).toBe(false);
});

test('3: the engine keeps its own copy of a schema; changing the caller\'s object afterwards changes nothing', async () => {
  const { engine, events } = await open();
  const { adapter, opened, releases } = holding();
  engine.addAgent({ name: 'a', adapter });
  engine.addAgent({ name: 'b', adapter });
  const hold = engine.ask(USER, 'a', 'hold');
  await until(() => releases.length === 1);
  const schemas: JsonSchema[] = [structuredClone(NUMBER), structuredClone(NUMBER), structuredClone(NUMBER)];
  engine.submit('a', 'one', 'ask', 'queue', undefined, { outputSchema: schemas[0] });
  const two = engine.dispatch('a', 'two', { outputSchema: schemas[1] });
  const task = engine.delegate('a', 'three', { outputSchema: schemas[2] });
  for (const schema of schemas) (schema.properties as { n: { type: string } }).n.type = 'string';
  await two;
  releases[0]!();
  await hold;
  for (let i = 1; i <= 3; i++) {
    await until(() => releases.length === i + 1);
    const caller = callerAt(engine, opened[0]!);
    expect(() => caller.submitOutput('{"n": "x"}')).toThrow(/\$\.n: expected number, got string/);
    expect(caller.submitOutput('{"n": 1}')).toMatch(/accepted/);
    releases[i]!();
  }
  await engine.idle();
  const queued = engine.snapshot().messages.filter((message) => message.outputSchema);
  expect(queued.map((message) => message.outputSchema)).toEqual([NUMBER, NUMBER, NUMBER]);
  expect(JSON.stringify(engine.snapshot().messages)).not.toContain('"string"');
  expect(turnsEnded(events).slice(1).map((turn) => turn.output)).toEqual([{ n: 1 }, { n: 1 }, { n: 1 }]);
  expect(engine.snapshot().tasks?.find((record: TaskRecord) => record.id === task.id)).toMatchObject({ output: { n: 1 } });
});

test('4a: submit_output after the task was cancelled is refused; the turn and the task stay without output', async () => {
  const { engine, events } = await open();
  const { adapter, opened, releases } = holding();
  engine.addAgent({ name: 'a', adapter });
  const task = engine.delegate('a', 'go', { outputSchema: NUMBER });
  await until(() => releases.length === 1);
  const caller = callerAt(engine, opened[0]!);
  const cancelled = engine.cancelTask(task.id);
  expect(() => caller.submitOutput('{"n": 3}')).toThrow(/ending or being stopped/);
  releases[0]!();
  expect(await cancelled).toMatchObject({ status: 'cancelled' });
  await engine.idle();
  const ended = events.filter((event) => event.type === 'task').at(-1)!.record as TaskRecord;
  expect('output' in ended).toBe(false);
  expect(turnsEnded(events)[0]).toMatchObject({ status: 'interrupted' });
  expect('output' in turnsEnded(events)[0]!).toBe(false);
});

test('4b: submit_output after the adapter gave its result is refused, also while a steer is still being decided', async () => {
  const { engine, events } = await open();
  let decideSteer!: (ok: boolean) => void;
  let caller: BridgeCaller | undefined;
  let input: SessionInput | undefined;
  let finish!: () => void;
  const { adapter } = bridged(async ({ input: given }) => {
    input = given;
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
  const asked = engine.ask(USER, 'a', 'go', 'queue', { outputSchema: NUMBER }).catch((error: Error) => error);
  await until(() => input !== undefined);
  const steered = engine.dispatch('a', 'more', { mode: 'steer' });
  await until(() => decideSteer !== undefined);
  caller = callerAt(engine, input!);
  finish();
  // The adapter gave its result; the turn waits for the steer's answer.
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(() => caller!.submitOutput('{"n": 3}')).toThrow(/ending or being stopped/);
  decideSteer(true);
  await steered;
  expect(await asked).toMatchObject({ kind: 'output' });
  expect(events.some((event) => event.type === 'turn' && 'output' in event.record)).toBe(false);
});

test('5: an interrupted turn whose adapter answers with text is interrupted, not a failure for lack of output', async () => {
  const { engine, events } = await open();
  const { adapter } = bridged(async () => new Promise(() => {}));
  const openSession = adapter.open.bind(adapter);
  adapter.open = (given) => {
    const session = openSession(given);
    let answer: ((result: TurnResult) => void) | undefined;
    session.runTurn = (_prompt, onEvent) =>
      new Promise((resolve) => {
        onEvent({ type: 'session', sessionId: 's-1' });
        answer = resolve;
      });
    // Answers with text when asked to stop.
    session.interrupt = () => answer?.({ text: 'stopped here', isError: false });
    return session;
  };
  engine.addAgent({ name: 'a', adapter });
  const asked = engine.ask(USER, 'a', 'go', 'queue', { outputSchema: NUMBER }).catch((error: unknown) => error);
  await until(() => engine.agentRecord('a')!.busy);
  engine.interrupt('a');
  expect(await asked).toMatchObject({ kind: 'interrupted' });
  expect(turnsEnded(events)[0]).toMatchObject({ status: 'interrupted', failure: { kind: 'interrupted' } });
});

test('6: the work bound counts equality, enum options and required names', () => {
  const zeros = (end: number) => [...Array(59).fill(0), end];
  const options = Array.from({ length: 60 }, (_, i) => zeros(i + 1));
  // Each item fits only the last option: every option is compared, node by node.
  const value = Array.from({ length: 60 }, () => zeros(60));
  expect(JSON.stringify(options).length).toBeLessThan(8 * 1024);
  expect(validate(value, checkSchema({ items: { enum: options } }))).toEqual(['$: the value is too large to check against this schema']);
  expect(validate(value, checkSchema({ items: { const: zeros(1) } }))).toHaveLength(10);
  const names = Array.from({ length: 30_000 }, (_, i) => `k${i}`);
  // Every name is there: each one is looked up, and that is work too.
  const full = Object.fromEntries(names.map((name) => [name, 1]));
  expect(validate(Array(10).fill(full), checkSchema({ items: { required: names } }))).toEqual([
    '$: the value is too large to check against this schema',
  ]);
});

test('7a: a schema from the bridge or a client is checked as it came: "__proto__" and the like are refused before anything is stored', async () => {
  const { engine, events } = await open();
  const answers: ToolAnswer[] = [];
  const { adapter } = bridged(async ({ prompt, tool }) => {
    if (prompt.endsWith('delegate')) {
      for (const text of ['{"type":"object","__proto__":{"x":1}}', '{"constructor":{}}', '{"prototype":1}']) {
        answers.push(await tool('delegate', { task: 'x', agent: 'b', outputSchema: JSON.parse(text) }));
      }
    }
    return { text: 'ok', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  engine.addAgent({ name: 'b', adapter });
  await engine.ask(USER, 'a', 'delegate');
  expect(answers.map((answer) => answer.text)).toEqual([
    expect.stringMatching(/the keyword "__proto__" is not supported/),
    expect.stringMatching(/the keyword "constructor" is not supported/),
    expect.stringMatching(/the keyword "prototype" is not supported/),
  ]);
  expect(() => engine.delegate('b', 'x', { outputSchema: JSON.parse('{"__proto__":{}}') })).toThrow(/"__proto__" is not supported/);
  expect(() => engine.submit('b', 'x', 'ask', 'queue', undefined, { outputSchema: JSON.parse('{"__proto__":{}}') })).toThrow(
    /"__proto__" is not supported/,
  );
  expect(events.some((event) => event.type === 'task' || (event.type === 'message' && event.record.text === 'x'))).toBe(false);
});

test('7b: the schema is checked first, before a refusal for another reason is stored', async () => {
  const { engine, events } = await open();
  const { adapter } = bridged(async () => ({ text: 'ok', isError: false }));
  engine.addAgent({ name: 'a', adapter });
  await new Promise((resolve) => setImmediate(resolve));
  const before = events.length;
  await expect(engine.ask(USER, USER, 'x', 'queue', { outputSchema: { $ref: '#' } })).rejects.toThrow(/"\$ref" is not supported/);
  await expect(engine.ask(USER, 'nobody', 'x', 'queue', { outputSchema: { $ref: '#' } })).rejects.toThrow(/"\$ref" is not supported/);
  expect(() => engine.submit('nobody', 'x', 'ask', 'queue', undefined, { outputSchema: { $ref: '#' } })).toThrow(/"\$ref"/);
  expect(() => engine.delegate('nobody', 'x', { outputSchema: { $ref: '#' } })).toThrow(/"\$ref"/);
  await engine.idle();
  expect(events.slice(before)).toEqual([]);
});

test('8: no message of the checker repeats a value past a short cut, and a refusal has a ceiling', async () => {
  const big = 'z'.repeat(16 * 1024);
  const problems = validate('y', checkSchema({ const: big }));
  expect(problems).toHaveLength(1);
  expect(problems[0]!.length).toBeLessThan(120);
  expect(validate('y', checkSchema({ enum: [big, big] }))[0]!.length).toBeLessThan(120);
  expect(validate({ [big]: 1 }, checkSchema({ additionalProperties: false }))[0]!.length).toBeLessThan(200);
  expect(validate({}, checkSchema({ required: [big] }))[0]!.length).toBeLessThan(200);
  expect(validate({ [big]: 'x' }, checkSchema({ properties: { [big]: { type: 'number' } } }))[0]!.length).toBeLessThan(300);
  expect(() => checkSchema({ [big]: 1 })).toThrow(/^.{0,200}$/s);

  const { engine } = await open();
  const answers: ToolAnswer[] = [];
  const { adapter } = bridged(async ({ tool }) => {
    answers.push(await tool('submit_output', { json: JSON.stringify(Array(50).fill({ [big.slice(0, 2000)]: big.slice(0, 2000) })) }));
    answers.push(await tool('submit_output', { json: `"${big}` }));
    return { text: 'done', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  await engine.ask(USER, 'a', 'go', 'queue', { outputSchema: { type: 'array', items: { additionalProperties: false } } }).catch(() => {});
  for (const answer of answers) {
    expect(answer.isError).toBe(true);
    expect(answer.text.length).toBeLessThan(4000);
  }
  void callTool;
});
