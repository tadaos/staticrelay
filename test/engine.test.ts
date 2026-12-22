import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test, vi } from 'vitest';
import type { BridgeCaller } from '../src/bridge.ts';
import { Engine, MAX_CONVERSATIONS, WAKE_RESULT_BYTES } from '../src/engine.ts';
import { createRenderer } from '../src/render.ts';
import {
  type AdapterCapabilities,
  type TaskRecord,
  AgentFailure,
  USER,
  type AgentAdapter,
  type AgentSession,
  type EngineEvent,
  type SessionInput,
  type TurnResult,
  type TurnRecord,
  type AdapterEvent,
  type TextDelta,
  type MessageRecord,
} from '../src/types.ts';

import { approvalAsked, items, questionAsked, questionsAsked, turnsEnded, turnsStarted } from './helpers.ts';

type TurnInput = SessionInput & { prompt: string };

/** Adapter whose behavior is a plain function, so the engine runs without any CLI. */
function scripted(run: (input: TurnInput) => Promise<string>): AgentAdapter {
  return {
    kind: 'fake',
    open: (input) => ({
      alive: true,
      async runTurn(prompt, onEvent) {
        onEvent({ type: 'session', sessionId: `s-${input.agent}` });
        return { text: await run({ ...input, prompt }), isError: false };
      },
      interrupt() {},
      close() {},
    }),
  };
}

/**
 * Adapter with observable sessions. The last line of the prompt picks the turn:
 * "hang" ends only when interrupted, "deaf" never ends, "die" kills the
 * session, anything else is echoed.
 */
function live() {
  const opens: SessionInput[] = [];
  const sessions: Array<{ alive: boolean; closed: boolean }> = [];
  const adapter: AgentAdapter = {
    kind: 'fake',
    open(input) {
      opens.push(input);
      let stop: ((result: TurnResult) => void) | undefined;
      const sessionId = input.sessionId ?? `s-${opens.length}`;
      const session = {
        alive: true,
        closed: false,
        runTurn(prompt: string) {
          const action = prompt.split('\n').at(-1)!;
          return new Promise<TurnResult>((res) => {
            if (action === 'hang') stop = res;
            else if (action === 'die') {
              session.alive = false;
              res({ sessionId, text: 'process died', isError: true });
            } else if (action !== 'deaf') res({ sessionId, text: action, isError: false });
          });
        },
        interrupt() {
          stop?.({ sessionId, text: 'interrupted', isError: true, interrupted: true });
          stop = undefined;
        },
        close() {
          session.closed = true;
          session.alive = false;
        },
      };
      sessions.push(session);
      return session;
    },
  };
  return { adapter, opens, sessions };
}

const tick = (ms = 5) => new Promise((res) => setTimeout(res, ms));
/** Lets the listeners get what was already done: they hear of it once the work under way is over. */
const handedOut = () => new Promise<void>((res) => queueMicrotask(res));

test('ask delivers a framed prompt and returns the final answer', async () => {
  const engine = new Engine();
  const prompts: string[] = [];
  engine.addAgent({
    name: 'a',
    adapter: scripted(async (input) => {
      prompts.push(input.prompt);
      return `b said: ${await engine.ask('a', 'b', 'ping')}`;
    }),
  });
  engine.addAgent({
    name: 'b',
    adapter: scripted(async (input) => {
      prompts.push(input.prompt);
      return 'pong';
    }),
  });

  expect(await engine.ask(USER, 'a', 'go')).toBe('b said: pong');
  expect(prompts).toEqual(['[relay from=user kind=ask]\ngo', '[relay from=a kind=ask]\nping']);
  expect(engine.sessions()).toEqual({ a: 's-a', b: 's-b' });
});

test('an agent runs one turn at a time, in arrival order', async () => {
  const engine = new Engine();
  let concurrent = 0;
  let peak = 0;
  const seen: string[] = [];
  engine.addAgent({
    name: 'a',
    adapter: scripted(async (input) => {
      peak = Math.max(peak, ++concurrent);
      await tick();
      concurrent--;
      seen.push(input.prompt.split('\n')[1]!);
      return 'done';
    }),
  });

  await Promise.all(['1', '2', '3'].map((n) => engine.ask(USER, 'a', n)));
  expect(peak).toBe(1);
  expect(seen).toEqual(['1', '2', '3']);
});

test('asking back an agent that is waiting on you is refused instead of deadlocking', async () => {
  const engine = new Engine();
  let refusal = '';
  engine.addAgent({ name: 'a', adapter: scripted(async () => engine.ask('a', 'b', 'q')) });
  engine.addAgent({ name: 'b', adapter: scripted(async () => engine.ask('b', 'c', 'q')) });
  engine.addAgent({
    name: 'c',
    adapter: scripted(async () => {
      await engine.ask('c', 'a', 'q').catch((error: Error) => (refusal = error.message));
      return 'c done';
    }),
  });

  expect(await engine.ask(USER, 'a', 'go')).toBe('c done');
  expect(refusal).toMatch(/waiting for an answer from you/);
});

test('send does not block the sender and idle() waits for the receiver', async () => {
  const engine = new Engine();
  const order: string[] = [];
  engine.addAgent({
    name: 'a',
    adapter: scripted(async () => {
      engine.send('a', 'b', 'fyi');
      order.push('a returned');
      return 'ok';
    }),
  });
  engine.addAgent({
    name: 'b',
    adapter: scripted(async () => {
      await tick(20);
      order.push('b finished');
      return '';
    }),
  });

  await engine.ask(USER, 'a', 'go');
  await engine.idle();
  expect(order).toEqual(['a returned', 'b finished']);
});

test('the turn budget stops an endless ping-pong', async () => {
  const engine = new Engine({ maxTurns: 6 });
  const bounce = (self: string, other: string) =>
    scripted(async () => {
      try {
        engine.send(self, other, 'again');
      } catch {
        // Budget exhausted.
      }
      return '';
    });
  engine.addAgent({ name: 'a', adapter: bounce('a', 'b') });
  engine.addAgent({ name: 'b', adapter: bounce('b', 'a') });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));

  await engine.ask(USER, 'a', 'start');
  await engine.idle();
  expect(turnsStarted(events)).toHaveLength(6);
  expect(events.some((e) => e.type === 'message' && e.record.status === 'rejected')).toBe(true);
});

test('a failing turn rejects the ask and leaves the agent usable', async () => {
  const engine = new Engine();
  let calls = 0;
  engine.addAgent({
    name: 'a',
    adapter: scripted(async () => {
      if (++calls === 1) throw new Error('boom');
      return 'fine';
    }),
  });

  await expect(engine.ask(USER, 'a', '1')).rejects.toThrow(/a failed: boom/);
  expect(await engine.ask(USER, 'a', '2')).toBe('fine');
});

test('an approval waits for the host and is denied if the turn ends first', async () => {
  const engine = new Engine({ approvals: true });
  const decisions: string[] = [];
  let session: TurnInput | undefined;
  engine.addAgent({
    name: 'a',
    adapter: scripted(async (input) => {
      session = input;
      decisions.push((await input.requestApproval!('Write', { path: 'x' })).type);
      // Left pending on purpose: the turn ends without an answer.
      void input.requestApproval!('Bash', {}).then((d) => decisions.push(d.type));
      void input.requestUserInput!([]).then((answers) => decisions.push(String(answers)));
      return 'done';
    }),
  });
  engine.on((event) => {
    const asked = approvalAsked(event);
    if (asked?.tool === 'Write') setTimeout(() => engine.resolveApproval(asked.id, { type: 'accept' }), 5);
  });

  await engine.ask(USER, 'a', 'go');
  await tick();
  expect(decisions).toEqual(['accept', 'decline', 'undefined']);
  // Nothing is asked outside a turn.
  expect(await session!.requestApproval!('Bash', {})).toMatchObject({ type: 'decline' });
});

test('what was accepted for the session is not asked again', async () => {
  const engine = new Engine({ approvals: true });
  engine.addAgent({
    name: 'a',
    adapter: scripted(async (input) => {
      const ask = async (tool: string, detail: unknown) => (await input.requestApproval!(tool, detail)).type;
      return [
        await ask('Bash', { command: 'ls' }),
        await ask('Bash', { command: 'ls' }),
        await ask('Bash', { command: 'rm x' }),
      ].join(' ');
    }),
  });
  const asked: unknown[] = [];
  engine.on((event) => {
    const request = approvalAsked(event);
    if (!request) return;
    asked.push(request.input);
    engine.resolveApproval(request.id, { type: asked.length === 1 ? 'acceptForSession' : 'decline' });
  });

  expect(await engine.ask(USER, 'a', 'go')).toBe('acceptForSession accept decline');
  expect(asked).toEqual([{ command: 'ls' }, { command: 'rm x' }]);
  // It holds in later turns too.
  expect(await engine.ask(USER, 'a', 'go')).toBe('accept accept decline');
});

test("an agent's questions reach the host and the answers go back", async () => {
  const engine = new Engine({ approvals: true });
  engine.addAgent({
    name: 'a',
    adapter: scripted(async (input) =>
      JSON.stringify(await input.requestUserInput!([{ id: 'q', question: 'Which?', options: [{ label: 'A' }] }])),
    ),
  });
  const events: EngineEvent[] = [];
  engine.on((event) => {
    events.push(event);
    const asked = questionAsked(event);
    if (asked) engine.answerQuestion(asked.id, { q: ['A'] });
  });

  expect(await engine.ask(USER, 'a', 'go')).toBe('{"q":["A"]}');
  expect(questionsAsked(events)[0]).toMatchObject({
    agent: 'a',
    questions: [{ id: 'q', question: 'Which?' }],
  });
  expect(events.find((e) => e.type === 'request' && e.record.status === 'resolved')).toMatchObject({
    record: { answers: { q: ['A'] } },
  });
});

test('peers restricts who an agent can reach', async () => {
  const engine = new Engine();
  engine.addAgent({ name: 'a', adapter: scripted(async () => ''), peers: ['b'] });
  engine.addAgent({ name: 'b', adapter: scripted(async () => '') });
  engine.addAgent({ name: 'c', adapter: scripted(async () => '') });

  expect(engine.peersOf('a').map((p) => p.name)).toEqual(['b']);
  await expect(engine.ask('a', 'c', 'hi')).rejects.toThrow(/not connected/);
  expect(() => engine.send('a', USER, 'hi')).toThrow(/not connected/);
});

test('one session serves consecutive turns', async () => {
  const engine = new Engine();
  const { adapter, opens } = live();
  engine.addAgent({ name: 'a', adapter });
  expect(await engine.ask(USER, 'a', 'one')).toBe('one');
  expect(await engine.ask(USER, 'a', 'two')).toBe('two');
  expect(opens).toHaveLength(1);
});

test('interrupt ends the turn as interrupted, tells the asker and keeps the session', async () => {
  const engine = new Engine();
  const { adapter, opens } = live();
  engine.addAgent({ name: 'a', adapter });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));

  expect(engine.interrupt('a')).toBe(0);
  const asked = engine.ask(USER, 'a', 'hang');
  await tick();
  expect(engine.interrupt()).toBe(1);
  await expect(asked).rejects.toThrow(/a was interrupted/);
  expect(turnsEnded(events)[0]).toMatchObject({ status: 'interrupted', failure: { kind: 'interrupted' } });

  expect(await engine.ask(USER, 'a', 'after')).toBe('after');
  expect(opens).toHaveLength(1);
});

test('an agent that ignores the interrupt has its process replaced', async () => {
  const engine = new Engine({ interruptGraceMs: 20 });
  const { adapter, opens, sessions } = live();
  engine.addAgent({ name: 'a', adapter });

  const asked = engine.ask(USER, 'a', 'deaf');
  await tick();
  engine.interrupt('a');
  await expect(asked).rejects.toThrow(/a was interrupted/);
  expect(sessions[0]!.closed).toBe(true);

  expect(await engine.ask(USER, 'a', 'after')).toBe('after');
  expect(opens).toHaveLength(2);
  expect(opens[1]!.sessionId).toBeUndefined(); // The deaf turn never reported one.
});

test('a turn that times out fails and its process is replaced', async () => {
  const engine = new Engine({ turnTimeoutMs: 20 });
  const { adapter, opens, sessions } = live();
  engine.addAgent({ name: 'a', adapter });

  expect(await engine.ask(USER, 'a', 'first')).toBe('first');
  await expect(engine.ask(USER, 'a', 'deaf')).rejects.toThrow(/timed out/);
  expect(sessions[0]!.closed).toBe(true);
  expect(await engine.ask(USER, 'a', 'after')).toBe('after');
  expect(opens[1]!.sessionId).toBe('s-1');
});

test('a session that dies, mid-turn or between turns, is reopened with the same conversation', async () => {
  const engine = new Engine();
  const { adapter, opens, sessions } = live();
  engine.addAgent({ name: 'a', adapter });

  expect(await engine.ask(USER, 'a', 'first')).toBe('first');
  await expect(engine.ask(USER, 'a', 'die')).rejects.toThrow(/a failed: process died/);
  expect(await engine.ask(USER, 'a', 'second')).toBe('second');
  expect(opens.map((o) => o.sessionId)).toEqual([undefined, 's-1']);

  sessions[1]!.alive = false; // Died while idle.
  expect(await engine.ask(USER, 'a', 'third')).toBe('third');
  expect(opens.map((o) => o.sessionId)).toEqual([undefined, 's-1', 's-1']);
});

test('an idle session is closed and reopened on demand', async () => {
  const engine = new Engine({ idleCloseMs: 20 });
  const { adapter, opens, sessions } = live();
  engine.addAgent({ name: 'a', adapter });

  await engine.ask(USER, 'a', 'one');
  await engine.ask(USER, 'a', 'two'); // Within the idle window: same session.
  expect(opens).toHaveLength(1);
  await tick(60);
  expect(sessions[0]!.closed).toBe(true);

  expect(await engine.ask(USER, 'a', 'three')).toBe('three');
  expect(opens.map((o) => o.sessionId)).toEqual([undefined, 's-1']);
});

test('stop ends running turns and closes every session', async () => {
  const engine = new Engine();
  const { adapter, sessions } = live();
  engine.addAgent({ name: 'a', adapter });
  const asked = engine.ask(USER, 'a', 'deaf');
  await tick();
  await engine.stop();
  await expect(asked).rejects.toThrow(/engine stopped/);
  expect(sessions[0]!.closed).toBe(true);
});

test('a turn that fails after an interrupt was requested counts as interrupted', async () => {
  const engine = new Engine();
  let fail!: (result: TurnResult) => void;
  engine.addAgent({
    name: 'a',
    adapter: {
      kind: 'fake',
      open: () => ({
        alive: true,
        runTurn: () => new Promise<TurnResult>((res) => (fail = res)),
        interrupt: () => fail({ text: 'process exited with code 1', isError: true }),
        close() {},
      }),
    },
  });
  const asked = engine.ask(USER, 'a', 'go');
  await tick();
  engine.interrupt('a');
  await expect(asked).rejects.toThrow(/a was interrupted/);
});

test('each class of failure tells the asker what happened and whether to retry', async () => {
  const engine = new Engine({ turnTimeoutMs: 200 });
  const failures: Record<string, TurnResult> = {
    limit: { text: 'quota', isError: true, failure: { kind: 'usage_limit', retryAt: Date.UTC(2030, 0, 1) } },
    provider: { text: 'overloaded', isError: true, failure: { kind: 'provider' } },
    permission: { text: 'bad key', isError: true, failure: { kind: 'permission' } },
    transport: { text: 'exited', isError: true, failure: { kind: 'transport' } },
    lost: { text: 'no such session', isError: true, failure: { kind: 'transport', sessionReusable: false } },
    plain: { text: 'boom', isError: true },
  };
  engine.addAgent({
    name: 'a',
    adapter: {
      kind: 'fake',
      open: () => ({
        alive: true,
        runTurn: async (prompt) =>
          failures[prompt.split('\n').at(-1)!] ?? new Promise<TurnResult>(() => {}),
        interrupt() {},
        close() {},
      }),
    },
  });
  // What an agent that asked "a" gets back as the tool result.
  let heard = '';
  engine.addAgent({
    name: 'b',
    adapter: scripted(async (input) => {
      heard = await engine.ask('b', 'a', input.prompt.split('\n').at(-1)!).catch((e: Error) => e.message);
      return 'done';
    }),
  });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  const lastOfA = () => turnsEnded(events).filter((turn) => turn.agent === 'a').at(-1);
  const run = async (action: string) => {
    await engine.ask(USER, 'b', action);
    return [heard, lastOfA()?.failure] as const;
  };

  expect(await run('limit')).toEqual([
    expect.stringMatching(/usage limit.*until 2030-01-01T00:00:00.000Z.*Do not ask it again/),
    { kind: 'usage_limit', retryAt: Date.UTC(2030, 0, 1), sessionReusable: true },
  ]);
  expect(await run('provider')).toEqual([
    expect.stringMatching(/model provider returned an error \(overloaded\).*later may work/),
    { kind: 'provider', sessionReusable: true },
  ]);
  expect(await run('permission')).toEqual([
    expect.stringMatching(/not allowed to proceed \(bad key\).*will not help/),
    { kind: 'permission', sessionReusable: true },
  ]);
  expect(await run('transport')).toEqual([
    expect.stringMatching(/process stopped working \(exited\).*ask again/),
    { kind: 'transport', sessionReusable: true },
  ]);
  expect(await run('lost')).toEqual([
    expect.stringMatching(/could not be continued \(no such session\)/),
    { kind: 'transport', sessionReusable: false },
  ]);
  expect(await run('plain')).toEqual(['a failed: boom', { kind: 'unknown', sessionReusable: true }]);
  // The engine's own timeout is a transport failure.
  await expect(engine.ask(USER, 'a', 'hang')).rejects.toThrow(/process stopped working \(turn timed out/);
  expect(lastOfA()).toMatchObject({ status: 'failed', failure: { kind: 'transport', sessionReusable: true } });
});

/** An adapter whose turns run `script` with the turn's own `onEvent`. */
function emitting(script: (emit: (event: AdapterEvent) => void) => Promise<Partial<TurnResult> | void>): AgentAdapter {
  return {
    kind: 'fake',
    open: () => ({
      alive: true,
      async runTurn(_prompt, onEvent) {
        const result = await script(onEvent);
        return { text: 'done', isError: false, ...result };
      },
      interrupt() {},
      close() {},
    }),
  };
}

const piece = (id: string, text: string, kind: 'text' | 'reasoning' = 'text'): AdapterEvent => ({ type: 'delta', kind, id, text });

type Hook = (emit: (event: AdapterEvent) => void, finish: (result?: Partial<TurnResult>) => void) => void;

/**
 * An adapter whose one turn the test drives by hand; `close` and `interrupt`
 * run the hooks with the turn's emitter and a way to settle it.
 */
function driven(onClose?: Hook, onInterrupt?: Hook) {
  const turn: { emit?: (event: AdapterEvent) => void; finish?: (result?: Partial<TurnResult>) => void } = {};
  const adapter: AgentAdapter = {
    kind: 'fake',
    open: () => ({
      alive: true,
      runTurn: (_prompt, onEvent) =>
        new Promise<TurnResult>((res) => {
          turn.emit = onEvent;
          turn.finish = (result) => res({ text: 'done', isError: false, ...result });
        }),
      interrupt() {
        if (turn.emit) onInterrupt?.(turn.emit, turn.finish!);
      },
      close() {
        if (turn.emit) onClose?.(turn.emit, turn.finish!);
      },
    }),
  };
  return { adapter, turn };
}

const notice: AdapterEvent = { type: 'notice', level: 'info', text: 'note' };

test('pieces are handed on every 50 ms per block, and an item takes out only the pieces of its own block', async () => {
  // Only the timers are fake: the turn still runs on real promises.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const engine = new Engine();
    const seen: string[] = [];
    engine.onDelta((delta) => seen.push(`${delta.id}: ${delta.text}`));
    engine.on((event) => {
      if (event.type === 'item') seen.push(`item ${'id' in event.record.event ? event.record.event.id : event.record.event.type}`);
    });
    const { adapter, turn } = driven();
    engine.addAgent({ name: 'a', adapter });
    const answer = engine.ask(USER, 'a', 'go');
    while (!turn.emit) await Promise.resolve();
    const emit = turn.emit;

    // Items of other kinds in between do not hurry the pieces.
    emit(piece('t', 'He'));
    emit(notice);
    emit(piece('t', 'llo'));
    emit(notice);
    emit(piece('r', 'Hm', 'reasoning'));
    vi.advanceTimersByTime(49);
    await handedOut();
    expect(seen).toEqual(['item notice', 'item notice']);
    vi.advanceTimersByTime(1);
    await handedOut();
    expect(seen.slice(2)).toEqual(['t: Hello', 'r: Hm']);

    // The item of "t" takes out the pieces of "t" only; "r" keeps its pace.
    emit(piece('t', ' there'));
    emit(piece('r', ' more', 'reasoning'));
    emit({ type: 'text', text: 'Hello there', id: 't' });
    await handedOut();
    expect(seen.slice(4)).toEqual(['t:  there', 'item t']);
    vi.advanceTimersByTime(49);
    await handedOut();
    expect(seen).toHaveLength(6);
    vi.advanceTimersByTime(1);
    await handedOut();
    expect(seen.slice(6)).toEqual(['r:  more']);

    // A piece after the item of its block is dropped, even when the timer comes.
    emit(piece('t', 'late'));
    vi.advanceTimersByTime(100);
    await handedOut();
    expect(seen).toHaveLength(7);

    turn.finish!();
    expect(await answer).toBe('done');
    await engine.stop();
  } finally {
    vi.useRealTimers();
  }
});

test.each(['stop', 'removal', 'timeout'])(
  'what an adapter emits while its abandoned turn is being closed is dropped (%s)',
  async (how) => {
    const engine = new Engine({ turnTimeoutMs: how === 'timeout' ? 50 : 60_000 });
    const deltas: TextDelta[] = [];
    const items: unknown[] = [];
    engine.onDelta((delta) => deltas.push(delta));
    engine.on((event) => {
      if (event.type === 'item') items.push(event.record.event);
    });
    const { adapter, turn } = driven((emit) => {
      emit(piece('t', 'closing'));
      emit({ type: 'text', text: 'closing', id: 't' });
    });
    engine.addAgent({ name: 'a', adapter });
    const asked = engine.ask(USER, 'a', 'go').catch(() => 'failed');
    while (!turn.emit) await tick();
    if (how === 'stop') await engine.stop();
    if (how === 'removal') engine.removeAgent('a');
    expect(await asked).toBe('failed');
    await tick(100);
    expect(deltas).toEqual([]);
    expect(items).toEqual([]);
    if (how !== 'stop') await engine.stop();
  },
);

test('pieces are not records: no event, no seq, nothing stored', async () => {
  const engine = new Engine();
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  const deltas: TextDelta[] = [];
  engine.onDelta((delta) => deltas.push(delta));
  engine.addAgent({
    name: 'a',
    adapter: emitting(async (emit) => {
      emit(piece('t', 'Hi'));
      emit({ type: 'text', text: 'Hi', id: 't' });
    }),
  });
  await engine.ask(USER, 'a', 'go');
  expect(deltas).toEqual([{ agent: 'a', turn: 1, kind: 'text', id: 't', text: 'Hi' }]);
  expect(events.map((event) => event.type)).not.toContain('delta');
  expect(events.map((event) => event.seq)).toEqual(events.map((_, i) => events[0]!.seq + i));
  expect(engine.snapshot().items.map((item) => item.event)).toEqual([{ type: 'text', text: 'Hi', id: 't' }]);
  await engine.stop();
});

test('pieces of a turn that ended are dropped, those still gathered included, and none comes after stop()', async () => {
  const engine = new Engine({ turnTimeoutMs: 60_000 });
  const deltas: TextDelta[] = [];
  engine.onDelta((delta) => deltas.push(delta));
  let leftover: ((event: AdapterEvent) => void) | undefined;
  let hung: ((event: AdapterEvent) => void) | undefined;
  engine.addAgent({
    name: 'a',
    adapter: emitting(async (emit) => {
      leftover = emit;
      emit(piece('t', 'cut short')); // Gathered, and the turn ends before the timer.
    }),
  });
  engine.addAgent({
    name: 'b',
    adapter: emitting(async (emit) => {
      hung = emit;
      emit(piece('u', 'still writing'));
      await new Promise(() => {}); // Only stop() ends this turn.
    }),
  });
  await engine.ask(USER, 'a', 'go');
  leftover!(piece('t', 'after the end'));
  await tick(100);
  expect(deltas).toEqual([]);

  void engine.ask(USER, 'b', 'go').catch(() => {});
  while (!hung) await tick();
  await engine.stop();
  hung(piece('u', 'after stop'));
  await tick(100);
  expect(deltas).toEqual([]);
});

