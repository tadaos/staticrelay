import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { Engine, MAX_AGENT_SCHEDULES, type Clock, type EngineOptions } from '../src/engine.ts';
import type { CommandResult, Methods, ServerFrame } from '../src/protocol.ts';
import { startServer } from '../src/server.ts';
import {
  SCHEDULE,
  USER,
  type AgentAdapter,
  type EngineEvent,
  type MessageRecord,
  type ScheduleRecord,
  type SessionInput,
  type TurnResult,
} from '../src/types.ts';

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-schedule-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

/** A clock that moves only when the test says, with the timers it was given. */
function fakeClock(start: number) {
  let now = start;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  const clock: Clock = {
    now: () => now,
    setTimeout(run, ms) {
      const id = nextId++;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimeout(handle) {
      timers.delete(handle as number);
    },
  };
  return {
    clock,
    get now() {
      return now;
    },
    pending: () => timers.size,
    /** Moves the clock to `to` (back too), running nothing. */
    set(to: number) {
      now = to;
    },
    /** Moves the clock on by `ms`, running each timer that comes due on the way, in order. */
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort(([, a], [, b]) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = Math.max(now, due[1].at);
        due[1].run();
      }
      now = end;
    },
  };
}

/** Sessions that answer "ok" (or hang on "hang"), keeping what each turn got. */
function agentAdapter() {
  const prompts: string[] = [];
  const opens: SessionInput[] = [];
  let n = 0;
  const adapter: AgentAdapter = {
    kind: 'fake',
    open(input) {
      opens.push(input);
      let stop: ((result: TurnResult) => void) | undefined;
      const sessionId = input.sessionId ?? `s-${++n}`;
      return {
        alive: true,
        runTurn(prompt, onEvent) {
          prompts.push(prompt);
          onEvent({ type: 'session', sessionId });
          if (prompt.endsWith('\nhang')) return new Promise<TurnResult>((res) => (stop = res));
          return Promise.resolve({ sessionId, text: 'ok', isError: false });
        },
        interrupt: () => stop?.({ text: 'interrupted', isError: true, interrupted: true }),
        close: () => stop?.({ text: 'closed', isError: true }),
      };
    },
  };
  return { adapter, prompts, opens };
}

async function engineWith(time: ReturnType<typeof fakeClock>, options: EngineOptions = {}): Promise<Engine> {
  const engine = new Engine({ workDir: scratch(), ...options, clock: time.clock });
  closers.push(() => engine.stop());
  return engine;
}

const scheduled = (events: EngineEvent[]): MessageRecord[] =>
  events.flatMap((event) =>
    event.type === 'message' && event.record.kind === 'scheduled' && event.record.status === 'queued' ? [event.record] : [],
  );

const T0 = new Date(2030, 0, 7, 8, 0).getTime(); // A Monday, 08:00 local time.
const MIN = 60_000;
const HOUR = 60 * MIN;

describe('schedules: the three kinds of when', () => {
  test('a once comes due at its instant, as a message of the schedule, and is off after it', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    const { adapter, prompts } = agentAdapter();
    engine.addAgent({ name: 'a', adapter });
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    const schedule = engine.addSchedule({ agent: 'a', text: 'check the build', when: { type: 'once', at: T0 + 10 * MIN } });
    expect(schedule).toMatchObject({ enabled: true, nextRunAt: T0 + 10 * MIN, runs: 0, createdBy: USER });
    await engine.start();
    time.advance(9 * MIN);
    await engine.idle();
    expect(prompts).toEqual([]);
    time.advance(MIN);
    await engine.idle();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatch(/^\[relay from=schedule kind=scheduled\]\n\[relay schedule\] This message comes from schedule \d+ \(once, for .*\), set by the user: nobody typed it/);
    expect(prompts[0]!.endsWith('\ncheck the build')).toBe(true);
    const [message] = scheduled(events);
    expect(message).toMatchObject({ from: SCHEDULE, to: 'a', kind: 'scheduled', schedule: schedule.id });
    const after = engine.snapshot().schedules[0]!;
    expect(after).toMatchObject({ enabled: false, runs: 1, lastStatus: 'started', lastRunAt: T0 + 10 * MIN });
    expect(after.nextRunAt).toBeUndefined();
    // Only the agent's idle timer is left: none of the schedules.
    expect(time.pending()).toBe(1);
  });

  test('an interval runs every period, counted from the last run', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    const { adapter, prompts } = agentAdapter();
    engine.addAgent({ name: 'a', adapter });
    await engine.start();
    engine.addSchedule({ agent: 'a', text: 'tick', when: { type: 'interval', everyMs: 5 * MIN } });
    for (let i = 0; i < 3; i++) {
      time.advance(5 * MIN);
      await engine.idle();
    }
    expect(prompts).toHaveLength(3);
    expect(engine.snapshot().schedules[0]).toMatchObject({ runs: 3, nextRunAt: T0 + 20 * MIN, lastRunAt: T0 + 15 * MIN });
  });

  test('a daily runs at its time on its weekdays only', async () => {
    const time = fakeClock(T0); // Monday 08:00.
    const engine = await engineWith(time);
    const { adapter, prompts } = agentAdapter();
    engine.addAgent({ name: 'a', adapter });
    await engine.start();
    // Tuesday and Thursday at 09:30.
    const record = engine.addSchedule({ agent: 'a', text: 'standup', when: { type: 'daily', time: '09:30', weekdays: [4, 2] } });
    expect(record.when).toEqual({ type: 'daily', time: '09:30', weekdays: [2, 4] });
    expect(record.nextRunAt).toBe(new Date(2030, 0, 8, 9, 30).getTime());
    const runs = new Set<number>();
    engine.on((event) => {
      if (event.type === 'schedule' && event.record.lastStatus === 'started') runs.add(event.record.lastRunAt!);
    });
    for (let day = 0; day < 7; day++) {
      time.advance(24 * HOUR);
      await engine.idle();
    }
    expect([...runs].map((at) => new Date(at).getDay())).toEqual([2, 4]);
    expect([...runs].map((at) => new Date(at).getHours())).toEqual([9, 9]);
    expect(prompts).toHaveLength(2);
    const daily = engine.snapshot().schedules[0]!;
    expect(new Date(daily.nextRunAt!).getDay()).toBe(2);
    expect(new Date(daily.nextRunAt!).getHours()).toBe(9);
  });
});

