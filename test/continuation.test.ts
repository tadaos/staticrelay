import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Engine, type Clock, type EngineOptions } from '../src/engine.ts';
import type { CommandResult, Methods, ServerFrame } from '../src/protocol.ts';
import { startServer } from '../src/server.ts';
import {
  CONTINUATION_TEXT,
  ENGINE,
  USER,
  type AgentAdapter,
  type MessageRecord,
  type SessionInput,
  type TurnResult,
} from '../src/types.ts';

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-continue-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** A clock that stands still unless the test moves it. */
function clockAt(start: number) {
  let now = start;
  const clock: Clock = { now: () => now, setTimeout: () => 0, clearTimeout: () => {} };
  return { clock, move: (ms: number) => (now += ms) };
}

/**
 * Sessions keeping what each turn got. The last line of the prompt picks the
 * turn: "hang" ends only when interrupted, "deaf" never ends, "approve" asks
 * the host first; anything else answers "done: <line>".
 */
function agentAdapter(options: { hangOnContinue?: boolean } = {}) {
  const prompts: string[] = [];
  const opens: SessionInput[] = [];
  const adapter: AgentAdapter = {
    kind: 'fake',
    capabilities: { approvals: true, interrupt: true },
    open(input) {
      opens.push(input);
      let stop: ((result: TurnResult) => void) | undefined;
      return {
        alive: true,
        async runTurn(prompt, onEvent) {
          prompts.push(prompt);
          onEvent({ type: 'session', sessionId: `s-${input.agent}` });
          const line = prompt.split('\n').at(-1)!;
          if (line === 'hang' || (options.hangOnContinue && line === CONTINUATION_TEXT)) {
            return new Promise<TurnResult>((res) => (stop = res));
          }
          if (line === 'deaf') return new Promise<TurnResult>(() => {});
          if (line === 'approve') await input.requestApproval!('Bash', { command: 'x' });
          return { text: `done: ${line.slice(0, 20)}`, isError: false };
        },
        interrupt: () => stop?.({ text: 'interrupted', isError: true, interrupted: true }),
        close: () => stop?.({ text: 'closed', isError: true }),
      };
    },
  };
  return { adapter, prompts, opens };
}

function open(dbPath: string, options: EngineOptions = {}): Engine {
  const engine = new Engine({ dbPath, workDir: scratch(), approvals: true, ...options });
  closers.push(() => engine.stop());
  return engine;
}

/**
 * Leaves `dbPath` as a crash would: the first engine is still running (its
 * turns go on in memory) when the next one opens the file.
 */
async function cutShort(dbPath: string, setUp: (engine: Engine) => Promise<void> | void): Promise<Engine> {
  const crashed = open(dbPath);
  await setUp(crashed);
  return crashed;
}

const continuations = (engine: Engine): MessageRecord[] =>
  engine.snapshot().messages.filter((message) => message.kind === 'continuation');