test('a broken delta listener does not stop the turn or the other listeners', async () => {
  const engine = new Engine();
  const deltas: TextDelta[] = [];
  engine.onDelta(() => {
    throw new Error('broken');
  });
  const off = engine.onDelta((delta) => deltas.push(delta));
  engine.addAgent({
    name: 'a',
    adapter: emitting(async (emit) => {
      emit(piece('t', 'Hi'));
      emit({ type: 'text', text: 'Hi', id: 't' });
    }),
  });
  expect(await engine.ask(USER, 'a', 'go')).toBe('done');
  expect(deltas).toHaveLength(1);
  off();
  await engine.ask(USER, 'a', 'go');
  expect(deltas).toHaveLength(1);
  await engine.stop();
});

test('reasoning and notices are items, and the turn record carries the usage', async () => {
  const engine = new Engine();
  const usage = { inputTokens: 10, outputTokens: 5, cachedInputTokens: 2 };
  engine.addAgent({
    name: 'a',
    adapter: emitting(async (emit) => {
      emit({ type: 'reasoning', text: 'hmm' });
      emit({ type: 'notice', level: 'info', code: 'compaction', text: 'Context compacted.' });
      return { usage };
    }),
  });
  await engine.ask(USER, 'a', 'go');
  const snapshot = engine.snapshot();
  expect(snapshot.items.map((item) => item.event.type)).toEqual(['reasoning', 'notice']);
  expect(snapshot.turns[0]).toMatchObject({ status: 'completed', usage });
  await engine.stop();
});

test('pieces already handed on go out in order, before their item, even when a listener of an earlier one ends the turn or stops the engine', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    for (const how of ['interrupt', 'stop'] as const) {
      const engine = new Engine();
      const seen: string[] = [];
      engine.on((event) => {
        if (event.type === 'item' && 'id' in event.record.event) seen.push(`item ${event.record.event.id}`);
      });
      // Interrupted, the adapter finishes the open block "b" at once and ends the turn.
      const { adapter, turn } = driven(undefined, (emit, finish) => {
        emit({ type: 'text', text: 'B', id: 'b' });
        finish({ text: 'interrupted', isError: true, interrupted: true });
      });
      engine.addAgent({ name: 'a', adapter });
      engine.onDelta((delta) => {
        seen.push(`piece ${delta.id}`);
        if (delta.id !== 'a') return;
        if (how === 'interrupt') engine.interrupt('a');
        else void engine.stop();
      });
      const asked = engine.ask(USER, 'a', 'go').catch(() => 'failed');
      while (!turn.emit) await Promise.resolve();
      turn.emit(piece('a', 'A'));
      turn.emit(piece('b', 'B'));
      vi.advanceTimersByTime(50);
      expect(await asked).toBe('failed');
      // Both pieces were out before the stop began; those of "b" go before its item.
      expect(seen).toEqual(how === 'interrupt' ? ['piece a', 'piece b', 'item b'] : ['piece a', 'piece b']);
      await engine.stop();
    }
  } finally {
    vi.useRealTimers();
  }
});

test.each(['stop', 'removal', 'timeout', 'interrupt grace'])(
  'a turn the engine abandoned ends as abandoned, even if closing makes runTurn succeed (%s)',
  async (how) => {
    const engine = new Engine({ turnTimeoutMs: how === 'timeout' ? 50 : 60_000, interruptGraceMs: 50 });
    const ends: TurnRecord[] = [];
    engine.on((event) => {
      if (event.type === 'turn' && event.record.status !== 'running') ends.push(event.record);
    });
    const { adapter, turn } = driven((_emit, finish) => finish());
    engine.addAgent({ name: 'a', adapter });
    const asked = engine.ask(USER, 'a', 'go').catch(() => 'failed');
    while (!turn.emit) await tick();
    if (how === 'stop') await engine.stop();
    if (how === 'removal') engine.removeAgent('a');
    if (how === 'interrupt grace') engine.interrupt('a');
    expect(await asked).toBe('failed');
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ status: how === 'interrupt grace' ? 'interrupted' : 'failed' });
    expect(ends[0]!.text).not.toBe('done');
    if (how !== 'stop') await engine.stop();
  },
);

test('with two listeners, each gets a piece before the item of its block, even when the first ends the turn or stops the engine', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    for (const how of ['interrupt', 'stop'] as const) {
      const engine = new Engine();
      const seen: string[] = [];
      engine.on((event) => {
        if (event.type === 'item' && 'id' in event.record.event) seen.push(`item ${event.record.event.id}`);
      });
      // Interrupted, the adapter finishes the open block "a" at once and ends the turn.
      const { adapter, turn } = driven(undefined, (emit, finish) => {
        emit({ type: 'text', text: 'A', id: 'a' });
        finish({ text: 'interrupted', isError: true, interrupted: true });
      });
      engine.addAgent({ name: 'a', adapter });
      engine.onDelta((delta) => {
        seen.push(`first: piece ${delta.id}`);
        if (how === 'interrupt') engine.interrupt('a');
        else void engine.stop();
      });
      engine.onDelta((delta) => seen.push(`second: piece ${delta.id}`));
      const asked = engine.ask(USER, 'a', 'go').catch(() => 'failed');
      while (!turn.emit) await Promise.resolve();
      turn.emit(piece('a', 'A'));
      vi.advanceTimersByTime(50);
      expect(await asked).toBe('failed');
      // The item the interrupt brings comes after the piece, for both listeners.
      expect(seen).toEqual(
        how === 'interrupt' ? ['first: piece a', 'second: piece a', 'item a'] : ['first: piece a', 'second: piece a'],
      );
      await engine.stop();
    }
  } finally {
    vi.useRealTimers();
  }
});

/**
 * Adapter that takes messages into its running turn. A turn runs until the test
 * ends it (`turns[i].finish`); its last line "approve" asks for an approval
 * first. `answer` decides what `steer` says; `handed` keeps what it was given.
 * An interrupt ends the turn at once, unless `deaf`.
 */
function steerable(options: { steer?: boolean; deaf?: boolean } = {}) {
  const handed: string[] = [];
  const turns: Array<{ prompt: string; onEvent: (event: AdapterEvent) => void; finish: (text: string) => void }> = [];
  const control = {
    answer: (_text: string): boolean | Promise<boolean> => true,
  };
  const adapter: AgentAdapter = {
    kind: 'fake',
    capabilities: { interrupt: true, steer: options.steer ?? true },
    open(input) {
      let running: { stop(): void; onEvent: (event: AdapterEvent) => void } | undefined;
      const runTurn = (prompt: string, onEvent: (event: AdapterEvent) => void) =>
        new Promise<TurnResult>((res) => {
          const end = (result: TurnResult) => {
            running = undefined;
            res(result);
          };
          running = { onEvent, stop: () => end({ text: 'interrupted', isError: true, interrupted: true }) };
          turns.push({ prompt, onEvent, finish: (text) => end({ text, isError: false }) });
          if (prompt.endsWith('approve')) void input.requestApproval!('Bash', {});
        });
      return {
        alive: true,
        runTurn,
        runCommand: (text, onEvent) => (text === '/compact' ? runTurn(text, onEvent) : undefined),
        async steer(text, id) {
          const turn = running;
          if (!turn) return false;
          handed.push(text);
          const taken = await control.answer(text);
          // Where the agent took it in.
          if (taken) turn.onEvent({ type: 'steered', id });
          return taken;
        },
        interrupt() {
          if (!options.deaf) running?.stop();
        },
        close() {
          running?.stop();
        },
      };
    },
  };
  return { adapter, handed, turns, control };
}

/** The last state of each message, by id. */
function messagesOf(events: EngineEvent[]) {
  const latest = new Map<number, MessageRecord>();
  for (const event of events) if (event.type === 'message') latest.set(event.record.id, event.record);
  return latest;
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await tick(2);
  expect(check()).toBe(true);
}

test('a steered message goes into the running turn, in place among its items, and gets its answer', async () => {
  const engine = new Engine();
  const { adapter, handed, turns } = steerable();
  engine.addAgent({ name: 'a', adapter });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));

  const first = engine.ask(USER, 'a', 'work');
  await until(() => turns.length === 1);
  turns[0]!.onEvent({ type: 'text', text: 'before' });
  const second = engine.ask(USER, 'a', 'also this', 'steer');
  await until(() => handed.length === 1);
  await tick();
  turns[0]!.onEvent({ type: 'text', text: 'after' });
  turns[0]!.finish('did both');

  expect(await first).toBe('did both');
  expect(await second).toBe('did both');
  expect(handed).toEqual(['[relay from=user kind=ask]\nalso this']);
  const [turn] = turnsStarted(events);
  expect(turnsStarted(events)).toHaveLength(1);
  const steered = [...messagesOf(events).values()].find((message) => message.text === 'also this')!;
  expect(steered).toMatchObject({ status: 'started', steered: true, turn: turn!.id });
  expect(items(events).map(({ event }) => (event.type === 'message' ? `message ${event.messageId}` : event.type === 'text' ? event.text : ''))).toEqual([
    'before',
    `message ${steered.id}`,
    'after',
  ]);
  await engine.stop();
});

test('dispatch tells how each message was handed over', async () => {
  const engine = new Engine();
  const { adapter, turns } = steerable();
  engine.addAgent({ name: 'a', adapter });

  const started = await engine.dispatch('a', 'one', { mode: 'steer' });
  expect(started).toMatchObject({ delivery: 'started', message: { status: 'started' } });
  await until(() => turns.length === 1);
  expect(await engine.dispatch('a', 'two')).toMatchObject({ delivery: 'queued', message: { status: 'queued' } });
  expect(await engine.dispatch('a', 'three', { mode: 'auto' })).toMatchObject({
    delivery: 'steered',
    message: { status: 'started', steered: true },
  });
  // Synchronous: the record as it is right away, still on its way into the turn.
  expect(engine.submit('a', 'four', 'ask', 'steer')).toMatchObject({ status: 'queued' });
  await engine.stop();
});

test('a steer falls back to the queue whenever it cannot go into the turn', async () => {
  const cases: Array<{
    name: string;
    setup?: (control: ReturnType<typeof steerable>) => void;
    options?: { steer?: boolean; deaf?: boolean };
    prompt?: string;
    text?: string;
    before?: (engine: Engine) => void;
  }> = [
    { name: 'adapter without the capability', options: { steer: false } },
    { name: 'command of the CLI', text: '/compact' },
    { name: 'pending approval', prompt: 'approve' },
    { name: 'turn running a command', prompt: '/compact' },
    { name: 'adapter refuses', setup: (fake) => (fake.control.answer = () => false) },
    { name: 'turn being interrupted', options: { deaf: true }, before: (engine) => engine.interrupt('a') },
  ];
  for (const each of cases) {
    const engine = new Engine({ approvals: true });
    const fake = steerable(each.options);
    each.setup?.(fake);
    engine.addAgent({ name: 'a', adapter: fake.adapter });
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    void engine.ask(USER, 'a', each.prompt ?? 'work').catch(() => {});
    await until(() => fake.turns.length === 1 && (each.prompt !== 'approve' || approvalsAskedIn(events)));
    each.before?.(engine);
    const { delivery, message } = await engine.dispatch('a', each.text ?? 'steer me', { mode: 'steer' });
    expect({ name: each.name, delivery, status: message.status }).toEqual({ name: each.name, delivery: 'queued', status: 'queued' });
    // It still runs, as the next turn.
    if (!each.options?.deaf) fake.turns[0]!.finish('done');
    else await engine.stop();
    if (!each.options?.deaf) {
      await until(() => fake.turns.length === 2);
      expect(fake.turns[1]!.prompt).toContain(each.text ?? 'steer me');
    }
    await engine.stop();
  }
});

const approvalsAskedIn = (events: EngineEvent[]) => events.some((event) => approvalAsked(event));

test('interrupt mode stops the running turn and puts the message first in the queue', async () => {
  const engine = new Engine();
  const { adapter, turns } = steerable();
  engine.addAgent({ name: 'a', adapter });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));

  const running = engine.ask(USER, 'a', 'long').catch((error: Error) => error.message);
  await until(() => turns.length === 1);
  const later = engine.submit('a', 'later');
  const urgent = await engine.dispatch('a', 'urgent', { mode: 'interrupt' });
  expect(urgent.delivery).toBe('queued');
  expect(urgent.message.order).toBeLessThan(later.order!);
  expect(await running).toMatch(/interrupted/);
  await until(() => turns.length === 2);
  expect(turns[1]!.prompt).toMatch(/urgent$/);
  turns[1]!.finish('ok');
  await until(() => turns.length === 3);
  expect(turns[2]!.prompt).toMatch(/later$/);
  // Without a running turn it is a plain message.
  turns[2]!.finish('ok');
  await engine.idle();
  expect(await engine.dispatch('a', 'calm', { mode: 'interrupt' })).toMatchObject({ delivery: 'started' });
  await engine.stop();
});

test('queued messages can be edited, cancelled and moved; started ones cannot', async () => {
  const engine = new Engine();
  const { adapter, turns } = steerable();
  engine.addAgent({ name: 'a', adapter });
  engine.addAgent({ name: 'b', adapter: scripted(async () => 'b') });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));

  const running = engine.submit('a', 'running');
  await until(() => turns.length === 1);
  const one = engine.submit('a', 'one');
  const two = engine.submit('a', 'two');
  const three = engine.submit('a', 'three');
  expect([one.order, two.order, three.order]).toEqual([1, 2, 3]);

  expect(engine.editMessage(two.id, 'two, edited')).toBe(true);
  expect(engine.moveMessage(three.id, one.id)).toBe(true);
  expect(engine.cancelMessage(one.id)).toBe(true);
  await handedOut();
  const latest = messagesOf(events);
  expect(latest.get(two.id)).toMatchObject({ text: 'two, edited', status: 'queued' });
  expect(latest.get(three.id)!.order).toBeLessThan(latest.get(two.id)!.order!);
  expect(latest.get(one.id)).toMatchObject({ status: 'cancelled' });

  // Outside the queue: refused, nothing changes.
  expect(engine.editMessage(running.id, 'x')).toBe(false);
  expect(engine.cancelMessage(running.id)).toBe(false);
  expect(engine.moveMessage(one.id, null)).toBe(false);
  expect(engine.cancelMessage(999)).toBe(false);
  expect(() => engine.moveMessage(two.id, running.id)).toThrow(/not queued/);
  expect(() => engine.moveMessage(two.id, two.id)).toThrow(/not queued/);

  turns[0]!.finish('ok');
  await until(() => turns.length === 2);
  expect(turns[1]!.prompt).toMatch(/three$/);
  turns[1]!.finish('ok');
  await until(() => turns.length === 3);
  expect(turns[2]!.prompt).toMatch(/two, edited$/);
  turns[2]!.finish('ok');
  await engine.idle();
  expect(turns).toHaveLength(3);
  await engine.stop();
});

test('only the user’s queued messages can be edited, and moving keeps the order strict', async () => {
  const engine = new Engine();
  const { adapter, turns } = steerable();
  engine.addAgent({ name: 'a', adapter });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  void engine.ask(USER, 'a', 'running').catch(() => {});
  await until(() => turns.length === 1);
  engine.send(USER, 'a', 'from the user');
  const [, y, z] = ['x', 'y', 'z'].map((text) => engine.submit('a', text));
  // Squeezing one message between the same two, again and again, runs out of room between them.
  for (let i = 0; i < 80; i++) engine.moveMessage(i % 2 ? y!.id : z!.id, i % 2 ? z!.id : y!.id);
  await handedOut();
  const queued = [...messagesOf(events).values()].filter((message) => message.status === 'queued');
  const sorted = [...queued].sort((p, q) => p.order! - q.order!);
  expect(new Set(sorted.map((message) => message.order)).size).toBe(queued.length);
  expect(sorted.map((message) => message.text)).toEqual(['from the user', 'x', 'y', 'z']);
  await engine.stop();
});

