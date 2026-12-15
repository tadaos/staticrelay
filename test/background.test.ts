import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { Engine, type Clock } from '../src/engine.ts';
import { USER, type AgentAdapter, type BackgroundTask, type EngineEvent, type SessionInput } from '../src/types.ts';
import { items, turnsEnded } from './helpers.ts';

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-bg-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

/** A clock that moves only when the test says, with the timers it was given. */
function fakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; run: () => void }>();
  const clock: Clock = {
    now: () => now,
    setTimeout(run, ms) {
      const id = nextId++;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimeout: (handle) => void timers.delete(handle as number),
  };
  return {
    clock,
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

describe('background work, with the fake Claude CLI', () => {
  async function setup() {
    const engine = new Engine({ workDir: scratch() });
    closers.push(() => engine.stop());
    await engine.start();
    engine.addAgent({ name: 'a', adapter: new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs')]) });
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    return { engine, events, background: () => engine.agentRecord('a')!.status?.background };
  }

  test('the tasks reach the status, and the turn the CLI takes by itself is kept out of the next one', async () => {
    const { engine, events, background } = await setup();
    expect(engine.agentRecord('a')!.capabilities?.background).toBe(true);
    expect(await engine.ask(USER, 'a', 'bg-100')).toBe('started');
    await vi.waitFor(() => expect(background()).toEqual([{ id: 'b1', kind: 'command', description: 'node build.js' }]));
    // The command ends; the CLI says "bg done" in a turn of its own, which is no turn of the engine.
    await vi.waitFor(() => expect(background()).toBeUndefined());
    await new Promise((res) => setTimeout(res, 100));
    expect(turnsEnded(events)).toHaveLength(1);
    const answer = await engine.ask(USER, 'a', 'pid');
    expect(answer).toMatch(/^\d+$/);
    const [first, second] = turnsEnded(events);
    // Its cost is not the next turn's.
    expect(second!.costUsd).toBeCloseTo(0.01);
    expect(first!.costUsd).toBeCloseTo(0.01);
    const notices = items(events).filter((item) => item.turn === second!.id && item.event.type === 'notice');
    expect(notices.map((item) => item.event)).toEqual([
      expect.objectContaining({ level: 'warning', code: 'background_turn', text: expect.stringContaining('It said: bg done') }),
    ]);
  });

  test('a message that comes while the CLI works by itself waits for it to end', async () => {
    const { engine, events } = await setup();
    await engine.ask(USER, 'a', 'bg-50-slow');
    // The CLI's own turn runs from 50 ms to 350 ms.
    await new Promise((res) => setTimeout(res, 150));
    const answer = await engine.ask(USER, 'a', 'pid');
    expect(answer).toMatch(/^\d+$/);
    expect(turnsEnded(events).map((turn) => turn.text)).toEqual(['started', answer]);
  });

  test('a message held for the CLI is interrupted without reaching it', async () => {
    const { engine, events } = await setup();
    await engine.ask(USER, 'a', 'bg-50-slow');
    await new Promise((res) => setTimeout(res, 150));
    const asked = engine.ask(USER, 'a', 'pid').catch((error: Error) => error.message);
    await vi.waitFor(() => expect(engine.agentRecord('a')!.busy).toBe(true));
    engine.interrupt('a');
    expect(await asked).toMatch(/interrupted/);
    // The CLI's own turn ends as it would; the next message runs as usual.
    expect(await engine.ask(USER, 'a', 'pid')).toMatch(/^\d+$/);
    expect(turnsEnded(events).map((turn) => turn.status)).toEqual(['completed', 'interrupted', 'completed']);
  });

  test('what the CLI reports is cut to size', async () => {
    const { engine, background } = await setup();
    await engine.ask(USER, 'a', 'bg-many');
    await vi.waitFor(() => expect(background()).toHaveLength(32));
    expect(background()![0]).toEqual({ id: 't0', kind: 'command', description: 'd'.repeat(200) });
    expect(background()![1]!.kind).toBe('subagent');
  });

  test('Codex does not declare it', () => {
    expect(new CodexAdapter(process.execPath, [fixture('fake-codex.mjs')], false).capabilities.background).toBe(false);
  });
});

describe('background work: the idle process', () => {
  function reporting() {
    const inputs: SessionInput[] = [];
    const sessions: Array<{ closed: boolean }> = [];
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: { background: true },
      open(input) {
        inputs.push(input);
        const state = { closed: false };
        sessions.push(state);
        return {
          get alive() {
            return !state.closed;
          },
          async runTurn(prompt) {
            if (prompt.endsWith('\nstart')) input.onBackground?.([{ id: 'x', kind: 'command', description: 'npm test' }]);
            return { text: 'ok', isError: false };
          },
          interrupt() {},
          close() {
            state.closed = true;
          },
        };
      },
    };
    return { adapter, inputs, sessions };
  }

  test('is not closed while it has work in the background, up to the limit', async () => {
    const time = fakeClock();
    const engine = new Engine({ workDir: scratch(), clock: time.clock, idleCloseMs: 1_000, backgroundIdleMaxMs: 5_000 });
    closers.push(() => engine.stop());
    const { adapter, sessions } = reporting();
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'start');
    expect(engine.agentRecord('a')!.status?.background).toEqual([{ id: 'x', kind: 'command', description: 'npm test' }]);
    time.advance(4_900);
    expect(sessions[0]!.closed).toBe(false);
    time.advance(100);
    expect(sessions[0]!.closed).toBe(true);
    // Closing the process takes its work with it.
    expect(engine.agentRecord('a')!.status?.background).toBeUndefined();
  });

  test('is closed once its work is over, and at once without any', async () => {
    const time = fakeClock();
    const engine = new Engine({ workDir: scratch(), clock: time.clock, idleCloseMs: 1_000, backgroundIdleMaxMs: 60_000 });
    closers.push(() => engine.stop());
    const { adapter, inputs, sessions } = reporting();
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter });
    await engine.ask(USER, 'a', 'start');
    await engine.ask(USER, 'b', 'plain');
    time.advance(1_000);
    expect(sessions.map((session) => session.closed)).toEqual([false, true]);
    time.advance(500);
    inputs[0]!.onBackground!([]);
    expect(engine.agentRecord('a')!.status?.background).toBeUndefined();
    time.advance(500);
    expect(sessions[0]!.closed).toBe(true);
  });

  test('closing the session for another reason ends the list; nothing is checked after stop()', async () => {
    const time = fakeClock();
    const engine = new Engine({ workDir: scratch(), clock: time.clock, idleCloseMs: 1_000 });
    closers.push(() => engine.stop());
    const { adapter, inputs, sessions } = reporting();
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'start');
    expect(engine.updateAgent('a', { role: 'new' })).toBe(true);
    expect(sessions[0]!.closed).toBe(true);
    expect(engine.agentRecord('a')!.status?.background).toBeUndefined();
    // A closed session's word counts for nothing.
    inputs[0]!.onBackground!([{ id: 'late', kind: 'other' }]);
    expect(engine.agentRecord('a')!.status?.background).toBeUndefined();
    await engine.ask(USER, 'a', 'start');
    await engine.stop();
    time.advance(60_000);
    expect(sessions[1]!.closed).toBe(true);
  });

  test('what an adapter reports is checked and cut', async () => {
    const engine = new Engine({ workDir: scratch() });
    closers.push(() => engine.stop());
    const { adapter, inputs } = reporting();
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'plain');
    const junk = [
      null,
      { kind: 'command' },
      { id: 'y'.repeat(300), kind: 'weird', description: 7 },
      ...Array.from({ length: 50 }, (_, i): BackgroundTask => ({ id: `n${i}`, kind: 'subagent', description: 'z'.repeat(300) })),
    ];
    inputs[0]!.onBackground!(junk as BackgroundTask[]);
    const listed = engine.agentRecord('a')!.status!.background!;
    expect(listed).toHaveLength(32);
    expect(listed[0]).toEqual({ id: 'y'.repeat(100), kind: 'other' });
    expect(listed[1]!.description).toHaveLength(200);
    inputs[0]!.onBackground!('nonsense' as never);
    expect(engine.agentRecord('a')!.status!.background).toBeUndefined();
  });
});

