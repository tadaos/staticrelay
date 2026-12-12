// Task 24: defects found by the reviews of tasks 13 and 14 that were already in main before them.
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import type { BridgeCaller } from '../src/bridge.ts';
import { Engine, type UserAskSession } from '../src/engine.ts';
import { USER, type AgentAdapter, type AgentSpec, type EngineEvent, type SessionInput, type TurnResult } from '../src/types.ts';
import { approvalAsked, approvalsAsked, turnsEnded, turnsStarted } from './helpers.ts';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const claude = (...extra: string[]) => new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs'), ...extra]);
const codex = (...extra: string[]) => new CodexAdapter(process.execPath, [fixture('fake-codex.mjs'), ...extra], false);

const engines: Engine[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
});

async function setup(agent: Omit<AgentSpec, 'name'>, approvals = false) {
  const engine = new Engine({ workDir: mkdtempSync(join(tmpdir(), 'strelay-')), approvals });
  engines.push(engine);
  await engine.start();
  engine.addAgent({ name: 'a', ...agent });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  return { engine, events };
}

const log = () => join(mkdtempSync(join(tmpdir(), 'strelay-')), 'answers.jsonl');
const lines = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []);
const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

describe('codex: no answer goes out once the session is closed', () => {
  test('an approval given as the engine stops never reaches the CLI', async () => {
    for (const decision of ['accept', 'decline'] as const) {
      const file = log();
      const { engine } = await setup({ adapter: codex(`--answer-log=${file}`) }, true);
      engine.on((event) => {
        const asked = approvalAsked(event);
        if (!asked) return;
        engine.resolveApproval(asked.id, { type: decision });
        void engine.stop();
      });
      await engine.ask(USER, 'a', 'go').catch(() => {});
      await engine.stop();
      await sleep(200);
      expect(lines(file)).toEqual([]);
    }
  });

  test('an answer the host gives after close(), in the adapter, is not written', async () => {
    const file = log();
    const adapter = codex(`--answer-log=${file}`);
    let close!: () => void;
    const session = adapter.open({
      agent: 'a',
      cwd: process.cwd(),
      workDir: mkdtempSync(join(tmpdir(), 'strelay-')),
      instructions: '',
      options: {},
      mcp: { name: 'relay', url: 'http://127.0.0.1:1/mcp/x' },
      // The host decides as the session closes: the answer comes after close().
      requestApproval: async () => {
        close();
        return { type: 'accept' };
      },
    } as SessionInput);
    close = () => session.close();
    const result = await session.runTurn('go', () => {});
    expect(result.isError).toBe(true);
    await session.exited;
    expect(lines(file)).toEqual([]);
  });
});

describe('codex: a request after the end of its turn, with turn/start not answered yet', () => {
  test.each(['unanswered-done-then-legacy', 'unanswered-done-then-req'])(
    'a request that comes after turn/completed never reaches the host (%s)',
    async (action) => {
      const file = log();
      const { engine, events } = await setup({ adapter: codex(`--answer-log=${file}`) }, true);
      engine.on((event) => {
        const asked = approvalAsked(event);
        if (asked) engine.resolveApproval(asked.id, { type: 'acceptForSession' });
      });
      expect(await engine.ask(USER, 'a', action)).toBe('ok');
      await vi.waitFor(() => expect(lines(file)).toHaveLength(1));
      expect(approvalsAsked(events)).toEqual([]);
      expect(JSON.parse(lines(file)[0]!)).toEqual(
        action === 'unanswered-done-then-legacy'
          ? { decision: { denied: { rejection: 'Not a request of this session.' } } }
          : { decision: 'decline' },
      );
      // The session goes on: the next turn runs as usual.
      expect(await engine.ask(USER, 'a', 'pid')).toMatch(/^\d+$/);
    },
  );

  test('one that comes before turn/completed in the same write still goes to the host, unconfirmed, and is withdrawn', async () => {
    const file = log();
    const { engine, events } = await setup({ adapter: codex(`--answer-log=${file}`) }, true);
    expect(await engine.ask(USER, 'a', 'unanswered-legacy-then-done')).toBe('ok');
    await vi.waitFor(() => expect(lines(file)).toHaveLength(1));
    const asked = approvalsAsked(events);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.input).toHaveProperty('turnUnconfirmed');
    expect(engine.snapshot().requests[0]).toMatchObject({ status: 'expired' });
    expect(JSON.parse(lines(file)[0]!)).toEqual({ decision: { denied: { rejection: 'Not a request of this session.' } } });
  });
});