test('cancelling an agent’s queued ask tells the asker that the user cancelled it', async () => {
  const engine = new Engine();
  const { adapter, turns } = steerable();
  engine.addAgent({ name: 'a', adapter });
  let told = '';
  engine.addAgent({
    name: 'b',
    adapter: scripted(async () => {
      told = await engine.ask('b', 'a', 'question').catch((error: Error) => error.message);
      return told;
    }),
  });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  void engine.ask(USER, 'a', 'busy').catch(() => {});
  await until(() => turns.length === 1);
  const asked = engine.ask(USER, 'b', 'go');
  await until(() => [...messagesOf(events).values()].some((message) => message.from === 'b' && message.status === 'queued'));
  const queued = [...messagesOf(events).values()].find((message) => message.from === 'b')!;
  expect(() => engine.editMessage(queued.id, 'changed')).toThrow(/not the user's/);
  expect(engine.cancelMessage(queued.id)).toBe(true);
  expect(await asked).toMatch(/user cancelled the message to a/);
  await engine.stop();
});

test('hold keeps the queue waiting until resume or a message of the user; a message of an agent does not release it', async () => {
  const engine = new Engine();
  const { adapter, turns } = steerable();
  engine.addAgent({ name: 'a', adapter });
  engine.addAgent({ name: 'b', adapter: scripted(async () => 'b') });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  const agentRecord = () => engine.snapshot().agents.find((agent) => agent.name === 'a')!;

  void engine.ask(USER, 'a', 'first').catch(() => {});
  await until(() => turns.length === 1);
  const next = engine.submit('a', 'next');
  expect(engine.interrupt('a', { hold: true })).toBe(1);
  await until(() => turnsEnded(events).length === 1);
  await tick();
  expect(agentRecord().held).toBe(true);
  expect(messagesOf(events).get(next.id)!.status).toBe('queued');

  engine.send('b', 'a', 'from b');
  await tick();
  expect(turns).toHaveLength(1);
  expect(engine.resume('a')).toBe(true);
  expect(agentRecord().held).toBeUndefined();
  await until(() => turns.length === 2);
  expect(turns[1]!.prompt).toMatch(/next$/);

  // A message of the user releases it too, and the queue goes on in order.
  engine.interrupt('a', { hold: true });
  await until(() => turnsEnded(events).length === 2);
  await tick();
  expect(turns).toHaveLength(2);
  engine.submit('a', 'new');
  await until(() => turns.length === 3);
  expect(turns[2]!.prompt).toMatch(/from b$/);
  turns[2]!.finish('ok');
  await until(() => turns.length === 4);
  expect(turns[3]!.prompt).toMatch(/new$/);
  expect(engine.resume('nobody')).toBe(false);
  await engine.stop();
});

test('a failed turn does not hold the queue', async () => {
  const engine = new Engine();
  const { adapter } = live();
  engine.addAgent({ name: 'a', adapter });
  await expect(engine.ask(USER, 'a', 'die')).rejects.toThrow();
  expect(await engine.ask(USER, 'a', 'after')).toBe('after');
  expect(engine.snapshot().agents[0]!.held).toBeUndefined();
  await engine.stop();
});

test('a steered message whose turn is interrupted gets the interruption; one still on its way when the turn is abandoned ends with it', async () => {
  // Accepted, then the turn is interrupted: the message shares the turn's end.
  {
    const engine = new Engine();
    const { adapter, turns } = steerable();
    engine.addAgent({ name: 'a', adapter });
    void engine.ask(USER, 'a', 'work').catch(() => {});
    await until(() => turns.length === 1);
    const steered = engine.ask(USER, 'a', 'and this', 'steer');
    await tick();
    engine.interrupt('a');
    await expect(steered).rejects.toThrow(/interrupted/);
    await engine.stop();
  }
  // The adapter never answers, and the turn times out: it may have reached the agent,
  // so it ends with the turn instead of running again.
  {
    const engine = new Engine({ turnTimeoutMs: 50 });
    const { adapter, turns, control } = steerable();
    control.answer = () => new Promise<boolean>(() => {});
    engine.addAgent({ name: 'a', adapter });
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    void engine.ask(USER, 'a', 'work').catch(() => {});
    await until(() => turns.length === 1);
    const waiting = engine.ask(USER, 'a', 'on its way', 'steer');
    await expect(waiting).rejects.toThrow(/timed out/);
    await engine.idle();
    expect(turns).toHaveLength(1);
    expect([...messagesOf(events).values()].at(-1)).toMatchObject({ status: 'started', steered: true, turn: 1 });
    await engine.stop();
  }
  // Stopped while the adapter has not answered: the same, and dispatch still settles.
  {
    const engine = new Engine();
    const { adapter, turns, control } = steerable();
    control.answer = () => new Promise<boolean>(() => {});
    engine.addAgent({ name: 'a', adapter });
    void engine.ask(USER, 'a', 'work').catch(() => {});
    await until(() => turns.length === 1);
    const dispatched = engine.dispatch('a', 'on its way', { mode: 'steer' });
    await tick();
    await engine.stop();
    expect(await dispatched).toMatchObject({ delivery: 'steered', message: { status: 'started', steered: true } });
  }
});

test('listeners that act on the queue as messages start or go into a turn', async () => {
  const engine = new Engine();
  const { adapter, turns, handed } = steerable();
  engine.addAgent({ name: 'a', adapter });
  const events: EngineEvent[] = [];
  const refused: string[] = [];
  let victim = -1;
  engine.on((event) => {
    events.push(event);
    if (event.type !== 'message') return;
    const { record } = event;
    // On the start of a message: cancelling it is refused, cancelling another queued one works.
    if (record.status === 'started' && record.text === 'second') {
      if (!engine.cancelMessage(record.id)) refused.push('started');
      engine.cancelMessage(victim);
    }
    // On its way into the turn: it cannot be cancelled. The listener hears of it only once
    // the adapter has it, so it goes in, and the interrupt ends the turn with it.
    if (record.status === 'queued' && record.text === 'steered') {
      if (!engine.cancelMessage(record.id)) refused.push('steering');
      engine.interrupt('a');
    }
  });

  void engine.ask(USER, 'a', 'first').catch(() => {});
  await until(() => turns.length === 1);
  const steered = await engine.dispatch('a', 'steered', { mode: 'steer' });
  expect(steered).toMatchObject({ delivery: 'steered' });
  expect(handed).toHaveLength(1);
  expect(refused).toEqual(['steering']);
  await engine.idle();
  expect(turnsEnded(events).map((turn) => turn.status)).toEqual(['interrupted']);
  // Queue three more: the start of the second cancels the third.
  engine.submit('a', 'next');
  await until(() => turns.length === 2);
  engine.submit('a', 'second');
  victim = engine.submit('a', 'victim').id;
  turns[1]!.finish('ok');
  await until(() => turns.length === 3);
  turns[2]!.finish('ok');
  await engine.idle();
  expect(refused).toEqual(['steering', 'started']);
  expect(messagesOf(events).get(victim)).toMatchObject({ status: 'cancelled' });
  expect(turns.map((turn) => turn.prompt.split('\n').at(-1))).toEqual(['first', 'next', 'second']);
  await engine.stop();
});

/** Settles with `promise`, or with "pending" if it has not settled after a while. */
const settledOrPending = <T>(promise: Promise<T>) =>
  Promise.race([promise.then(String, (error: Error) => `rejected: ${error.message}`), tick(100).then(() => 'pending')]);

test('a stop by a listener of the release of a held queue settles the message that released it', async () => {
  const engine = new Engine();
  const { adapter, turns } = steerable();
  engine.addAgent({ name: 'a', adapter });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  void engine.ask(USER, 'a', 'first').catch(() => {});
  await until(() => turns.length === 1);
  engine.interrupt('a', { hold: true });
  await until(() => turnsEnded(events).length === 1);
  let stopping: Promise<void> | undefined;
  engine.on((event) => {
    if (event.type === 'agent' && !event.record.held && !stopping) stopping = engine.stop();
  });
  expect(await settledOrPending(engine.ask(USER, 'a', 'release'))).toMatch(/^rejected: .*stopped/);
  await stopping;
  expect([...messagesOf(events).values()].some((message) => message.status === 'queued')).toBe(false);
});

test('a turn can be stopped as soon as listeners hear of it, and a hold is in place before they hear of it', async () => {
  // Interrupted with hold from the start of its message: the adapter, which has the turn by then, is asked to stop.
  {
    const engine = new Engine();
    const { adapter, turns } = steerable();
    engine.addAgent({ name: 'a', adapter });
    const counted: number[] = [];
    engine.on((event) => {
      if (event.type === 'message' && event.record.status === 'started' && event.record.text === 'first') {
        counted.push(engine.interrupt('a', { hold: true }));
      }
    });
    await expect(engine.ask(USER, 'a', 'first')).rejects.toThrow(/interrupted/);
    expect(counted).toEqual([1]);
    expect(turns).toHaveLength(1);
    expect(engine.snapshot().agents[0]!.held).toBe(true);
    await engine.stop();
  }
  // Stopped from the start of its message: the turn ends, and the stop does not wait for a timeout.
  {
    const engine = new Engine();
    const { adapter, turns } = steerable();
    engine.addAgent({ name: 'a', adapter });
    let stopping: Promise<void> | undefined;
    engine.on((event) => {
      if (event.type === 'message' && event.record.status === 'started') stopping ??= engine.stop();
    });
    const asked = engine.ask(USER, 'a', 'first').catch((error: Error) => error.message);
    await until(() => stopping !== undefined);
    expect(await settledOrPending(stopping!)).not.toBe('pending');
    expect(await asked).toMatch(/stopped/);
    expect(turns).toHaveLength(1);
  }
  // While the hold is being told, the turn already counts as stopping: no message steers into it.
  {
    const engine = new Engine();
    const { adapter, turns, handed } = steerable({ deaf: true });
    engine.addAgent({ name: 'a', adapter });
    const deliveries: Array<Promise<unknown>> = [];
    engine.on((event) => {
      if (event.type === 'agent' && event.record.held && deliveries.length === 0) {
        deliveries.push(engine.dispatch('a', 'sneak in', { mode: 'steer' }).then((d) => d.delivery));
      }
    });
    void engine.ask(USER, 'a', 'first').catch(() => {});
    await until(() => turns.length === 1);
    engine.interrupt('a', { hold: true });
    await until(() => deliveries.length === 1);
    expect(await deliveries[0]).toBe('queued');
    expect(handed).toEqual([]);
    await engine.stop();
  }
});

test('an abandoned turn keeps the cost and tokens its adapter reported', async () => {
  const engine = new Engine({ turnTimeoutMs: 30 });
  const usage = { inputTokens: 10, outputTokens: 2 };
  engine.addAgent({
    name: 'a',
    adapter: {
      kind: 'fake',
      open: () => {
        let settle: ((result: TurnResult) => void) | undefined;
        return {
          alive: true,
          runTurn: () => new Promise<TurnResult>((res) => (settle = res)),
          interrupt() {},
          // As the Claude adapter does: what the parts that ended spent, at once.
          close: () => settle?.({ text: 'closed', isError: true, costUsd: 0.5, usage }),
        };
      },
    },
  });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  await expect(engine.ask(USER, 'a', 'go')).rejects.toThrow(/timed out/);
  expect(turnsEnded(events)[0]).toMatchObject({ status: 'failed', costUsd: 0.5, usage });
  await engine.stop();
});

test('idle() does not wait for the queue of a held agent', async () => {
  const engine = new Engine();
  const { adapter, turns } = steerable();
  engine.addAgent({ name: 'a', adapter });
  void engine.ask(USER, 'a', 'first').catch(() => {});
  await until(() => turns.length === 1);
  engine.send(USER, 'a', 'waits');
  engine.interrupt('a', { hold: true });
  expect(await settledOrPending(engine.idle())).not.toBe('pending');
  expect(engine.snapshot().messages.at(-1)).toMatchObject({ text: 'waits', status: 'queued' });
  await engine.stop();
});

test('a session that finds its CLI without steer corrects the agent record, and the engine then queues', async () => {
  const engine = new Engine();
  const { adapter, turns, handed } = steerable();
  const opener = adapter.open.bind(adapter);
  adapter.open = (input) => {
    input.onCapabilities?.({ steer: false });
    return opener(input);
  };
  engine.addAgent({ name: 'a', adapter });
  expect(engine.snapshot().agents[0]!.capabilities).toMatchObject({ steer: true });
  void engine.ask(USER, 'a', 'first').catch(() => {});
  await until(() => turns.length === 1);
  expect(engine.snapshot().agents[0]!.capabilities).toMatchObject({ steer: false, interrupt: true });
  expect((await engine.dispatch('a', 'later', { mode: 'steer' })).delivery).toBe('queued');
  expect(handed).toEqual([]);
  await engine.stop();
});

test('listeners hear of what the engine did after it is done, in order, and stop() hands out what was left first', async () => {
  const engine = new Engine();
  engine.addAgent({ name: 'a', adapter: scripted(async () => 'ok') });
  const seen: number[] = [];
  engine.on((event) => seen.push(event.seq));
  const removed: number[] = [];
  const off = engine.on((event) => removed.push(event.seq));
  engine.submit('a', 'one');
  // Not inside the call: once the work under way is over.
  expect(seen).toEqual([]);
  off();
  await handedOut();
  expect(seen.length).toBeGreaterThan(0);
  expect(seen).toEqual([...seen].sort((p, q) => p - q));
  // Taken off before the hand-out: it gets nothing of what was waiting.
  expect(removed).toEqual([]);
  engine.submit('a', 'two');
  const before = seen.length;
  await engine.stop();
  expect(seen.length).toBeGreaterThan(before);
});

/**
 * An adapter that makes every kind of event: it lists commands when opened,
 * says something, then asks for an approval nobody gives.
 */
function eventful() {
  const sessions: Array<{ closed: boolean }> = [];
  const adapter: AgentAdapter = {
    kind: 'fake',
    open(input) {
      input.onCommands?.([{ name: 'x' }]);
      const session = { closed: false };
      sessions.push(session);
      return {
        alive: true,
        async runTurn(_prompt, onEvent) {
          onEvent({ type: 'text', text: 'hi' });
          const decision = await input.requestApproval!('Bash', {});
          return { text: decision.type, isError: false };
        },
        interrupt() {},
        close() {
          session.closed = true;
        },
      };
    },
  };
  return { adapter, sessions };
}

test.each(
  (['agent', 'message', 'turn', 'request', 'item', 'commands'] as const).flatMap((type) =>
    (['stop', 'interrupt', 'remove'] as const).map((action) => [type, action] as const),
  ),
)('a listener that acts on every %s event (%s) leaves nothing hanging', async (type, action) => {
  const engine = new Engine({ approvals: true, interruptGraceMs: 20 });
  const { adapter, sessions } = eventful();
  engine.addAgent({ name: 'a', adapter });
  const events: EngineEvent[] = [];
  const stops: Array<Promise<void>> = [];
  engine.on((event) => {
    events.push(event);
    if (event.type !== type) return;
    if (action === 'stop') stops.push(engine.stop());
    else if (action === 'interrupt') engine.interrupt('a', { hold: true });
    else engine.removeAgent('a');
  });
  const asked = engine.ask(USER, 'a', 'go').then(String, (error: Error) => `rejected: ${error.message}`);
  expect(await Promise.race([asked, tick(1000).then(() => 'pending')])).not.toBe('pending');
  await Promise.all(stops);
  await engine.stop();
  const started = new Set(turnsStarted(events).map((turn) => turn.id));
  for (const turn of turnsEnded(events)) started.delete(turn.id);
  expect([...started]).toEqual([]);
  expect(sessions.every((session) => session.closed)).toBe(true);
});

test('a session that opens with a capability correction: a stop or a hold it leads to still ends the turn and closes the session', async () => {
  for (const action of ['stop', 'hold'] as const) {
    const engine = new Engine();
    const { adapter, turns } = steerable();
    const closed: boolean[] = [];
    const opener = adapter.open.bind(adapter);
    adapter.open = (input) => {
      input.onCapabilities?.({ steer: false });
      const session = opener(input);
      const close = session.close.bind(session);
      closed.push(false);
      const index = closed.length - 1;
      session.close = () => {
        closed[index] = true;
        close();
      };
      return session;
    };
    engine.addAgent({ name: 'a', adapter });
    let stopping: Promise<void> | undefined;
    engine.on((event) => {
      if (event.type !== 'agent' || event.record.capabilities?.steer !== false) return;
      if (action === 'stop') stopping ??= engine.stop();
      else engine.interrupt('a', { hold: true });
    });
    const asked = engine.ask(USER, 'a', 'go').then(String, (error: Error) => `rejected: ${error.message}`);
    expect(await settledOrPending(asked)).toMatch(action === 'stop' ? /stopped/ : /interrupted/);
    if (action === 'stop') {
      await stopping;
      expect(closed).toEqual([true]);
    } else {
      expect(engine.snapshot().agents[0]!.held).toBe(true);
      await engine.stop();
      expect(closed).toEqual([true]);
    }
    void turns;
  }
});

test.each(['stop', 'remove'] as const)('a steer refused while the engine stops (%s) still settles who waits on it', async (how) => {
  const engine = new Engine();
  const { adapter, turns, control } = steerable();
  let refuse!: (taken: boolean) => void;
  control.answer = () => new Promise<boolean>((res) => (refuse = res));
  engine.addAgent({ name: 'a', adapter });
  void engine.ask(USER, 'a', 'work').catch(() => {});
  await until(() => turns.length === 1);
  const steered = engine.ask(USER, 'a', 'on its way', 'steer').then(String, (error: Error) => `rejected: ${error.message}`);
  await until(() => refuse !== undefined);
  const stopping = how === 'stop' ? engine.stop() : (engine.removeAgent('a'), Promise.resolve());
  refuse(false);
  expect(await settledOrPending(steered)).toMatch(how === 'stop' ? /^rejected: .*stopped/ : /^rejected: .*removed/);
  await stopping;
  if (how === 'remove') await engine.stop();
});

test('the item of a steered message is kept when a listener stops the engine on seeing it go in', async () => {
  const engine = new Engine();
  const { adapter, turns } = steerable();
  engine.addAgent({ name: 'a', adapter });
  const events: EngineEvent[] = [];
  let stopping: Promise<void> | undefined;
  engine.on((event) => {
    events.push(event);
    if (event.type === 'message' && event.record.steered) stopping ??= engine.stop();
  });
  void engine.ask(USER, 'a', 'work').catch(() => {});
  await until(() => turns.length === 1);
  void engine.ask(USER, 'a', 'and this', 'steer').catch(() => {});
  await until(() => stopping !== undefined);
  await stopping;
  expect(items(events).map(({ event }) => event.type)).toEqual(['message']);
});


test('a piece and the item of its block, emitted together, both reach the listeners when a listener of an earlier event stops the engine', async () => {
  const engine = new Engine();
  const seen: string[] = [];
  const { adapter, turn } = driven();
  engine.addAgent({ name: 'a', adapter });
  engine.onDelta((delta) => seen.push(`piece ${delta.id}`));
  let stopping: Promise<void> | undefined;
  engine.on((event) => {
    if (event.type === 'item' && event.record.event.type === 'notice') stopping ??= engine.stop();
    if (event.type === 'item' && 'id' in event.record.event) seen.push(`item ${event.record.event.id}`);
  });
  void engine.ask(USER, 'a', 'go').catch(() => {});
  while (!turn.emit) await tick();
  // One stack: the notice's listener stops the engine only after all three are out.
  turn.emit(notice);
  turn.emit(piece('t', 'Hi'));
  turn.emit({ type: 'text', text: 'Hi', id: 't' });
  await until(() => stopping !== undefined);
  await stopping;
  expect(seen).toEqual(['piece t', 'item t']);
});

test('what the user accepted for the session is not asked again, until the session is reset', async () => {
  const engine = new Engine({ approvals: true });
  const adapter: AgentAdapter = {
    kind: 'fake',
    open: (input) => ({
      alive: true,
      async runTurn(prompt, onEvent) {
        onEvent({ type: 'session', sessionId: 's-1' });
        const decision = await input.requestApproval!('Bash', { command: prompt.split('\n').at(-1) });
        return { text: decision.type, isError: false };
      },
      interrupt() {},
      close() {},
    }),
  };
  engine.addAgent({ name: 'a', adapter });
  let asked = 0;
  engine.on((event) => {
    const request = approvalAsked(event);
    if (!request) return;
    asked++;
    engine.resolveApproval(request.id, { type: 'acceptForSession' });
  });
  expect(await engine.ask(USER, 'a', 'ls')).toBe('acceptForSession');
  expect(await engine.ask(USER, 'a', 'ls')).toBe('accept');
  expect(asked).toBe(1);
  expect(engine.resetSession('a')).toBe(true);
  expect(await engine.ask(USER, 'a', 'ls')).toBe('acceptForSession');
  expect(asked).toBe(2);
  await engine.stop();
});

test('a request of an agent that was removed cannot be answered for the agent added in its place', async () => {
  const engine = new Engine({ approvals: true });
  const adapter: AgentAdapter = {
    kind: 'fake',
    open: (input) => ({
      alive: true,
      async runTurn(prompt, onEvent) {
        onEvent({ type: 'session', sessionId: 's-1' });
        const decision = await input.requestApproval!('Bash', { command: prompt.split('\n').at(-1) });
        return { text: decision.type, isError: false };
      },
      interrupt() {},
      close() {},
    }),
  };
  const pending: number[] = [];
  engine.on((event) => {
    const request = approvalAsked(event);
    if (request) pending.push(request.id);
  });
  engine.addAgent({ name: 'a', adapter });
  const old = engine.ask(USER, 'a', 'ls').catch(() => 'gone');
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  engine.removeAgent('a');
  engine.addAgent({ name: 'a', adapter });
  // Already expired with the agent that asked it.
  expect(engine.resolveApproval(pending[0]!, { type: 'acceptForSession' })).toBe(false);
  expect(engine.snapshot().requests[0]!.status).toBe('expired');
  expect(await old).toBe('gone');
  const again = engine.ask(USER, 'a', 'ls');
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  expect(engine.resolveApproval(pending[1]!, { type: 'accept' })).toBe(true);
  expect(await again).toBe('accept');
  await engine.stop();
});

/**
 * Adapter whose sessions are kept for the test to call back on. The last line of
 * the prompt: "id:<x>" reports conversation <x>; "ask" asks to run `ls` and answers
 * with the decision; "hang" waits for an interrupt; "die:<x>" dies, its result naming
 * conversation <x>; anything else is echoed.
 */
function sessionsOf() {
  const opened: Array<{ input: SessionInput; onEvent?: (event: AdapterEvent) => void }> = [];
  const adapter: AgentAdapter = {
    kind: 'fake',
    open(input) {
      const session: (typeof opened)[number] = { input };
      opened.push(session);
      let stop: ((result: TurnResult) => void) | undefined;
      const live = {
        alive: true,
        async runTurn(prompt: string, onEvent: (event: AdapterEvent) => void): Promise<TurnResult> {
          session.onEvent = onEvent;
          const lines = prompt.split('\n').slice(1);
          const dies = lines.find((line) => line.startsWith('die:'));
          if (dies) {
            live.alive = false;
            return { sessionId: dies.slice(4), text: 'died', isError: true };
          }
          for (const line of lines) if (line.startsWith('id:')) onEvent({ type: 'session', sessionId: line.slice(3) });
          if (lines.includes('ask')) {
            const decision = await input.requestApproval!('Bash', { command: 'ls' });
            return { text: decision.type, isError: false };
          }
          if (lines.includes('hang')) return new Promise<TurnResult>((res) => (stop = res));
          return { text: 'ok', isError: false };
        },
        interrupt() {
          stop?.({ text: 'interrupted', isError: true, interrupted: true });
        },
        close() {},
      };
      return live;
    },
  };
  return { adapter, opened };
}

function approving(engine: Engine, decision: 'acceptForSession' | 'hold' = 'acceptForSession') {
  const asked: number[] = [];
  engine.on((event) => {
    const request = approvalAsked(event);
    if (!request) return;
    asked.push(request.id);
    if (decision === 'acceptForSession') engine.resolveApproval(request.id, { type: 'acceptForSession' });
  });
  return asked;
}

describe('what was accepted belongs to the session it was accepted in', () => {
  test('accepted before the conversation had an id, it ends with that process', async () => {
    const engine = new Engine({ approvals: true });
    const { adapter } = sessionsOf();
    engine.addAgent({ name: 'a', adapter });
    const asked = approving(engine);
    expect(await engine.ask(USER, 'a', 'ask')).toBe('acceptForSession');
    // Another process, opened without a conversation to resume: it starts one of its own.
    expect(engine.updateAgent('a', { role: 'other' })).toBe(true);
    expect(await engine.ask(USER, 'a', 'id:new\nask')).toBe('acceptForSession');
    expect(asked).toHaveLength(2);
    await engine.stop();
  });

  test('a request of one conversation accepted after another began counts once', async () => {
    const engine = new Engine({ approvals: true });
    const { adapter, opened } = sessionsOf();
    engine.addAgent({ name: 'a', adapter });
    const asked = approving(engine, 'hold');
    const answer = engine.ask(USER, 'a', 'id:old\nask');
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    opened[0]!.onEvent!({ type: 'session', sessionId: 'new' });
    expect(engine.resolveApproval(asked[0]!, { type: 'acceptForSession' })).toBe(true);
    // Only that once: the agent heard `accept`, and nothing holds for the new conversation.
    expect(await answer).toBe('accept');
    expect(engine.snapshot().requests[0]).toMatchObject({ status: 'resolved', decision: { type: 'accept' } });
    const again = engine.ask(USER, 'a', 'ask');
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    engine.resolveApproval(asked[1]!, { type: 'accept' });
    await again;
    await engine.stop();
  });

  test('a session that was replaced cannot ask anything of its successor', async () => {
    const engine = new Engine({ approvals: true });
    const { adapter, opened } = sessionsOf();
    engine.addAgent({ name: 'a', adapter });
    const asked = approving(engine);
    await engine.ask(USER, 'a', 'id:s-1');
    const old = opened[0]!.input;
    engine.removeAgent('a');
    engine.addAgent({ name: 'a', adapter });
    const running = engine.ask(USER, 'a', 'id:s-1\nhang').catch(() => 'stopped');
    await vi.waitFor(() => expect(opened).toHaveLength(2));
    // The removed agent's session calls back while its successor runs a turn.
    expect(await old.requestApproval!('Bash', { command: 'ls' })).toMatchObject({ type: 'decline' });
    expect(await old.requestUserInput!([{ id: 'q', question: 'Which?', options: [] }])).toBeUndefined();
    old.onStatus!({ model: 'ghost' });
    expect(asked).toEqual([]);
    expect(engine.snapshot().requests).toEqual([]);
    expect(engine.snapshot().agents[0]!.status?.model).toBeUndefined();
    engine.interrupt('a');
    await running;
    await engine.stop();
  });

  test('two agents in the same conversation do not share what was accepted', async () => {
    const engine = new Engine({ approvals: true });
    const { adapter } = sessionsOf();
    engine.addAgent({ name: 'a', adapter, sessionId: 'same' });
    engine.addAgent({ name: 'b', adapter, sessionId: 'same' });
    const asked = approving(engine);
    await engine.ask(USER, 'a', 'ask');
    await engine.ask(USER, 'b', 'ask');
    expect(asked).toHaveLength(2);
    await engine.stop();
  });
});

test('a request asked in a conversation the session left and came back to counts once', async () => {
  const engine = new Engine({ approvals: true });
  const { adapter, opened } = sessionsOf();
  engine.addAgent({ name: 'a', adapter });
  const asked = approving(engine, 'hold');
  const answer = engine.ask(USER, 'a', 'id:A\nask');
  await vi.waitFor(() => expect(asked).toHaveLength(1));
  opened[0]!.onEvent!({ type: 'session', sessionId: 'B' });
  opened[0]!.onEvent!({ type: 'session', sessionId: 'A' });
  expect(engine.resolveApproval(asked[0]!, { type: 'acceptForSession' })).toBe(true);
  expect(await answer).toBe('accept');
  // Asked again: nothing was remembered.
  const again = engine.ask(USER, 'a', 'ask');
  await vi.waitFor(() => expect(asked).toHaveLength(2));
  engine.resolveApproval(asked[1]!, { type: 'accept' });
  expect(await again).toBe('accept');
  await engine.stop();
});

test('what was accepted does not outlive its process, even across conversations named by dead ones', async () => {
  const engine = new Engine({ approvals: true });
  const { adapter } = sessionsOf();
  engine.addAgent({ name: 'a', adapter });
  const asked = approving(engine);
  expect(await engine.ask(USER, 'a', 'id:A\nask')).toBe('acceptForSession');
  // Two processes die, their results naming B and then A again.
  await expect(engine.ask(USER, 'a', 'die:B')).rejects.toThrow();
  await expect(engine.ask(USER, 'a', 'die:A')).rejects.toThrow();
  expect(engine.sessions()).toEqual({ a: 'A' });
  expect(await engine.ask(USER, 'a', 'ask')).toBe('acceptForSession');
  expect(asked).toHaveLength(2);
  // A process reopened on the same conversation asks again too.
  expect(engine.updateAgent('a', { role: 'reopened' })).toBe(true);
  expect(await engine.ask(USER, 'a', 'ask')).toBe('acceptForSession');
  expect(asked).toHaveLength(3);
  // Within one process it holds.
  expect(await engine.ask(USER, 'a', 'ask')).toBe('accept');
  expect(asked).toHaveLength(3);
  await engine.stop();
});

/**
 * Adapter whose conversations are lists of what the user said, kept across its
 * sessions like a CLI's on disk. The last line of the prompt: "recall" answers
 * with the conversation so far; "ask" asks to run `ls` and answers with the
 * decision; "hang" waits for an interrupt; anything else is kept and answered "ok".
 * A conversation starts with the first turn of a session, which reports its id
 * then, as Claude does; `forkFrom` makes it a copy. One that is not there
 * (`conversations.delete`) fails the turn as lost.
 */
function memory(kind = 'mem', capabilities: AgentAdapter['capabilities'] = { resume: true, fork: true }) {
  const conversations = new Map<string, string[]>();
  const opens: SessionInput[] = [];
  /** What each open session reports as its conversation, for tests to make it lie. */
  const report = { as: undefined as string | undefined };
  let next = 0;
  const adapter: AgentAdapter = {
    kind,
    capabilities,
    open(input) {
      opens.push(input);
      let id = input.sessionId;
      let stop: ((result: TurnResult) => void) | undefined;
      const session = {
        alive: true,
        async runTurn(prompt: string, onEvent: (event: AdapterEvent) => void): Promise<TurnResult> {
          const text = prompt.split('\n').at(-1)!;
          const lost = (missing: string): TurnResult => {
            session.alive = false;
            return { text: `no conversation ${missing}`, isError: true, failure: { kind: 'transport', sessionReusable: false } };
          };
          if (id === undefined) {
            if (input.forkFrom !== undefined) {
              const source = conversations.get(input.forkFrom);
              if (!source) return lost(input.forkFrom);
              id = `${input.forkFrom}+${++next}`;
              conversations.set(id, [...source]);
            } else {
              id = `c${++next}`;
              conversations.set(id, []);
            }
            onEvent({ type: 'session', sessionId: report.as ?? id });
          } else if (!conversations.has(id)) return lost(id);
          const said = conversations.get(id)!;
          if (text === 'recall') return { sessionId: id, text: said.join(','), isError: false };
          if (text === 'ask') {
            const decision = await input.requestApproval!('Bash', { command: 'ls' });
            return { sessionId: id, text: decision.type, isError: false };
          }
          if (text === 'hang') return new Promise<TurnResult>((res) => (stop = res));
          said.push(text);
          return { sessionId: id, text: 'ok', isError: false };
        },
        interrupt() {
          stop?.({ text: 'interrupted', isError: true, interrupted: true });
        },
        close() {
          session.alive = false;
          stop?.({ text: 'closed', isError: true });
        },
      };
      return session;
    },
  };
  return { adapter, conversations, opens, report };
}

const history = (engine: Engine, agent: string) =>
  engine
    .snapshot()
    .conversations.filter((conversation) => conversation.agent === agent && !conversation.forgotten)
    .map((conversation) => conversation.sessionId);

describe('conversations', () => {
  test('a reset keeps the conversation in the history; a switch goes back to it and the next turn continues it', async () => {
    const engine = new Engine();
    const { adapter, opens } = memory();
    engine.addAgent({ name: 'a', adapter });
    expect(await engine.ask(USER, 'a', 'one')).toBe('ok');
    expect(engine.resetSession('a')).toBe(true);
    expect(await engine.ask(USER, 'a', 'two')).toBe('ok');
    expect(history(engine, 'a')).toEqual(['c1', 'c2']);
    expect(engine.snapshot().conversations).toMatchObject([
      { id: 1, agent: 'a', adapter: 'mem', sessionId: 'c1', title: 'one' },
      { id: 2, agent: 'a', adapter: 'mem', sessionId: 'c2', title: 'two' },
    ]);

    engine.switchSession('a', 'c1');
    expect(engine.snapshot().agents[0]!.sessionId).toBe('c1');
    expect(await engine.ask(USER, 'a', 'recall')).toBe('one');
    // The switch closed the process: the next one resumed c1.
    expect(opens.map((input) => input.sessionId)).toEqual([undefined, undefined, 'c1']);
    // And back: A → B → A.
    engine.switchSession('a', 'c2');
    engine.switchSession('a', 'c1');
    expect(await engine.ask(USER, 'a', 'recall')).toBe('one');
    expect(opens).toHaveLength(4);
    // Switching to the conversation it is in changes nothing.
    engine.switchSession('a', 'c1');
    expect(opens).toHaveLength(4);
    await engine.stop();
  });

  test('a switch is refused in the middle of a turn, to a conversation not in the history, and to one of another CLI', async () => {
    const engine = new Engine();
    const { adapter } = memory();
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'one');
    engine.resetSession('a');
    const running = engine.ask(USER, 'a', 'hang').catch((error: Error) => error.message);
    await tick();
    expect(() => engine.switchSession('a', 'c1')).toThrow(/middle of a turn/);
    engine.interrupt('a');
    await running;
    expect(() => engine.switchSession('a', 'nope')).toThrow(/not in the history/);
    expect(() => engine.switchSession('b', 'c1')).toThrow(/unknown agent/);
    expect(() => engine.switchSession('a', '' as string)).toThrow(/non-empty string/);
    // The same name on another kind of CLI is a new start; the old conversations are not its to continue.
    engine.removeAgent('a');
    engine.addAgent({ name: 'a', adapter: memory('other').adapter });
    expect(engine.snapshot().agents[0]!.sessionId).toBeUndefined();
    expect(() => engine.switchSession('a', 'c1')).toThrow(/of a "mem" CLI/);
    await engine.stop();
  });

  test('a switch while messages wait in the queue of a held agent: they run in the conversation switched to', async () => {
    const engine = new Engine();
    const { adapter } = memory();
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'one');
    engine.resetSession('a');
    await engine.ask(USER, 'a', 'two');
    const running = engine.ask(USER, 'a', 'hang').catch(() => 'stopped');
    await tick();
    const queued = engine.ask(USER, 'a', 'recall');
    engine.interrupt('a', { hold: true });
    expect(await running).toBe('stopped');
    expect(engine.agentRecord('a')!.held).toBe(true);
    engine.switchSession('a', 'c1');
    engine.resume('a');
    expect(await queued).toBe('one');
    await engine.stop();
  });

  test('what was accepted for the session does not follow a switch, either way', async () => {
    const engine = new Engine({ approvals: true });
    const { adapter } = memory();
    engine.addAgent({ name: 'a', adapter });
    const asked = approving(engine);
    expect(await engine.ask(USER, 'a', 'ask')).toBe('acceptForSession');
    expect(await engine.ask(USER, 'a', 'ask')).toBe('accept');
    engine.resetSession('a');
    expect(await engine.ask(USER, 'a', 'ask')).toBe('acceptForSession');
    engine.switchSession('a', 'c1');
    expect(await engine.ask(USER, 'a', 'ask')).toBe('acceptForSession');
    expect(asked).toHaveLength(3);
    await engine.stop();
  });

  test('forget takes a conversation out of the history, but never the current one', async () => {
    const engine = new Engine();
    const { adapter, conversations } = memory();
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'one');
    engine.resetSession('a');
    await engine.ask(USER, 'a', 'two');
    expect(() => engine.forgetSession('a', 'c2')).toThrow(/current one/);
    engine.forgetSession('a', 'c1');
    expect(history(engine, 'a')).toEqual(['c2']);
    expect(engine.snapshot().conversations[0]).toMatchObject({ sessionId: 'c1', forgotten: true });
    // The CLI keeps it; only the history lets it go.
    expect(conversations.has('c1')).toBe(true);
    expect(() => engine.switchSession('a', 'c1')).toThrow(/not in the history/);
    expect(() => engine.forgetSession('a', 'c1')).toThrow(/not in the history/);
    // A conversation of a removed agent can be forgotten too, but not the one it would come back to.
    engine.resetSession('a');
    await engine.ask(USER, 'a', 'three');
    engine.removeAgent('a');
    engine.forgetSession('a', 'c2');
    expect(() => engine.forgetSession('a', 'c3')).toThrow(/current one/);
    expect(history(engine, 'a')).toEqual(['c3']);
    await engine.stop();
  });

  test('a conversation is titled by the first message of the user that runs in it, or as renamed', async () => {
    const engine = new Engine();
    const { adapter } = memory();
    const titleOfA = () => engine.snapshot().conversations.find((conversation) => conversation.agent === 'a')!;
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter: scripted(async () => engine.ask('b', 'a', 'from b')) });
    // Started by another agent's message: no title yet.
    await engine.ask(USER, 'b', 'go');
    expect(titleOfA()).not.toHaveProperty('title');
    // A command of the CLI is no title either.
    await engine.ask(USER, 'a', '/compact');
    expect(titleOfA()).not.toHaveProperty('title');
    const long = `  ${'word '.repeat(30)}\n\nmore`;
    await engine.ask(USER, 'a', long);
    const title = titleOfA()!.title!;
    expect(Array.from(title)).toHaveLength(80);
    expect(title).toMatch(/^word word .*…$/);
    // The first one stays.
    await engine.ask(USER, 'a', 'later');
    expect(titleOfA()!.title).toBe(title);

    engine.renameSession('a', 'c1', ' My\n  talk ');
    expect(titleOfA()!.title).toBe('My talk');
    engine.renameSession('a', 'c1', 'x'.repeat(500));
    expect(Array.from(titleOfA()!.title!)).toHaveLength(200);
    expect(() => engine.renameSession('a', 'c1', '   ')).toThrow(/blank/);
    expect(() => engine.renameSession('a', 'c1', 3 as unknown as string)).toThrow(/non-empty string/);
    expect(() => engine.renameSession('a', 'nope', 'x')).toThrow(/not in the history/);
    expect(() => engine.renameSession('z', 'c1', 'x')).toThrow(/unknown agent/);
    await engine.stop();
  });

  test(`the history keeps at most ${MAX_CONVERSATIONS} conversations: the least recently used is forgotten`, async () => {
    // Each step a second later: the order of use does not hang on the clock's resolution.
    vi.useFakeTimers({ toFake: ['Date'] });
    const later = () => vi.setSystemTime(Date.now() + 1000);
    const engine = new Engine();
    const { adapter } = memory();
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'first');
    later();
    engine.resetSession('a');
    await engine.ask(USER, 'a', 'second');
    later();
    // The first is used again: the second is now the oldest.
    engine.switchSession('a', 'c1');
    await engine.ask(USER, 'a', 'again');
    later();
    for (let i = 3; i <= MAX_CONVERSATIONS + 1; i++) {
      engine.resetSession('a');
      await engine.ask(USER, 'a', `n${i}`);
      later();
    }
    vi.useRealTimers();
    const kept = history(engine, 'a');
    expect(kept).toHaveLength(MAX_CONVERSATIONS);
    expect(kept).toContain('c1');
    expect(kept).not.toContain('c2');
    expect(engine.snapshot().conversations.find((c) => c.sessionId === 'c2')).toMatchObject({ forgotten: true });
    await engine.stop();
  });
});