describe('background work: what the review of task 20 found', () => {
  async function setup(args: string[] = [], options: { approvals?: boolean } = {}) {
    const engine = new Engine({ workDir: scratch(), approvals: options.approvals });
    closers.push(() => engine.stop());
    await engine.start();
    engine.addAgent({ name: 'a', adapter: new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs'), ...args]) });
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    return { engine, events };
  }

  test('13. what the CLI does by itself never lands in the turn that waits for it, nor asks the host', async () => {
    const log = join(scratch(), 'responses.log');
    const { engine, events } = await setup([`--response-log=${log}`], { approvals: true });
    await engine.ask(USER, 'a', 'bg-50-ask');
    await new Promise((res) => setTimeout(res, 150));
    // Held while the CLI works by itself: what that work says and asks is not this turn's.
    const answer = await engine.ask(USER, 'a', 'pid');
    expect(answer).toMatch(/^\d+$/);
    const second = turnsEnded(events)[1]!;
    const said = items(events).filter((item) => item.turn === second.id);
    expect(said.some((item) => item.event.type === 'text' && item.event.text === 'bg working')).toBe(false);
    expect(said.find((item) => item.event.type === 'notice')?.event).toMatchObject({ code: 'background_turn', text: expect.stringContaining('bg done') });
    expect(engine.snapshot().requests).toEqual([]);
    const { readFileSync } = await import('node:fs');
    expect(JSON.parse(readFileSync(log, 'utf8').trim()).response).toMatchObject({ behavior: 'deny' });
  });

  test('13. a /clear held behind the CLI’s own work answers as itself', async () => {
    const { engine } = await setup();
    await engine.ask(USER, 'a', 'bg-50-slow');
    await new Promise((res) => setTimeout(res, 150));
    expect(await engine.ask(USER, 'a', '/clear')).toBe('Ran /clear.');
  });

  test('14. a late result while the CLI works by itself does not let the held message go early', async () => {
    const { engine, events } = await setup();
    await engine.ask(USER, 'a', 'bg-50-late');
    await new Promise((res) => setTimeout(res, 150));
    const answer = await engine.ask(USER, 'a', 'pid');
    expect(answer).toMatch(/^\d+$/);
    const notices = items(events).filter((item) => item.event.type === 'notice' && item.event.code === 'background_turn');
    expect(notices).toHaveLength(1);
    expect(notices[0]!.event).toMatchObject({ text: expect.stringContaining('It said: bg done') });
  });

  function reporting() {
    const inputs: SessionInput[] = [];
    const sessions: Array<{ closed: boolean }> = [];
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: { background: true },
      open(input) {
        inputs.push(input);
        const state = { closed: false };
        sessions.push(state);
        return {
          get alive() {
            return !state.closed;
          },
          async runTurn(prompt) {
            if (prompt.endsWith('\nstart')) input.onBackground?.([{ id: 'x', kind: 'command' }]);
            return { text: 'ok', isError: false };
          },
          interrupt() {},
          close() {
            state.closed = true;
          },
        };
      },
    };
    return { adapter, inputs, sessions };
  }

  test('16. the list is cleared with the removal, with the stop, and at the next open', async () => {
    const dbPath = join(scratch(), 'state.db');
    const engine = new Engine({ workDir: scratch(), dbPath });
    const { adapter } = reporting();
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter });
    await engine.ask(USER, 'a', 'start');
    await engine.ask(USER, 'b', 'start');
    engine.removeAgent('a');
    expect(engine.agentRecord('a')!.status?.background).toBeUndefined();
    await engine.stop();
    const reopened = new Engine({ workDir: scratch(), dbPath });
    closers.push(() => reopened.stop());
    expect(reopened.snapshot().agents.map((agent) => agent.status?.background)).toEqual([undefined, undefined]);
  });

  test('16. a list a crash left in the state goes at the next open', async () => {
    const dbPath = join(scratch(), 'state.db');
    const crashed = new Engine({ workDir: scratch(), dbPath });
    closers.push(() => crashed.stop());
    crashed.addAgent({ name: 'a', adapter: reporting().adapter });
    await crashed.ask(USER, 'a', 'start');
    const reopened = new Engine({ workDir: scratch(), dbPath });
    closers.push(() => reopened.stop());
    expect(reopened.snapshot().agents[0]!.status?.background).toBeUndefined();
  });

  test('17. the limit counts from the end of the turn, also below the idle time', async () => {
    const time = fakeClock();
    const engine = new Engine({ workDir: scratch(), clock: time.clock, idleCloseMs: 200, backgroundIdleMaxMs: 50 });
    closers.push(() => engine.stop());
    const { adapter, inputs, sessions } = reporting();
    engine.addAgent({ name: 'a', adapter });
    engine.addAgent({ name: 'b', adapter });
    await engine.ask(USER, 'a', 'start');
    await engine.ask(USER, 'b', 'plain');
    // b reports its work only after the turn ended.
    time.advance(20);
    inputs[1]!.onBackground!([{ id: 'late', kind: 'command' }]);
    time.advance(30);
    expect(sessions.map((session) => session.closed)).toEqual([true, true]);
  });
});