describe('schedules: an engine stopped in the middle', () => {
  async function restart(dbPath: string, time: ReturnType<typeof fakeClock>) {
    const engine = await engineWith(time, { dbPath });
    const { adapter, prompts } = agentAdapter();
    engine.addAgent({ name: 'a', adapter });
    await engine.start();
    // Whatever came due meanwhile runs as the timer fires (at once).
    time.advance(0);
    await engine.idle();
    return { engine, prompts };
  }

  test('a once that came due while stopped runs at the start, once', async () => {
    const dbPath = join(scratch(), 'state.db');
    const time = fakeClock(T0);
    const first = await engineWith(time, { dbPath });
    first.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    first.addSchedule({ agent: 'a', text: 'later', when: { type: 'once', at: T0 + HOUR } });
    await first.stop();
    time.set(T0 + 5 * HOUR);
    const { engine, prompts } = await restart(dbPath, time);
    expect(prompts).toHaveLength(1);
    await engine.stop();
    // And not again on the next start.
    const again = await restart(dbPath, time);
    expect(again.prompts).toHaveLength(0);
  });

  test('an interval runs once for all the periods it missed, then counts from that run', async () => {
    const dbPath = join(scratch(), 'state.db');
    const time = fakeClock(T0);
    const first = await engineWith(time, { dbPath });
    first.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    first.addSchedule({ agent: 'a', text: 'tick', when: { type: 'interval', everyMs: 10 * MIN } });
    await first.stop();
    time.set(T0 + 3 * HOUR);
    const { engine, prompts } = await restart(dbPath, time);
    expect(prompts).toHaveLength(1);
    expect(engine.snapshot().schedules[0]).toMatchObject({ runs: 1, nextRunAt: T0 + 3 * HOUR + 10 * MIN });
  });

  test('a daily missed by less than an hour runs at the start; by more, waits for its next time', async () => {
    const dbPath = join(scratch(), 'state.db');
    const time = fakeClock(T0);
    const first = await engineWith(time, { dbPath });
    first.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    first.addSchedule({ agent: 'a', text: 'near', when: { type: 'daily', time: '09:00' } });
    first.addSchedule({ agent: 'a', text: 'far', when: { type: 'daily', time: '08:30' } });
    await first.stop();
    time.set(new Date(2030, 0, 7, 9, 40).getTime());
    const { engine, prompts } = await restart(dbPath, time);
    expect(prompts.map((prompt) => prompt.split('\n').at(-1))).toEqual(['near']);
    const [near, far] = engine.snapshot().schedules;
    expect(near).toMatchObject({ lastStatus: 'started', runs: 1, nextRunAt: new Date(2030, 0, 8, 9, 0).getTime() });
    expect(far).toMatchObject({ lastStatus: 'skipped', runs: 0, nextRunAt: new Date(2030, 0, 8, 8, 30).getTime() });
    expect(far!.lastError).toMatch(/more than an hour/);
  });

  test('a clock that goes back runs nothing twice', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    const { adapter, prompts } = agentAdapter();
    engine.addAgent({ name: 'a', adapter });
    await engine.start();
    engine.addSchedule({ agent: 'a', text: 'daily', when: { type: 'daily', time: '10:00' } });
    engine.addSchedule({ agent: 'a', text: 'interval', when: { type: 'interval', everyMs: HOUR } });
    time.advance(2 * HOUR); // The interval at 09:00, then both at 10:00.
    await engine.idle();
    expect(prompts).toHaveLength(3);
    // Back to 09:30 the same day: neither 10:00 nor the hour comes again.
    time.set(new Date(2030, 0, 7, 9, 30).getTime());
    // Counted again from the clock as it is now: still not before the run at 10:00.
    expect(engine.updateSchedule(1, { when: { type: 'daily', time: '10:00' } }).nextRunAt).toBe(new Date(2030, 0, 8, 10, 0).getTime());
    time.advance(90 * MIN); // 11:00 again.
    await engine.idle();
    expect(prompts.map((prompt) => prompt.split('\n').at(-1))).toEqual(['interval', 'daily', 'interval', 'interval']);
    for (const schedule of engine.snapshot().schedules) expect(schedule.nextRunAt!).toBeGreaterThan(schedule.lastRunAt!);
  });
});