describe('continuation: by hand', () => {
  test('a turn a restart cut short goes on, once, with the message of the engine', async () => {
    const dbPath = join(scratch(), 'state.db');
    await cutShort(dbPath, async (engine) => {
      engine.addAgent({ name: 'a', adapter: agentAdapter().adapter });
      void engine.ask(USER, 'a', 'hang').catch(() => {});
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(1));
    });
    const engine = open(dbPath);
    expect(engine.recovered.turns).toMatchObject([{ id: 1, status: 'interrupted', cut: 'running' }]);
    const { adapter, prompts } = agentAdapter();
    engine.addAgent({ name: 'a', adapter });
    const [message] = engine.continueInterrupted('a');
    expect(message).toMatchObject({ from: ENGINE, to: 'a', kind: 'continuation', text: CONTINUATION_TEXT, continues: { turn: 1, origin: 1 } });
    await engine.idle();
    expect(prompts).toEqual([`[relay from=engine kind=continuation]\n${CONTINUATION_TEXT}`]);
    // Its turn ran in the same conversation.
    expect(engine.snapshot().turns.at(-1)).toMatchObject({ status: 'completed', messageId: message!.id, sessionId: 's-a' });
    expect(() => engine.continueInterrupted('a')).toThrow(/was not cut short/);
    expect(engine.continueInterrupted()).toEqual([]);
  });

  test('a turn whose continuation is still queued or started is not continued again', async () => {
    const dbPath = join(scratch(), 'state.db');
    await cutShort(dbPath, async (engine) => {
      engine.addAgent({ name: 'a', adapter: agentAdapter().adapter });
      void engine.ask(USER, 'a', 'hang').catch(() => {});
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(1));
    });
    const engine = open(dbPath);
    engine.addAgent({ name: 'a', adapter: agentAdapter({ hangOnContinue: true }).adapter });
    engine.continueInterrupted('a');
    expect(() => engine.continueInterrupted('a')).toThrow(/in the middle of a turn/);
    expect(continuations(engine)).toHaveLength(1);
  });

  test('what is not continued: a turn waiting for an answer, one asked to stop, an agent not in the engine', async () => {
    const dbPath = join(scratch(), 'state.db');
    await cutShort(dbPath, async (engine) => {
      for (const name of ['waits', 'stops', 'gone']) engine.addAgent({ name, adapter: agentAdapter().adapter });
      void engine.ask(USER, 'waits', 'approve').catch(() => {});
      void engine.ask(USER, 'stops', 'deaf').catch(() => {});
      void engine.ask(USER, 'gone', 'hang').catch(() => {});
      await vi.waitFor(() => expect(engine.snapshot().requests).toHaveLength(1));
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(3));
      engine.interrupt('stops');
    });
    const engine = open(dbPath);
    expect(engine.recovered.turns.map((turn) => [turn.agent, turn.cut, turn.interrupting])).toEqual([
      ['waits', 'waiting', undefined],
      ['stops', 'running', true],
      ['gone', 'running', undefined],
    ]);
    engine.addAgent({ name: 'waits', adapter: agentAdapter().adapter });
    engine.addAgent({ name: 'stops', adapter: agentAdapter().adapter });
    expect(() => engine.continueInterrupted('waits')).toThrow(/waiting for an answer to a request/);
    expect(() => engine.continueInterrupted('stops')).toThrow(/asked to stop/);
    expect(() => engine.continueInterrupted('gone')).toThrow(/unknown agent "gone"/);
    expect(engine.continueInterrupted()).toEqual([]);
    expect(continuations(engine)).toEqual([]);
  });

  test('a task goes on with its turn and reaches its delegator; not when the delegator is gone', async () => {
    const dbPath = join(scratch(), 'state.db');
    await cutShort(dbPath, async (engine) => {
      engine.addAgent({ name: 'boss', adapter: agentAdapter().adapter });
      engine.addAgent({ name: 'worker', adapter: agentAdapter().adapter });
      engine.addAgent({ name: 'other', adapter: agentAdapter().adapter });
      engine.delegate('worker', 'hang');
      // An agent's task: delegated in a turn of boss (the bridge's delegate, as the engine runs it).
      const boss = (engine as unknown as { agents: Map<string, unknown> }).agents.get('boss');
      void engine.ask(USER, 'boss', 'hang').catch(() => {});
      await vi.waitFor(() => expect(engine.snapshot().turns.filter((turn) => turn.agent === 'boss')).toHaveLength(1));
      (engine as unknown as { delegateAs(owner: unknown, request: unknown): unknown }).delegateAs(boss, { task: 'hang', agent: 'other' });
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(3));
    });
    const engine = open(dbPath);
    expect(engine.recovered.tasks.map((task) => [task.from, task.to, task.status])).toEqual([
      [USER, 'worker', 'interrupted'],
      ['boss', 'other', 'interrupted'],
    ]);
    const worker = agentAdapter();
    engine.addAgent({ name: 'worker', adapter: worker.adapter });
    engine.addAgent({ name: 'other', adapter: agentAdapter().adapter });
    // boss is not in the engine: the task it delegated does not go on.
    expect(() => engine.continueInterrupted('other')).toThrow(/carried out a task of boss, which is not in the engine/);
    const [message] = engine.continueInterrupted('worker');
    expect(engine.snapshot().tasks[0]).toMatchObject({ status: 'running', delivered: false });
    expect(engine.snapshot().tasks[0]!.result).toBeUndefined();
    await engine.idle();
    expect(engine.snapshot().tasks[0]).toMatchObject({ status: 'completed', result: 'done: Continue where you l' });
    expect(message!.continues).toEqual({ turn: 1, origin: 1 });
  });

  test('a task of an agent that is back reaches it as a wake-up', async () => {
    const dbPath = join(scratch(), 'state.db');
    await cutShort(dbPath, async (engine) => {
      engine.addAgent({ name: 'boss', adapter: agentAdapter().adapter });
      engine.addAgent({ name: 'other', adapter: agentAdapter().adapter });
      const boss = (engine as unknown as { agents: Map<string, unknown> }).agents.get('boss');
      void engine.ask(USER, 'boss', 'hang').catch(() => {});
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(1));
      (engine as unknown as { delegateAs(owner: unknown, request: unknown): unknown }).delegateAs(boss, { task: 'hang', agent: 'other' });
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(2));
    });
    const engine = open(dbPath);
    const boss = agentAdapter();
    engine.addAgent({ name: 'boss', adapter: boss.adapter });
    engine.addAgent({ name: 'other', adapter: agentAdapter().adapter });
    // boss's own turn is continued too; then the wake-up with the result.
    expect(engine.continueInterrupted().map((message) => message.to)).toEqual(['boss', 'other']);
    await engine.idle();
    expect(engine.snapshot().tasks[0]).toMatchObject({ status: 'completed', delivered: true });
    expect(boss.prompts.map((prompt) => prompt.split('\n')[0])).toEqual([
      '[relay from=engine kind=continuation]',
      '[relay from=other kind=task_result]',
    ]);
  });
});