describe('codex: only an end that may be this turn\'s refuses a request with no turn', () => {
  test.each([
    ['stale-then-legacy', 'ran'],
    ['foreign-then-legacy', 'ran'],
    ['goal-then-legacy', 'denied'],
  ])('%s', async (action, answer) => {
    const { engine, events } = await setup({ adapter: codex() }, true);
    engine.on((event) => {
      const asked = approvalAsked(event);
      if (asked) engine.resolveApproval(asked.id, { type: 'accept' });
    });
    // A turn before, so that the late end names a turn known to be over.
    await engine.ask(USER, 'a', 'pid');
    expect(await engine.ask(USER, 'a', action)).toBe(answer);
    // The end of a turn known to be over, or of another thread, says nothing of this one: the
    // request reaches the host. The end of a turn not known yet may be this one's: refused.
    expect(approvalsAsked(events)).toHaveLength(answer === 'ran' ? 1 : 0);
  });
});

describe('claude: a late result does not end the next turn', () => {
  test.each(['timed', 'before-init', 'after-init'])(
    'a result of the old conversation that comes in the turn after /clear is not its result (%s)',
    async (when) => {
      const { engine, events } = await setup({
        adapter: claude(when === 'timed' ? '--late-old-result' : `--late-old-result=${when}`),
      });
      await engine.ask(USER, 'a', 'pid');
      expect(await engine.ask(USER, 'a', '/clear')).toBe('Ran /clear.');
      expect(engine.sessions()).toEqual({ a: 'session-2' });
      // Right after /clear: the late result comes while this turn runs.
      const hanging = engine.ask(USER, 'a', 'hang').then(
        (text) => text,
        (error: Error) => error.message,
      );
      await vi.waitFor(() => expect(turnsStarted(events)).toHaveLength(3));
      await sleep(150);
      expect(turnsEnded(events)).toHaveLength(2);
      expect(engine.sessions()).toEqual({ a: 'session-2' });
      engine.interrupt('a');
      expect(await hanging).not.toBe('old');
      const last = turnsEnded(events).at(-1)!;
      expect(last).toMatchObject({ status: 'interrupted', sessionId: 'session-2' });
      expect(engine.sessions()).toEqual({ a: 'session-2' });
      // The conversation goes on.
      expect(await engine.ask(USER, 'a', 'resume')).toBe('none');
      expect(engine.sessions()).toEqual({ a: 'session-2' });
    },
  );
});

/** Sessions whose turns hang until interrupted; one process serves every turn. */
function hanging() {
  const opened: SessionInput[] = [];
  const adapter: AgentAdapter = {
    kind: 'fake',
    open(input) {
      opened.push(input);
      let stop: ((result: TurnResult) => void) | undefined;
      return {
        alive: true,
        runTurn: (_prompt, onEvent) => {
          onEvent({ type: 'session', sessionId: 's-1' });
          return new Promise<TurnResult>((res) => (stop = res));
        },
        interrupt: () => stop?.({ text: 'interrupted', isError: true, interrupted: true }),
        close: () => stop?.({ text: 'closed', isError: true }),
      };
    },
  };
  return { adapter, opened };
}