describe('schedules: what a run does', () => {
  test('fresh starts the conversation anew before the message, keeping the old one in the history', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    const { adapter, opens } = agentAdapter();
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'first');
    expect(engine.agentRecord('a')!.sessionId).toBe('s-1');
    await engine.start();
    engine.addSchedule({ agent: 'a', text: 'report', when: { type: 'once', at: T0 + MIN }, fresh: true });
    time.advance(MIN);
    await engine.idle();
    expect(opens.map((input) => input.sessionId)).toEqual([undefined, undefined]);
    expect(engine.agentRecord('a')!.sessionId).toBe('s-2');
    expect(engine.snapshot().conversations.map((conversation) => conversation.sessionId)).toEqual(['s-1', 's-2']);
  });

  test('a message of a schedule is never a command, never steers, never titles a conversation', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    const commands: string[] = [];
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: { commands: true, steer: true },
      open: () => ({
        alive: true,
        async runTurn(prompt, onEvent) {
          onEvent({ type: 'session', sessionId: 's' });
          onEvent({ type: 'text', text: prompt });
          return { text: 'ok', isError: false };
        },
        runCommand(text) {
          commands.push(text);
          return Promise.resolve({ text: 'ran', isError: false });
        },
        steer: () => Promise.resolve(true),
        interrupt() {},
        close() {},
      }),
    };
    engine.addAgent({ name: 'a', adapter });
    await engine.start();
    engine.addSchedule({ agent: 'a', text: '/compact', when: { type: 'once', at: T0 + MIN } });
    time.advance(MIN);
    await engine.idle();
    expect(commands).toEqual([]);
    expect(engine.snapshot().conversations[0]!.title).toBeUndefined();
    // No port takes it from a client or an agent.
    await expect(engine.dispatch('a', 'x', { kind: 'scheduled' as never })).rejects.toThrow(/"ask" or "send"/);
    expect(() => engine.submit('a', 'x', 'scheduled' as never)).toThrow(/"ask" or "send"/);
  });

  test('an agent not in the engine is skipped, and a once is then off', async () => {
    const dbPath = join(scratch(), 'state.db');
    const time = fakeClock(T0);
    const first = await engineWith(time, { dbPath });
    first.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    first.addSchedule({ agent: 'a', text: 'once', when: { type: 'once', at: T0 + MIN } });
    first.addSchedule({ agent: 'a', text: 'every', when: { type: 'interval', everyMs: 10 * MIN } });
    await first.stop();
    // Started again without the agent.
    const engine = await engineWith(time, { dbPath });
    await engine.start();
    time.advance(10 * MIN);
    await engine.idle();
    const [once, every] = engine.snapshot().schedules;
    expect(once).toMatchObject({ enabled: false, lastStatus: 'skipped', runs: 0 });
    expect(once!.lastError).toMatch(/a is not in the engine/);
    expect(every).toMatchObject({ enabled: true, lastStatus: 'skipped', nextRunAt: T0 + 20 * MIN });
    expect(engine.snapshot().messages).toEqual([]);
  });

  test('removing an agent takes its schedules out in the same write, and a new one of the name has none of them', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    engine.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    engine.addAgent({ name: 'b', adapter: agentAdapter().adapter });
    await engine.start();
    engine.addSchedule({ agent: 'a', text: 'x', when: { type: 'interval', everyMs: 10 * MIN } });
    engine.addSchedule({ agent: 'b', text: 'y', when: { type: 'interval', everyMs: 10 * MIN } });
    await Promise.resolve(); // What came before is out.
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    engine.removeAgent('a');
    await Promise.resolve();
    expect(events.map((event) => `${event.type}:${event.type === 'schedule' ? event.record.id : ''}`)).toEqual(['agent:', 'schedule:1']);
    const [a, b] = engine.snapshot().schedules;
    expect(a).toMatchObject({ removed: true, enabled: false });
    expect(b).toMatchObject({ enabled: true });
    engine.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    time.advance(10 * MIN);
    await engine.idle();
    expect(scheduled(events).map((message) => message.to)).toEqual(['b']);
    expect(() => engine.updateSchedule(1, { enabled: true })).toThrow(/unknown schedule 1/);
  });

  test('a schedule that cannot queue its message tries again, and three failures in a row turn it off', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time, { maxTurns: 1 });
    const { adapter, opens } = agentAdapter();
    engine.addAgent({ name: 'a', adapter });
    await engine.start();
    // An agent's own schedule counts with the turns since the user's last message: one, the budget.
    await engine.ask(USER, 'a', 'one');
    const caller = await bridgeAt(opens[0]!.mcp.url);
    const set = await caller.callTool({ name: 'schedule_message', arguments: { text: 'wake', inSeconds: 60 } });
    expect(set.isError).toBe(false);
    const history: Array<Partial<ScheduleRecord>> = [];
    for (let i = 0; i < 4; i++) {
      time.advance(MIN);
      await engine.idle();
      const { enabled, failures, lastStatus } = engine.snapshot().schedules[0]!;
      history.push({ enabled, failures, lastStatus });
    }
    expect(history).toEqual([
      { enabled: true, failures: 1, lastStatus: 'failed' },
      { enabled: true, failures: 2, lastStatus: 'failed' },
      { enabled: false, failures: 3, lastStatus: 'failed' },
      { enabled: false, failures: 3, lastStatus: 'failed' },
    ]);
    expect(engine.snapshot().schedules[0]!.lastError).toMatch(/turn budget .* 3 failures in a row turned it off/);
    expect(engine.snapshot().messages.filter((message) => message.kind === 'scheduled')).toEqual([]);
  });

  test("a schedule of the user is a message of the user: it starts the turn budget again", async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time, { maxTurns: 1 });
    const { adapter, prompts } = agentAdapter();
    engine.addAgent({ name: 'a', adapter });
    await engine.start();
    await engine.ask(USER, 'a', 'one');
    engine.addSchedule({ agent: 'a', text: 'two', when: { type: 'once', at: T0 + MIN } });
    time.advance(MIN);
    await engine.idle();
    expect(prompts).toHaveLength(2);
  });

  test('schedule.run runs now, and the run that was due at that instant does not come again', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    const { adapter, prompts } = agentAdapter();
    engine.addAgent({ name: 'a', adapter });
    await engine.start();
    const daily = engine.addSchedule({ agent: 'a', text: 'daily', when: { type: 'daily', time: '09:00' } });
    const every = engine.addSchedule({ agent: 'a', text: 'every', when: { type: 'interval', everyMs: HOUR } });
    const off = engine.addSchedule({ agent: 'a', text: 'off', when: { type: 'once', at: T0 }, enabled: false });
    time.set(T0 + HOUR); // 09:00: both due, the timer not run yet.
    expect(engine.runSchedule(daily.id)).toMatchObject({ lastStatus: 'started', runs: 1, nextRunAt: new Date(2030, 0, 8, 9, 0).getTime() });
    expect(engine.runSchedule(every.id)).toMatchObject({ runs: 1, nextRunAt: T0 + 2 * HOUR });
    // One that is off runs on demand and stays off.
    expect(engine.runSchedule(off.id)).toMatchObject({ runs: 1, enabled: false });
    time.advance(0);
    await engine.idle();
    expect(prompts.map((prompt) => prompt.split('\n').at(-1))).toEqual(['daily', 'every', 'off']);
  });

  test('nothing runs after stop(), and the timer is gone', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    const { adapter, prompts } = agentAdapter();
    engine.addAgent({ name: 'a', adapter });
    await engine.start();
    engine.addSchedule({ agent: 'a', text: 'x', when: { type: 'interval', everyMs: MIN } });
    expect(time.pending()).toBe(1);
    await engine.stop();
    expect(time.pending()).toBe(0);
    time.advance(10 * MIN);
    expect(prompts).toEqual([]);
    expect(() => engine.addSchedule({ agent: 'a', text: 'y', when: { type: 'interval', everyMs: MIN } })).toThrow(/stopped/);
  });

  test('schedules wait for start(): an agent added after the engine opens is there when they run', async () => {
    const time = fakeClock(T0 + HOUR);
    const dbPath = join(scratch(), 'state.db');
    const store = await engineWith(fakeClock(T0), { dbPath });
    store.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    store.addSchedule({ agent: 'a', text: 'due', when: { type: 'once', at: T0 + MIN } });
    await store.stop();
    const engine = await engineWith(time, { dbPath });
    expect(time.pending()).toBe(0);
    const { adapter, prompts } = agentAdapter();
    engine.addAgent({ name: 'a', adapter });
    await engine.start();
    time.advance(0);
    await engine.idle();
    expect(prompts).toHaveLength(1);
  });
});

