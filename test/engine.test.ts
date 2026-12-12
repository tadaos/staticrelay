import { expect, test, vi } from 'vitest';
import { Engine } from '../src/engine.ts';
import {
  USER,
  type AgentAdapter,
  type EngineEvent,
  type SessionInput,
  type TurnResult,
  type TurnRecord,
  type AdapterEvent,
  type TextDelta,
} from '../src/types.ts';

import { approvalAsked, questionAsked, questionsAsked, turnsEnded, turnsStarted } from './helpers.ts';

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
  engine.addAgent({
    name: 'a',
    adapter: scripted(async (input) => {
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
  expect(await engine.requestApproval('a', 'Bash', {})).toMatchObject({ type: 'decline' });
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
    expect(seen).toEqual(['item notice', 'item notice']);
    vi.advanceTimersByTime(1);
    expect(seen.slice(2)).toEqual(['t: Hello', 'r: Hm']);

    // The item of "t" takes out the pieces of "t" only; "r" keeps its pace.
    emit(piece('t', ' there'));
    emit(piece('r', ' more', 'reasoning'));
    emit({ type: 'text', text: 'Hello there', id: 't' });
    expect(seen.slice(4)).toEqual(['t:  there', 'item t']);
    vi.advanceTimersByTime(49);
    expect(seen).toHaveLength(6);
    vi.advanceTimersByTime(1);
    expect(seen.slice(6)).toEqual(['r:  more']);

    // A piece after the item of its block is dropped, even when the timer comes.
    emit(piece('t', 'late'));
    vi.advanceTimersByTime(100);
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

test('a piece is checked again just before it goes: a listener of an earlier one may end its block or the turn', async () => {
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
      // The pieces of "b" go before its item, or not at all once the engine stops.
      expect(seen).toEqual(how === 'interrupt' ? ['piece a', 'piece b', 'item b'] : ['piece a']);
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

test('with two listeners, a piece is checked again before each of them: the first may end its block or the turn', async () => {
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
      // The second listener never sees the piece after the item of its block, nor after the stop.
      expect(seen).toEqual(how === 'interrupt' ? ['first: piece a', 'item a'] : ['first: piece a']);
      await engine.stop();
    }
  } finally {
    vi.useRealTimers();
  }
});