describe('engine: a question of the bridge belongs to the turn it was asked in', () => {
  test('a question asked in one turn and put to the user once the next began is refused', async () => {
    let session: UserAskSession | undefined;
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const answers: unknown[] = [];
    const engine = new Engine({
      workDir: mkdtempSync(join(tmpdir(), 'strelay-')),
      approvals: true,
      onUserAsk: async (_from, _text, given) => {
        session = given;
        await gate;
        answers.push(await given!.askUser([{ id: 'q', question: 'Which?', options: [] }]));
        return 'done';
      },
    });
    engines.push(engine);
    await engine.start();
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    const { adapter, opened } = hanging();
    engine.addAgent({ name: 'a', adapter });

    const first = engine.ask(USER, 'a', 'one').catch(() => 'interrupted');
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    const secret = new URL(opened[0]!.mcp.url).pathname.split('/').at(-1)!;
    const callerFor = (engine as unknown as { callerFor(secret: string): BridgeCaller | undefined }).callerFor.bind(engine);
    const asking = callerFor(secret)!.ask(USER, 'a question');
    await vi.waitFor(() => expect(session).toBeDefined());

    // The turn that asked ends; the same session starts the next one.
    engine.interrupt('a');
    await first;
    const second = engine.ask(USER, 'a', 'two').catch(() => 'interrupted');
    await vi.waitFor(() => expect(turnsStarted(events)).toHaveLength(2));
    release();
    // Either the question is refused at once, or (the defect) it waits as a request of the second turn.
    await vi.waitFor(() => expect(answers.length + engine.snapshot().requests.length).toBeGreaterThan(0));
    expect(engine.snapshot().requests).toEqual([]);
    expect(answers).toEqual([undefined]);
    expect(await asking).toBe('done');
    engine.interrupt('a');
    await second;
  });

  test('a question put to the user within its turn is still registered in it', async () => {
    const engine = new Engine({
      workDir: mkdtempSync(join(tmpdir(), 'strelay-')),
      approvals: true,
      onUserAsk: async (_from, _text, given) => {
        const answers = await given!.askUser([{ id: 'q', question: 'Which?', options: [] }]);
        return JSON.stringify(answers);
      },
    });
    engines.push(engine);
    await engine.start();
    const events: EngineEvent[] = [];
    engine.on((event) => {
      events.push(event);
      if (event.type === 'request' && event.record.kind === 'question' && event.record.status === 'pending') {
        engine.answerQuestion(event.record.id, { q: ['yes'] });
      }
    });
    const { adapter, opened } = hanging();
    engine.addAgent({ name: 'a', adapter });
    const first = engine.ask(USER, 'a', 'one').catch(() => 'interrupted');
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    const secret = new URL(opened[0]!.mcp.url).pathname.split('/').at(-1)!;
    const callerFor = (engine as unknown as { callerFor(secret: string): BridgeCaller | undefined }).callerFor.bind(engine);
    expect(await callerFor(secret)!.ask(USER, 'a question')).toBe('{"q":["yes"]}');
    const turn = turnsStarted(events)[0]!;
    expect(engine.snapshot().requests).toEqual([expect.objectContaining({ turn: turn.id, status: 'resolved' })]);
    engine.interrupt('a');
    await first;
  });
});