describe('continuation: by itself', () => {
  test('autoContinue goes on at start() with what the restart cut, and only that', async () => {
    const dbPath = join(scratch(), 'state.db');
    await cutShort(dbPath, async (engine) => {
      for (const name of ['a', 'b']) engine.addAgent({ name, adapter: agentAdapter().adapter });
      void engine.ask(USER, 'a', 'hang').catch(() => {});
      void engine.ask(USER, 'b', 'approve').catch(() => {});
      await vi.waitFor(() => expect(engine.snapshot().requests).toHaveLength(1));
    });
    const engine = open(dbPath, { autoContinue: true });
    const a = agentAdapter();
    engine.addAgent({ name: 'a', adapter: a.adapter });
    engine.addAgent({ name: 'b', adapter: agentAdapter().adapter });
    expect(continuations(engine)).toEqual([]);
    await engine.start();
    await engine.idle();
    expect(continuations(engine).map((message) => message.to)).toEqual(['a']);
    expect(a.prompts).toHaveLength(1);
    // The next start finds nothing cut.
    await engine.stop();
    const again = open(dbPath, { autoContinue: true });
    again.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    await again.start();
    expect(continuations(again)).toHaveLength(1);
  });

  test('a continuation that a restart cuts too is continued in turn, in the same line', async () => {
    const dbPath = join(scratch(), 'state.db');
    await cutShort(dbPath, async (engine) => {
      engine.addAgent({ name: 'a', adapter: agentAdapter().adapter });
      void engine.ask(USER, 'a', 'hang').catch(() => {});
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(1));
    });
    await cutShort(dbPath, async (engine) => {
      engine.addAgent({ name: 'a', adapter: agentAdapter({ hangOnContinue: true }).adapter });
      engine.continueInterrupted('a');
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(2));
    });
    const third = open(dbPath, { autoContinue: true });
    expect(continuations(third).map((message) => message.status)).toEqual(['started']);
    third.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    await third.start();
    await third.idle();
    expect(continuations(third).map((message) => message.continues)).toEqual([
      { turn: 1, origin: 1 },
      { turn: 2, origin: 1 },
    ]);
  });

  test('at most three continuations of a line of turns in five minutes', async () => {
    const dbPath = join(scratch(), 'state.db');
    const time = clockAt(Date.UTC(2030, 0, 1));
    await cutShort(dbPath, async (engine) => {
      engine.addAgent({ name: 'a', adapter: agentAdapter().adapter });
      void engine.ask(USER, 'a', 'hang').catch(() => {});
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(1));
    });
    for (let n = 1; n <= 3; n++) {
      const engine = open(dbPath, { clock: time.clock });
      engine.addAgent({ name: 'a', adapter: agentAdapter({ hangOnContinue: true }).adapter });
      expect(engine.continueInterrupted('a')).toHaveLength(1);
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(n + 1));
      time.move(60_000);
    }
    const capped = open(dbPath, { clock: time.clock, autoContinue: true });
    capped.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    expect(() => capped.continueInterrupted('a')).toThrow(/already continued 3 times in 5 minutes/);
    await capped.start();
    expect(continuations(capped)).toHaveLength(3);
    // Past the window, the line may go on again.
    time.move(5 * 60_000);
    expect(capped.continueInterrupted('a')[0]!.continues).toEqual({ turn: 4, origin: 1 });
  });
});