describe('restoring an agent', () => {
  test('brings it back as it was, with its conversation and history', async () => {
    const engine = new Engine();
    const { adapter, opens } = memory();
    engine.addAgent({ name: 'b', adapter: memory('b').adapter });
    engine.addAgent({ name: 'a', adapter, role: 'helper', model: 'm1', peers: ['b'], mode: 'auto', options: { x: 1 } });
    await engine.ask(USER, 'a', 'one');
    engine.resetSession('a');
    await engine.ask(USER, 'a', 'two');
    engine.removeAgent('a');
    expect(() => engine.restoreAgent('a', memory('other').adapter)).toThrow(/cannot be restored on "other"/);
    expect(() => engine.restoreAgent('nobody', adapter)).toThrow(/unknown agent/);
    engine.restoreAgent('a', adapter);
    expect(() => engine.restoreAgent('a', adapter)).toThrow(/already exists/);
    expect(engine.snapshot().agents.find((agent) => agent.name === 'a')).toMatchObject({
      role: 'helper',
      model: 'm1',
      peers: ['b'],
      mode: 'auto',
      options: { x: 1 },
      sessionId: 'c2',
      busy: false,
    });
    expect(engine.snapshot().agents.find((agent) => agent.name === 'a')).not.toHaveProperty('removed');
    expect(await engine.ask(USER, 'a', 'recall')).toBe('two');
    expect(opens.at(-1)).toMatchObject({ sessionId: 'c2', model: 'm1' });
    engine.switchSession('a', 'c1');
    expect(await engine.ask(USER, 'a', 'recall')).toBe('one');
    await engine.stop();
  });

  test('restored while its removed self is still ending a turn: the end of that turn does not overwrite it', async () => {
    const engine = new Engine({ approvals: true });
    const { adapter } = memory();
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'one');
    const asked: number[] = [];
    engine.on((event) => {
      const request = approvalAsked(event);
      if (request) asked.push(request.id);
    });
    const old = engine.ask(USER, 'a', 'ask').catch((error: Error) => error.message);
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    engine.removeAgent('a');
    engine.restoreAgent('a', adapter);
    expect(await old).toMatch(/removed/);
    await tick();
    const record = engine.snapshot().agents[0]!;
    expect(record).not.toHaveProperty('removed');
    expect(record.busy).toBe(false);
    // Its request went with the removed one; nothing of it holds for the restored agent.
    expect(engine.resolveApproval(asked[0]!, { type: 'accept' })).toBe(false);
    expect(await engine.ask(USER, 'a', 'recall')).toBe('one');
    await engine.stop();
  });
});

describe('forking an agent', () => {
  test('makes a copy of the conversation on its first turn; the original stays as it was', async () => {
    const engine = new Engine();
    const { adapter, opens } = memory();
    engine.addAgent({ name: 'a', adapter, role: 'origin', model: 'm1', options: { x: 1 } });
    await engine.ask(USER, 'a', 'falcon');
    engine.forkAgent('a', { name: 'b', role: 'copy' });
    expect(engine.snapshot().agents.find((agent) => agent.name === 'b')).toMatchObject({
      role: 'copy',
      model: 'm1',
      options: { x: 1 },
      forkFrom: { agent: 'a', sessionId: 'c1' },
    });
    expect(history(engine, 'b')).toEqual([]);

    expect(await engine.ask(USER, 'b', 'recall')).toBe('falcon');
    expect(opens.at(-1)).toMatchObject({ agent: 'b', forkFrom: 'c1' });
    expect(opens.at(-1)!.sessionId).toBeUndefined();
    await engine.ask(USER, 'b', 'banjo');
    expect(await engine.ask(USER, 'b', 'recall')).toBe('falcon,banjo');
    expect(await engine.ask(USER, 'a', 'recall')).toBe('falcon');

    const b = engine.snapshot().agents.find((agent) => agent.name === 'b')!;
    expect(b).not.toHaveProperty('forkFrom');
    expect(b.sessionId).toBe('c1+2');
    expect(engine.snapshot().conversations.find((c) => c.agent === 'b')).toMatchObject({
      sessionId: 'c1+2',
      forkedFrom: { agent: 'a', sessionId: 'c1' },
      title: 'recall',
    });
    // Its next process resumes its own conversation.
    engine.updateAgent('b', { role: 'reopened' });
    expect(await engine.ask(USER, 'b', 'recall')).toBe('falcon,banjo');
    expect(opens.at(-1)).toMatchObject({ agent: 'b', sessionId: 'c1+2' });
    expect(opens.at(-1)).not.toHaveProperty('forkFrom');
    await engine.stop();
  });

  test('is refused when it cannot be done', async () => {
    const engine = new Engine();
    const { adapter } = memory();
    engine.addAgent({ name: 'a', adapter });
    expect(() => engine.forkAgent('a', { name: 'b' })).toThrow(/no conversation/);
    await engine.ask(USER, 'a', 'one');
    expect(() => engine.forkAgent('nobody', { name: 'b' })).toThrow(/unknown agent/);
    expect(() => engine.forkAgent('a', { name: 'a' })).toThrow(/already exists/);
    expect(() => engine.forkAgent('a', { name: 'bad name' })).toThrow(/invalid agent name/);
    expect(() => engine.forkAgent('a', { name: USER })).toThrow(/reserved/);
    // Into another kind of CLI it is no longer refused: the copy is portable (task 17).
    engine.forkAgent('a', { name: 'x1', adapter: memory('other').adapter });
    expect(engine.agentRecord('x1')).toMatchObject({ adapter: 'other', contextFrom: { agent: 'a' } });
    const running = engine.ask(USER, 'a', 'hang').catch(() => 'stopped');
    await tick();
    // In the middle of a turn it is no longer refused either (0.19): the copy is the transcript, never the CLI's.
    engine.forkAgent('a', { name: 'mid' });
    expect(engine.agentRecord('mid')).toMatchObject({ contextFrom: { agent: 'a' } });
    expect(engine.agentRecord('mid')).not.toHaveProperty('forkFrom');
    engine.removeAgent('mid');
    engine.interrupt('a');
    await running;
    // The name of a removed agent is that agent's: restore it instead.
    engine.addAgent({ name: 'old', adapter: memory('o').adapter });
    engine.removeAgent('old');
    expect(() => engine.forkAgent('a', { name: 'old' })).toThrow(/restore it, or choose another name/);
    // A CLI that does not fork.
    engine.addAgent({ name: 'plain', adapter: memory('plain', { resume: true }).adapter });
    await engine.ask(USER, 'plain', 'one');
    // Nor is it refused for a CLI that does not fork: portable too.
    engine.forkAgent('plain', { name: 'c' });
    expect(engine.agentRecord('c')).toMatchObject({ adapter: 'plain', contextFrom: { agent: 'plain' } });
    expect(engine.agentRecord('c')).not.toHaveProperty('forkFrom');
    expect(engine.snapshot().agents.map((agent) => agent.name)).toEqual(['a', 'x1', 'mid', 'old', 'plain', 'c']);
    await engine.stop();
  });

  test('a copy that cannot be made fails the turn as a lost conversation; the agent still waits to fork', async () => {
    const engine = new Engine();
    const { adapter, conversations } = memory();
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'one');
    engine.forkAgent('a', { name: 'b' });
    const saved = conversations.get('c1')!;
    conversations.delete('c1');
    const error = await engine.ask(USER, 'b', 'recall').catch((failure: AgentFailure) => failure);
    expect(error).toBeInstanceOf(AgentFailure);
    expect(error).toMatchObject({ kind: 'transport', sessionReusable: false });
    expect(engine.snapshot().agents.find((agent) => agent.name === 'b')).toMatchObject({
      forkFrom: { agent: 'a', sessionId: 'c1' },
    });
    expect(engine.snapshot().agents.find((agent) => agent.name === 'b')!.sessionId).toBeUndefined();
    // Tried again once the conversation is there.
    conversations.set('c1', saved);
    expect(await engine.ask(USER, 'b', 'recall')).toBe('one');
    // A reset, instead, gives up the copy.
    engine.forkAgent('a', { name: 'c' });
    engine.resetSession('c');
    expect(engine.snapshot().agents.find((agent) => agent.name === 'c')).not.toHaveProperty('forkFrom');
    expect(await engine.ask(USER, 'c', 'recall')).toBe('');
    await engine.stop();
  });

  test('the origin removed before the first turn: the copy is still made from the conversation', async () => {
    const engine = new Engine();
    const { adapter } = memory();
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'one');
    engine.forkAgent('a', { name: 'b' });
    engine.removeAgent('a');
    expect(await engine.ask(USER, 'b', 'recall')).toBe('one');
    await engine.stop();
  });

  test('removed in the middle of its first turn: nothing of that turn sticks, and restored it forks again', async () => {
    const engine = new Engine();
    const { adapter, opens } = memory();
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'one');
    engine.forkAgent('a', { name: 'b' });
    const deaf: AgentAdapter = {
      kind: 'mem',
      capabilities: { fork: true },
      open(input) {
        opens.push(input);
        let emit: ((event: AdapterEvent) => void) | undefined;
        return {
          alive: true,
          runTurn: (_prompt, onEvent) => {
            emit = onEvent;
            return new Promise<TurnResult>(() => {});
          },
          interrupt() {},
          close() {
            // The copy's id comes after the session was closed.
            emit?.({ type: 'session', sessionId: 'late-copy' });
          },
        };
      },
    };
    engine.removeAgent('b');
    engine.restoreAgent('b', deaf);
    const turn = engine.ask(USER, 'b', 'x').catch((error: Error) => error.message);
    await tick();
    engine.removeAgent('b');
    expect(await turn).toMatch(/removed/);
    await tick();
    expect(engine.agentRecord('b')).toMatchObject({ removed: true, forkFrom: { agent: 'a', sessionId: 'c1' } });
    expect(engine.agentRecord('b')!.sessionId).toBeUndefined();
    expect(history(engine, 'b')).toEqual([]);
    engine.restoreAgent('b', adapter);
    expect(await engine.ask(USER, 'b', 'recall')).toBe('one');
    expect(opens.at(-1)).toMatchObject({ agent: 'b', forkFrom: 'c1' });
    await engine.stop();
  });

  test('a session that reports the conversation it copies is not taken into it', async () => {
    const engine = new Engine();
    const { adapter, report } = memory();
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'one');
    engine.forkAgent('a', { name: 'b' });
    report.as = 'c1';
    await engine.ask(USER, 'b', 'two');
    // Neither the event nor the result's id (the copy's own) made it c1.
    expect(engine.agentRecord('b')!.sessionId).toBe('c1+2');
    expect(history(engine, 'b')).toEqual(['c1+2']);
    await engine.stop();
  });

  test('an agent whose CLI turns out not to fork fails its turn instead of starting anew', async () => {
    const engine = new Engine();
    const { adapter } = memory();
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'one');
    engine.forkAgent('a', { name: 'b' });
    engine.removeAgent('b');
    // Brought back on an adapter of the same kind whose CLI does not fork.
    engine.restoreAgent('b', memory('mem', { resume: true }).adapter);
    await expect(engine.ask(USER, 'b', 'recall')).rejects.toMatchObject({ sessionReusable: false });
    expect(engine.agentRecord('b')!.forkFrom).toEqual({ agent: 'a', sessionId: 'c1' });
    await engine.stop();
  });
});

/** Adapter of kind `kind` whose every session is in conversation `id`. */
function fixedId(kind: string, id: string): AgentAdapter {
  return {
    kind,
    capabilities: { resume: true },
    open: () => ({
      alive: true,
      async runTurn(_prompt, onEvent) {
        onEvent({ type: 'session', sessionId: id });
        return { sessionId: id, text: kind, isError: false };
      },
      interrupt() {},
      close() {},
    }),
  };
}

describe('conversations: what the review of task 14 found', () => {
  test('1. the end of an abandoned turn leaves alone an agent recreated and removed again meanwhile', async () => {
    const engine = new Engine();
    const { adapter } = memory();
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'one');
    const old = engine.ask(USER, 'a', 'hang').catch((error: Error) => error.message);
    await tick();
    const other = memory('other').adapter;
    engine.removeAgent('a');
    engine.addAgent({ name: 'a', adapter: other, sessionId: 'x9' });
    engine.removeAgent('a');
    expect(await old).toMatch(/removed/);
    await tick();
    expect(engine.agentRecord('a')).toMatchObject({ adapter: 'other', sessionId: 'x9', removed: true, busy: false });
    engine.restoreAgent('a', other);
    expect(engine.agentRecord('a')).toMatchObject({ adapter: 'other', sessionId: 'x9', busy: false });
    await engine.stop();
  });

  test('2. conversations of two kinds of CLI with the same id are two conversations', async () => {
    const engine = new Engine();
    engine.addAgent({ name: 'a', adapter: fixedId('k1', 'common') });
    await engine.ask(USER, 'a', 'first');
    engine.removeAgent('a');
    engine.addAgent({ name: 'a', adapter: fixedId('k2', 'common') });
    await engine.ask(USER, 'a', 'second');
    expect(engine.snapshot().conversations).toMatchObject([
      { agent: 'a', adapter: 'k1', sessionId: 'common', title: 'first' },
      { agent: 'a', adapter: 'k2', sessionId: 'common', title: 'second' },
    ]);
    engine.resetSession('a');
    engine.switchSession('a', 'common');
    expect(engine.agentRecord('a')!.sessionId).toBe('common');
    // The other CLI's is named by its kind.
    engine.forgetSession('a', 'common', 'k1');
    expect(engine.snapshot().conversations.map((c) => [c.adapter, c.forgotten ?? false])).toEqual([
      ['k1', true],
      ['k2', false],
    ]);
    await engine.stop();
  });

  test('3. a running turn says its conversation as soon as it is known', async () => {
    const engine = new Engine();
    const { adapter } = memory();
    engine.addAgent({ name: 'a', adapter });
    const running = engine.ask(USER, 'a', 'hang').catch(() => 'stopped');
    await tick();
    expect(engine.snapshot().turns[0]).toMatchObject({ status: 'running', sessionId: 'c1' });
    engine.interrupt('a');
    await running;
    // One resumed says it from the start.
    const again = engine.ask(USER, 'a', 'hang').catch(() => 'stopped');
    await tick();
    expect(engine.snapshot().turns[1]).toMatchObject({ status: 'running', sessionId: 'c1' });
    engine.interrupt('a');
    await again;
    await engine.stop();
  });

  test('6. the order of use does not hang on the clock: the conversation used last is kept', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000_000 });
    try {
      const engine = new Engine();
      const { adapter } = memory();
      engine.addAgent({ name: 'a', adapter });
      for (let i = 1; i <= MAX_CONVERSATIONS; i++) {
        if (i > 1) engine.resetSession('a');
        await engine.ask(USER, 'a', `n${i}`);
      }
      engine.switchSession('a', 'c1');
      await engine.ask(USER, 'a', 'again');
      engine.resetSession('a');
      await engine.ask(USER, 'a', 'newest');
      const kept = history(engine, 'a');
      expect(kept).toHaveLength(MAX_CONVERSATIONS);
      expect(kept).toContain('c1');
      expect(kept).not.toContain('c2');
      await engine.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  test('7. the first message of the user that reaches the conversation by steer titles it', async () => {
    const engine = new Engine();
    let release: ((result: TurnResult) => void) | undefined;
    const steering: AgentAdapter = {
      kind: 'steering',
      capabilities: { steer: true },
      open: () => ({
        alive: true,
        runTurn(_prompt, onEvent) {
          onEvent({ type: 'session', sessionId: 'st-1' });
          return new Promise<TurnResult>((res) => (release = res));
        },
        async steer(_text, id) {
          setImmediate(() => {
            sessionEvents?.({ type: 'steered', id });
            release?.({ sessionId: 'st-1', text: 'done', isError: false });
          });
          return true;
        },
        interrupt() {},
        close() {},
      }),
    };
    let sessionEvents: ((event: AdapterEvent) => void) | undefined;
    const wrapped: AgentAdapter = {
      ...steering,
      open: (input) => {
        const session = steering.open(input);
        return {
          ...session,
          get alive() {
            return true;
          },
          runTurn: (prompt, onEvent) => {
            sessionEvents = onEvent;
            return session.runTurn(prompt, onEvent);
          },
        };
      },
    };
    engine.addAgent({ name: 'a', adapter: wrapped });
    engine.addAgent({ name: 'b', adapter: memory('b').adapter });
    engine.send('b', 'a', 'from b');
    await tick();
    expect(engine.snapshot().conversations[0]).not.toHaveProperty('title');
    const { delivery } = await engine.dispatch('a', 'hello from the user', { mode: 'steer' });
    expect(delivery).toBe('steered');
    await engine.idle();
    expect(engine.snapshot().conversations[0]).toMatchObject({ sessionId: 'st-1', title: 'hello from the user' });
    await engine.stop();
  });

  test('8. a message that never reached the CLI neither titles the conversation nor counts as a use', async () => {
    const engine = new Engine();
    const broken: AgentAdapter = {
      kind: 'broken',
      open() {
        throw new Error('cannot start');
      },
    };
    engine.addAgent({ name: 'a', adapter: broken, sessionId: 'given' });
    const before = engine.snapshot().conversations;
    expect(before).toHaveLength(1);
    await expect(engine.ask(USER, 'a', 'never heard')).rejects.toThrow(/cannot start/);
    expect(engine.snapshot().conversations).toEqual(before);
    await engine.stop();
  });
});