describe('engine: nothing of a cancelled approval runs after stop()', () => {
  test('the interrupt that follows a cancel is dropped by stop()', async () => {
    const engine = new Engine({ approvals: true });
    engines.push(engine);
    let stop: ((result: TurnResult) => void) | undefined;
    const adapter: AgentAdapter = {
      kind: 'fake',
      open: (input) => ({
        alive: true,
        runTurn: () =>
          new Promise<TurnResult>((res) => {
            stop = res;
            void input.requestApproval?.('shell', { command: 'x' });
          }),
        interrupt: () => stop?.({ text: 'interrupted', isError: true, interrupted: true }),
        close: () => stop?.({ text: 'closed', isError: true }),
      }),
    };
    engine.addAgent({ name: 'a', adapter });
    const calls: boolean[] = [];
    let stopped = false;
    const interrupt = engine.interrupt.bind(engine);
    engine.interrupt = (...args) => {
      calls.push(stopped);
      return interrupt(...args);
    };
    let stopping: Promise<void> | undefined;
    engine.on((event) => {
      const asked = approvalAsked(event);
      if (!asked) return;
      engine.resolveApproval(asked.id, { type: 'cancel' });
      // Marked as it resolves, not when the test gets to run again.
      stopping = engine.stop().then(() => {
        stopped = true;
      });
    });
    const answer = engine.ask(USER, 'a', 'go').catch(() => 'stopped');
    await vi.waitFor(() => expect(stopping).toBeDefined());
    await stopping;
    await new Promise((res) => setImmediate(res));
    await sleep(20);
    expect(await answer).toBe('stopped');
    expect(calls).not.toContain(true);
  });

  test('the interrupt that follows a cancel never reaches a turn that began meanwhile', async () => {
    const engine = new Engine({ approvals: true });
    engines.push(engine);
    const interrupted: string[] = [];
    let stop: ((result: TurnResult) => void) | undefined;
    const adapter: AgentAdapter = {
      kind: 'fake',
      open: (input) => ({
        alive: true,
        runTurn: (prompt) =>
          new Promise<TurnResult>((res) => {
            stop = res;
            if (prompt.split('\n').at(-1) !== 'go') return;
            // As the Claude CLI does: the refusal with interrupt ends the turn by itself, at once.
            void input.requestApproval?.('shell', { command: 'x' }).then((decision) => {
              if (decision.type === 'cancel') res({ text: 'cancelled', isError: true, interrupted: true });
            });
          }),
        interrupt: () => {
          interrupted.push('interrupt');
          stop?.({ text: 'interrupted', isError: true, interrupted: true });
        },
        close: () => stop?.({ text: 'closed', isError: true }),
      }),
    };
    engine.addAgent({ name: 'a', adapter });
    const events: EngineEvent[] = [];
    engine.on((event) => {
      events.push(event);
      const asked = approvalAsked(event);
      if (asked) engine.resolveApproval(asked.id, { type: 'cancel' });
    });
    const first = engine.ask(USER, 'a', 'go').catch(() => 'cancelled');
    // Queued behind it: starts as soon as the first ends, before the next turn of the event loop.
    const second = engine.ask(USER, 'a', 'next').catch(() => 'interrupted');
    await first;
    await vi.waitFor(() => expect(turnsStarted(events)).toHaveLength(2));
    await new Promise((res) => setImmediate(res));
    await sleep(20);
    expect(interrupted).toEqual([]);
    expect(turnsEnded(events)).toHaveLength(1);
    stop?.({ text: 'done', isError: false });
    expect(await second).toBe('done');
  });

  test('without a stop, the interrupt still comes after the refusal was passed on', async () => {
    const engine = new Engine({ approvals: true });
    engines.push(engine);
    const order: string[] = [];
    let stop: ((result: TurnResult) => void) | undefined;
    const adapter: AgentAdapter = {
      kind: 'fake',
      open: (input) => ({
        alive: true,
        runTurn: () =>
          new Promise<TurnResult>((res) => {
            stop = res;
            void input.requestApproval?.('shell', { command: 'x' }).then((decision) => order.push(`decided ${decision.type}`));
          }),
        interrupt: () => {
          order.push('interrupt');
          stop?.({ text: 'interrupted', isError: true, interrupted: true });
        },
        close: () => stop?.({ text: 'closed', isError: true }),
      }),
    };
    engine.addAgent({ name: 'a', adapter });
    engine.on((event) => {
      const asked = approvalAsked(event);
      if (asked) engine.resolveApproval(asked.id, { type: 'cancel' });
    });
    await expect(engine.ask(USER, 'a', 'go')).rejects.toThrow();
    expect(order).toEqual(['decided cancel', 'interrupt']);
  });
});