describe('continuation: what else holds', () => {
  test('no port takes a message of kind continuation from a client or an agent', async () => {
    const engine = open(join(scratch(), 'state.db'));
    engine.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    await expect(engine.dispatch('a', 'x', { kind: 'continuation' as never })).rejects.toThrow(/"ask" or "send"/);
  });

  test('an interrupt asked is stored with the turn', async () => {
    const engine = open(join(scratch(), 'state.db'));
    engine.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    const asked = engine.ask(USER, 'a', 'hang').catch(() => 'stopped');
    await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(1));
    engine.interrupt('a');
    expect(engine.snapshot().turns[0]).toMatchObject({ status: 'running', interrupting: true });
    expect(await asked).toBe('stopped');
    expect(engine.snapshot().turns[0]).toMatchObject({ status: 'interrupted', interrupting: true });
  });

  test('turn.continue on the server', async () => {
    const dbPath = join(scratch(), 'state.db');
    await cutShort(dbPath, async (engine) => {
      engine.addAgent({ name: 'a', adapter: agentAdapter().adapter });
      void engine.ask(USER, 'a', 'hang').catch(() => {});
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(1));
    });
    const engine = open(dbPath);
    const { adapter } = agentAdapter();
    engine.addAgent({ name: 'a', adapter });
    const server = await startServer(engine, { token: 't', adapters: { fake: () => adapter } });
    closers.push(() => server.close());
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
    await new Promise((res, rej) => {
      socket.onopen = res;
      socket.onerror = rej;
    });
    closers.push(() => socket.close());
    const waiting = new Map<number, { res: (value: unknown) => void; rej: (error: unknown) => void }>();
    socket.onmessage = (message) => {
      const frame = JSON.parse(String(message.data)) as ServerFrame;
      if ('stream' in frame) return;
      if ('error' in frame) waiting.get(frame.id as number)?.rej(frame.error);
      else waiting.get(frame.id as number)?.res(frame.result);
    };
    let nextId = 1;
    const call = <M extends keyof Methods>(method: M, params: Methods[M]['params']) =>
      new Promise<Methods[M]['result']>((res, rej) => {
        const id = nextId++;
        waiting.set(id, { res: res as (value: unknown) => void, rej });
        socket.send(JSON.stringify({ id, method, params }));
      });
    await call('auth', { token: 't' });
    const result = (await call('command', { commandId: 'c1', command: { type: 'turn.continue', agent: 'a' } })) as CommandResult;
    expect(result).toEqual({ type: 'turn.continue', messageIds: [continuations(engine)[0]!.id] });
    await engine.idle();
    await expect(call('command', { commandId: 'c2', command: { type: 'turn.continue', agent: 'a' } })).rejects.toMatchObject({
      code: 'rejected',
    });
    expect(await call('command', { commandId: 'c3', command: { type: 'turn.continue' } })).toEqual({ type: 'turn.continue', messageIds: [] });
    await expect(call('command', { commandId: 'c4', command: { type: 'turn.continue', agent: 5 as never } })).rejects.toMatchObject({
      code: 'bad_request',
    });
  });
});

test(
  'the limit of continuations holds across restarts of a killed process',
  async () => {
    const dir = scratch();
    const dbPath = join(dir, 'state.db');
    const script = fileURLToPath(new URL('./fixtures/continue-crash.ts', import.meta.url));
    const run = (first: boolean) =>
      new Promise<string>((res) => {
        const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, dbPath, dir, first ? 'first' : 'again'], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        child.stdout.on('data', (chunk: Buffer) => {
          out += String(chunk);
          // A turn is running: killed in the middle of it, as a crash.
          if (out.includes('ready')) child.kill();
        });
        child.on('exit', () => res(out.trim()));
      });
    const outcomes = [await run(true)];
    for (let i = 0; i < 4; i++) outcomes.push(await run(false));
    expect(outcomes).toEqual(['ready', 'ready', 'ready', 'ready', 'nothing']);
    const engine = open(dbPath);
    expect(continuations(engine).map((message) => message.continues)).toEqual([
      { turn: 1, origin: 1 },
      { turn: 2, origin: 1 },
      { turn: 3, origin: 1 },
    ]);
  },
  60_000,
);