/**
 * Adapter whose turns report conversation `id` (or the one resumed) and wait;
 * a text handed to `steer` goes in, and the turn then answers "done".
 */
function steeredInto(id = 'st-1'): AgentAdapter {
  return {
    kind: 'steering',
    capabilities: { steer: true, resume: true },
    open: (input) => {
      let emit: ((event: AdapterEvent) => void) | undefined;
      let release: ((result: TurnResult) => void) | undefined;
      const sessionId = input.sessionId ?? id;
      return {
        alive: true,
        runTurn(_prompt, onEvent) {
          emit = onEvent;
          onEvent({ type: 'session', sessionId });
          return new Promise<TurnResult>((res) => (release = res));
        },
        async steer(_text, steerId) {
          setImmediate(() => {
            emit?.({ type: 'steered', id: steerId });
            release?.({ sessionId, text: 'done', isError: false });
          });
          return true;
        },
        interrupt() {
          release?.({ sessionId, text: 'interrupted', isError: true, interrupted: true });
        },
        close() {},
      };
    },
  };
}

describe('conversations: what the second review of task 14 found', () => {
  test('1. a turn names the record of its conversation: two kinds of CLI with the same id stay apart', async () => {
    const engine = new Engine();
    engine.addAgent({ name: 'a', adapter: fixedId('k1', 'equal') });
    await engine.ask(USER, 'a', 'first');
    engine.removeAgent('a');
    engine.addAgent({ name: 'a', adapter: fixedId('k2', 'equal') });
    await engine.ask(USER, 'a', 'second');
    const { conversations, turns } = engine.snapshot();
    expect(conversations.map((c) => [c.id, c.adapter])).toEqual([
      [1, 'k1'],
      [2, 'k2'],
    ]);
    expect(turns.map((t) => [t.sessionId, t.conversation])).toEqual([
      ['equal', 1],
      ['equal', 2],
    ]);
    // Resumed from the start, a turn says it before it ends.
    const started: TurnRecord[] = [];
    engine.on((event) => {
      if (event.type === 'turn' && event.record.status === 'running') started.push(event.record);
    });
    await engine.ask(USER, 'a', 'x');
    expect(started[0]).toMatchObject({ sessionId: 'equal', conversation: 2 });
    await engine.stop();
  });

  test('2. a turn that ends with nothing from the CLI neither titles nor uses the conversation', async () => {
    const engine = new Engine();
    const { adapter } = memory();
    // A conversation the CLI does not have: the resume fails before anything is said.
    engine.addAgent({ name: 'a', adapter, sessionId: 'gone' });
    const before = engine.snapshot().conversations;
    expect(before).toMatchObject([{ sessionId: 'gone', used: 0 }]);
    await expect(engine.ask(USER, 'a', 'never heard')).rejects.toMatchObject({ sessionReusable: false });
    expect(engine.snapshot().conversations).toEqual(before);
    // A refusal that says nothing, the same.
    const refusing: AgentAdapter = {
      kind: 'refusing',
      open: () => ({
        alive: true,
        async runTurn(_prompt, onEvent) {
          onEvent({ type: 'session', sessionId: 'r-1' });
          return { sessionId: 'r-1', text: 'refused', isError: true, failure: { kind: 'permission' } };
        },
        interrupt() {},
        close() {},
      }),
    };
    engine.addAgent({ name: 'b', adapter: refusing });
    await expect(engine.ask(USER, 'b', 'not taken')).rejects.toThrow();
    const made = engine.snapshot().conversations.find((c) => c.agent === 'b')!;
    expect(made).toMatchObject({ sessionId: 'r-1', used: 0 });
    expect(made).not.toHaveProperty('title');
    expect(engine.snapshot().turns.at(-1)).toMatchObject({ sessionId: 'r-1', conversation: made.id });
    await engine.stop();
  });

  test('3. the message that started the turn titles the conversation before one steered into it', async () => {
    const engine = new Engine();
    engine.addAgent({ name: 'a', adapter: steeredInto(), sessionId: 'st-1' });
    const first = engine.ask(USER, 'a', 'the first words');
    await tick();
    const { delivery } = await engine.dispatch('a', 'the second words', { mode: 'steer' });
    expect(delivery).toBe('steered');
    expect(await first).toBe('done');
    expect(engine.snapshot().conversations).toMatchObject([{ sessionId: 'st-1', title: 'the first words' }]);
    await engine.stop();
  });

  /**
   * Adapter whose processes go only when the test says (`exits`), or when killed
   * if `killable`. "hang" waits; "suicide" ends its own process mid-turn, as an
   * adapter may; anything else answers "ok".
   */
  function slowExit(killable: boolean) {
    const exits: Array<() => void> = [];
    let opened = 0;
    const adapter: AgentAdapter = {
      kind: 'slow-exit',
      open() {
        opened++;
        let exit!: () => void;
        const exited = new Promise<void>((res) => (exit = res));
        exits.push(exit);
        let stop: ((result: TurnResult) => void) | undefined;
        let closes = 0;
        const session = {
          alive: true,
          exited,
          runTurn(prompt: string) {
            if (prompt.endsWith('hang')) return new Promise<TurnResult>((res) => (stop = res));
            if (prompt.endsWith('suicide')) {
              session.alive = false;
              return Promise.resolve({ text: 'killed itself', isError: true });
            }
            return Promise.resolve({ text: 'ok', isError: false });
          },
          interrupt() {},
          close() {
            closes++;
            stop?.({ text: 'closed', isError: true });
            // The engine closes it once; a second close is the kill after the grace.
            if (killable && closes > 1) exit();
          },
        };
        return session;
      },
    };
    return { adapter, exits, opened: () => opened };
  }

  test('5. no session of an agent opens before the process of its last one is gone', async () => {
    // A short cap: the stop at the end does not wait long for the process left running.
    const engine = new Engine({ interruptGraceMs: 60_000, exitCapMs: 50 });
    const { adapter, exits, opened } = slowExit(false);
    engine.addAgent({ name: 'a', adapter });
    const old = engine.ask(USER, 'a', 'hang').catch(() => 'removed');
    await tick();
    engine.removeAgent('a');
    engine.restoreAgent('a', adapter);
    let answered = false;
    const next = engine.ask(USER, 'a', 'go').then((text) => ((answered = true), text));
    let idle = false;
    void engine.idle().then(() => (idle = true));
    await old;
    await tick(30);
    // The message waits in the queue, and the engine is not idle meanwhile.
    expect(opened()).toBe(1);
    expect(answered).toBe(false);
    expect(idle).toBe(false);
    expect(engine.snapshot().messages.at(-1)).toMatchObject({ text: 'go', status: 'queued' });
    exits[0]!();
    expect(await next).toBe('ok');
    expect(opened()).toBe(2);
    await engine.stop();
  });

  test('1. past the grace the old process is killed and waited for; one that outlives that fails the turn, opens nothing', async () => {
    // Killed after the grace, it goes: only then does the next session open.
    const engine = new Engine({ interruptGraceMs: 30, exitCapMs: 100 });
    const killable = slowExit(true);
    engine.addAgent({ name: 'a', adapter: killable.adapter });
    expect(await engine.ask(USER, 'a', 'go')).toBe('ok');
    engine.updateAgent('a', { role: 'reopened' });
    expect(await engine.ask(USER, 'a', 'go')).toBe('ok');
    expect(killable.opened()).toBe(2);
    await engine.stop();

    // One that does not go even killed: the turn fails, and no second process is started.
    const stubborn = new Engine({ interruptGraceMs: 30, exitCapMs: 100 });
    const hard = slowExit(false);
    stubborn.addAgent({ name: 'a', adapter: hard.adapter });
    expect(await stubborn.ask(USER, 'a', 'go')).toBe('ok');
    stubborn.updateAgent('a', { role: 'reopened' });
    const failure = (await stubborn.ask(USER, 'a', 'go').catch((error: AgentFailure) => error)) as AgentFailure;
    expect(failure).toBeInstanceOf(AgentFailure);
    expect(failure).toMatchObject({ kind: 'transport' });
    expect(failure.message).toMatch(/previous process of a did not end/);
    expect(hard.opened()).toBe(1);
    // Once it is gone, the agent works again.
    hard.exits[0]!();
    expect(await stubborn.ask(USER, 'a', 'go')).toBe('ok');
    expect(hard.opened()).toBe(2);
    // A stop waits (up to the cap) for the processes it closed.
    let stopped = false;
    const stopping = stubborn.stop().then(() => (stopped = true));
    await tick(30);
    expect(stopped).toBe(false);
    hard.exits[1]!();
    await stopping;
  });

  test('5b. a session whose adapter ended its own process is waited for too', async () => {
    // Past the grace, still killed and waited for: the next session does not open on time alone.
    const engine = new Engine({ interruptGraceMs: 30, exitCapMs: 2_000 });
    const { adapter, exits, opened } = slowExit(false);
    engine.addAgent({ name: 'a', adapter });
    await expect(engine.ask(USER, 'a', 'suicide')).rejects.toThrow(/killed itself/);
    let answered = false;
    const next = engine.ask(USER, 'a', 'go').then((text) => ((answered = true), text));
    await tick(150);
    expect(opened()).toBe(1);
    expect(answered).toBe(false);
    exits[0]!();
    expect(await next).toBe('ok');
    expect(opened()).toBe(2);
    exits[1]!();
    await engine.stop();
  });
});

test('2. with the engine as a library, a message waiting for an old process holds Node up until it runs', async () => {
  const script = fileURLToPath(new URL('./fixtures/exit-wait.ts', import.meta.url));
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (chunk: Buffer) => (out += String(chunk)));
  const code = await new Promise<number | null>((res) => child.on('exit', res));
  expect(out.trim().split(/\r?\n/)).toEqual(['ok', 'stopped']);
  expect(code).toBe(0);
});

describe('conversations: what the third review of task 14 found', () => {
  test('3. an item of the conversation a turn left neither titles nor uses the one it moved to', async () => {
    const engine = new Engine();
    const moving: AgentAdapter = {
      kind: 'moving',
      open: () => ({
        alive: true,
        async runTurn(_prompt, onEvent) {
          onEvent({ type: 'text', text: 'said in old' });
          onEvent({ type: 'session', sessionId: 'new' });
          return { sessionId: 'new', text: 'failed in new', isError: true };
        },
        interrupt() {},
        close() {},
      }),
    };
    engine.addAgent({ name: 'a', adapter: moving, sessionId: 'old' });
    await expect(engine.ask(USER, 'a', 'hello there')).rejects.toThrow();
    const [old, fresh] = engine.snapshot().conversations;
    expect(old).toMatchObject({ sessionId: 'old', title: 'hello there' });
    expect(old!.used).toBeGreaterThan(0);
    expect(fresh).toMatchObject({ sessionId: 'new', used: 0 });
    expect(fresh).not.toHaveProperty('title');
    await engine.stop();
  });

  test('4. the title goes by the order the CLI took messages in, not the order it confirmed them', async () => {
    const engine = new Engine();
    let emit: ((event: AdapterEvent) => void) | undefined;
    let release: ((result: TurnResult) => void) | undefined;
    const calls: Array<{ id: string; answer: (taken: boolean) => void }> = [];
    const adapter: AgentAdapter = {
      kind: 'out-of-order',
      capabilities: { steer: true },
      open: () => ({
        alive: true,
        runTurn(_prompt, onEvent) {
          emit = onEvent;
          onEvent({ type: 'session', sessionId: 'oo-1' });
          return new Promise<TurnResult>((res) => (release = res));
        },
        steer(_text, id) {
          return new Promise<boolean>((answer) => {
            calls.push({ id, answer });
            if (calls.length < 2) return;
            // The second is confirmed first; the CLI took them in in the order they were written.
            calls[1]!.answer(true);
            setImmediate(() => {
              calls[0]!.answer(true);
              setImmediate(() => {
                emit!({ type: 'steered', id: calls[0]!.id });
                emit!({ type: 'steered', id: calls[1]!.id });
                release!({ sessionId: 'oo-1', text: 'done', isError: false });
              });
            });
          });
        },
        interrupt() {},
        close() {},
      }),
    };
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter: memory('b').adapter });
    // Started by another agent: its message gives no title.
    engine.send('b', 'a', 'from b');
    await tick();
    const first = engine.dispatch('a', 'first of the user', { mode: 'steer' });
    const second = engine.dispatch('a', 'second of the user', { mode: 'steer' });
    expect((await first).delivery).toBe('steered');
    expect((await second).delivery).toBe('steered');
    await engine.idle();
    expect(engine.snapshot().conversations).toMatchObject([{ sessionId: 'oo-1', title: 'first of the user' }]);
    await engine.stop();
  });
});

test.each(['queue', 'reopen'])(
  'stop() waits for the processes once, from its start, and leaves no timer behind (%s)',
  async (scenario) => {
    const script = fileURLToPath(new URL('./fixtures/stop-timers.ts', import.meta.url));
    const child = spawn(process.execPath, [script, scenario], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let printedAt = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      out += String(chunk);
      printedAt ||= Date.now();
    });
    const code = await new Promise<number | null>((res) => child.on('exit', res));
    const exitedAfter = Date.now() - printedAt;
    const { stopMs, answer } = JSON.parse(out) as { stopMs: number; answer: string };
    expect(code).toBe(0);
    // One cap (1 s here), not the grace (10 s) of the wait under way nor a second cap.
    expect(stopMs).toBeGreaterThanOrEqual(900);
    expect(stopMs).toBeLessThan(2_500);
    expect(answer).toMatch(/^rejected: .*(stopped|removed)/);
    // Nothing of the engine keeps Node up once the stop resolved.
    expect(exitedAfter).toBeLessThan(1_000);
  },
  20_000,
);

describe('stop(): what the fifth review of task 14 found', () => {
  test('1. it waits for every process the engine opened, also one opened during the stop', async () => {
    const engine = new Engine();
    let stopping: Promise<void> | undefined;
    let exitedAt = 0;
    const adapter: AgentAdapter = {
      kind: 'stops-in-open',
      open() {
        // The stop begins while the session opens.
        stopping = engine.stop();
        let exit!: () => void;
        const exited = new Promise<void>((done) => (exit = done));
        return {
          alive: true,
          exited,
          runTurn: () => Promise.resolve({ text: 'ok', isError: false }),
          interrupt() {},
          close() {
            setTimeout(() => {
              exitedAt = Date.now();
              exit();
            }, 150);
          },
        };
      },
    };
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'go').catch(() => {});
    expect(stopping).toBeDefined();
    await stopping;
    const stoppedAt = Date.now();
    expect(exitedAt).toBeGreaterThan(0);
    expect(exitedAt).toBeLessThanOrEqual(stoppedAt);
  });

  test('2. a stop called from inside close() is the same stop, and closes each session once', async () => {
    const engine = new Engine({ exitCapMs: 50 });
    const stops: Array<Promise<void>> = [];
    let closes = 0;
    const adapter: AgentAdapter = {
      kind: 'stops-in-close',
      open: () => ({
        alive: true,
        exited: new Promise<void>(() => {}),
        runTurn: () => Promise.resolve({ text: 'ok', isError: false }),
        interrupt() {},
        close() {
          closes++;
          stops.push(engine.stop());
        },
      }),
    };
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'go');
    engine.removeAgent('a');
    const outside = engine.stop();
    await outside;
    expect(stops.length).toBeGreaterThan(0);
    for (const stop of stops) expect(stop).toBe(outside);
    expect(closes).toBe(1);
  });

  test('3. a wait that ended leaves nothing registered behind', async () => {
    const engine = new Engine();
    const adapter: AgentAdapter = {
      kind: 'quick-exit',
      open() {
        let exit!: () => void;
        const exited = new Promise<void>((done) => (exit = done));
        return {
          alive: true,
          exited,
          runTurn: () => Promise.resolve({ text: 'ok', isError: false }),
          interrupt() {},
          close() {
            setImmediate(exit);
          },
        };
      },
    };
    engine.addAgent({ name: 'a', adapter });
    for (let i = 0; i < 200; i++) {
      await engine.ask(USER, 'a', 'go');
      engine.updateAgent('a', { role: `r${i}` });
    }
    const internals = engine as unknown as { haltListeners: Set<unknown>; timers: Set<unknown>; unexited: Set<unknown> };
    expect(internals.haltListeners.size).toBe(0);
    // Only the open session's process is left to wait for, and no wait's timer.
    expect(internals.unexited.size).toBe(1);
    expect(internals.timers.size).toBe(0);
    await engine.stop();
  });

  test('4. a queue waiting for an old process gives up at the stop without closing it again', async () => {
    const engine = new Engine({ exitCapMs: 50 });
    let closes = 0;
    const adapter: AgentAdapter = {
      kind: 'never-exits',
      open: () => ({
        alive: true,
        exited: new Promise<void>(() => {}),
        runTurn: () => Promise.resolve({ text: 'ok', isError: false }),
        interrupt() {},
        close() {
          closes++;
        },
      }),
    };
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'one');
    engine.removeAgent('a');
    engine.restoreAgent('a', adapter);
    const waiting = engine.ask(USER, 'a', 'two').catch((error: Error) => error.message);
    await tick(20);
    await engine.stop();
    expect(await waiting).toMatch(/stopped/);
    expect(closes).toBe(1);
  });
});

describe('waits for an earlier process: what the sixth review of task 14 found', () => {
  /**
   * Adapter whose first process goes only when the test says, and whose later
   * ones never open (the earlier one never lets them). Counts `close()` calls and
   * what hangs on the first process's `exited`.
   */
  function stubborn() {
    let exit!: () => void;
    const exited = new Promise<void>((done) => (exit = done));
    const counts = { opened: 0, closes: 0, registered: 0, fired: 0 };
    const then = exited.then.bind(exited);
    // Every continuation hung on `exited` is counted, and counted again when it runs.
    (exited as { then: unknown }).then = (onDone?: (value: void) => unknown, onFailed?: (error: unknown) => unknown) => {
      counts.registered++;
      return then(
        onDone &&
          ((value) => {
            counts.fired++;
            return onDone(value);
          }),
        onFailed,
      );
    };
    const adapter: AgentAdapter = {
      kind: 'stubborn',
      open() {
        counts.opened++;
        return {
          alive: true,
          exited: counts.opened === 1 ? exited : new Promise<void>(() => {}),
          runTurn: () => Promise.resolve({ text: 'ok', isError: false }),
          interrupt() {},
          close() {
            counts.closes++;
          },
        };
      },
    };
    return { adapter, counts, exit };
  }

  test('1. the waits that ran out leave nothing hanging on the process: its exit runs one continuation', async () => {
    const engine = new Engine({ interruptGraceMs: 5, exitCapMs: 5 });
    const { adapter, counts, exit } = stubborn();
    engine.addAgent({ name: 'a', adapter });
    expect(await engine.ask(USER, 'a', 'one')).toBe('ok');
    engine.updateAgent('a', { role: 'reopened' });
    for (let i = 0; i < 21; i++) {
      await expect(engine.ask(USER, 'a', `try ${i}`)).rejects.toMatchObject({ kind: 'transport' });
    }
    // The engine's one watch, taken as the session opened, however many waits there were.
    expect(counts.registered).toBe(1);
    exit();
    await tick();
    expect(counts.fired).toBe(1);
    // Gone, the agent opens a new process.
    expect(await engine.ask(USER, 'a', 'two')).toBe('ok');
    expect(counts.opened).toBe(2);
    await engine.stop();
  });

  test('2. the message the queue waited for in vain fails at once: one wait (one kill) per attempt to open', async () => {
    const engine = new Engine({ interruptGraceMs: 30, exitCapMs: 10 });
    const { adapter, counts, exit } = stubborn();
    engine.addAgent({ name: 'a', adapter });
    expect(await engine.ask(USER, 'a', 'one')).toBe('ok');
    engine.updateAgent('a', { role: 'reopened' });
    expect(counts.closes).toBe(1);
    // The queue waits the grace, kills (close 2), waits the cap; the turn then fails without another kill.
    await expect(engine.ask(USER, 'a', 'two')).rejects.toMatchObject({ kind: 'transport' });
    expect(counts.closes).toBe(2);
    // The next message is another attempt: one more wait, with its kill, and no grace again.
    await expect(engine.ask(USER, 'a', 'three')).rejects.toMatchObject({ kind: 'transport' });
    expect(counts.closes).toBe(3);
    expect(counts.opened).toBe(1);
    exit();
    await tick();
    await engine.stop();
  });
});

