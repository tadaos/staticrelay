import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { Engine } from '../src/engine.ts';
import type { Command, ServerFrame } from '../src/protocol.ts';
import { startServer } from '../src/server.ts';
import {
  USER,
  type AdapterCapabilities,
  type AdapterEvent,
  type AgentAdapter,
  type BackgroundTask,
  type EngineEvent,
  type SessionInput,
  type TurnResult,
} from '../src/types.ts';
import { items, turnsEnded } from './helpers.ts';

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-sub-'));
  closers.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return dir;
}

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

describe("subagents of the agent's own CLI, with the fake Claude CLI", () => {
  async function setup() {
    const engine = new Engine({ workDir: scratch() });
    closers.push(() => engine.stop());
    engine.addAgent({ name: 'a', adapter: new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs')]) });
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    return { engine, events, background: () => engine.agentRecord('a')!.status?.background };
  }

  test('what a subagent says and does carries the call that started it, and is not the answer', async () => {
    const { engine, events } = await setup();
    expect(engine.agentRecord('a')!.capabilities).toMatchObject({ subagentItems: true, backgroundStop: true });
    expect(await engine.ask(USER, 'a', 'sub-sync')).toBe('sub said PONG');
    const said = items(events)
      .map((item) => item.event)
      .filter((event) => event.type === 'text' || event.type === 'tool_use' || event.type === 'tool_result');
    expect(said).toEqual([
      expect.objectContaining({ type: 'tool_use', id: 'tool-sub', name: 'Agent', detail: { kind: 'subagent', prompt: 'say PONG', description: 'sync ping' } }),
      expect.objectContaining({ type: 'tool_use', id: 'tool-sub-bash', name: 'Bash', parent: 'tool-sub' }),
      { type: 'tool_result', id: 'tool-sub-bash', isError: false, text: 'hi', parent: 'tool-sub' },
      expect.objectContaining({ type: 'text', text: 'PONG', parent: 'tool-sub' }),
      { type: 'tool_result', id: 'tool-sub', isError: false, text: 'PONG' },
      expect.objectContaining({ type: 'text', text: 'sub said PONG' }),
    ]);
    // The call and the answer are the agent's own.
    expect('parent' in said[0]!).toBe(false);
    expect('parent' in said[5]!).toBe(false);
    // A subagent the turn waits for is no work in the background.
    expect(engine.agentRecord('a')!.status?.background).toBeUndefined();
  });

  test('work in the background names its call and what it does; one piece is stopped and the rest goes on', async () => {
    const { engine, events, background } = await setup();
    expect(await engine.ask(USER, 'a', 'sub-bg')).toBe('STARTED');
    await vi.waitFor(() =>
      expect(background()).toEqual([
        { id: 'a1', kind: 'subagent', description: 'slow sleeper', call: 'tool-bg1', progress: 'Running Sleep for 45 seconds' },
        { id: 'a2', kind: 'subagent', description: 'quick one', call: 'tool-bg2' },
      ]),
    );
    // Not listed: nothing is asked of the CLI.
    expect(await engine.stopBackground('a', 'nope')).toBe(false);
    expect(await engine.stopBackground('a', 'a1')).toBe(true);
    await vi.waitFor(() => expect(background()).toEqual([{ id: 'a2', kind: 'subagent', description: 'quick one', call: 'tool-bg2' }]));
    // Gone from the list: a second request finds nothing.
    expect(await engine.stopBackground('a', 'a1')).toBe(false);
    expect(turnsEnded(events)).toHaveLength(1);
    // What the subagent said between turns ("LATE") is neither an item nor the answer of the CLI's own turn.
    expect(await engine.ask(USER, 'a', 'pid')).toMatch(/^\d+$/);
    const second = turnsEnded(events)[1]!;
    const notices = items(events).filter((item) => item.turn === second.id && item.event.type === 'notice');
    expect(notices.map((item) => item.event)).toEqual([expect.objectContaining({ code: 'background_turn', text: expect.stringContaining('It said: stopped seen') })]);
    expect(JSON.stringify(items(events))).not.toContain('LATE');
  });

  test('a closed session stops nothing, and Codex cannot stop one', async () => {
    const { engine, background } = await setup();
    await engine.ask(USER, 'a', 'sub-bg');
    await vi.waitFor(() => expect(background()).toHaveLength(2));
    engine.updateAgent('a', { model: 'other' });
    expect(await engine.stopBackground('a', 'a1')).toBe(false);
    await expect(engine.stopBackground('ghost', 'a1')).rejects.toThrow(/unknown agent/);
    const codex = new CodexAdapter(process.execPath, [fixture('fake-codex.mjs')], false);
    expect(codex.capabilities).toMatchObject({ subagentItems: false, backgroundStop: false });
    engine.addAgent({ name: 'c', adapter: codex });
    await expect(engine.stopBackground('c', 'a1')).rejects.toThrow(/cannot stop/);
  });
});

/** An adapter a test drives: "wait" holds the turn; `report` tells of work in the background; stops are recorded. */
function stage(capabilities: AdapterCapabilities, answerStop: (id: string) => Promise<boolean> | boolean = () => true) {
  const opens: SessionInput[] = [];
  const stops: string[] = [];
  const prompts: string[] = [];
  let turn: { emit: (event: AdapterEvent) => void; end: (result: TurnResult) => void } | undefined;
  const adapter: AgentAdapter = {
    kind: 'fake',
    capabilities,
    open(input) {
      opens.push(input);
      let alive = true;
      const sessionId = input.sessionId ?? `s-${input.agent}`;
      return {
        get alive() {
          return alive;
        },
        runTurn(prompt, emit) {
          prompts.push(prompt);
          emit({ type: 'session', sessionId });
          if (prompt.split('\n').at(-1) !== 'wait') return Promise.resolve({ sessionId, text: 'done', isError: false });
          return new Promise<TurnResult>((end) => {
            turn = { emit, end };
          });
        },
        stopBackground: async (id: string) => {
          stops.push(id);
          return answerStop(id);
        },
        interrupt() {
          turn?.end({ sessionId, text: 'interrupted', isError: true, interrupted: true });
        },
        close() {
          alive = false;
          turn?.end({ sessionId, text: 'closed', isError: true });
        },
      };
    },
  };
  return {
    adapter,
    stops,
    prompts,
    report: (tasks: BackgroundTask[]) => opens.at(-1)!.onBackground?.(tasks),
    emit: (event: AdapterEvent) => turn!.emit(event),
    finish: () => turn!.end({ sessionId: 's-a', text: 'finished', isError: false }),
  };
}

describe('subagents, in the engine', () => {
  function engineFor(options: ConstructorParameters<typeof Engine>[0] = {}) {
    const engine = new Engine({ interruptGraceMs: 200, ...options });
    closers.push(() => engine.stop());
    return engine;
  }
  const listed = (engine: Engine) => engine.agentRecord('a')!.status?.background;

  test('the list keeps the call and the progress, cut to size, and only strings', async () => {
    const { adapter, report } = stage({ background: true });
    const engine = engineFor();
    engine.addAgent({ name: 'a', adapter });
    await engine.ask(USER, 'a', 'hi');
    report([
      { id: 'a1', kind: 'subagent', call: 'c'.repeat(500), progress: 'p'.repeat(500) },
      { id: 'a2', kind: 'subagent', call: 7, progress: { x: 1 } } as never,
    ]);
    await vi.waitFor(() => expect(listed(engine)).toHaveLength(2));
    expect(listed(engine)).toEqual([
      { id: 'a1', kind: 'subagent', call: 'c'.repeat(200), progress: 'p'.repeat(200) },
      { id: 'a2', kind: 'subagent' },
    ]);
  });

  test('stopping asks the session only for work that is listed, with the capability; a session that throws is a refusal', async () => {
    const without = stage({ background: true });
    const engine = engineFor();
    engine.addAgent({ name: 'a', adapter: without.adapter });
    await engine.ask(USER, 'a', 'hi');
    without.report([{ id: 'a1', kind: 'subagent' }]);
    await vi.waitFor(() => expect(listed(engine)).toHaveLength(1));
    // The session has the method, the adapter does not declare it: the engine goes by what is declared.
    await expect(engine.stopBackground('a', 'a1')).rejects.toThrow(/cannot stop/);
    expect(without.stops).toEqual([]);

    const throwing = stage({ background: true, backgroundStop: true }, () => {
      throw new Error('boom');
    });
    const other = engineFor();
    other.addAgent({ name: 'a', adapter: throwing.adapter });
    await other.ask(USER, 'a', 'hi');
    throwing.report([{ id: 'a1', kind: 'subagent' }]);
    await vi.waitFor(() => expect(listed(other)).toHaveLength(1));
    expect(await other.stopBackground('a', 'other-id')).toBe(false);
    expect(throwing.stops).toEqual([]);
    expect(await other.stopBackground('a', 'a1')).toBe(false);
    expect(throwing.stops).toEqual(['a1']);
    await other.stop();
    await expect(other.stopBackground('a', 'a1')).rejects.toThrow();
  });

  test('stopping one leaves the turn that runs alone', async () => {
    const { adapter, report, stops, finish } = stage({ background: true, backgroundStop: true });
    const engine = engineFor();
    engine.addAgent({ name: 'a', adapter });
    const asked = engine.ask(USER, 'a', 'wait');
    await vi.waitFor(() => expect(engine.agentRecord('a')!.busy).toBe(true));
    report([{ id: 'a1', kind: 'subagent' }]);
    await vi.waitFor(() => expect(listed(engine)).toHaveLength(1));
    expect(await engine.stopBackground('a', 'a1')).toBe(true);
    expect(stops).toEqual(['a1']);
    expect(engine.agentRecord('a')!.busy).toBe(true);
    finish();
    expect(await asked).toBe('finished');
  });

  test("a copy made of a conversation leaves out what the subagents said and did, and keeps the agent's own", async () => {
    const { adapter, emit, finish, prompts } = stage({ subagentItems: true });
    const engine = engineFor();
    engine.addAgent({ name: 'a', adapter });
    const asked = engine.ask(USER, 'a', 'wait');
    await vi.waitFor(() => expect(engine.agentRecord('a')!.busy).toBe(true));
    emit({ type: 'tool_use', id: 't1', name: 'Agent', input: {}, detail: { kind: 'subagent', prompt: 'look around', description: 'scout' } });
    emit({ type: 'tool_use', id: 't2', name: 'Bash', input: {}, detail: { kind: 'command', command: 'rm secret-of-subagent' }, parent: 't1' });
    emit({ type: 'text', text: 'the subagent thinks aloud', parent: 't1' });
    emit({ type: 'text', text: 'the agent itself speaks' });
    // In the middle of the turn: the copy is by transcript, with what the turn did so far.
    engine.forkAgent('a', { name: 'copy', peers: [] });
    await engine.ask(USER, 'copy', 'hi');
    const prompt = prompts.at(-1)!;
    expect(prompt).toContain('scout');
    expect(prompt).toContain('the agent itself speaks');
    expect(prompt).not.toContain('secret-of-subagent');
    expect(prompt).not.toContain('thinks aloud');
    finish();
    await asked;
  });
});

describe('subagents, in the server', () => {
  const TOKEN = 'token-of-the-test';
  async function serving(adapter: AgentAdapter) {
    const adapters = { fake: () => adapter };
    const engine = new Engine({ interruptGraceMs: 200, adapters });
    closers.push(() => engine.stop());
    const server = await startServer(engine, { token: TOKEN, adapters });
    closers.push(() => server.close());
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}`);
    await new Promise((res, rej) => {
      socket.onopen = res;
      socket.onerror = rej;
    });
    closers.push(() => socket.close());
    const waiting = new Map<number, (frame: { result?: unknown; error?: { code: string; message: string } }) => void>();
    socket.onmessage = (message) => {
      const frame = JSON.parse(String(message.data)) as ServerFrame;
      if (!('stream' in frame)) waiting.get(frame.id as number)?.(frame as never);
    };
    let next = 1;
    const call = (method: string, params: unknown) =>
      new Promise<{ result?: unknown; error?: { code: string; message: string } }>((res) => {
        const id = next++;
        waiting.set(id, res);
        socket.send(JSON.stringify({ id, method, params }));
      });
    await call('auth', { token: TOKEN });
    const command = async (body: Command) => {
      const { result, error } = await call('command', { commandId: `c-${next}`, command: body });
      return error ? { error } : { result };
    };
    return { engine, command };
  }

  test('background.stop stops what is listed and refuses the rest', async () => {
    const { adapter, report, stops } = stage({ background: true, backgroundStop: true });
    const { engine, command } = await serving(adapter);
    await command({ type: 'agent.add', agent: { name: 'a', adapter: 'fake' } });
    await engine.ask(USER, 'a', 'hi');
    report([{ id: 'a1', kind: 'subagent', call: 't1' }]);
    await vi.waitFor(() => expect(engine.agentRecord('a')!.status?.background).toHaveLength(1));
    expect(await command({ type: 'background.stop', agent: 'a', id: 'a1' })).toEqual({ result: { type: 'background.stop' } });
    expect(stops).toEqual(['a1']);
    expect(await command({ type: 'background.stop', agent: 'a', id: 'zz' })).toMatchObject({ error: { code: 'already_settled' } });
    expect(await command({ type: 'background.stop', agent: 'ghost', id: 'a1' })).toMatchObject({ error: {} });
    expect(await command({ type: 'background.stop', agent: 'a', id: 5 } as never)).toMatchObject({ error: { code: 'bad_request' } });
    expect(stops).toEqual(['a1']);
  });
});