describe('schedules: recovery', () => {
  test('a message of a schedule lost in a crash before it started runs again, counted as a failure', async () => {
    const dbPath = join(scratch(), 'state.db');
    const time = fakeClock(T0);
    const crashed = await engineWith(time, { dbPath });
    const { adapter } = agentAdapter();
    crashed.addAgent({ name: 'a', adapter });
    await crashed.start();
    // The agent is busy: the message of the schedule waits in its queue when the "crash" comes.
    void crashed.ask(USER, 'a', 'hang').catch(() => {});
    crashed.addSchedule({ agent: 'a', text: 'once', when: { type: 'once', at: T0 + MIN } });
    crashed.addSchedule({ agent: 'a', text: 'every', when: { type: 'interval', everyMs: 10 * MIN } });
    time.advance(10 * MIN);
    expect(crashed.snapshot().messages.filter((message) => message.kind === 'scheduled' && message.status === 'queued')).toHaveLength(2);
    // Another engine opens the file as it is: as after a crash.
    const later = new Engine({ dbPath, workDir: scratch(), clock: time.clock });
    closers.push(() => later.stop());
    const [once, every] = later.snapshot().schedules;
    expect(once).toMatchObject({ enabled: true, nextRunAt: T0 + MIN, failures: 1, lastStatus: 'failed' });
    expect(once!.lastError).toMatch(/lost in a restart/);
    expect(every).toMatchObject({ enabled: true, nextRunAt: T0 + 10 * MIN, failures: 1 });
    const fresh = agentAdapter();
    later.addAgent({ name: 'a', adapter: fresh.adapter });
    await later.start();
    time.advance(0);
    await later.idle();
    expect(fresh.prompts.map((prompt) => prompt.split('\n').at(-1))).toEqual(['once', 'every']);
    expect(later.snapshot().schedules.map((schedule) => schedule.failures)).toEqual([undefined, undefined]);
  });

  test('a schedule whose message is lost at every start goes off after three', async () => {
    const dbPath = join(scratch(), 'state.db');
    const time = fakeClock(T0);
    let engine = await engineWith(time, { dbPath });
    for (let start = 0; start < 3; start++) {
      engine.addAgent({ name: 'a', adapter: agentAdapter().adapter });
      if (start === 0) engine.addSchedule({ agent: 'a', text: 'once', when: { type: 'once', at: T0 } });
      // The agent is busy: the message waits in the queue when the next engine opens the file.
      void engine.ask(USER, 'a', 'hang').catch(() => {});
      await engine.start();
      time.advance(0);
      expect(engine.snapshot().messages.filter((message) => message.kind === 'scheduled' && message.status === 'queued')).toHaveLength(1);
      // The crashed engine's timers stay with the fake clock; it is stopped at the end of the test.
      engine = new Engine({ dbPath, workDir: scratch(), clock: time.clock });
      const opened = engine;
      closers.push(() => opened.stop());
    }
    expect(engine.snapshot().schedules[0]).toMatchObject({ enabled: false, failures: 3 });
    expect(engine.snapshot().schedules[0]!.lastError).toMatch(/3 failures in a row turned it off/);
  });
});

/** A client of the bridge, at the URL a session of an agent got. */
async function bridgeAt(url: string): Promise<Client> {
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  closers.push(() => client.close().catch(() => {}));
  return client;
}

const said = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]!.text;