describe('delegation: tasks, children and wake-ups (task 15)', () => {
  interface Turn {
    agent: string;
    prompt: string;
    /** The prompt without its header line. */
    body: string;
    input: SessionInput;
    onEvent: (event: AdapterEvent) => void;
    /** The next text handed to the turn with `steer`. */
    next(): Promise<string>;
    /** Resolves once the engine asks the turn to stop. */
    stopped: Promise<void>;
    /** The bridge, as the agent's session reaches it. */
    bridge(): BridgeCaller;
  }

  /** The tools the bridge gives the live session of `agent`. */
  function bridgeOf(engine: Engine, agent: string): BridgeCaller {
    const internal = engine as unknown as {
      agents: Map<string, { context?: { secret: string } }>;
      callerFor(secret: string): BridgeCaller | undefined;
    };
    const secret = internal.agents.get(agent)?.context?.secret;
    const caller = secret === undefined ? undefined : internal.callerFor(secret);
    if (!caller) throw new Error(`no live session of ${agent}`);
    return caller;
  }

  /**
   * Adapter whose turns run `script`, which uses the bridge as the agent would. A
   * turn asked to stop ends interrupted at once; with `steer`, texts handed in
   * are taken (and `steered` emitted) while a turn runs.
   */
  function tasky(
    engine: Engine,
    script: (turn: Turn) => Promise<string | TurnResult>,
    options: {
      /** `hold`: a text handed in waits for `releaseSteers()` before it is taken. */
      steer?: boolean | 'refuse' | 'hold';
      capabilities?: AdapterCapabilities;
      checkSpec?: AgentAdapter['checkSpec'];
      /** Sessions have `exited`: for these agents only `exits[i]()` settles it; for others, `close()`. */
      exits?: string[];
      runCommand?: AgentSession['runCommand'];
      /** What the session says of itself while it opens. */
      statusOnOpen?: (input: SessionInput) => Partial<import('../src/types.ts').AgentStatus> | undefined;
      /** Opening throws (after saying its status) for these. */
      openFails?: (input: SessionInput) => boolean;
    } = {},
  ) {
    const opens: SessionInput[] = [];
    const exits: Array<() => void> = [];
    const held = new Set(options.exits ?? []);
    let releaseSteers!: () => void;
    const steersReleased = new Promise<void>((res) => (releaseSteers = res));
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: { ...options.capabilities, ...(options.steer ? { steer: true } : {}) },
      ...(options.checkSpec ? { checkSpec: options.checkSpec } : {}),
      open(input) {
        opens.push(input);
        const said = options.statusOnOpen?.(input);
        if (said) input.onStatus?.(said);
        if (options.openFails?.(input)) throw new Error('the CLI did not start');
        let running: { stop(): void; take(text: string, id: string): void } | undefined;
        let exit!: () => void;
        const exited = new Promise<void>((res) => (exit = res));
        if (held.has(input.agent)) exits.push(exit);
        const session = {
          alive: true,
          ...(options.exits ? { exited } : {}),
          ...(options.runCommand ? { runCommand: options.runCommand } : {}),
          async runTurn(prompt: string, onEvent: (event: AdapterEvent) => void): Promise<TurnResult> {
            onEvent({ type: 'session', sessionId: `s-${input.agent}` });
            let stop!: () => void;
            let halted = false;
            const stopped = new Promise<void>((res) => (stop = () => ((halted = true), res())));
            const taken: string[] = [];
            const waiting: Array<(text: string) => void> = [];
            running = {
              stop,
              take(text, id) {
                // Read where it comes in: the engine stores its item here.
                onEvent({ type: 'steered', id });
                const waiter = waiting.shift();
                if (waiter) waiter(text);
                else taken.push(text);
              },
            };
            const turn: Turn = {
              agent: input.agent,
              prompt,
              body: prompt.split('\n').slice(1).join('\n'),
              input,
              onEvent,
              next: () => (taken.length ? Promise.resolve(taken.shift()!) : new Promise((res) => waiting.push(res))),
              stopped,
              bridge: () => bridgeOf(engine, input.agent),
            };
            try {
              const out = await Promise.race([script(turn), stopped.then(() => undefined)]);
              // Asked to stop, the turn ends interrupted, whatever the script said after.
              if (out === undefined || halted) return { text: 'interrupted', isError: true, interrupted: true };
              return typeof out === 'string' ? { sessionId: `s-${input.agent}`, text: out, isError: false } : out;
            } finally {
              running = undefined;
            }
          },
          ...(options.steer
            ? {
                async steer(text: string, id: string) {
                  if (!running || options.steer === 'refuse') return false;
                  const into = running;
                  if (options.steer === 'hold') await steersReleased;
                  into.take(text, id);
                  return true;
                },
              }
            : {}),
          interrupt() {
            running?.stop();
          },
          close() {
            session.alive = false;
            running?.stop();
            if (!held.has(input.agent)) exit();
          },
        };
        return session;
      },
    };
    return { adapter, opens, exits, releaseSteers };
  }

  const tasksOf = (engine: Engine) => engine.snapshot().tasks;
  /** Each task as its last event left it: what a client knows, also once the engine stopped. */
  function tracked(engine: Engine): Map<number, TaskRecord> {
    const latest = new Map<number, TaskRecord>();
    engine.on((event) => {
      if (event.type === 'task') latest.set(event.record.id, event.record);
    });
    return latest;
  }
  const taskOf = (engine: Engine, id: number) => tasksOf(engine).find((task) => task.id === id)!;
  const wakes = (engine: Engine) => engine.snapshot().messages.filter((message) => message.kind === 'task_result');
  /** A promise and what settles it. */
  function deferred<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((res) => (resolve = res));
    return { promise, resolve };
  }
  /** Resolves once an event passes `test`. */
  const seen = (engine: Engine, test: (event: EngineEvent) => boolean) =>
    new Promise<EngineEvent>((res) => {
      const off = engine.on((event) => {
        if (!test(event)) return;
        off();
        res(event);
      });
    });
  const taskEnded = (engine: Engine, id?: number) =>
    seen(engine, (event) => event.type === 'task' && event.record.status !== 'running' && (id === undefined || event.record.id === id));

  test('an agent delegates to a peer, goes on, and is woken with the result', async () => {
    const engine = new Engine();
    const prompts: string[] = [];
    let taskId = 0;
    const { adapter } = tasky(engine, async (turn) => {
      prompts.push(`${turn.agent}: ${turn.prompt}`);
      if (turn.agent === 'b') return String(eval(turn.body));
      if (turn.prompt.includes('kind=task_result')) return 'used it';
      const out = turn.bridge().delegate({ task: '2 + 3', agent: 'b' });
      taskId = out.taskId;
      expect(out.agent).toBe('b');
      // The task ends while this turn still runs: the result waits in the queue, nothing is lost.
      await taskEnded(engine, taskId);
      return 'delegated';
    });
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter });
    expect(await engine.ask(USER, 'a', 'go')).toBe('delegated');
    await engine.idle();

    const firstTurn = engine.snapshot().turns.find((turn) => turn.agent === 'a')!;
    const [wake] = wakes(engine);
    expect(taskOf(engine, taskId)).toMatchObject({
      from: 'a',
      to: 'b',
      text: '2 + 3',
      status: 'completed',
      result: '5',
      delivered: true,
      turn: firstTurn.id,
      wake: wake!.id,
    });
    expect(taskOf(engine, taskId).child).toBeUndefined();
    expect(wake).toMatchObject({ from: 'b', to: 'a', kind: 'task_result', status: 'started', tasks: [taskId] });
    expect(prompts).toContain('b: [relay from=a kind=task]\n2 + 3');
    expect(prompts.at(-1)).toMatch(/^a: \[relay from=b kind=task_result\]\nA task you delegated has ended\./);
    expect(prompts.at(-1)).toContain(`Task ${taskId}, delegated to b: 2 + 3\nCompleted. Result:\n5`);
    // A task makes nobody wait: no ask is blocked, and the wake-up's answer goes nowhere.
    expect(engine.snapshot().turns.map((turn) => [turn.agent, turn.status])).toEqual([
      ['a', 'completed'],
      ['b', 'completed'],
      ['a', 'completed'],
    ]);
    await engine.stop();
  });

  test('without an agent, a child is made for the task: its parent\'s adapter and directory, its parent only as peer', async () => {
    const engine = new Engine();
    const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
    const out: Array<{ taskId: number; agent: string }> = [];
    const { adapter, opens } = tasky(engine, async (turn) => {
      if (turn.agent !== 'a') return `done by ${turn.agent}`;
      if (turn.prompt.includes('kind=task_result')) return 'ok';
      out.push(turn.bridge().delegate({ task: 'one', model: 'model-2', role: 'adds numbers' }));
      out.push(turn.bridge().delegate({ task: 'two', name: 'helper' }));
      return 'delegated';
    });
    engine.addAgent({ name: 'a', adapter, cwd: dir, model: 'model-1', peers: ['b'], role: 'lead', options: { effort: 'low' } });
    engine.addAgent({ name: 'b', adapter });
    // A name the state knows is never generated: it would be that agent, with its conversation.
    engine.addAgent({ name: 'a-1', adapter });
    engine.removeAgent('a-1');
    await engine.ask(USER, 'a', 'go');
    await engine.idle();

    expect(out.map((task) => task.agent)).toEqual(['a-2', 'helper']);
    const child = engine.agentRecord('a-2')!;
    expect(child).toMatchObject({
      adapter: 'fake',
      parent: 'a',
      peers: ['a'],
      model: 'model-2',
      role: 'adds numbers',
      cwd: dir,
      options: { effort: 'low' },
    });
    expect(engine.agentRecord('helper')).toMatchObject({ parent: 'a', peers: ['a'], model: 'model-1' });
    expect(engine.agentRecord('helper')!.role).toMatch(/Helper of a/);
    // The parent may now reach them.
    expect(engine.agentRecord('a')!.peers).toEqual(['b', 'a-2', 'helper']);
    expect(engine.peersOf('a-2').map((peer) => peer.name)).toEqual(['a']);
    expect(opens.find((input) => input.agent === 'a-2')!.cwd).toBe(dir);
    expect(opens.find((input) => input.agent === 'a-2')!.model).toBe('model-2');
    expect(tasksOf(engine).map((task) => [task.to, task.child, task.status, task.result])).toEqual([
      ['a-2', true, 'completed', 'done by a-2'],
      ['helper', true, 'completed', 'done by helper'],
    ]);
    await engine.stop();
  });

  test('what an agent asks of a child is checked; mode, directory and options are never its to choose', async () => {
    const engine = new Engine();
    const errors: string[] = [];
    const { adapter } = tasky(engine, async (turn) => {
      if (turn.agent !== 'a' || turn.prompt.includes('kind=task_result')) return 'ok';
      for (const request of [
        { task: 'x', model: '--dangerously-skip-permissions' },
        { task: 'x', model: 'a model' },
        { task: 'x', name: 'bad name' },
        { task: 'x', name: 'user' },
        { task: 'x', name: 'b' },
        { task: 'x', name: 'gone' },
        { task: 'x', name: 'n'.repeat(65) },
        { task: 'x', role: 'r'.repeat(2001) },
        { task: '' },
        { task: 'x', agent: 'b', model: 'm' },
        { task: 'x', agent: 'user' },
        { task: 'x', agent: 'a' },
        { task: 'x', agent: 'nobody' },
      ]) {
        try {
          turn.bridge().delegate(request);
          errors.push('accepted');
        } catch (error) {
          errors.push((error as Error).message);
        }
      }
      // Fields beyond the tool's are ignored: the child runs as its parent.
      turn.bridge().delegate({ task: 'x', mode: 'full-access', cwd: '/', options: { extraArgs: ['--x'] } } as never);
      return 'done';
    });
    engine.addAgent({ name: 'gone', adapter });
    engine.removeAgent('gone');
    engine.addAgent({ name: 'a', adapter, mode: 'approval-required', options: { k: 1 } });
    engine.addAgent({ name: 'b', adapter });
    await engine.ask(USER, 'a', 'go');
    await engine.idle();
    expect(errors).toEqual([
      'invalid model "--dangerously-skip-permissions"',
      'invalid model "a model"',
      'invalid agent name "bad name"',
      '"user" is reserved',
      'agent "b" already exists',
      '"gone" is the name of an agent the engine knows; choose another',
      'name must have at most 64 characters',
      'role must have at most 2000 characters',
      'task must be a non-empty string',
      'name, role, model and adapter describe a helper to create; leave them out when you name an agent',
      'the user takes no tasks; use send to tell them something',
      'you cannot message yourself',
      expect.stringMatching(/^unknown agent "nobody"/),
    ]);
    expect(engine.agentRecord('a-1')).toMatchObject({ mode: 'approval-required', options: { k: 1 }, parent: 'a' });
    expect(engine.agentRecord('a-1')!.cwd).toBeUndefined();
    // A refused delegation to an agent is recorded, as a refused ask or send is.
    expect(engine.snapshot().messages.filter((message) => message.status === 'rejected').map((message) => message.kind)).toEqual([
      'task',
      'task',
      'task',
    ]);
    await engine.stop();
  });

  test('a child runs with its parent\'s modes, as far as the parent\'s CLI was found to offer them, and passes checkSpec', async () => {
    const engine = new Engine();
    const checked: unknown[] = [];
    const { adapter, opens } = tasky(
      engine,
      async (turn) => {
        if (turn.agent !== 'a' || turn.prompt.includes('kind=task_result')) return 'planned';
        // The parent's session found its CLI without `auto`: its child knows it from the start.
        turn.input.onCapabilities?.({ modes: ['approval-required', 'auto-accept-edits'] });
        await handedOut();
        turn.bridge().delegate({ task: 'x' });
        return 'done';
      },
      {
        capabilities: { modes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'], planMode: true },
        checkSpec: (spec) => void checked.push({ mode: spec.mode, interaction: spec.interaction, options: spec.options }),
      },
    );
    engine.addAgent({ name: 'a', adapter, mode: 'auto', interaction: 'plan', options: { effort: 'high' } });
    await engine.ask(USER, 'a', 'go');
    await engine.idle();
    // Made while its parent's session still ran in `auto`; the parent's next session runs as the floor, and so does the child.
    const child = engine.agentRecord('a-1')!;
    expect(child).toMatchObject({ mode: 'approval-required', interaction: 'plan', options: { effort: 'high' } });
    expect(child.capabilities!.modes).toEqual(['approval-required', 'auto-accept-edits']);
    const opened = opens.find((input) => input.agent === 'a-1')!;
    expect([opened.mode, opened.interaction]).toEqual(['approval-required', 'plan']);
    expect(opens.find((input) => input.agent === 'a')!.mode).toBe('auto');
    // Checked as the parent was added, as the child was made, and before each of the child's sessions opens.
    expect(checked[0]).toEqual({ mode: 'auto', interaction: 'plan', options: { effort: 'high' } });
    // Made as the parent would open now: its CLI was found without `auto`.
    expect(checked[1]).toEqual({ mode: 'approval-required', interaction: 'plan', options: { effort: 'high' } });
    expect(checked.length).toBeGreaterThan(2);
    expect(checked.every((spec) => JSON.stringify((spec as { options: unknown }).options) === '{"effort":"high"}')).toBe(true);
    await engine.stop();
  });

  test('a child never runs wider than the agents above it, also once they were narrowed after it was made', async () => {
    const engine = new Engine();
    const script = async (turn: Turn) => {
      if (turn.agent === 'a' && turn.body === 'make') turn.bridge().delegate({ task: 'first' });
      return 'ok';
    };
    const planning = tasky(engine, script, {
      capabilities: { modes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'], planMode: true },
    });
    engine.addAgent({ name: 'a', adapter: planning.adapter, mode: 'full-access' });
    await engine.ask(USER, 'a', 'make');
    await engine.idle();
    const childOpens = () => planning.opens.filter((input) => input.agent === 'a-1');
    expect(childOpens().map((input) => [input.mode, input.interaction])).toEqual([['full-access', undefined]]);

    // Narrowed after the child was made: the child's next turn opens a new session within the parent's modes.
    expect(engine.updateAgent('a', { mode: 'approval-required' })).toBe(true);
    await engine.ask(USER, 'a-1', 'again');
    expect(childOpens().map((input) => input.mode)).toEqual(['full-access', 'approval-required']);
    // Its record says what it runs with: its parent's.
    expect(engine.agentRecord('a-1')).toMatchObject({ mode: 'approval-required', status: { mode: 'approval-required' } });
    expect(engine.updateAgent('a', { interaction: 'plan' })).toBe(true);
    await engine.ask(USER, 'a-1', 'again');
    expect(childOpens().at(-1)).toMatchObject({ mode: 'approval-required', interaction: 'plan' });
    // Unchanged above, the session goes on.
    await engine.ask(USER, 'a-1', 'again');
    expect(childOpens()).toHaveLength(3);

    // A parent set to plan whose CLI has no plan mode: its child carries nothing out either.
    const planless = tasky(engine, async (turn) => {
      if (turn.agent === 'c' && turn.body === 'make') turn.bridge().delegate({ task: 'x' });
      return 'ok';
    });
    engine.addAgent({ name: 'c', adapter: planless.adapter });
    await engine.ask(USER, 'c', 'make');
    await engine.idle();
    expect(engine.updateAgent('c', { interaction: 'plan' })).toBe(true);
    await expect(engine.ask(USER, 'c-1', 'do it')).rejects.toMatchObject({
      kind: 'permission',
      message: expect.stringContaining('no plan mode'),
    });
    await engine.stop();
  });

  test('a child whose parent\'s options contradict the mode in effect for the parent runs nothing', async () => {
    const engine = new Engine();
    const { adapter, opens } = tasky(
      engine,
      async (turn) => {
        // A parent with no mode whose CLI says what it runs in.
        if (turn.agent === 'a' && turn.body === 'say') turn.input.onStatus?.({ mode: 'approval-required' });
        if (turn.agent === 'a' && turn.body === 'make') turn.bridge().delegate({ task: 'first' });
        return 'ok';
      },
      {
        capabilities: { modes: ['approval-required', 'full-access'] },
        checkSpec: ({ mode, interaction, options }) => {
          if ((mode || interaction === 'plan') && options.unsafe) throw new Error('"unsafe" contradicts a mode');
        },
      },
    );
    engine.addAgent({ name: 'a', adapter, options: { unsafe: true } });
    await engine.ask(USER, 'a', 'make');
    await engine.idle();
    expect(engine.agentRecord('a-1')!.options).toEqual({ unsafe: true });
    await engine.ask(USER, 'a', 'say');
    const opened = opens.length;
    await expect(engine.ask(USER, 'a-1', 'again')).rejects.toMatchObject({
      kind: 'permission',
      message: expect.stringContaining('runs with the modes and options of a, which its adapter refuses: "unsafe" contradicts a mode'),
    });
    expect(opens).toHaveLength(opened);
    // Fixed on the parent, the child runs.
    expect(engine.updateAgent('a', { options: null })).toBe(true);
    expect(engine.agentRecord('a-1')!.options).toBeUndefined();
    expect(await engine.ask(USER, 'a-1', 'again')).toBe('ok');
    await engine.stop();
  });

  test('a child whose checkSpec fails is not made, and nothing of the task stays', async () => {
    const engine = new Engine();
    let refusal = '';
    let calls = 0;
    const { adapter } = tasky(
      engine,
      async (turn) => {
        try {
          turn.bridge().delegate({ task: 'x' });
        } catch (error) {
          refusal = (error as Error).message;
        }
        return 'done';
      },
      {
        checkSpec: () => {
          if (++calls > 1) throw new Error('options contradict the mode');
        },
      },
    );
    engine.addAgent({ name: 'a', adapter, peers: [] });
    await engine.ask(USER, 'a', 'go');
    expect(refusal).toBe('options contradict the mode');
    expect(engine.agentRecord('a-1')).toBeUndefined();
    expect(engine.agentRecord('a')!.peers).toEqual([]);
    expect(tasksOf(engine)).toEqual([]);
    expect(engine.snapshot().messages.map((message) => message.kind)).toEqual(['ask']);
    await engine.stop();
  });

  test('maxDepth and maxChildren: removed children free their place, tasks to peers make none, and nothing past them is made', async () => {
    const engine = new Engine({ maxDepth: 2, maxChildren: 2 });
    const refusals: string[] = [];
    const delegate = (turn: Turn, request: Parameters<BridgeCaller['delegate']>[0]) => {
      try {
        return turn.bridge().delegate(request).agent;
      } catch (error) {
        refusals.push(`${turn.agent}: ${(error as Error).message}`);
        return undefined;
      }
    };
    const { adapter } = tasky(engine, async (turn) => {
      if (turn.body === 'deeper') return delegate(turn, { task: 'deeper' }) ?? 'bottom';
      if (turn.agent !== 'a' || turn.prompt.includes('kind=task_result')) return 'ok';
      if (turn.body === 'two') return [delegate(turn, { task: 'x' }), delegate(turn, { task: 'x' }), delegate(turn, { task: 'x', agent: 'b' })].join(',');
      return [delegate(turn, { task: 'deeper' }), delegate(turn, { task: 'x' }), delegate(turn, { task: 'x' }), delegate(turn, { task: 'x', agent: 'b' })].join(',');
    });
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter });
    expect(await engine.ask(USER, 'a', 'one')).toBe('a-1,a-2,,b');
    await engine.idle();
    // a-1 made a-1-1 (depth 2); a-1-1 could not go deeper.
    expect(engine.agentRecord('a-1-1')!.parent).toBe('a-1');
    expect(engine.hasAgent('a-1-1-1')).toBe(false);
    expect(refusals.sort()).toEqual([
      expect.stringMatching(/^a-1-1: you cannot create a helper: it would be 3 levels below .* the limit is 2/),
      expect.stringMatching(/^a: you already have 2 helpers, the most allowed/),
    ].sort((x, y) => (String(x) < String(y) ? -1 : 1)));
    // Removed, a child no longer counts; a removed child's children went with it.
    engine.removeAgent('a-1');
    expect(engine.hasAgent('a-1-1')).toBe(false);
    refusals.length = 0;
    expect(await engine.ask(USER, 'a', 'two')).toBe('a-3,,b');
    expect(refusals).toEqual([expect.stringMatching(/^a: you already have 2 helpers/)]);
    await engine.stop();
  });

  test('the turn budget counts tasks: delegating past it is refused', async () => {
    const engine = new Engine({ maxTurns: 2 });
    const refusals: string[] = [];
    const { adapter } = tasky(engine, async (turn) => {
      if (turn.agent !== 'a' || turn.prompt.includes('kind=task_result')) return 'ok';
      turn.bridge().delegate({ task: 'x', agent: 'b' });
      for (const request of [{ task: 'y', agent: 'b' }, { task: 'z' }]) {
        try {
          turn.bridge().delegate(request);
        } catch (error) {
          refusals.push((error as Error).message);
        }
      }
      return 'done';
    });
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter });
    await engine.ask(USER, 'a', 'go');
    await engine.idle();
    expect(refusals).toEqual([expect.stringMatching(/turn budget .* \(2\) is exhausted/), expect.stringMatching(/turn budget .* \(2\) is exhausted/)]);
    // The one task that went still wakes its delegator, past the budget: its result is not lost.
    expect(wakes(engine)).toHaveLength(1);
    await engine.stop();
  });

  test('two results that come while the delegator is busy wake it once', async () => {
    const engine = new Engine();
    const prompts: string[] = [];
    const ids: number[] = [];
    const { adapter } = tasky(engine, async (turn) => {
      if (turn.agent !== 'a') return `result of ${turn.body}`;
      prompts.push(turn.prompt);
      if (turn.prompt.includes('kind=task_result')) return 'used both';
      const both = Promise.all([taskEnded(engine, 1), taskEnded(engine, 2)]);
      ids.push(turn.bridge().delegate({ task: 'first' }).taskId, turn.bridge().delegate({ task: 'second' }).taskId);
      await both;
      return 'delegated';
    });
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'go');
    await engine.idle();
    expect(ids).toEqual([1, 2]);
    const all = wakes(engine);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ tasks: [1, 2], status: 'started', from: 'a-1' });
    expect(tasksOf(engine).map((task) => [task.status, task.delivered, task.wake])).toEqual([
      ['completed', true, all[0]!.id],
      ['completed', true, all[0]!.id],
    ]);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toMatch(/2 tasks you delegated have ended/);
    expect(prompts[1]).toContain('Task 1, delegated to a-1: first\nCompleted. Result:\nresult of first');
    expect(prompts[1]).toContain('Task 2, delegated to a-2: second\nCompleted. Result:\nresult of second');
    await engine.stop();
  });

  test('a result goes into the running turn of the delegator when its CLI takes messages there', async () => {
    const engine = new Engine();
    let turns = 0;
    const { adapter } = tasky(
      engine,
      async (turn) => {
        if (turn.agent !== 'a') return '42';
        turns++;
        turn.bridge().delegate({ task: 'the answer' });
        const result = await turn.next();
        return `got: ${result}`;
      },
      { steer: true },
    );
    engine.addAgent({ name: 'a', adapter });
    const answer = await engine.ask(USER, 'a', 'go');
    expect(answer).toMatch(/^got: \[relay from=a-1 kind=task_result\]\nA task you delegated has ended/);
    expect(answer).toContain('Completed. Result:\n42');
    await engine.idle();
    expect(turns).toBe(1);
    const [wake] = wakes(engine);
    const turnOfA = engine.snapshot().turns.find((turn) => turn.agent === 'a')!;
    expect(wake).toMatchObject({ status: 'started', steered: true, turn: turnOfA.id, tasks: [1] });
    expect(taskOf(engine, 1)).toMatchObject({ status: 'completed', delivered: true, wake: wake!.id });
    await engine.stop();
  });

  test('a result whose steer the CLI refuses waits in the queue, and is delivered with the next turn', async () => {
    const engine = new Engine();
    const prompts: string[] = [];
    const finishA = deferred();
    const { adapter } = tasky(
      engine,
      async (turn) => {
        if (turn.agent !== 'a') return 'r';
        prompts.push(turn.prompt);
        if (turn.prompt.includes('kind=task_result')) return 'used';
        turn.bridge().delegate({ task: 't' });
        await finishA.promise;
        return 'delegated';
      },
      // The CLI refuses every message in the middle of a turn.
      { steer: 'refuse' },
    );
    engine.addAgent({ name: 'a', adapter });
    const asked = engine.ask(USER, 'a', 'go');
    await taskEnded(engine, 1);
    await tick();
    expect(wakes(engine)[0]).toMatchObject({ status: 'queued' });
    expect(taskOf(engine, 1).delivered).toBe(false);
    finishA.resolve();
    await asked;
    await engine.idle();
    expect(wakes(engine)[0]).toMatchObject({ status: 'started' });
    expect(wakes(engine)[0]!.steered).toBeUndefined();
    expect(taskOf(engine, 1).delivered).toBe(true);
    expect(prompts).toHaveLength(2);
    await engine.stop();
  });

  test('a failure or an interruption of the child reaches the delegator explained', async () => {
    const engine = new Engine();
    const prompts: string[] = [];
    const { adapter } = tasky(engine, async (turn) => {
      if (turn.body === 'fail') return { text: 'model said no', isError: true, failure: { kind: 'provider' } };
      if (turn.body === 'hang') {
        await turn.stopped;
        return 'never';
      }
      if (turn.prompt.includes('kind=task_result')) {
        prompts.push(turn.body);
        return 'seen';
      }
      turn.bridge().delegate({ task: 'fail' });
      turn.bridge().delegate({ task: 'hang' });
      await taskEnded(engine, 1);
      return 'delegated';
    });
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'go');
    await vi.waitFor(() => expect(engine.snapshot().turns.some((turn) => turn.agent === 'a-2' && turn.status === 'running')).toBe(true));
    engine.interrupt('a-2');
    await engine.idle();
    expect(tasksOf(engine).map((task) => [task.status, task.failure?.kind])).toEqual([
      ['failed', 'provider'],
      ['interrupted', 'interrupted'],
    ]);
    expect(taskOf(engine, 1).result).toBe(
      'a-1 failed: its model provider returned an error (model said no). Asking again later may work.',
    );
    expect(prompts.join('\n')).toContain('Failed, with no result: a-1 failed: its model provider returned an error');
    expect(prompts.join('\n')).toContain('Interrupted, with no result: a-2 was interrupted before answering');
    await engine.stop();
  });

  test('task_cancel: a queued task leaves the queue, a running one is interrupted with what its turn delegated, nothing of other turns', async () => {
    const engine = new Engine();
    const results: TaskRecord[] = [];
    const grandchildren = deferred();
    const { adapter } = tasky(engine, async (turn) => {
      if (turn.body === 'hang') {
        await turn.stopped;
        return 'never';
      }
      if (turn.body === 'spawn') {
        // Two tasks of its own, then waits: cancelling its task cancels them too.
        turn.bridge().delegate({ task: 'hang' });
        turn.bridge().delegate({ task: 'hang' });
        grandchildren.resolve();
        await turn.stopped;
        return 'never';
      }
      if (turn.agent === 'c') {
        // Another turn, of another agent, with a task of its own: no cancel reaches it.
        turn.bridge().delegate({ task: 'hang' });
        return 'c is done';
      }
      if (turn.agent === 'b') {
        await turn.stopped;
        return 'never';
      }
      // a: one task queued behind b's turn, one to a child that delegates further.
      const queued = turn.bridge().delegate({ task: 'later', agent: 'b' });
      const spawned = turn.bridge().delegate({ task: 'spawn' });
      results.push(await turn.bridge().taskCancel(queued.taskId));
      await grandchildren.promise;
      results.push(await turn.bridge().taskCancel(spawned.taskId));
      // Cancelling it again, or one that ended, gives it as it ended.
      results.push(await turn.bridge().taskCancel(spawned.taskId));
      return 'cancelled both';
    });
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter });
    engine.addAgent({ name: 'c', adapter });
    const latest = tracked(engine);
    const busy = engine.ask(USER, 'b', 'stay busy').catch(() => 'interrupted');
    await engine.ask(USER, 'c', 'go');
    expect(await engine.ask(USER, 'a', 'go')).toBe('cancelled both');
    await tick();

    expect(results.map((task) => [task.to, task.status, task.result])).toEqual([
      ['b', 'cancelled', 'cancelled before it started'],
      ['a-1', 'cancelled', 'cancelled while a-1 worked on it; it gave no result'],
      ['a-1', 'cancelled', 'cancelled while a-1 worked on it; it gave no result'],
    ]);
    const message = engine.snapshot().messages.find((m) => m.id === results[0]!.messageId)!;
    expect(message).toMatchObject({ status: 'cancelled', reason: 'task cancelled' });
    const byTo = (to: string) => [...latest.values()].filter((task) => task.to.startsWith(to));
    await vi.waitFor(() => expect(byTo('a-1-').map((task) => task.status)).toEqual(['cancelled', 'cancelled']));
    // c's task, delegated in another turn, still runs.
    expect(byTo('c-').map((task) => task.status)).toEqual(['running']);
    // Cancelled by whoever delegated them, or with the turn that did: nobody is woken.
    expect(wakes(engine)).toEqual([]);
    engine.interrupt('b');
    await busy;
    await engine.stop();
    expect(byTo('c-').map((task) => task.status)).toEqual(['interrupted']);
  });

  test('a task cancelled at the instant it ends has one outcome', async () => {
    for (const order of ['cancel first', 'end first'] as const) {
      const engine = new Engine();
      const release = deferred();
      const { adapter } = tasky(engine, async (turn) => {
        if (turn.agent === 'b') {
          await release.promise;
          return 'finished';
        }
        return 'ok';
      });
      engine.addAgent({ name: 'b', adapter });
      const ends: TaskRecord[] = [];
      engine.on((event) => {
        if (event.type === 'task' && event.record.status !== 'running') ends.push(event.record);
      });
      const task = engine.delegate('b', 'work');
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(1));
      let cancelled: Promise<TaskRecord>;
      if (order === 'cancel first') {
        cancelled = engine.cancelTask(task.id);
        release.resolve();
      } else {
        release.resolve();
        for (let i = 0; i < 3; i++) await Promise.resolve();
        cancelled = engine.cancelTask(task.id);
      }
      const final = await cancelled;
      await engine.idle();
      await handedOut();
      expect(ends.filter((record) => record.id === task.id)).toHaveLength(1);
      expect(taskOf(engine, task.id)).toEqual(final);
      expect(['completed', 'cancelled']).toContain(final.status);
      await engine.stop();
    }
  });

  test('turn.interrupt with tasks cancels what the turn delegated; without it the tasks go on', async () => {
    const engine = new Engine();
    const { adapter } = tasky(engine, async (turn) => {
      if (turn.body === 'hang') {
        await turn.stopped;
        return 'never';
      }
      if (turn.prompt.includes('kind=task_result')) return 'seen';
      turn.bridge().delegate({ task: 'hang' });
      await turn.stopped;
      return 'never';
    });
    engine.addAgent({ name: 'a', adapter });
    const latest = tracked(engine);
    const first = engine.ask(USER, 'a', 'go').catch((error: Error) => error.message);
    await vi.waitFor(() => expect(engine.snapshot().turns.filter((turn) => turn.status === 'running')).toHaveLength(2));
    expect(engine.interrupt('a')).toBe(1);
    await first;
    expect(taskOf(engine, 1).status).toBe('running');

    const second = engine.ask(USER, 'a', 'again').catch((error: Error) => error.message);
    await vi.waitFor(() => expect(tasksOf(engine)).toHaveLength(2));
    expect(engine.interrupt('a', { tasks: true })).toBe(1);
    await second;
    await vi.waitFor(() => expect(taskOf(engine, 2).status).toBe('cancelled'));
    // The task of the other turn is not this one's.
    expect(taskOf(engine, 1).status).toBe('running');
    expect(wakes(engine)).toEqual([]);
    await engine.stop();
    expect([...latest.values()].map((task) => task.status)).toEqual(['interrupted', 'cancelled']);
  });

  test('removing the parent removes its children and ends their tasks and the ones it delegated; nobody is woken', async () => {
    const engine = new Engine();
    const { adapter } = tasky(engine, async (turn) => {
      if (turn.body === 'hang') {
        await turn.stopped;
        return 'never';
      }
      if (turn.agent === 'a') {
        turn.bridge().delegate({ task: 'hang' });
        turn.bridge().delegate({ task: 'deeper' });
        turn.bridge().delegate({ task: 'hang', agent: 'b' });
        return 'delegated';
      }
      if (turn.body === 'deeper') {
        turn.bridge().delegate({ task: 'hang' });
        await turn.stopped;
        return 'never';
      }
      return 'ok';
    });
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter });
    await engine.ask(USER, 'a', 'go');
    await vi.waitFor(() => expect(engine.snapshot().turns.filter((turn) => turn.status === 'running')).toHaveLength(4));
    expect(engine.removeAgent('a')).toBe(true);
    expect([engine.hasAgent('a-1'), engine.hasAgent('a-2'), engine.hasAgent('a-2-1')]).toEqual([false, false, false]);
    expect(engine.agentRecord('a-2-1')).toMatchObject({ removed: true, parent: 'a-2' });
    // In the removal's one write: the children's tasks fail with them, the one a gave its peer is cancelled.
    const statuses = () => Object.fromEntries(tasksOf(engine).map((task) => [task.to, task.status]));
    expect(statuses()).toEqual({ 'a-1': 'failed', 'a-2': 'failed', 'a-2-1': 'failed', b: 'cancelled' });
    await engine.idle();
    expect(engine.snapshot().turns.filter((turn) => turn.agent === 'b').map((turn) => turn.status)).toEqual(['interrupted']);
    expect(wakes(engine)).toEqual([]);
    await engine.stop();
  });

  test('no task is left without an end: removed executor, abandoned turn, stop', async () => {
    const engine = new Engine({ turnTimeoutMs: 200 });
    const prompts: string[] = [];
    const { adapter } = tasky(engine, async (turn) => {
      if (turn.body === 'hang') {
        await turn.stopped;
        return 'never';
      }
      if (turn.body === 'deaf') return new Promise<string>(() => {});
      if (turn.prompt.includes('kind=task_result')) {
        prompts.push(turn.body);
        return 'seen';
      }
      if (turn.agent === 'a') {
        turn.bridge().delegate({ task: 'hang', agent: 'b' });
        turn.bridge().delegate({ task: 'deaf', agent: 'c' });
        // Queued behind b's task: dropped with b's queue.
        turn.bridge().delegate({ task: 'hang', agent: 'b' });
        return 'delegated';
      }
      return 'ok';
    });
    for (const name of ['a', 'b', 'c']) engine.addAgent({ name, adapter });
    await engine.ask(USER, 'a', 'go');
    await vi.waitFor(() => expect(engine.snapshot().turns.filter((turn) => turn.status === 'running')).toHaveLength(2));
    engine.removeAgent('b');
    // c's turn times out and is abandoned.
    await vi.waitFor(() => expect(taskOf(engine, 2).status).toBe('failed'), { timeout: 2000 });
    await engine.idle();
    expect(tasksOf(engine).map((task) => [task.to, task.status, task.result])).toEqual([
      ['b', 'failed', 'b failed: agent removed'],
      ['c', 'failed', 'c failed: its process stopped working (turn timed out after 200 ms). You may ask again; it keeps the conversation.'],
      ['b', 'failed', 'b was removed before it started the task'],
    ]);
    expect(prompts.join('\n')).toContain('b failed: agent removed');

    await engine.stop();
  });

  test('stop ends running and queued tasks as interrupted, and wakes nobody', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
    const dbPath = join(dir, 'state.db');
    const engine = new Engine({ dbPath, workDir: dir });
    const { adapter } = tasky(engine, async (turn) => {
      if (turn.body === 'hang') {
        await turn.stopped;
        return 'never';
      }
      turn.bridge().delegate({ task: 'hang', agent: 'b' });
      turn.bridge().delegate({ task: 'hang', agent: 'b' });
      await turn.stopped;
      return 'never';
    });
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter });
    const asked = engine.ask(USER, 'a', 'go').catch(() => 'stopped');
    await vi.waitFor(() => expect(engine.snapshot().turns.filter((turn) => turn.status === 'running')).toHaveLength(2));
    await engine.stop();
    await asked;
    const reopened = new Engine({ dbPath, workDir: dir });
    expect(reopened.recovered.tasks).toEqual([]);
    expect(reopened.snapshot().tasks.map((task) => [task.status, task.failure?.kind, task.delivered])).toEqual([
      ['interrupted', 'interrupted', false],
      ['interrupted', 'interrupted', false],
    ]);
    expect(reopened.snapshot().messages.filter((message) => message.kind === 'task_result')).toEqual([]);
    await reopened.stop();
  });

  test('a task belongs to the agent object that delegated it: a successor under the name neither sees, cancels, nor is woken by it', async () => {
    const engine = new Engine();
    const outcomes: string[] = [];
    let oldBridge: BridgeCaller | undefined;
    const { adapter } = tasky(engine, async (turn) => {
      if (turn.agent === 'b') {
        await turn.stopped;
        return 'never';
      }
      if (turn.prompt.includes('kind=task_result')) return 'woken';
      const tryIt = async (what: string, run: () => unknown) => {
        try {
          await run();
          outcomes.push(`${turn.agent} ${what}: ok`);
        } catch (error) {
          outcomes.push(`${turn.agent} ${what}: ${(error as Error).message}`);
        }
      };
      if (turn.body === 'delegate') {
        oldBridge = turn.bridge();
        turn.bridge().delegate({ task: 'work', agent: 'b' });
        return 'delegated';
      }
      // The successor of a, and c, ask after task 1.
      await tryIt('status', () => turn.bridge().taskStatus(1));
      await tryIt('cancel', () => turn.bridge().taskCancel(1));
      await tryIt('status of 99', () => turn.bridge().taskStatus(99));
      return 'asked';
    });
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter });
    engine.addAgent({ name: 'c', adapter });
    await engine.ask(USER, 'a', 'delegate');
    engine.removeAgent('a');
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'ask');
    await engine.ask(USER, 'c', 'ask');
    // The session the old a had is over.
    expect(() => oldBridge!.taskStatus(1)).toThrow(/session of the agent is over/);
    expect(outcomes).toEqual([
      'a status: task 1 is not one you delegated',
      'a cancel: task 1 is not one you delegated',
      'a status of 99: task 99 is not one you delegated',
      'c status: task 1 is not one you delegated',
      'c cancel: task 1 is not one you delegated',
      'c status of 99: task 99 is not one you delegated',
    ]);
    // The removal of a ended it; nobody under the name a is woken.
    expect(taskOf(engine, 1).status).toBe('cancelled');
    await engine.idle();
    expect(wakes(engine)).toEqual([]);
    await engine.stop();
  });

  test('an agent reads its own tasks; it delegates only within a turn that is not stopping', async () => {
    const engine = new Engine();
    const seenStatus: TaskRecord[] = [];
    const refusals: string[] = [];
    const { adapter } = tasky(engine, async (turn) => {
      if (turn.agent === 'b') return 'b answer';
      if (turn.prompt.includes('kind=task_result')) {
        seenStatus.push(turn.bridge().taskStatus(1));
        return 'seen';
      }
      const { taskId } = turn.bridge().delegate({ task: 'x', agent: 'b' });
      seenStatus.push(turn.bridge().taskStatus(taskId));
      engine.interrupt('a');
      try {
        turn.bridge().delegate({ task: 'y', agent: 'b' });
      } catch (error) {
        refusals.push((error as Error).message);
      }
      return 'done';
    });
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter });
    await engine.ask(USER, 'a', 'go').catch(() => {});
    await engine.idle();
    expect(seenStatus.map((task) => task.status)).toEqual(['running', 'completed']);
    expect(seenStatus[1]!.result).toBe('b answer');
    expect(refusals).toEqual(['your turn is ending or being stopped; delegate nothing more']);
    // Between turns the session is still open, but nothing is delegated outside a turn.
    expect(() => bridgeOf(engine, 'a').delegate({ task: 'z', agent: 'b' })).toThrow(/tasks are delegated during a turn|no turn was running when this call came in/);
    expect(tasksOf(engine)).toHaveLength(1);
    await engine.stop();
  });

  test('the user delegates: the result stays in the record; a held agent goes on; cancelling an agent\'s task wakes it', async () => {
    const engine = new Engine();
    const prompts: string[] = [];
    const { adapter } = tasky(engine, async (turn) => {
      prompts.push(`${turn.agent}: ${turn.prompt}`);
      if (turn.body === 'hang') {
        await turn.stopped;
        return 'never';
      }
      if (turn.agent === 'a' && turn.body === 'go') {
        turn.bridge().delegate({ task: 'queued work', agent: 'b' });
        return 'delegated';
      }
      return `answer to ${turn.body}`;
    });
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter });
    const task = engine.delegate('b', 'sum');
    expect(task).toMatchObject({ from: 'user', to: 'b', status: 'running', delivered: false });
    expect(task.turn).toBeUndefined();
    await engine.idle();
    expect(taskOf(engine, task.id)).toMatchObject({ status: 'completed', result: 'answer to sum', delivered: false });
    expect(prompts).toEqual(['b: [relay from=user kind=task]\nsum']);
    expect(wakes(engine)).toEqual([]);

    // A held agent goes on with a task of the user.
    const hung = engine.ask(USER, 'b', 'hang').catch(() => 'stopped');
    await vi.waitFor(() => expect(engine.snapshot().turns.filter((turn) => turn.status === 'running')).toHaveLength(1));
    engine.interrupt('b', { hold: true });
    await hung;
    expect(engine.agentRecord('b')!.held).toBe(true);
    // a delegates to b, whose queue is held: the task waits. The user cancels it: a is told.
    await engine.ask(USER, 'a', 'go');
    const own = tasksOf(engine).find((record) => record.from === 'a')!;
    expect(own.status).toBe('running');
    expect((await engine.cancelTask(own.id)).status).toBe('cancelled');
    await engine.idle();
    expect(prompts.at(-1)).toMatch(/^a: \[relay from=b kind=task_result\][\s\S]*Cancelled: cancelled before it started/);
    // Cancelling one that ended gives it as it is; an unknown one is refused.
    expect((await engine.cancelTask(task.id)).status).toBe('completed');
    await expect(engine.cancelTask(999)).rejects.toThrow('unknown task 999');
    const again = engine.delegate('b', 'after the hold');
    expect(engine.agentRecord('b')!.held).toBeUndefined();
    await engine.idle();
    expect(taskOf(engine, again.id).status).toBe('completed');
    await engine.stop();
  });

  test('a listener that removes the delegator when its task ends leaves nothing pending', async () => {
    for (const steer of [false, true]) {
      const engine = new Engine();
      const finishA = deferred();
      const { adapter } = tasky(
        engine,
        async (turn) => {
          if (turn.agent !== 'a') return 'child result';
          turn.bridge().delegate({ task: 'x' });
          await finishA.promise;
          return 'delegated';
        },
        { steer },
      );
      engine.addAgent({ name: 'a', adapter });
      engine.on((event) => {
        if (event.type === 'task' && event.record.status === 'completed') engine.removeAgent('a');
      });
      const asked = engine.ask(USER, 'a', 'go').catch((error: Error) => error.message);
      expect(await asked).toMatch(/agent removed/);
      finishA.resolve();
      await engine.idle();
      expect(engine.hasAgent('a')).toBe(false);
      expect(engine.hasAgent('a-1')).toBe(false);
      const [wake] = wakes(engine);
      // Queued, it was dropped with a's queue; on its way into a's turn, it ended with that turn.
      expect(wake!.status).toBe(steer ? 'started' : 'dropped');
      expect(engine.snapshot().turns.every((turn) => turn.status !== 'running')).toBe(true);
      await engine.stop();
    }
  });

  test('a result that comes once the wake-up before it started gets a wake-up of its own', async () => {
    const engine = new Engine();
    const second = deferred();
    const prompts: string[] = [];
    const { adapter } = tasky(engine, async (turn) => {
      if (turn.body === 'first') return 'one';
      if (turn.body === 'second') {
        await second.promise;
        return 'two';
      }
      prompts.push(turn.body);
      if (turn.prompt.includes('kind=task_result')) {
        if (prompts.length === 2) second.resolve();
        await tick(20);
        return 'seen';
      }
      turn.bridge().delegate({ task: 'first' });
      turn.bridge().delegate({ task: 'second' });
      return 'delegated';
    });
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'go');
    await engine.idle();
    const all = wakes(engine);
    expect(all.map((wake) => [wake.tasks, wake.status])).toEqual([
      [[1], 'started'],
      [[2], 'started'],
    ]);
    expect(tasksOf(engine).map((task) => [task.delivered, task.wake])).toEqual([
      [true, all[0]!.id],
      [true, all[1]!.id],
    ]);
    await engine.stop();
  });

  describe('what the review of task 15 found', () => {
    const PLAN_CAPS: AdapterCapabilities = { modes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'], planMode: true };
    const makeChild = (turn: Turn) => {
      if (turn.body === 'make') turn.bridge().delegate({ task: 'first' });
      return Promise.resolve('ok');
    };

    test('2. a child that left plan mode in its session goes back to plan on its next turn while its parent plans', async () => {
      const engine = new Engine();
      const { adapter, opens } = tasky(
        engine,
        async (turn) => {
          if (turn.agent === 'a-1' && turn.body === 'leave') turn.onEvent({ type: 'interaction', interaction: 'default' });
          return makeChild(turn);
        },
        { capabilities: PLAN_CAPS },
      );
      engine.addAgent({ name: 'a', adapter, interaction: 'plan' });
      await engine.ask(USER, 'a', 'make');
      await engine.idle();
      await engine.ask(USER, 'a-1', 'leave');
      expect(engine.agentRecord('a-1')!.status!.interaction).toBe('default');
      await engine.ask(USER, 'a-1', 'again');
      const child = opens.filter((input) => input.agent === 'a-1');
      expect(child.map((input) => input.interaction)).toEqual(['plan', 'plan']);
      await engine.stop();
    });

    test('3. the checks of the modes run after the wait for an earlier process, right before the session opens', async () => {
      const engine = new Engine({ interruptGraceMs: 60_000, exitCapMs: 10 });
      const { adapter, opens, exits } = tasky(engine, makeChild, { exits: ['a-1'] });
      engine.addAgent({ name: 'a', adapter });
      await engine.ask(USER, 'a', 'make');
      await engine.idle();
      const childOpens = () => opens.filter((input) => input.agent === 'a-1');
      expect(childOpens()).toHaveLength(1);
      // New instructions: the child's next turn closes its session and waits for that process.
      engine.setPeers('a-1', ['a', 'user']);
      const asked = engine.ask(USER, 'a-1', 'work').catch((error: AgentFailure) => error);
      await vi.waitFor(() => expect(engine.agentRecord('a-1')!.busy).toBe(true));
      // Meanwhile the parent is set to plan, and its CLI has no plan mode.
      expect(engine.updateAgent('a', { interaction: 'plan' })).toBe(true);
      exits[0]!();
      const outcome = await asked;
      expect(outcome).toMatchObject({ kind: 'permission', message: expect.stringContaining('no plan mode') });
      expect(childOpens()).toHaveLength(1);
      await engine.stop();
    });

    test('4. a child takes its modes and options from its parent as they are now; agent.update on a child changes only model and role', async () => {
      const engine = new Engine();
      const { adapter, opens } = tasky(
        engine,
        async (turn) => {
          if (turn.agent === 'a' && turn.body === 'downgrade') {
            // The parent's session finds its CLI without `auto`.
            turn.input.onCapabilities?.({ modes: ['approval-required', 'auto-accept-edits', 'full-access'] });
            turn.input.onStatus?.({ mode: 'approval-required' });
          }
          return makeChild(turn);
        },
        { capabilities: PLAN_CAPS },
      );
      engine.addAgent({ name: 'a', adapter, mode: 'auto', options: { k: 1 } });
      await engine.ask(USER, 'a', 'make');
      await engine.idle();
      await engine.ask(USER, 'a', 'downgrade');
      const child = () => opens.filter((input) => input.agent === 'a-1');
      await engine.ask(USER, 'a-1', 'again');
      expect(child().at(-1)!.mode).toBe('approval-required');
      expect(engine.updateAgent('a', { options: { k: 2 } })).toBe(true);
      await engine.ask(USER, 'a-1', 'again');
      expect(child().at(-1)!.options).toEqual({ k: 2 });
      expect(engine.agentRecord('a-1')!.options).toEqual({ k: 2 });
      for (const change of [{ mode: 'full-access' as const }, { interaction: 'default' as const }, { options: { k: 3 } }]) {
        expect(() => engine.updateAgent('a-1', change)).toThrow(/child of a.*change .* on a/);
      }
      expect(engine.updateAgent('a-1', { model: 'other', role: 'new role' })).toBe(true);
      await engine.stop();
    });

    test('5. tasks and their results are made by the engine only', async () => {
      const engine = new Engine();
      const { adapter } = tasky(engine, async () => 'ok');
      engine.addAgent({ name: 'a', adapter });
      for (const kind of ['task', 'task_result'] as const) {
        expect(() => engine.submit('a', 'x', kind as never)).toThrow(`not "${kind}"`);
        await expect(engine.dispatch('a', 'x', { kind: kind as never })).rejects.toThrow(`not "${kind}"`);
      }
      expect(engine.snapshot().messages).toEqual([]);
      await engine.stop();
    });

    test('7. task_cancel decides at once, also while the turn waits for an earlier process to end', async () => {
      const engine = new Engine({ interruptGraceMs: 60_000, exitCapMs: 10 });
      const { adapter, exits } = tasky(engine, makeChild, { exits: ['a-1'] });
      engine.addAgent({ name: 'a', adapter });
      await engine.ask(USER, 'a', 'make');
      await engine.idle();
      // New instructions: the child's next turn waits for the process of its session to end.
      engine.setPeers('a-1', ['a', 'user']);
      const task = engine.delegate('a-1', 'work');
      await vi.waitFor(() => expect(engine.agentRecord('a-1')!.busy).toBe(true));
      let settled: TaskRecord | undefined;
      void engine.cancelTask(task.id).then((record) => (settled = record));
      await handedOut();
      expect(settled).toMatchObject({ id: task.id, status: 'cancelled' });
      exits[0]!();
      await engine.idle();
      expect(taskOf(engine, task.id).status).toBe('cancelled');
      await engine.stop();
    });

    test('8. a child keeps its parent through any re-adding, and does not come back without it', async () => {
      const engine = new Engine();
      const first = tasky(engine, async (turn) => {
        if (turn.agent === 'a' && turn.body === 'make') turn.bridge().delegate({ task: 'x' });
        if (turn.agent === 'a-1' && turn.body === 'x') turn.bridge().delegate({ task: 'y' });
        return 'ok';
      });
      const other = { ...tasky(engine, async () => 'ok').adapter, kind: 'other' };
      engine.addAgent({ name: 'a', adapter: first.adapter });
      await engine.ask(USER, 'a', 'make');
      await engine.idle();
      expect(engine.agentRecord('a-1-1')!.parent).toBe('a-1');
      // Added again with another adapter, a-1 is still a's child.
      engine.removeAgent('a-1');
      engine.addAgent({ name: 'a-1', adapter: other });
      expect(engine.agentRecord('a-1')!.parent).toBe('a');
      engine.restoreAgent('a-1-1', first.adapter);
      // Removing a takes every level, found by the records.
      engine.removeAgent('a');
      expect([engine.hasAgent('a-1'), engine.hasAgent('a-1-1')]).toEqual([false, false]);
      // Without its parent, a child does not come back.
      expect(() => engine.restoreAgent('a-1', other)).toThrow(/created by a, which is not in the engine/);
      expect(() => engine.addAgent({ name: 'a-1-1', adapter: first.adapter })).toThrow(/created by a-1/);
      await engine.stop();
    });

    test('9. a task never runs as a command of the CLI', async () => {
      const engine = new Engine();
      const prompts: string[] = [];
      let commands = 0;
      const { adapter } = tasky(
        engine,
        async (turn) => {
          prompts.push(turn.prompt);
          return 'answered';
        },
        { runCommand: () => (commands++, Promise.resolve({ text: 'compacted', isError: false })) },
      );
      engine.addAgent({ name: 'a', adapter });
      const task = engine.delegate('a', '/compact');
      await engine.idle();
      expect(commands).toBe(0);
      expect(prompts).toEqual(['[relay from=user kind=task]\n/compact']);
      expect(taskOf(engine, task.id).result).toBe('answered');
      // The user's own message still runs it.
      await engine.ask(USER, 'a', '/compact');
      expect(commands).toBe(1);
      await engine.stop();
    });

    test('10. a generated name keeps to the limit of a given one, and does not collide', async () => {
      const engine = new Engine();
      const parent = 'p'.repeat(64);
      const names: string[] = [];
      const { adapter } = tasky(engine, async (turn) => {
        if (turn.agent === parent && turn.body === 'make') {
          for (let i = 0; i < 2; i++) names.push(turn.bridge().delegate({ task: 'x' }).agent);
        }
        return 'ok';
      });
      engine.addAgent({ name: parent, adapter });
      await engine.ask(USER, parent, 'make');
      await engine.idle();
      expect(names).toEqual([`${'p'.repeat(62)}-1`, `${'p'.repeat(62)}-2`]);
      await engine.stop();
    });

    test('11. a wake-up carries at most 16 KiB of each result; the task keeps it whole', async () => {
      const engine = new Engine();
      const big = 'é'.repeat(256 * 1024);
      const prompts: string[] = [];
      const { adapter } = tasky(engine, async (turn) => {
        if (turn.agent !== 'a') return big;
        if (turn.prompt.includes('kind=task_result')) {
          prompts.push(turn.body);
          return 'seen';
        }
        const both = Promise.all([taskEnded(engine, 1), taskEnded(engine, 2)]);
        turn.bridge().delegate({ task: 'one' });
        turn.bridge().delegate({ task: 'two' });
        await both;
        return 'delegated';
      });
      engine.addAgent({ name: 'a', adapter });
      await engine.ask(USER, 'a', 'go');
      await engine.idle();
      expect(prompts).toHaveLength(1);
      expect(Buffer.byteLength(prompts[0]!)).toBeLessThan(2 * WAKE_RESULT_BYTES + 2048);
      expect(prompts[0]).toContain('[cut at 16 KiB: task_status 1 gives the whole result]');
      expect(prompts[0]).toContain('[cut at 16 KiB: task_status 2 gives the whole result]');
      expect(prompts[0]).not.toContain('�');
      expect(taskOf(engine, 1).result).toBe(big);
      await engine.stop();
    });

    test('11. the terminal shows a task as it starts and as it ends, once, keeping nothing of it after', () => {
      const render = createRenderer();
      const task: TaskRecord = { id: 1, from: 'a', to: 'b', messageId: 1, text: 'sum', status: 'running', createdAt: 0, delivered: false };
      const at = (seq: number, record: TaskRecord) => render({ seq, ts: 0, type: 'task', record });
      expect(at(1, task)).toMatch(/tarefa 1\] a → b: sum/);
      expect(at(2, { ...task, text: 'sum!' })).toBeUndefined();
      expect(at(3, { ...task, status: 'completed', result: '5', wake: 9 })).toMatch(/tarefa 1\] concluida: 5/);
      expect(at(4, { ...task, status: 'completed', result: '5', wake: 9, delivered: true })).toBeUndefined();
    });

  describe('what the second review of task 15 found', () => {
    const ALL_MODES: AdapterCapabilities = { modes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'] };

    /** a (full-access) made a-1, which made a-1-1; every session opened in full-access. */
    async function threeLevels() {
      const engine = new Engine();
      const { adapter, opens } = tasky(
        engine,
        async (turn) => {
          if (turn.agent === 'a' && turn.body === 'make') turn.bridge().delegate({ task: 'deeper' });
          if (turn.agent === 'a-1' && turn.body === 'deeper') turn.bridge().delegate({ task: 'leaf' });
          return 'ok';
        },
        { capabilities: ALL_MODES },
      );
      engine.addAgent({ name: 'a', adapter, mode: 'full-access' });
      await engine.ask(USER, 'a', 'make');
      await engine.idle();
      const leaf = () => opens.filter((input) => input.agent === 'a-1-1');
      expect(leaf().map((input) => input.mode)).toEqual(['full-access']);
      return { engine, leaf };
    }

    for (const [alive, close] of [
      ['none', ['a-1', 'a-1-1']],
      ['all', []],
      ['the middle one', ['a-1-1']],
    ] as const) {
      test(`1. a grandchild opens within its root narrowed, with ${alive} of the sessions below alive`, async () => {
        const { engine, leaf } = await threeLevels();
        expect(engine.updateAgent('a', { mode: 'approval-required' })).toBe(true);
        for (const name of close) expect(engine.updateAgent(name, { role: 'closed' })).toBe(true);
        await engine.ask(USER, 'a-1-1', 'again');
        expect(leaf().map((input) => input.mode)).toEqual(['full-access', 'approval-required']);
        await engine.stop();
      });
    }

    test('2. a wake-up dropped by a removal is not handed to a turn afterwards', async () => {
      const engine = new Engine();
      const { adapter } = tasky(
        engine,
        async (turn) => {
          if (turn.agent === 'a' && turn.body === 'make') {
            turn.bridge().delegate({ task: 'hang' });
            turn.bridge().delegate({ task: 'idle' });
            return 'made';
          }
          if (turn.body === 'hang') {
            await turn.stopped;
            return 'never';
          }
          if (turn.body === 'go') {
            // a-2 hands a task to its busy sibling, and waits in its turn.
            turn.bridge().delegate({ task: 'queued', agent: 'a-1' });
            await turn.stopped;
            return 'never';
          }
          return 'ok';
        },
        { steer: true },
      );
      engine.addAgent({ name: 'a', adapter });
      await engine.ask(USER, 'a', 'make');
      await vi.waitFor(() => expect(engine.snapshot().tasks.map((task) => task.status)).toEqual(['running', 'completed']));
      engine.setPeers('a-2', ['a', 'a-1']);
      const going = engine.ask(USER, 'a-2', 'go').catch(() => 'removed');
      await vi.waitFor(() => expect(engine.snapshot().tasks).toHaveLength(3));
      engine.removeAgent('a');
      await going;
      await engine.idle();
      const queued = engine.snapshot().tasks[2]!;
      expect(queued).toMatchObject({ to: 'a-1', delivered: false });
      for (const wake of wakes(engine).filter((message) => message.to === 'a-2')) expect(wake.status).toBe('dropped');
      await engine.stop();
    });

    test('3. a removal ends, in its one write, the turns, tasks, requests and queue of what it removes', async () => {
      const engine = new Engine({ approvals: true });
      const { adapter } = tasky(engine, async (turn) => {
        if (turn.agent === 'a') {
          turn.bridge().delegate({ task: 'ask' });
          await turn.stopped;
          return 'never';
        }
        await turn.input.requestApproval!('Bash', { command: 'ls' });
        await turn.stopped;
        return 'never';
      });
      engine.addAgent({ name: 'a', adapter });
      engine.addAgent({ name: 'b', adapter });
      const asked = engine.ask(USER, 'a', 'go').catch(() => 'removed');
      await vi.waitFor(() => expect(engine.snapshot().requests).toHaveLength(1));
      const byPeer = engine.delegate('a-1', 'later');
      engine.removeAgent('a');
      // Right away, before any adapter answers.
      const snapshot = engine.snapshot();
      expect(snapshot.turns.filter((turn) => turn.status === 'running')).toEqual([]);
      expect(snapshot.tasks.map((task) => [task.to, task.status])).toEqual([
        ['a-1', 'failed'],
        ['a-1', 'failed'],
      ]);
      expect(snapshot.requests.map((request) => request.status)).toEqual(['expired']);
      expect(snapshot.messages.find((message) => message.id === byPeer.messageId)!.status).toBe('dropped');
      // A cancel now finds them ended.
      expect((await engine.cancelTask(1)).status).toBe('failed');
      await asked;
      await engine.idle();
      expect(engine.snapshot().turns.map((turn) => turn.status)).toEqual(['failed', 'failed']);
      expect(engine.snapshot().tasks.map((task) => task.status)).toEqual(['failed', 'failed']);
      await engine.stop();
    });

    test('6. a child restored or added again has its parent\'s settings in its record at once', async () => {
      const engine = new Engine();
      const { adapter } = tasky(engine, async (turn) => {
        if (turn.agent === 'a' && turn.body === 'make') turn.bridge().delegate({ task: 'x' });
        return 'ok';
      });
      engine.addAgent({ name: 'a', adapter, options: { k: 1 } });
      await engine.ask(USER, 'a', 'make');
      await engine.idle();
      engine.removeAgent('a-1');
      expect(engine.updateAgent('a', { options: { k: 2 } })).toBe(true);
      engine.restoreAgent('a-1', adapter);
      expect(engine.agentRecord('a-1')!.options).toEqual({ k: 2 });
      engine.removeAgent('a-1');
      engine.addAgent({ name: 'a-1', adapter, options: { k: 9 }, mode: 'full-access' });
      expect(engine.agentRecord('a-1')).toMatchObject({ options: { k: 2 } });
      expect(engine.agentRecord('a-1')!.mode).toBeUndefined();
      await engine.stop();
    });

    test('8. a task cancelled while its turn ends: the turn ends interrupted, and nobody is woken with the answer', async () => {
      const engine = new Engine();
      const finish = deferred();
      const { adapter, releaseSteers } = tasky(
        engine,
        async (turn) => {
          if (turn.agent === 'b') {
            await finish.promise;
            return 'the answer';
          }
          if (turn.agent === 'a' && turn.body === 'go') {
            turn.bridge().delegate({ task: 'work', agent: 'b' });
            return 'delegated';
          }
          return 'woken';
        },
        { steer: 'hold' },
      );
      engine.addAgent({ name: 'a', adapter });
      engine.addAgent({ name: 'b', adapter });
      await engine.ask(USER, 'a', 'go');
      await vi.waitFor(() => expect(engine.agentRecord('b')!.busy).toBe(true));
      // A message of the user on its way into b's turn holds the turn open once b answered.
      void engine.dispatch('b', 'also this', { mode: 'steer' }).catch(() => {});
      finish.resolve();
      await tick();
      const cancelled = await engine.cancelTask(1);
      releaseSteers();
      await engine.idle();
      expect(cancelled.status).toBe('cancelled');
      const turnOfB = engine.snapshot().turns.find((turn) => turn.agent === 'b')!;
      expect(turnOfB.status).toBe('interrupted');
      expect(taskOf(engine, 1).status).toBe('cancelled');
      expect(wakes(engine).map((wake) => wake.text)).toEqual([expect.stringContaining('Cancelled')]);
      expect(wakes(engine)[0]!.text).not.toContain('the answer');
      await engine.stop();
    });
  });

  describe('what the third review of task 15 found', () => {
    test('3. a wake-up on its way into the turn of a removed delegator ends in the removal\'s write', async () => {
      const engine = new Engine();
      const { adapter, releaseSteers } = tasky(
        engine,
        async (turn) => {
          if (turn.agent !== 'a') return 'result';
          turn.bridge().delegate({ task: 'x' });
          await turn.stopped;
          return 'never';
        },
        { steer: 'hold' },
      );
      engine.addAgent({ name: 'a', adapter });
      const asked = engine.ask(USER, 'a', 'go').catch(() => 'removed');
      await vi.waitFor(() => expect(wakes(engine)).toHaveLength(1));
      engine.removeAgent('a');
      expect(wakes(engine)[0]!.status).toBe('dropped');
      expect(engine.snapshot().turns.find((turn) => turn.agent === 'a')!.status).toBe('failed');
      const seq = engine.snapshot().seq;
      releaseSteers();
      await asked;
      await engine.idle();
      await handedOut();
      // What the adapter said afterwards wrote nothing of the wake-up.
      expect(engine.eventsAfter(seq)!.filter((event) => event.type === 'message')).toEqual([]);
      expect(taskOf(engine, 1).delivered).toBe(false);
      await engine.stop();
    });

    test('4. a cancelled task\'s turn ends interrupted, removed before it stops', async () => {
      const engine = new Engine();
      const { adapter } = tasky(engine, async () => new Promise<string>(() => {}));
      engine.addAgent({ name: 'b', adapter });
      const task = engine.delegate('b', 'work');
      await vi.waitFor(() => expect(engine.agentRecord('b')!.busy).toBe(true));
      const cancelled = engine.cancelTask(task.id);
      engine.removeAgent('b');
      expect((await cancelled).status).toBe('cancelled');
      expect(engine.snapshot().turns[0]).toMatchObject({ status: 'interrupted', text: 'interrupted' });
      expect(taskOf(engine, task.id).status).toBe('cancelled');
      await engine.idle();
      expect(engine.snapshot().turns[0]!.status).toBe('interrupted');
      await engine.stop();
    });

    test('4. an ask interrupted, then removed in the grace: the record and the asker say the same', async () => {
      const engine = new Engine();
      const { adapter } = tasky(engine, async () => new Promise<string>(() => {}));
      engine.addAgent({ name: 'b', adapter });
      const asked = engine.ask(USER, 'b', 'work').catch((error: AgentFailure) => error);
      await vi.waitFor(() => expect(engine.agentRecord('b')!.busy).toBe(true));
      engine.interrupt('b');
      engine.removeAgent('b');
      const error = (await asked) as AgentFailure;
      expect(error.kind).toBe('interrupted');
      expect(error.message).toBe('b was interrupted before answering; it gave no answer');
      await engine.idle();
      expect(engine.snapshot().turns[0]).toMatchObject({ status: 'interrupted', failure: { kind: 'interrupted' } });
      await engine.stop();
    });

    test('5. what a parent says of its mode as its session opens reaches its children\'s records in the same write', async () => {
      const engine = new Engine();
      let narrow = false;
      const { adapter } = tasky(
        engine,
        async (turn) => {
          if (turn.agent === 'a' && turn.body === 'make') turn.bridge().delegate({ task: 'x' });
          return 'ok';
        },
        {
          capabilities: { modes: ['approval-required', 'full-access'] },
          statusOnOpen: (input) => (narrow && input.agent === 'a' ? { mode: 'approval-required' } : undefined),
        },
      );
      engine.addAgent({ name: 'a', adapter, mode: 'full-access' });
      await engine.ask(USER, 'a', 'make');
      await engine.idle();
      expect(engine.agentRecord('a-1')!.mode).toBe('full-access');
      narrow = true;
      expect(engine.updateAgent('a', { role: 'reopen' })).toBe(true);
      const events: EngineEvent[] = [];
      engine.on((event) => events.push(event));
      await engine.ask(USER, 'a', 'again');
      expect(engine.agentRecord('a-1')!.mode).toBe('approval-required');
      const parent = events.find((event) => event.type === 'agent' && event.record.name === 'a' && event.record.status?.mode === 'approval-required')!;
      const child = events.find((event) => event.type === 'agent' && event.record.name === 'a-1' && event.record.mode === 'approval-required')!;
      expect(child.seq).toBe(parent.seq + 1);
      expect(child.ts).toBe(parent.ts);
      await engine.stop();
    });
  });

  describe('task 15 with the attachments of task 11', () => {
    test('a task and its wake-up are text only', async () => {
      const engine = new Engine({ workDir: mkdtempSync(join(tmpdir(), 'strelay-')) });
      const refusals: string[] = [];
      const { adapter } = tasky(engine, async (turn) => {
        if (turn.agent === 'a' && turn.body === 'go') {
          try {
            turn.bridge().delegate({ task: 'x', agent: 'b', attachments: ['0'.repeat(32)] } as never);
          } catch (error) {
            refusals.push((error as Error).message);
          }
          turn.bridge().delegate({ task: 'y', agent: 'b' });
        }
        return 'ok';
      });
      engine.addAgent({ name: 'a', adapter });
      engine.addAgent({ name: 'b', adapter });
      await engine.ask(USER, 'a', 'go');
      await engine.idle();
      expect(refusals).toEqual(['a task carries no attachments']);
      const [wake] = wakes(engine);
      expect(wake).toBeDefined();
      expect(wake!.attachments).toBeUndefined();
      for (const message of engine.snapshot().messages.filter((m) => m.kind === 'task')) expect(message.attachments).toBeUndefined();
      await engine.stop();
    });

    test('ask, submit and dispatch refuse a mode that is not one of the four', async () => {
      const engine = new Engine();
      const { adapter } = tasky(engine, async () => 'ok');
      engine.addAgent({ name: 'a', adapter });
      const options = { attachments: [] } as never;
      await expect(engine.ask(USER, 'a', 'x', options)).rejects.toThrow('mode must be one of queue, steer, auto, interrupt, not object');
      expect(() => engine.submit('a', 'x', 'ask', 'later' as never)).toThrow('not "later"');
      await expect(engine.dispatch('a', 'x', { mode: 'now' as never })).rejects.toThrow('not "now"');
      expect(engine.snapshot().messages).toEqual([]);
      await engine.stop();
    });
  });

  describe('what the fourth review of task 15 found', () => {
    test('2. an interrupted turn keeps the conversation id its result gave', async () => {
      const engine = new Engine();
      engine.addAgent({
        name: 'a',
        adapter: {
          kind: 'fake',
          open: () => {
            let stop: (() => void) | undefined;
            return {
              alive: true,
              runTurn: () =>
                new Promise<TurnResult>(
                  (res) => (stop = () => res({ sessionId: 's-said', text: 'interrupted', isError: true, interrupted: true })),
                ),
              interrupt: () => stop?.(),
              close: () => stop?.(),
            };
          },
        },
      });
      const asked = engine.ask(USER, 'a', 'work').catch((error: AgentFailure) => error.kind);
      await vi.waitFor(() => expect(engine.agentRecord('a')!.busy).toBe(true));
      engine.interrupt('a');
      expect(await asked).toBe('interrupted');
      expect(engine.snapshot().turns[0]).toMatchObject({ status: 'interrupted', sessionId: 's-said' });
      expect(engine.agentRecord('a')!.sessionId).toBe('s-said');
      await engine.stop();
    });

    /** a (full-access, its CLI saying approval-required as it opens) made a-1. */
    async function narrowedParent(options: Parameters<typeof tasky>[2] = {}) {
      const engine = new Engine({ exitCapMs: 10 });
      const made = tasky(
        engine,
        async (turn) => {
          if (turn.agent === 'a' && turn.body === 'make') turn.bridge().delegate({ task: 'x' });
          return 'ok';
        },
        {
          capabilities: { modes: ['approval-required', 'full-access'] },
          statusOnOpen: (input) => (input.agent === 'a' ? { mode: 'approval-required' } : undefined),
          ...options,
        },
      );
      engine.addAgent({ name: 'a', adapter: made.adapter, mode: 'full-access' });
      await engine.ask(USER, 'a', 'make');
      // Held processes of a are let go while the wake-up reopens its session; then a session of a opens and stays.
      let idle = false;
      void engine.idle().then(() => (idle = true));
      await vi.waitFor(() => {
        for (const exit of made.exits) exit();
        expect(idle).toBe(true);
      });
      await engine.ask(USER, 'a', 'stay');
      expect(engine.agentRecord('a-1')!.mode).toBe('approval-required');
      return { engine, ...made };
    }

    test('4. the process of a parent that exits between turns: its children\'s records follow at once', async () => {
      const { engine, exits } = await narrowedParent({ exits: ['a'] });
      const seq = engine.snapshot().seq;
      exits.at(-1)!();
      await vi.waitFor(() => expect(engine.agentRecord('a-1')!.mode).toBe('full-access'));
      expect(engine.eventsAfter(seq)!.filter((event) => event.type === 'agent' && event.record.name === 'a-1')).toHaveLength(1);
      await engine.stop();
    });

    test('4. a session of the parent that fails to open says nothing of the children\'s mode', async () => {
      let failing = false;
      const { engine } = await narrowedParent({ openFails: (input) => failing && input.agent === 'a' });
      failing = true;
      expect(engine.updateAgent('a', { role: 'reopen' })).toBe(true);
      expect(engine.agentRecord('a-1')!.mode).toBe('full-access');
      await expect(engine.ask(USER, 'a', 'again')).rejects.toThrow(/did not start/);
      // It said approval-required as it opened, then failed: that holds for nothing.
      expect(engine.agentRecord('a-1')!.mode).toBe('full-access');
      await engine.stop();
    });

    test('6. null is not a mode, nor a kind: only an absent one takes the default', async () => {
      const engine = new Engine();
      const { adapter } = tasky(engine, async () => 'ok');
      engine.addAgent({ name: 'a', adapter });
      await expect(engine.dispatch('a', 'x', { mode: null as never })).rejects.toThrow('not null');
      await expect(engine.dispatch('a', 'x', { kind: null as never })).rejects.toThrow('not "null"');
      await expect(engine.ask(USER, 'a', 'x', null as never)).rejects.toThrow('not null');
      expect(() => engine.submit('a', 'x', 'ask', null as never)).toThrow('not null');
      expect(engine.snapshot().messages).toEqual([]);
      expect((await engine.dispatch('a', 'x')).delivery).toBe('started');
      await engine.stop();
    });
  });
  });
});
