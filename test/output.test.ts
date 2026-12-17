import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test } from 'vitest';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { Engine, StateFailure } from '../src/engine.ts';
import type { JsonSchema } from '../src/schema.ts';
import { AgentFailure, USER, type EngineEvent } from '../src/types.ts';
import { bridged, callTool, until, type ToolAnswer, type TurnContext } from './bridged.ts';
import { turnsEnded } from './helpers.ts';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  dirs.push(dir);
  return dir;
};
const engines: Engine[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function open(options: ConstructorParameters<typeof Engine>[0] = {}) {
  const engine = new Engine({ workDir: tempDir(), ...options });
  engines.push(engine);
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  await engine.start();
  return { engine, events };
}

const SCHEMA: JsonSchema = {
  type: 'object',
  properties: { answer: { type: 'integer', minimum: 0 }, items: { type: 'array', items: { type: 'string' } } },
  required: ['answer'],
  additionalProperties: false,
};

/** Hands each JSON of the prompt's last line (separated by " | ") to submit_output in turn, and answers with what each got. */
function submitter() {
  const answers: ToolAnswer[] = [];
  const prompts: string[] = [];
  const { adapter, opened } = bridged(async ({ prompt, tool }: TurnContext) => {
    prompts.push(prompt);
    const line = prompt.split('\n\n[structured output]')[0]!.split('\n').at(-1)!;
    if (line === 'nothing') return { text: 'no output from me', isError: false };
    for (const json of line.split(' | ')) answers.push(await tool('submit_output', { json }));
    return { text: answers.map((answer) => (answer.isError ? 'refused' : 'accepted')).join(','), isError: false };
  }, { steer: true });
  return { adapter, opened, answers, prompts };
}

test('a valid output is stored on the turn; ask still resolves with the final text', async () => {
  const { engine, events } = await open();
  const agent = submitter();
  engine.addAgent({ name: 'a', adapter: agent.adapter });
  expect(await engine.ask(USER, 'a', '{"answer": 3, "items": ["x"]}', 'queue', { outputSchema: SCHEMA })).toBe('accepted');
  const [turn] = turnsEnded(events);
  expect(turn).toMatchObject({ status: 'completed', output: { answer: 3, items: ['x'] } });
  expect(turn!.failure).toBeUndefined();
  // Stored while the turn ran, in the same write as the turn.
  expect(events.some((event) => event.type === 'turn' && event.record.status === 'running' && 'output' in event.record)).toBe(true);
  expect(engine.snapshot().messages[0]).toMatchObject({ outputSchema: SCHEMA });
  // The agent is shown the schema and told how to deliver.
  expect(agent.prompts[0]).toContain('submit_output');
  expect(agent.prompts[0]).toContain(JSON.stringify(SCHEMA));
});

test('an output that does not fit is refused with the path and why; the agent fixes it; a second valid one replaces the first', async () => {
  const { engine, events } = await open();
  const agent = submitter();
  engine.addAgent({ name: 'a', adapter: agent.adapter });
  const text = await engine.ask(
    USER,
    'a',
    '{"answer": "three", "items": [1]} | {"answer": 1, "extra": true} | not json | {"answer": 1} | {"answer": 2}',
    'queue',
    { outputSchema: SCHEMA },
  );
  expect(text).toBe('refused,refused,refused,accepted,accepted');
  expect(agent.answers[0]!.text).toMatch(/\$\.answer: expected integer, got string/);
  expect(agent.answers[0]!.text).toMatch(/\$\.items\[0\]: expected string, got integer/);
  expect(agent.answers[1]!.text).toMatch(/\$: property "extra" is not allowed/);
  expect(agent.answers[2]!.text).toMatch(/not valid JSON/);
  expect(turnsEnded(events)[0]).toMatchObject({ status: 'completed', output: { answer: 2 } });
});

test('a turn that ends without a valid output fails as output; the asker hears why', async () => {
  const { engine, events } = await open();
  const agent = submitter();
  engine.addAgent({ name: 'a', adapter: agent.adapter });
  const failure = await engine.ask(USER, 'a', 'nothing', 'queue', { outputSchema: SCHEMA }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(AgentFailure);
  expect(failure).toMatchObject({ kind: 'output', sessionReusable: true });
  expect((failure as Error).message).toMatch(/without the structured output/);
  const [turn] = turnsEnded(events);
  expect(turn).toMatchObject({ status: 'failed', failure: { kind: 'output', sessionReusable: true } });
  expect(turn!.text).toContain('no output from me');
  expect('output' in turn!).toBe(false);

  // Only refused outputs count as none.
  await expect(engine.ask(USER, 'a', '{"answer": -1}', 'queue', { outputSchema: SCHEMA })).rejects.toMatchObject({ kind: 'output' });
  expect(agent.answers.at(-1)!.text).toMatch(/\$\.answer: must be at least 0/);
});

test('a turn that fails or is interrupted keeps its own failure', async () => {
  const { engine, events } = await open();
  const { adapter } = bridged(async () => new Promise(() => {}));
  engine.addAgent({ name: 'a', adapter });
  const asked = engine.ask(USER, 'a', 'go', 'queue', { outputSchema: SCHEMA }).catch((error: unknown) => error);
  await until(() => engine.agentRecord('a')!.busy);
  engine.interrupt('a');
  expect(await asked).toMatchObject({ kind: 'interrupted' });
  expect(turnsEnded(events)[0]).toMatchObject({ status: 'interrupted' });
});

test('an unsupported schema is refused when the message is sent, naming the keyword; nothing is stored', async () => {
  const { engine, events } = await open();
  const agent = submitter();
  engine.addAgent({ name: 'a', adapter: agent.adapter });
  const before = events.length;
  for (const [schema, why] of [
    [{ type: 'object', properties: { a: { $ref: '#/x' } } }, /\$\.properties\.a: the keyword "\$ref" is not supported/],
    [{ oneOf: [{ type: 'string' }] }, /"oneOf" is not supported/],
    [{ type: 'string', pattern: 'x' }, /"pattern" is not supported/],
    [{ type: 'string', format: 'email' }, /"format" is not supported/],
    [{ allOf: [] }, /"allOf" is not supported/],
    [{ type: 'text' }, /type must be one of/],
    [{ additionalProperties: {} }, /additionalProperties must be true or false/],
    [[], /a schema must be an object/],
  ] as Array<[unknown, RegExp]>) {
    expect(() => engine.submit('a', 'go', 'ask', 'queue', undefined, { outputSchema: schema as JsonSchema })).toThrow(why);
    await expect(engine.dispatch('a', 'go', { outputSchema: schema as JsonSchema })).rejects.toThrow(why);
    await expect(engine.ask(USER, 'a', 'go', 'queue', { outputSchema: schema as JsonSchema })).rejects.toThrow(why);
  }
  // Too large, or nested too deep.
  const big: JsonSchema = { type: 'string', description: 'x'.repeat(256 * 1024) };
  expect(() => engine.submit('a', 'go', 'ask', 'queue', undefined, { outputSchema: big })).toThrow(/bytes; the most is 262144/);
  let deep: JsonSchema = { type: 'string' };
  for (let i = 0; i < 40; i++) deep = { type: 'array', items: deep };
  expect(() => engine.submit('a', 'go', 'ask', 'queue', undefined, { outputSchema: deep })).toThrow(/nest more than 32/);
  // A command of the agent cannot take one, and only the user can ask for one.
  expect(() => engine.submit('a', '/compact', 'ask', 'queue', undefined, { outputSchema: SCHEMA })).toThrow(/command/);
  engine.addAgent({ name: 'b', adapter: agent.adapter });
  await expect(engine.ask('b', 'a', 'go', 'queue', { outputSchema: SCHEMA })).rejects.toThrow(/only a message of the user/);
  await engine.idle();
  expect(events.slice(before).filter((event) => event.type === 'message')).toEqual([]);
});

test('a message with a schema never goes into a running turn: it waits in the queue', async () => {
  const { engine, events } = await open();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const steered: string[] = [];
  const { adapter } = bridged(async ({ prompt, tool }) => {
    if (prompt.endsWith('hold')) {
      await held;
      return { text: 'first', isError: false };
    }
    await tool('submit_output', { json: '{"answer": 1}' });
    return { text: 'second', isError: false };
  }, { steer: true });
  // Takes note of any steer.
  const open_ = adapter.open.bind(adapter);
  adapter.open = (input) => {
    const session = open_(input);
    session.steer = async (text) => {
      steered.push(text);
      return true;
    };
    return session;
  };
  engine.addAgent({ name: 'a', adapter });
  const first = engine.ask(USER, 'a', 'hold');
  await until(() => engine.agentRecord('a')!.busy);
  for (const mode of ['steer', 'auto'] as const) {
    const { delivery, message } = await engine.dispatch('a', 'go', { mode, outputSchema: SCHEMA });
    expect(delivery).toBe('queued');
    expect(message.status).toBe('queued');
  }
  expect(steered).toEqual([]);
  // A queued message with a schema cannot become a command.
  const queued = engine.snapshot().messages.filter((message) => message.status === 'queued');
  expect(() => engine.editMessage(queued[0]!.id, '/compact')).toThrow(/structured output/);
  expect(engine.editMessage(queued[0]!.id, 'go on')).toBe(true);
  release();
  expect(await first).toBe('first');
  await engine.idle();
  expect(turnsEnded(events).map((turn) => [turn.status, turn.output])).toEqual([
    ['completed', undefined],
    ['completed', { answer: 1 }],
    ['completed', { answer: 1 }],
  ]);
});

test('submit_output is refused in a turn whose message asked for no schema, and between turns', async () => {
  const { engine, events } = await open();
  const agent = submitter();
  engine.addAgent({ name: 'a', adapter: agent.adapter });
  expect(await engine.ask(USER, 'a', '{"answer": 1}')).toBe('refused');
  expect(agent.answers[0]!.text).toMatch(/only for a turn whose message asks for structured output/);
  expect('output' in turnsEnded(events)[0]!).toBe(false);
  const between = await callTool(agent.opened[0]!.mcp.url, 'submit_output', { json: '{"answer": 1}' });
  expect(between).toMatchObject({ isError: true, text: expect.stringMatching(/only for a turn|no turn was running/) });
});

test('submit_output called as the turn ends, or after it, changes nothing', async () => {
  const { engine, events } = await open();
  let url = '';
  let late: Promise<ToolAnswer> | undefined;
  const { adapter } = bridged(async ({ input, tool }) => {
    url = input.mcp.url;
    // Called, and the turn ends before the engine hears of it.
    late = tool('submit_output', { json: '{"answer": 5}' });
    return { text: 'done', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  await expect(engine.ask(USER, 'a', 'go', 'queue', { outputSchema: SCHEMA })).rejects.toMatchObject({ kind: 'output' });
  expect((await late!).isError).toBe(true);
  expect(await callTool(url, 'submit_output', { json: '{"answer": 5}' })).toMatchObject({ isError: true });
  expect(turnsEnded(events)).toHaveLength(1);
  expect('output' in turnsEnded(events)[0]!).toBe(false);
  expect(events.filter((event) => event.type === 'turn' && 'output' in event.record)).toEqual([]);
});

test('an output whose write fails: the agent is refused and the asker gets the StateFailure', async () => {
  const dbPath = join(tempDir(), 'state.db');
  const { engine, events } = await open({ dbPath });
  const answers: ToolAnswer[] = [];
  const { adapter } = bridged(async ({ tool }) => {
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TRIGGER fail_writes BEFORE INSERT ON records WHEN NEW.type = 'turn' AND json_extract(NEW.data, '$.output') IS NOT NULL BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    db.close();
    // The engine shuts down at once: the answer may not get out before the bridge closes.
    answers.push(await tool('submit_output', { json: '{"answer": 1}' }).catch((error: Error) => ({ isError: true, text: error.message })));
    return new Promise(() => {});
  });
  engine.addAgent({ name: 'a', adapter });
  await expect(engine.ask(USER, 'a', 'go', 'queue', { outputSchema: SCHEMA })).rejects.toBeInstanceOf(StateFailure);
  await engine.stop();
  // Whatever got out before the bridge closed is a refusal; nothing of the output was stored or told.
  for (const answer of answers) expect(answer.isError).toBe(true);
  expect(events.some((event) => event.type === 'turn' && 'output' in event.record)).toBe(false);
});

test.each(['claude', 'codex'])('%s: the agent hands its output through the engine\'s MCP server', async (kind) => {
  const { engine, events } = await open();
  engine.addAgent({
    name: 'a',
    adapter:
      kind === 'claude'
        ? new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs')])
        : new CodexAdapter(process.execPath, [fixture('fake-codex.mjs')], false),
  });
  expect(await engine.ask(USER, 'a', 'output {"answer": 7}', 'queue', { outputSchema: SCHEMA })).toBe('accepted');
  expect(turnsEnded(events)[0]).toMatchObject({ status: 'completed', output: { answer: 7 } });
}, 30_000);

test('submit_output is declared read-only, so that a CLI in plan mode lets it through without asking', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const { engine } = await open();
  const tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }> = [];
  const { adapter } = bridged(async ({ input }) => {
    const client = new Client({ name: 'test', version: '0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(input.mcp.url)));
    tools.push(...(await client.listTools()).tools);
    await client.close();
    return { text: 'ok', isError: false };
  });
  engine.addAgent({ name: 'a', adapter });
  await engine.ask(USER, 'a', 'go');
  expect(tools.find((tool) => tool.name === 'submit_output')?.annotations?.readOnlyHint).toBe(true);
  expect(tools.map((tool) => tool.name).sort()).toEqual([
    'ask',
    'cancel_schedule',
    'delegate',
    'list_agents',
    'list_models',
    'list_schedules',
    'request_secret',
    'schedule_message',
    'send',
    'submit_output',
    'task_cancel',
    'task_status',
  ]);
});