describe('schedules: the tools of the agents', () => {
  async function withAgents(time: ReturnType<typeof fakeClock>) {
    const engine = await engineWith(time);
    await engine.start();
    const a = agentAdapter();
    const b = agentAdapter();
    engine.addAgent({ name: 'a', adapter: a.adapter });
    engine.addAgent({ name: 'b', adapter: b.adapter });
    await engine.ask(USER, 'a', 'hi');
    await engine.ask(USER, 'b', 'hi');
    return { engine, a: await bridgeAt(a.opens[0]!.mcp.url), b: await bridgeAt(b.opens[0]!.mcp.url) };
  }

  test('schedule_message wakes the agent itself later; list and cancel see only its own', async () => {
    const time = fakeClock(T0);
    const { engine, a, b } = await withAgents(time);
    const set = JSON.parse(said(await a.callTool({ name: 'schedule_message', arguments: { text: 'wake up', inSeconds: 90 } })));
    expect(set).toMatchObject({ scheduleId: 1, at: new Date(T0 + 90_000).toISOString() });
    const at = new Date(T0 + HOUR).toISOString();
    expect(JSON.parse(said(await a.callTool({ name: 'schedule_message', arguments: { text: 'later', at } }))).scheduleId).toBe(2);
    engine.addSchedule({ agent: 'a', text: 'of the user', when: { type: 'interval', everyMs: HOUR } });
    const listed = JSON.parse(said(await a.callTool({ name: 'list_schedules', arguments: {} }))) as ScheduleRecord[];
    expect(listed.map((schedule) => schedule.id)).toEqual([1, 2]);
    expect(JSON.parse(said(await b.callTool({ name: 'list_schedules', arguments: {} })))).toEqual([]);
    // Not b's, nor the user's.
    for (const id of [1, 3]) {
      const refused = await b.callTool({ name: 'cancel_schedule', arguments: { scheduleId: id } });
      expect(refused.isError).toBe(true);
    }
    expect((await a.callTool({ name: 'cancel_schedule', arguments: { scheduleId: 3 } })).isError).toBe(true);
    expect(JSON.parse(said(await a.callTool({ name: 'cancel_schedule', arguments: { scheduleId: 2 } })))).toMatchObject({ removed: true });
    time.advance(90_000);
    await engine.idle();
    const message = engine.snapshot().messages.find((one) => one.kind === 'scheduled')!;
    expect(message).toMatchObject({ to: 'a', text: 'wake up', status: 'started' });
    expect(engine.snapshot().schedules[0]).toMatchObject({ createdBy: 'a', agent: 'a', enabled: false, runs: 1 });
  });

  test('what the tools refuse: arguments, times, limits', async () => {
    const time = fakeClock(T0);
    const { a } = await withAgents(time);
    const refused = async (args: Record<string, unknown>, tool = 'schedule_message') => {
      const result = await a.callTool({ name: tool, arguments: args });
      expect(result.isError).toBe(true);
      return said(result);
    };
    expect(await refused({ text: 'x' })).toMatch(/either inSeconds or at/);
    expect(await refused({ text: 'x', inSeconds: 5, at: new Date(T0 + HOUR).toISOString() })).toMatch(/either inSeconds or at/);
    expect(await refused({ text: 'x', inSeconds: 0 })).toMatch(/inSeconds must be/);
    expect(await refused({ text: 'x', inSeconds: 31 * 24 * 3600 })).toMatch(/inSeconds must be/);
    expect(await refused({ text: 'x', at: 'tomorrow' })).toMatch(/ISO 8601/);
    expect(await refused({ text: 'x', at: new Date(T0 - MIN).toISOString() })).toMatch(/not in the future/);
    expect(await refused({ text: 'x', at: new Date(T0 + 31 * 24 * HOUR).toISOString() })).toMatch(/at most 30 days/);
    expect(await refused({ text: '', inSeconds: 5 })).toMatch(/text/);
    expect(await refused({ text: 'x'.repeat(16_385), inSeconds: 5 })).toMatch(/at most 16384/);
    // Arguments it does not know: neither recurrence nor another agent.
    expect(await refused({ text: 'x', inSeconds: 5, agent: 'b' })).toMatch(/agent|Unrecognized/i);
    expect(await refused({ text: 'x', inSeconds: 5, everyMs: 60_000 })).toMatch(/everyMs|Unrecognized/i);
    expect(await refused({ scheduleId: 1, extra: true }, 'cancel_schedule')).toMatch(/extra|Unrecognized/i);
    for (let i = 0; i < MAX_AGENT_SCHEDULES; i++) {
      const set = await a.callTool({ name: 'schedule_message', arguments: { text: `n${i}`, inSeconds: 60 + i } });
      expect(set.isError).toBe(false);
    }
    expect(await refused({ text: 'one more', inSeconds: 60 })).toMatch(/already have 16/);
  });

  test("an agent removed and added again under its name neither sees nor cancels the earlier one's", async () => {
    const time = fakeClock(T0);
    const { engine, a } = await withAgents(time);
    expect((await a.callTool({ name: 'schedule_message', arguments: { text: 'mine', inSeconds: 600 } })).isError).toBe(false);
    engine.removeAgent('a');
    const successor = agentAdapter();
    engine.addAgent({ name: 'a', adapter: successor.adapter });
    await engine.ask(USER, 'a', 'hi');
    const again = await bridgeAt(successor.opens[0]!.mcp.url);
    expect(JSON.parse(said(await again.callTool({ name: 'list_schedules', arguments: {} })))).toEqual([]);
    expect((await again.callTool({ name: 'cancel_schedule', arguments: { scheduleId: 1 } })).isError).toBe(true);
    // The old session reaches nothing.
    await expect(a.callTool({ name: 'schedule_message', arguments: { text: 'x', inSeconds: 60 } })).rejects.toThrow();
    time.advance(600_000);
    await engine.idle();
    expect(engine.snapshot().messages.filter((message) => message.kind === 'scheduled')).toEqual([]);
  });
});

describe('schedules: input from the host', () => {
  test('what addSchedule and updateSchedule refuse', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    engine.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    const add = (input: Record<string, unknown>) => () => engine.addSchedule({ agent: 'a', text: 'x', ...input } as never);
    expect(add({ when: undefined })).toThrow(/when must be an object/);
    expect(add({ when: null })).toThrow(/when must be an object/);
    expect(add({ when: { type: 'weekly' } })).toThrow(/unknown type of schedule/);
    expect(add({ when: { type: 'once', at: 'tomorrow' } })).toThrow(/when.at must be/);
    expect(add({ when: { type: 'once', at: 1.5 } })).toThrow(/when.at must be/);
    expect(add({ when: { type: 'once', at: 9e15 } })).toThrow(/when.at must be/);
    expect(add({ when: { type: 'once', at: T0, everyMs: 5 } })).toThrow(/takes no "everyMs"/);
    expect(add({ when: { type: 'interval', everyMs: 59_999 } })).toThrow(/from 60000/);
    expect(add({ when: { type: 'interval', everyMs: '60000' } })).toThrow(/everyMs must be/);
    expect(add({ when: { type: 'daily', time: '24:00' } })).toThrow(/"HH:MM"/);
    expect(add({ when: { type: 'daily', time: '9:00' } })).toThrow(/"HH:MM"/);
    expect(add({ when: { type: 'daily', time: '09:00', weekdays: [] } })).toThrow(/weekdays/);
    expect(add({ when: { type: 'daily', time: '09:00', weekdays: [7] } })).toThrow(/weekdays/);
    expect(add({ when: { type: 'daily', time: '09:00', weekdays: [1, 1] } })).toThrow(/weekdays/);
    expect(add({ when: { type: 'daily', time: '09:00', weekdays: '1' } })).toThrow(/weekdays/);
    const ok = { type: 'interval', everyMs: MIN };
    expect(add({ when: ok, text: '' })).toThrow(/text/);
    expect(add({ when: ok, text: null })).toThrow(/text/);
    expect(add({ when: ok, text: 'x'.repeat(16_385) })).toThrow(/at most 16384/);
    expect(add({ when: ok, fresh: null })).toThrow(/fresh must be true or false/);
    expect(add({ when: ok, enabled: 'yes' })).toThrow(/enabled must be true or false/);
    expect(add({ when: ok, agent: 'nobody' })).toThrow(/unknown agent/);
    expect(engine.snapshot().schedules).toEqual([]);
    const made = engine.addSchedule({ agent: 'a', text: 'x', when: { type: 'interval', everyMs: MIN } });
    expect(() => engine.updateSchedule(made.id, { when: { type: 'interval', everyMs: 10 } })).toThrow(/from 60000/);
    expect(() => engine.updateSchedule(made.id, { enabled: null } as never)).toThrow(/enabled must be/);
    expect(() => engine.updateSchedule(99, { enabled: true })).toThrow(/unknown schedule 99/);
    expect(() => engine.runSchedule('1' as never)).toThrow(/unknown schedule/);
    expect(engine.snapshot().schedules).toEqual([made]);
    // Off and on again: counted from now, failures forgotten.
    time.set(T0 + 30_000);
    expect(engine.updateSchedule(made.id, { enabled: false })).toMatchObject({ enabled: false });
    expect(engine.snapshot().schedules[0]!.nextRunAt).toBeUndefined();
    expect(engine.updateSchedule(made.id, { enabled: true })).toMatchObject({ enabled: true, nextRunAt: T0 + 30_000 + MIN });
    expect(engine.removeSchedule(made.id)).toMatchObject({ removed: true, enabled: false });
    expect(() => engine.removeSchedule(made.id)).toThrow(/unknown schedule/);
  });
});