describe('continuation: what the review of task 20 found', () => {
  test('1. a cancel of an approval is stored as a stop with the decision: a crash right after leaves nothing to continue', async () => {
    const dbPath = join(scratch(), 'state.db');
    const first = open(dbPath);
    first.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    void first.ask(USER, 'a', 'approve').catch(() => {});
    await vi.waitFor(() => expect(first.snapshot().requests).toHaveLength(1));
    first.resolveApproval(first.snapshot().requests[0]!.id, { type: 'cancel' });
    // Opened before the engine hands the stop to the adapter (its setImmediate): as a crash then.
    const later = open(dbPath);
    expect(later.recovered.turns).toMatchObject([{ cut: 'running', interrupting: true }]);
    later.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    expect(() => later.continueInterrupted('a')).toThrow(/asked to stop/);
  });

  test('1. a message that interrupts is stored with the stop it asks for, in one write', async () => {
    const { Store } = await import('../src/store.ts');
    const engine = open(join(scratch(), 'state.db'));
    engine.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    void engine.ask(USER, 'a', 'hang').catch(() => {});
    await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(1));
    const put = vi.spyOn(Store.prototype, 'put');
    try {
      engine.submit('a', 'next', 'send', 'interrupt');
      expect(put).toHaveBeenCalledTimes(1);
      const [changes] = put.mock.calls[0]!;
      expect(changes.map((change) => change.type).sort()).toEqual(['message', 'turn']);
    } finally {
      put.mockRestore();
    }
  });

  test('2. only in the conversation and the kind of CLI the turn was cut in', async () => {
    const dbPath = join(scratch(), 'state.db');
    await cutShort(dbPath, async (engine) => {
      engine.addAgent({ name: 'a', adapter: agentAdapter().adapter });
      engine.addAgent({ name: 'b', adapter: agentAdapter().adapter });
      void engine.ask(USER, 'a', 'hang').catch(() => {});
      void engine.ask(USER, 'b', 'hang').catch(() => {});
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(2));
    });
    const engine = open(dbPath);
    engine.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    expect(engine.resetSession('a')).toBe(true);
    expect(() => engine.continueInterrupted('a')).toThrow(/another conversation/);
    // Back in it, it may.
    engine.switchSession('a', 's-a');
    expect(engine.continueInterrupted('a')).toHaveLength(1);
    const other: ReturnType<typeof agentAdapter>['adapter'] = { ...agentAdapter().adapter, kind: 'other' };
    engine.addAgent({ name: 'b', adapter: other });
    expect(() => engine.continueInterrupted('b')).toThrow(/"fake" CLI; b now runs on "other"/);
  });

  test('3. the result of a task goes only to the delegator that came back, not to another agent of its name', async () => {
    const dbPath = join(scratch(), 'state.db');
    await cutShort(dbPath, async (engine) => {
      engine.addAgent({ name: 'boss', adapter: agentAdapter().adapter });
      engine.addAgent({ name: 'other', adapter: agentAdapter().adapter });
      const boss = (engine as unknown as { agents: Map<string, unknown> }).agents.get('boss');
      void engine.ask(USER, 'boss', 'hang').catch(() => {});
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(1));
      (engine as unknown as { delegateAs(owner: unknown, request: unknown): unknown }).delegateAs(boss, { task: 'hang', agent: 'other' });
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(2));
    });
    const engine = open(dbPath);
    engine.addAgent({ name: 'boss', adapter: agentAdapter().adapter });
    engine.addAgent({ name: 'other', adapter: agentAdapter().adapter });
    engine.removeAgent('boss');
    const successor = agentAdapter();
    engine.addAgent({ name: 'boss', adapter: successor.adapter });
    expect(() => engine.continueInterrupted('other')).toThrow(/task of boss, which is not in the engine \(or is another agent of the name\)/);
    expect(engine.continueInterrupted().map((message) => message.to)).toEqual(['boss']);
    await engine.idle();
    expect(engine.snapshot().messages.filter((message) => message.kind === 'task_result')).toEqual([]);
    expect(engine.snapshot().tasks[0]).toMatchObject({ status: 'interrupted' });
  });

  test('9. an agent may be called engine', async () => {
    const engine = open(join(scratch(), 'state.db'));
    const { adapter, prompts } = agentAdapter();
    engine.addAgent({ name: 'engine', adapter });
    expect(await engine.ask(USER, 'engine', 'hi')).toBe('done: hi');
    expect(prompts).toEqual(['[relay from=user kind=ask]\nhi']);
  });

  test('12. a stop that begins while start() opens the bridge closes it before it resolves', async () => {
    const engine = new Engine({ workDir: scratch() });
    const starting = engine.start();
    await engine.stop();
    await starting;
    const bridging = (engine as unknown as { bridging?: Promise<{ urlFor(secret: string): string; close(): Promise<void> }> }).bridging;
    expect(bridging).toBeDefined();
    const bridge = await bridging!;
    const reached = await fetch(bridge.urlFor('x'), { method: 'POST' }).then(
      () => true,
      () => false,
    );
    if (reached) await bridge.close();
    expect(reached).toBe(false);
  });
});