describe('schedules: the server', () => {
  test('schedule.add, update, run and remove', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    const { adapter, prompts } = agentAdapter();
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
    let commandId = 0;
    const command = (body: Methods['command']['params']['command']) =>
      call('command', { commandId: `c${++commandId}`, command: body }) as Promise<CommandResult>;
    await call('auth', { token: 't' });
    await command({ type: 'agent.add', agent: { name: 'a', adapter: 'fake' } });
    await engine.start();
    const added = (await command({ type: 'schedule.add', agent: 'a', text: 'hello', when: { type: 'interval', everyMs: HOUR } })) as {
      schedule: ScheduleRecord;
    };
    expect(added.schedule).toMatchObject({ id: 1, agent: 'a', nextRunAt: T0 + HOUR });
    const updated = (await command({ type: 'schedule.update', scheduleId: 1, text: 'hi', fresh: true })) as { schedule: ScheduleRecord };
    expect(updated.schedule).toMatchObject({ text: 'hi', fresh: true, nextRunAt: T0 + HOUR });
    const ran = (await command({ type: 'schedule.run', scheduleId: 1 })) as { schedule: ScheduleRecord };
    expect(ran.schedule).toMatchObject({ runs: 1, lastStatus: 'started' });
    await engine.idle();
    expect(prompts).toHaveLength(1);
    await expect(command({ type: 'schedule.add', agent: 'a', text: 'x', when: { type: 'interval', everyMs: 5 } })).rejects.toMatchObject({
      code: 'rejected',
    });
    await expect(command({ type: 'schedule.run', scheduleId: '1' as never })).rejects.toMatchObject({ code: 'bad_request' });
    const removed = (await command({ type: 'schedule.remove', scheduleId: 1 })) as { schedule: ScheduleRecord };
    expect(removed.schedule).toMatchObject({ removed: true });
    await expect(command({ type: 'schedule.remove', scheduleId: 1 })).rejects.toMatchObject({ code: 'rejected' });
    expect(engine.snapshot().schedules).toHaveLength(1);
  });
});

test(
  'a program with schedules ends as soon as stop() resolves',
  async () => {
    const script = fileURLToPath(new URL('./fixtures/schedule-stop.ts', import.meta.url));
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, scratch()], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let printedAt = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      out += String(chunk);
      printedAt ||= Date.now();
    });
    const code = await new Promise<number | null>((res) => child.on('exit', res));
    expect(out.trim()).toBe('stopped');
    expect(code).toBe(0);
    expect(Date.now() - printedAt).toBeLessThan(1_000);
  },
  20_000,
);

describe('schedules: what the review of task 20 found', () => {
  test('4. a message that never reaches the CLI counts as a failure; three turn the schedule off', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    let opens = 0;
    let failing = true;
    const adapter: AgentAdapter = {
      kind: 'fake',
      open() {
        opens++;
        if (failing) throw new Error('the CLI is not installed');
        // Gone after its turn: each run opens a session again.
        const session = { alive: true, runTurn: async () => ((session.alive = false), { text: 'ok', isError: false }), interrupt() {}, close() {} };
        return session;
      },
    };
    engine.addAgent({ name: 'a', adapter });
    await engine.start();
    engine.addSchedule({ agent: 'a', text: 'tick', when: { type: 'interval', everyMs: 10 * MIN } });
    time.advance(10 * MIN);
    await engine.idle();
    expect(engine.snapshot().schedules[0]).toMatchObject({ enabled: true, failures: 1, lastStatus: 'failed' });
    expect(engine.snapshot().schedules[0]!.lastError).toMatch(/did not reach the agent: the CLI is not installed/);
    // It works again: the next run that reaches the CLI forgets the failures.
    failing = false;
    time.advance(10 * MIN);
    await engine.idle();
    expect(engine.snapshot().schedules[0]!.failures).toBeUndefined();
    failing = true;
    for (let i = 0; i < 3; i++) {
      time.advance(10 * MIN);
      await engine.idle();
    }
    expect(engine.snapshot().schedules[0]).toMatchObject({ enabled: false, offBy: 'failures', failures: 3, runs: 5 });
    time.advance(60 * MIN);
    await engine.idle();
    expect(opens).toBe(5);
  });

  test('4. a once whose message never reaches the CLI tries again a minute later', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    let opens = 0;
    const adapter: AgentAdapter = {
      kind: 'fake',
      open() {
        if (++opens === 1) throw new Error('not yet');
        return { alive: true, runTurn: async () => ({ text: 'ok', isError: false }), interrupt() {}, close() {} };
      },
    };
    engine.addAgent({ name: 'a', adapter });
    await engine.start();
    engine.addSchedule({ agent: 'a', text: 'once', when: { type: 'once', at: T0 + MIN } });
    time.advance(MIN);
    await engine.idle();
    expect(engine.snapshot().schedules[0]).toMatchObject({ enabled: true, failures: 1, nextRunAt: T0 + 2 * MIN });
    time.advance(MIN);
    await engine.idle();
    expect(engine.snapshot().schedules[0]).toMatchObject({ enabled: false, offBy: 'done', runs: 2 });
    expect(engine.snapshot().schedules[0]!.failures).toBeUndefined();
  });

  test('5. fresh starts anew also when the open session never named its conversation', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    const opens: SessionInput[] = [];
    const adapter: AgentAdapter = {
      kind: 'fake',
      open(input) {
        opens.push(input);
        return { alive: true, runTurn: async () => ({ text: 'ok', isError: false }), interrupt() {}, close() {} };
      },
    };
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'first');
    expect(engine.agentRecord('a')!.sessionId).toBeUndefined();
    await engine.start();
    engine.addSchedule({ agent: 'a', text: 'report', when: { type: 'once', at: T0 + MIN }, fresh: true });
    time.advance(MIN);
    await engine.idle();
    expect(opens).toHaveLength(2);
  });

  test('6. a daily missed by a long stop runs if today’s time passed less than an hour ago', async () => {
    const time = fakeClock(T0); // Monday 08:00.
    const engine = await engineWith(time);
    const { adapter, prompts } = agentAdapter();
    engine.addAgent({ name: 'a', adapter });
    engine.addSchedule({ agent: 'a', text: 'nine', when: { type: 'daily', time: '09:00' } });
    // Nothing runs on Monday; the engine starts on Tuesday at 09:20.
    time.set(new Date(2030, 0, 8, 9, 20).getTime());
    await engine.start();
    time.advance(0);
    await engine.idle();
    expect(prompts).toHaveLength(1);
    expect(engine.snapshot().schedules[0]).toMatchObject({ lastStatus: 'started', nextRunAt: new Date(2030, 0, 9, 9, 0).getTime() });
  });

  test('7. removing or setting off a schedule takes its queued messages out, in the same write', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    const { adapter, prompts } = agentAdapter();
    engine.addAgent({ name: 'a', adapter });
    await engine.start();
    void engine.ask(USER, 'a', 'hang').catch(() => {});
    const removed = engine.addSchedule({ agent: 'a', text: 'removed', when: { type: 'once', at: T0 + MIN } });
    const off = engine.addSchedule({ agent: 'a', text: 'off', when: { type: 'interval', everyMs: MIN } });
    time.advance(MIN);
    expect(scheduled(engine.snapshot().messages.map((record) => ({ type: 'message', record, seq: 0, ts: 0 }) as EngineEvent))).toHaveLength(2);
    const { Store } = await import('../src/store.ts');
    const { vi } = await import('vitest');
    const put = vi.spyOn(Store.prototype, 'put');
    try {
      engine.removeSchedule(removed.id);
      engine.updateSchedule(off.id, { enabled: false });
      expect(put).toHaveBeenCalledTimes(2);
      for (const [changes] of put.mock.calls) expect(changes.map((change) => change.type).sort()).toEqual(['message', 'schedule']);
    } finally {
      put.mockRestore();
    }
    const messages = engine.snapshot().messages.filter((message) => message.kind === 'scheduled');
    expect(messages.map((message) => [message.text, message.status])).toEqual([
      ['removed', 'cancelled'],
      ['off', 'cancelled'],
    ]);
    expect(engine.snapshot().schedules.map((schedule) => schedule.offBy)).toEqual(['user', 'user']);
    engine.interrupt('a');
    await engine.idle();
    expect(prompts).toHaveLength(1);
  });

  test('7. a restart never sets on again a once the host set off, nor more than the limits', async () => {
    const dbPath = join(scratch(), 'state.db');
    const time = fakeClock(T0);
    const crashed = await engineWith(time, { dbPath });
    const { adapter, opens } = agentAdapter();
    crashed.addAgent({ name: 'a', adapter });
    await crashed.start();
    void crashed.ask(USER, 'a', 'hang').catch(() => {});
    await new Promise((res) => setTimeout(res, 20));
    const offByHost = crashed.addSchedule({ agent: 'a', text: 'off', when: { type: 'once', at: T0 + MIN } });
    const client = await bridgeAt(opens[0]!.mcp.url);
    // The agent's own: 16 that run (and are off then), and one more that runs too: 17 queued.
    for (let i = 0; i < MAX_AGENT_SCHEDULES; i++) {
      expect((await client.callTool({ name: 'schedule_message', arguments: { text: `n${i}`, inSeconds: 60 } })).isError).toBe(false);
    }
    time.advance(MIN);
    expect((await client.callTool({ name: 'schedule_message', arguments: { text: 'n16', inSeconds: 60 } })).isError).toBe(false);
    time.advance(MIN);
    // The once of the host ran too (queued); the host sets it off after its run.
    crashed.updateSchedule(offByHost.id, { enabled: false });
    expect(crashed.snapshot().messages.filter((message) => message.kind === 'scheduled' && message.status === 'queued')).toHaveLength(17);
    const later = new Engine({ dbPath, workDir: scratch(), clock: time.clock });
    closers.push(() => later.stop());
    const schedules = later.snapshot().schedules;
    expect(schedules[0]).toMatchObject({ enabled: false, offBy: 'user' });
    const own = schedules.filter((schedule) => schedule.createdBy === 'a');
    expect(own.filter((schedule) => schedule.enabled)).toHaveLength(MAX_AGENT_SCHEDULES);
    expect(own.at(-1)).toMatchObject({ enabled: false, offBy: 'done' });
    expect(own.at(-1)!.lastError).toMatch(/not run again: you already have 16/);
  });

  test('8. a record a method gives is a copy: changing it changes nothing stored', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    engine.addAgent({ name: 'a', adapter: agentAdapter().adapter });
    const given = engine.addSchedule({ agent: 'a', text: 'x', when: { type: 'interval', everyMs: MIN } });
    (given.when as { everyMs: number }).everyMs = 5;
    const ran = engine.runSchedule(given.id);
    (ran.when as { everyMs: number }).everyMs = 7;
    expect(engine.snapshot().schedules[0]!.when).toEqual({ type: 'interval', everyMs: MIN });
    expect(engine.updateSchedule(given.id, { text: 'y' }).when).toEqual({ type: 'interval', everyMs: MIN });
  });

  test('9. an agent may be called schedule, and its messages are told apart by their kind', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    const { adapter, prompts } = agentAdapter();
    engine.addAgent({ name: 'schedule', adapter });
    await engine.start();
    engine.addSchedule({ agent: 'schedule', text: 'due', when: { type: 'once', at: T0 + MIN } });
    time.advance(MIN);
    await engine.idle();
    expect(prompts[0]).toMatch(/^\[relay from=schedule kind=scheduled\]\n\[relay schedule\] /);
  });

  test('10. at is ISO 8601 with date, time and time zone, nothing looser', async () => {
    const time = fakeClock(Date.UTC(2030, 0, 1));
    const engine = await engineWith(time);
    const { adapter, opens } = agentAdapter();
    engine.addAgent({ name: 'a', adapter });
    await engine.start();
    await engine.ask(USER, 'a', 'hi');
    const client = await bridgeAt(opens[0]!.mcp.url);
    for (const at of ['Jan 31 2030 09:00:00 GMT', '2030-01-31T09:00:00', '2030-01-31', '2030-02-30T09:00:00Z', '2030-01-31T24:00:00Z', '2030-01-31 09:00:00Z']) {
      const result = await client.callTool({ name: 'schedule_message', arguments: { text: 'x', at } });
      expect([at, result.isError]).toEqual([at, true]);
    }
    const set = JSON.parse(said(await client.callTool({ name: 'schedule_message', arguments: { text: 'x', at: '2030-01-20T09:00:00-03:00' } })));
    expect(set.at).toBe('2030-01-20T12:00:00.000Z');
    expect(engine.addSchedule({ agent: 'a', text: 'x', when: { type: 'once', at: '2030-01-02T00:00:00Z' } }).when).toEqual({
      type: 'once',
      at: Date.UTC(2030, 0, 2),
    });
    expect(() => engine.addSchedule({ agent: 'a', text: 'x', when: { type: 'once', at: 'Jan 2 2030' } })).toThrow(/ISO 8601/);
  });

  test('11. summer time: a time the clock skips runs at the end of the gap; one it repeats, once', async () => {
    const script = fileURLToPath(new URL('./fixtures/dst.ts', import.meta.url));
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += String(chunk)));
    await new Promise((res) => child.on('exit', res));
    expect(JSON.parse(out)).toEqual({
      // America/New_York, 2030: the clock goes from 02:00 to 03:00 on March 10, and from 02:00 back to 01:00 on November 3.
      skipped: '2030-03-10T07:00:00.000Z',
      skippedLast: '2030-03-10T07:00:00.000Z',
      repeated: '2030-11-03T05:30:00.000Z',
      afterRepeated: '2030-11-04T06:30:00.000Z',
      repeatedLast: '2030-11-03T05:30:00.000Z',
    });
  });
});