describe('continuation: what the check of the review of task 20 found', () => {
  test('1. a delegator removed after the restart leaves its task with no one, also across another restart', async () => {
    const dbPath = join(scratch(), 'state.db');
    await cutShort(dbPath, async (engine) => {
      engine.addAgent({ name: 'boss', adapter: agentAdapter().adapter });
      engine.addAgent({ name: 'other', adapter: agentAdapter().adapter });
      const boss = (engine as unknown as { agents: Map<string, unknown> }).agents.get('boss');
      void engine.ask(USER, 'boss', 'hang').catch(() => {});
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(1));
      (engine as unknown as { delegateAs(owner: unknown, request: unknown): unknown }).delegateAs(boss, { task: 'hang', agent: 'other' });
      await vi.waitFor(() => expect(engine.snapshot().turns).toHaveLength(2));
    });
    const second = open(dbPath);
    second.addAgent({ name: 'boss', adapter: agentAdapter().adapter });
    second.removeAgent('boss');
    expect(second.snapshot().tasks[0]).toMatchObject({ orphaned: true });
    await second.stop();
    const third = open(dbPath);
    const successor = agentAdapter();
    third.addAgent({ name: 'boss', adapter: successor.adapter });
    third.addAgent({ name: 'other', adapter: agentAdapter().adapter });
    expect(() => third.continueInterrupted('other')).toThrow(/task of boss, which was removed since/);
    await third.idle();
    expect(third.snapshot().messages.filter((message) => message.kind === 'task_result')).toEqual([]);
  });

  test('6. a failure the adapter gives right after a cancel counts as the stop asked', async () => {
    const engine = open(join(scratch(), 'state.db'));
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: { approvals: true },
      open: (input) => ({
        alive: true,
        async runTurn() {
          const decision = await input.requestApproval!('Bash', { command: 'x' });
          // The CLI breaks as it gets the refusal, before the engine hands it the stop.
          if (decision.type === 'cancel') return { text: 'broken pipe', isError: true, failure: { kind: 'transport' } };
          return { text: 'ran', isError: false };
        },
        interrupt() {},
        close() {},
      }),
    };
    engine.addAgent({ name: 'a', adapter });
    const asked = engine.ask(USER, 'a', 'go').catch((error: Error) => error.message);
    await vi.waitFor(() => expect(engine.snapshot().requests).toHaveLength(1));
    engine.resolveApproval(engine.snapshot().requests[0]!.id, { type: 'cancel' });
    expect(await asked).toMatch(/interrupted/);
    expect(engine.snapshot().turns[0]).toMatchObject({ status: 'interrupted', interrupting: true });
  });

  test('8. start() tries again after a bridge that could not open', async () => {
    const script = fileURLToPath(new URL('./fixtures/start-retry.ts', import.meta.url));
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, scratch()], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += String(chunk)));
    await new Promise((res) => child.on('exit', res));
    expect(out.trim().split(/\r?\n/)).toEqual(['first: refused', 'second: open']);
  });
});