describe('schedules: what the check of the review of task 20 found', () => {
  test('2. a CLI that refuses the conversation before the prompt counts a failure, and the once tries again', async () => {
    const { ClaudeAdapter } = await import('../src/adapters/claude.ts');
    const { CodexAdapter } = await import('../src/adapters/codex.ts');
    const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
    for (const adapter of [
      new CodexAdapter(process.execPath, [fixture('fake-codex.mjs')], false),
      new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs')]),
    ]) {
      const time = fakeClock(T0);
      const engine = await engineWith(time);
      engine.addAgent({ name: 'a', adapter, sessionId: 'missing' });
      await engine.start();
      engine.addSchedule({ agent: 'a', text: 'once', when: { type: 'once', at: T0 + MIN } });
      time.advance(MIN);
      await engine.idle();
      expect(engine.snapshot().turns[0]).toMatchObject({ status: 'failed' });
      expect([adapter.kind, engine.snapshot().schedules[0]]).toMatchObject([
        adapter.kind,
        { enabled: true, failures: 1, lastStatus: 'failed', nextRunAt: T0 + 2 * MIN },
      ]);
      await engine.stop();
    }
  }, 30_000);

  test('4. three failures take out of the queue the runs still waiting, in the same write', async () => {
    const time = fakeClock(T0);
    const engine = await engineWith(time);
    let opens = 0;
    const prompts: string[] = [];
    let stop: ((result: TurnResult) => void) | undefined;
    const adapter: AgentAdapter = {
      kind: 'fake',
      open() {
        // The first session hangs and dies once stopped; the next three cannot open; then they can.
        opens++;
        if (opens >= 2 && opens <= 4) throw new Error('the CLI is broken');
        const session = {
          alive: true,
          runTurn: (prompt: string) => {
            prompts.push(prompt.split('\n').at(-1)!);
            if (prompt.endsWith('\nhang')) return new Promise<TurnResult>((res) => (stop = res));
            return Promise.resolve({ text: 'ok', isError: false });
          },
          interrupt: () => {
            session.alive = false;
            stop?.({ text: 'interrupted', isError: true, interrupted: true });
          },
          close() {},
        };
        return session;
      },
    };
    engine.addAgent({ name: 'a', adapter });
    await engine.start();
    void engine.ask(USER, 'a', 'hang').catch(() => {});
    engine.addSchedule({ agent: 'a', text: 'tick', when: { type: 'interval', everyMs: MIN } });
    for (let i = 0; i < 4; i++) time.advance(MIN);
    expect(engine.snapshot().messages.filter((message) => message.kind === 'scheduled')).toHaveLength(4);
    engine.interrupt('a');
    await engine.idle();
    expect(prompts).toEqual(['hang']);
    expect(engine.snapshot().schedules[0]).toMatchObject({ enabled: false, offBy: 'failures', failures: 3 });
    expect(engine.snapshot().messages.filter((message) => message.kind === 'scheduled').map((message) => message.status)).toEqual([
      'started',
      'started',
      'started',
      'cancelled',
    ]);
  });

  test('5. a weekly time a change of clock pushes past midnight runs at the end of the gap, on its day', async () => {
    const script = fileURLToPath(new URL('./fixtures/dst.ts', import.meta.url));
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, 'nuuk'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += String(chunk)));
    await new Promise((res) => child.on('exit', res));
    // Saturday 23:30 does not exist on March 30, 2030 in Nuuk: the clock goes from 23:00 to Sunday 00:00.
    expect(JSON.parse(out)).toEqual({ saturday: '2030-03-31T01:00:00.000Z', saturdayLast: '2030-03-31T01:00:00.000Z' });
  });
});
