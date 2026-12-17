import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { AcpAdapter, MCP_STDIO_SHIM, MCP_URL_ENV, checkProfile, type AcpProfile, type AcpVerified } from '../src/adapters/acp.ts';
import { Engine } from '../src/engine.ts';
import { ENGINE_TOOLS } from '../src/mcp.ts';
import { adapterRegistry } from '../src/profiles.ts';
import {
  AgentFailure,
  USER,
  type AgentRecord,
  type ApprovalDecision,
  type EngineEvent,
  type ItemEvent,
  type TextDelta,
} from '../src/types.ts';
import { approvalAsked, approvalsAsked, items, turnsEnded } from './helpers.ts';

const fake = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url));
const tempDir = () => mkdtempSync(join(tmpdir(), 'strelay-acp-'));
const tick = (ms = 5) => new Promise((res) => setTimeout(res, ms));

const engines: Engine[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
});

function open(options: ConstructorParameters<typeof Engine>[0] = {}): Engine {
  const engine = new Engine(options);
  engines.push(engine);
  return engine;
}

function acp(flags: string[] = [], verified?: AcpVerified, kind = 'fake-acp', extra: Partial<AcpProfile> = {}): AcpAdapter {
  return new AcpAdapter(kind, { command: process.execPath, args: [fake, ...flags], timeoutMs: 15_000, verified, ...extra });
}

/** An engine with one agent "a" on the fake CLI, and every event it emits. */
function withAgent(
  flags: string[] = [],
  spec: { verified?: AcpVerified; options?: Record<string, unknown>; sessionId?: string; model?: string } & Partial<
    Pick<AgentRecord, 'mode' | 'interaction'>
  > = {},
  engineOptions: ConstructorParameters<typeof Engine>[0] = {},
) {
  const engine = open(engineOptions);
  const { verified, ...rest } = spec;
  engine.addAgent({ name: 'a', adapter: acp(flags, verified), ...rest });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  const deltas: TextDelta[] = [];
  engine.onDelta((delta) => deltas.push(delta));
  return { engine, events, deltas };
}

/** The lines the fake CLI read, parsed. */
function readLog(file: string): Array<Record<string, any>> {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const sent = (log: Array<Record<string, any>>, method: string) => log.filter((line) => line.method === method);

const itemsOf = (events: EngineEvent[]): ItemEvent[] => items(events).map((item) => item.event);

const failureOf = async (promise: Promise<unknown>): Promise<AgentFailure> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AgentFailure) return error;
    throw error;
  }
  throw new Error('the turn did not fail');
};

const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

async function waitFor(check: () => boolean, ms = 10_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check() && Date.now() < until) await tick(10);
  expect(check()).toBe(true);
}

describe('process and session', () => {
  test('the handshake speaks v1 with no client capabilities, and a new session gets the cwd and the relay MCP', async () => {
    const log = join(tempDir(), 'stdin.log');
    const cwd = tempDir();
    const engine = open();
    await engine.start();
    engine.addAgent({ name: 'a', adapter: acp([`--stdin-log=${log}`]), cwd });
    expect(await engine.ask(USER, 'a', 'ok')).toBe('ok');
    expect(engine.sessions()).toEqual({ a: 'sess-1' });

    const lines = readLog(log);
    expect(sent(lines, 'initialize')[0]!.params).toEqual({
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'staticrelay', title: 'staticRelay', version: expect.any(String) },
    });
    const opened = sent(lines, 'session/new')[0]!.params;
    expect(isAbsolute(opened.cwd)).toBe(true);
    // No HTTP announced: the relay goes through the stdio bridge, its URL in the environment only.
    const [relay] = opened.mcpServers;
    expect(relay).toMatchObject({ name: 'relay', command: process.execPath, args: [expect.any(String), MCP_STDIO_SHIM] });
    expect(relay.env).toEqual([{ name: MCP_URL_ENV, value: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/mcp\//) }]);
    expect(JSON.stringify(relay.args)).not.toContain(relay.env[0].value);
    // Each request has its own id, and the protocol's version 2.0.
    const ids = lines.filter((line) => line.id !== undefined && line.method).map((line) => line.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(lines.every((line) => line.jsonrpc === '2.0')).toBe(true);
    expect(engine.snapshot().agents[0]!.capabilities).toEqual({ interrupt: true, approvals: true, reasoning: true, streaming: true });
  });

  test('a CLI of another protocol version is refused', async () => {
    const { engine } = withAgent(['--version=2']);
    const failure = await failureOf(engine.ask(USER, 'a', 'ok'));
    expect(failure.message).toMatch(/speaks ACP version 2; staticRelay speaks version 1/);
    expect(failure.kind).toBe('transport');
  });

  test('a CLI that never answers initialize fails the turn within the profile deadline', async () => {
    const engine = open();
    engine.addAgent({ name: 'a', adapter: acp(['--mute-initialize'], undefined, 'fake-acp', { timeoutMs: 300 }) });
    const failure = await failureOf(engine.ask(USER, 'a', 'ok'));
    expect(failure.message).toMatch(/did not answer initialize within/);
    expect(failure.kind).toBe('transport');
  });

  test('a CLI that wants a login fails with permission and says how to log in', async () => {
    const { engine } = withAgent(['--auth']);
    const failure = await failureOf(engine.ask(USER, 'a', 'ok'));
    expect(failure.kind).toBe('permission');
    expect(failure.message).toMatch(/asks for a login/);
  });

  test('a process that dies mid-turn fails it as transport; the next turn resumes the session in a new one', async () => {
    const log = join(tempDir(), 'stdin.log');
    const { engine } = withAgent([`--stdin-log=${log}`]);
    const pid = Number(await engine.ask(USER, 'a', 'pid'));
    const failure = await failureOf(engine.ask(USER, 'a', 'die'));
    expect(failure.kind).toBe('transport');
    expect(failure.message).toMatch(/exited with code 5/);
    const next = Number(await engine.ask(USER, 'a', 'pid'));
    expect(next).not.toBe(pid);
    expect(sent(readLog(log), 'session/resume').map((line) => line.params.sessionId)).toEqual(['sess-1']);
  });

  test('the relay instructions go before the first prompt of each process, and only then', async () => {
    const { engine } = withAgent();
    const first = JSON.parse(await engine.ask(USER, 'a', 'prompt'));
    expect(first).toHaveLength(2);
    expect(first[0].text).toMatch(/^<relay-instructions>\n[\s\S]+\n<\/relay-instructions>$/);
    expect(first[1]).toEqual({ type: 'text', text: '[relay from=user kind=ask]\nprompt' });
    expect(JSON.parse(await engine.ask(USER, 'a', 'prompt'))).toEqual([{ type: 'text', text: '[relay from=user kind=ask]\nprompt' }]);
    await failureOf(engine.ask(USER, 'a', 'die'));
    expect(JSON.parse(await engine.ask(USER, 'a', 'prompt'))).toHaveLength(2);
  });

  test('a request the client does not serve is refused with -32601', async () => {
    const { engine } = withAgent();
    expect(await engine.ask(USER, 'a', 'fs')).toBe('fs: -32601');
  });

  test('stop() and removal leave no process behind', async () => {
    const { engine } = withAgent();
    engine.addAgent({ name: 'b', adapter: acp() });
    const a = Number(await engine.ask(USER, 'a', 'pid'));
    const b = Number(await engine.ask(USER, 'b', 'pid'));
    engine.removeAgent('b');
    await waitFor(() => gone(b));
    expect(gone(a)).toBe(false);
    await engine.stop();
    await waitFor(() => gone(a));
  });
});

describe('what a turn says', () => {
  test('reasoning, text, tools and a plan become items; deltas carry the same ids', async () => {
    const { engine, events, deltas } = withAgent();
    expect(await engine.ask(USER, 'a', 'rich')).toBe('Hello there. Done.');
    expect(itemsOf(events)).toEqual([
      { type: 'reasoning', text: 'think more', id: 'r1' },
      { type: 'text', text: 'Hello there.', id: 'm1' },
      { type: 'tool_use', id: 't1', name: 'ls', input: { command: 'ls', cwd: '/w' }, detail: { kind: 'command', command: 'ls', cwd: '/w' } },
      // One result per call: the update that came after it changes nothing.
      { type: 'tool_result', id: 't1', isError: false, text: 'a.txt' },
      // The update that came before the start is kept, merged with it.
      {
        type: 'tool_use',
        id: 't2',
        name: 'write b.txt',
        input: { path: 'b.txt' },
        detail: { kind: 'file_change', changes: [{ path: 'b.txt', operation: 'add' }] },
      },
      { type: 'tool_result', id: 't2', isError: true, text: 'disk full' },
      // The same plan twice is one item.
      { type: 'plan', text: '- [x] one\n- [ ] two (in progress)', id: 'plan-1' },
      { type: 'text', text: ' Done.', id: 'block-1' },
    ]);
    // The engine may join pieces that come together: what counts is each block's text, in order.
    const pieces = new Map<string, string>();
    for (const delta of deltas) pieces.set(`${delta.kind} ${delta.id}`, (pieces.get(`${delta.kind} ${delta.id}`) ?? '') + delta.text);
    expect([...pieces]).toEqual([
      ['reasoning r1', 'think more'],
      ['text m1', 'Hello there.'],
      ['text block-1', ' Done.'],
    ]);
  });

  test('without ids, a block ends where the kind changes', async () => {
    const { engine, events } = withAgent();
    expect(await engine.ask(USER, 'a', 'noid')).toBe('ac');
    expect(itemsOf(events)).toEqual([
      { type: 'text', text: 'a', id: 'block-1' },
      { type: 'reasoning', text: 'b', id: 'block-2' },
      { type: 'text', text: 'c', id: 'block-3' },
    ]);
  });

  test('a message id that comes back after a tool is a block of its own', async () => {
    const { engine, events } = withAgent();
    expect(await engine.ask(USER, 'a', 'again')).toBe('ab');
    expect(itemsOf(events).map((event) => [event.type, 'id' in event ? event.id : undefined])).toEqual([
      ['text', 'm'],
      ['tool_use', 'x'],
      ['tool_result', 'x'],
      ['text', 'm#2'],
    ]);
  });

  test('a tool that never says it ended gets no result', async () => {
    const { engine, events } = withAgent();
    expect(await engine.ask(USER, 'a', 'pending-tool')).toBe('ok');
    expect(itemsOf(events).filter((event) => event.type.startsWith('tool'))).toEqual([
      { type: 'tool_use', id: 'p', name: 'think', input: {} },
    ]);
  });

  test('the echo of the prompt, updates of other sessions, stray answers and malformed lines are dropped', async () => {
    const { engine, events } = withAgent();
    expect(await engine.ask(USER, 'a', 'echo')).toBe('echoed');
    expect(await engine.ask(USER, 'a', 'stray')).toBe('ok');
    // What is not JSON-RPC is said once, as a warning of the turn.
    expect(itemsOf(events).map((event) => (event.type === 'text' ? event.text : event.type))).toEqual(['echoed', 'notice', 'ok']);
    expect(itemsOf(events).find((event) => event.type === 'notice')).toMatchObject({ level: 'warning', text: expect.stringMatching(/not valid JSON-RPC/) });
  });

  test('output after the answer of a prompt belongs to no turn', async () => {
    const { engine, events } = withAgent();
    expect(await engine.ask(USER, 'a', 'late')).toBe('ok');
    expect(await engine.ask(USER, 'a', 'ok')).toBe('ok');
    expect(itemsOf(events).map((event) => (event.type === 'text' ? event.text : event.type))).toEqual(['ok', 'ok']);
  });

  test('the context in use reaches the status, the cost does not', async () => {
    const { engine } = withAgent();
    expect(await engine.ask(USER, 'a', 'usage')).toBe('ok');
    expect(engine.snapshot().agents[0]!.status?.context).toEqual({ usedTokens: 1234, maxTokens: 200000 });
    expect(engine.snapshot().turns[0]!.costUsd).toBeUndefined();
  });

  test('each stop reason ends the turn as it means', async () => {
    const { engine, events } = withAgent();
    expect(await engine.ask(USER, 'a', 'stop-max_tokens')).toBe('partial');
    expect(itemsOf(events).find((event) => event.type === 'notice')).toMatchObject({ level: 'warning', text: expect.stringMatching(/token limit/) });
    expect((await failureOf(engine.ask(USER, 'a', 'stop-max_turn_requests-empty'))).kind).toBe('provider');
    expect((await failureOf(engine.ask(USER, 'a', 'stop-refusal'))).kind).toBe('permission');
    expect((await failureOf(engine.ask(USER, 'a', 'stop-weird'))).message).toMatch(/unknown reason \(weird\)/);
    // Cancelled by the CLI itself, not on request: not an interruption.
    expect((await failureOf(engine.ask(USER, 'a', 'stop-cancelled'))).kind).toBe('unknown');
    expect((await failureOf(engine.ask(USER, 'a', 'error'))).message).toMatch(/session\/prompt failed: Internal error: boom/);
    // The process is still the same and works.
    expect(await engine.ask(USER, 'a', 'ok')).toBe('ok');
  });
});

describe('continuing a conversation', () => {
  test('a stored session is continued with session/resume when the CLI offers it, else session/load', async () => {
    for (const [flags, method] of [
      [[], 'session/resume'],
      [['--no-resume'], 'session/load'],
    ] as const) {
      const log = join(tempDir(), 'stdin.log');
      const { engine } = withAgent([`--stdin-log=${log}`, ...flags], { sessionId: 'old-1' });
      expect(await engine.ask(USER, 'a', 'ok')).toBe('ok');
      const lines = readLog(log);
      expect(sent(lines, method).map((line) => line.params.sessionId)).toEqual(['old-1']);
      expect(sent(lines, 'session/new')).toEqual([]);
      expect(sent(lines, method)[0]!.params.mcpServers).toHaveLength(1);
      expect(sent(lines, 'session/prompt')[0]!.params.sessionId).toBe('old-1');
      expect(engine.sessions()).toEqual({ a: 'old-1' });
    }
  });

  test('the replay of session/load makes no items and no requests', async () => {
    const log = join(tempDir(), 'stdin.log');
    const { engine, events } = withAgent([`--stdin-log=${log}`, '--no-resume', '--replay'], { sessionId: 'old-1' }, { approvals: true });
    expect(await engine.ask(USER, 'a', 'ok')).toBe('ok');
    expect(itemsOf(events).map((event) => (event.type === 'text' ? event.text : event.type))).toEqual(['ok']);
    expect(approvalsAsked(events)).toEqual([]);
    // The replayed permission request is refused, not left waiting.
    expect(readLog(log).find((line) => line.id === 4242)?.result).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  test('a lost or unresumable conversation fails without starting another; a passing error keeps it', async () => {
    const lost = withAgent([], { sessionId: 'missing' });
    const failure = await failureOf(lost.engine.ask(USER, 'a', 'ok'));
    expect(failure.sessionReusable).toBe(false);
    expect(failure.message).toMatch(/no longer has conversation missing/);
    expect(lost.engine.sessions()).toEqual({ a: 'missing' });

    const log = join(tempDir(), 'stdin.log');
    const none = withAgent([`--stdin-log=${log}`, '--no-resume', '--no-load'], { sessionId: 'old-1' });
    const refused = await failureOf(none.engine.ask(USER, 'a', 'ok'));
    expect(refused.sessionReusable).toBe(false);
    expect(refused.message).toMatch(/cannot continue a conversation/);
    expect(sent(readLog(log), 'session/new')).toEqual([]);

    const flaky = withAgent([], { sessionId: 'flaky' });
    expect((await failureOf(flaky.engine.ask(USER, 'a', 'ok'))).sessionReusable).toBe(true);
  });

  test('a session/load that never answers fails within the profile deadline', async () => {
    const engine = open();
    engine.addAgent({ name: 'a', adapter: acp(['--mute-load'], undefined, 'fake-acp', { timeoutMs: 3_000 }), sessionId: 'old-1' });
    const failure = await failureOf(engine.ask(USER, 'a', 'ok'));
    expect(failure.message).toMatch(/did not answer session\/resume within/);
    expect(failure.kind).toBe('transport');
  });
});

describe('permissions', () => {
  async function permission(action: string, decision: ApprovalDecision | undefined, flags: string[] = []) {
    const engine = open({ approvals: decision !== undefined });
    engine.addAgent({ name: 'a', adapter: acp(flags) });
    const events: EngineEvent[] = [];
    engine.on((event) => {
      events.push(event);
      const asked = approvalAsked(event);
      if (asked && decision) engine.resolveApproval(asked.id, decision);
    });
    const answer = await engine.ask(USER, 'a', action).catch((error: Error) => `failed: ${error.message}`);
    return { answer, asked: approvalsAsked(events), engine };
  }

  test('accepting picks the allow_once option, also for the session; declining picks reject_once', async () => {
    const accepted = await permission('perm', { type: 'accept' });
    expect(accepted.answer).toBe('perm: yes');
    expect(accepted.asked).toMatchObject([
      { tool: 'write a.txt', input: { title: 'write a.txt', kind: 'edit', input: { path: 'a.txt' }, locations: ['a.txt'] } },
    ]);
    expect((await permission('perm', { type: 'acceptForSession' })).answer).toBe('perm: yes');
    expect((await permission('perm', { type: 'decline', message: 'no' })).answer).toBe('perm: no');
  });

  test('a request is asked once per call: an accepted one for the session is asked again next time', async () => {
    const engine = open({ approvals: true });
    engine.addAgent({ name: 'a', adapter: acp() });
    let asked = 0;
    engine.on((event) => {
      const request = approvalAsked(event);
      if (!request) return;
      asked++;
      engine.resolveApproval(request.id, { type: 'acceptForSession' });
    });
    expect(await engine.ask(USER, 'a', 'perm')).toBe('perm: yes');
    expect(await engine.ask(USER, 'a', 'perm')).toBe('perm: yes');
    expect(asked).toBe(2);
  });

  test('without a matching option, or with two, the answer is cancelled', async () => {
    expect((await permission('perm-noallow', { type: 'accept' })).answer).toBe('perm: cancelled');
    expect((await permission('perm-ambiguous', { type: 'accept' })).answer).toBe('perm: cancelled');
  });

  test('without a host, a request is refused at once', async () => {
    const { answer, asked } = await permission('perm', undefined);
    expect(answer).toBe('perm: no');
    expect(asked).toEqual([]);
  });

  test('a request of another session is refused without asking', async () => {
    const { answer, asked } = await permission('perm-other', { type: 'accept' });
    expect(answer).toBe('perm: no');
    expect(asked).toEqual([]);
  });

  test('two requests at once are asked and answered each on its own', async () => {
    const engine = open({ approvals: true });
    engine.addAgent({ name: 'a', adapter: acp() });
    engine.on((event) => {
      const asked = approvalAsked(event);
      if (asked) engine.resolveApproval(asked.id, asked.tool === 'write a' ? { type: 'accept' } : { type: 'decline' });
    });
    expect(await engine.ask(USER, 'a', 'perm-two')).toBe('perm: yes,no');
  });

  test('the same request sent twice is asked and answered once', async () => {
    const { answer, asked } = await permission('perm-dup', { type: 'accept' });
    expect(answer).toBe('answers: 1');
    expect(asked).toHaveLength(1);
  });

  test('cancel as a decision answers cancelled', async () => {
    const log = join(tempDir(), 'stdin.log');
    await permission('perm', { type: 'cancel' }, [`--stdin-log=${log}`]);
    const answers = readLog(log).filter((line) => line.id === 1000);
    expect(answers.map((line) => line.result)).toEqual([{ outcome: { outcome: 'cancelled' } }]);
  });
});

describe('cancelling', () => {
  test('an interrupt sends session/cancel; the turn ends as interrupted and the process stays', async () => {
    const log = join(tempDir(), 'stdin.log');
    const { engine, events } = withAgent([`--stdin-log=${log}`], {}, { interruptGraceMs: 60_000 });
    const pid = await engine.ask(USER, 'a', 'pid');
    const hanging = engine.ask(USER, 'a', 'hang');
    const stopped = expect(hanging).rejects.toThrow();
    await waitFor(() => engine.snapshot().agents[0]!.busy && sent(readLog(log), 'session/prompt').length === 2);
    expect(engine.interrupt('a')).toBe(1);
    await stopped;
    expect(turnsEnded(events).at(-1)).toMatchObject({ status: 'interrupted' });
    expect(sent(readLog(log), 'session/cancel')).toEqual([{ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'sess-1' } }]);
    expect(await engine.ask(USER, 'a', 'pid')).toBe(pid);
  });

  test('an interrupt with a pending request expires it and answers the CLI cancelled', async () => {
    const log = join(tempDir(), 'stdin.log');
    const { engine, events } = withAgent([`--stdin-log=${log}`], {}, { approvals: true, interruptGraceMs: 60_000 });
    const hanging = engine.ask(USER, 'a', 'perm-hang');
    const stopped = expect(hanging).rejects.toThrow();
    await waitFor(() => approvalsAsked(events).length === 1);
    engine.interrupt('a');
    await stopped;
    const request = events.filter((event) => event.type === 'request').at(-1)!.record;
    expect(request).toMatchObject({ status: 'expired' });
    await waitFor(() => readLog(log).some((line) => line.id === 1000));
    expect(readLog(log).filter((line) => line.id === 1000).map((line) => line.result)).toEqual([{ outcome: { outcome: 'cancelled' } }]);
  });

  test('an interrupt before the prompt goes out keeps it from going', async () => {
    const log = join(tempDir(), 'stdin.log');
    const engine = open({ interruptGraceMs: 200 });
    engine.addAgent({ name: 'a', adapter: acp([`--stdin-log=${log}`, '--mute-initialize']) });
    const asking = engine.ask(USER, 'a', 'ok');
    const stopped = expect(asking).rejects.toThrow();
    await waitFor(() => sent(readLog(log), 'initialize').length === 1);
    expect(engine.interrupt('a')).toBe(1);
    await stopped;
    expect(engine.snapshot().turns[0]).toMatchObject({ status: 'interrupted' });
    expect(sent(readLog(log), 'session/prompt')).toEqual([]);
  });

  test('a CLI that does not end a cancelled turn is closed after the grace', async () => {
    const { engine } = withAgent([], {}, { interruptGraceMs: 200 });
    const pid = Number(await engine.ask(USER, 'a', 'pid'));
    const deaf = engine.ask(USER, 'a', 'deaf');
    const stopped = expect(deaf).rejects.toThrow();
    await waitFor(() => engine.snapshot().agents[0]!.busy);
    await tick(100);
    engine.interrupt('a');
    await stopped;
    expect(engine.snapshot().turns.at(-1)).toMatchObject({ status: 'interrupted' });
    await waitFor(() => gone(pid));
    expect(Number(await engine.ask(USER, 'a', 'pid'))).not.toBe(pid);
  });
});

describe('the relay MCP', () => {
  test('an agent without HTTP reaches the relay through the stdio bridge; the URL is only in its environment', async () => {
    const engine = open();
    await engine.start();
    engine.addAgent({ name: 'a', adapter: acp(), role: 'tester' });
    engine.addAgent({ name: 'b', adapter: acp(), role: 'other' });
    const answer = JSON.parse(await engine.ask(USER, 'a', 'mcp'));
    // All of the engine's tools, as they are: the bridge passes the list on.
    expect(answer.tools).toEqual([...ENGINE_TOOLS].sort());
    expect(JSON.parse(answer.result)).toContainEqual({ name: 'b', role: 'other', busy: false });
  }, 30_000);

  test('an agent that announces HTTP gets the URL as an HTTP server', async () => {
    const engine = open();
    await engine.start();
    const log = join(tempDir(), 'stdin.log');
    engine.addAgent({ name: 'a', adapter: acp(['--http', `--stdin-log=${log}`]) });
    await engine.ask(USER, 'a', 'ok');
    expect(sent(readLog(log), 'session/new')[0]!.params.mcpServers).toEqual([
      { type: 'http', name: 'relay', url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:/), headers: [] },
    ]);
    const answer = JSON.parse(await engine.ask(USER, 'a', 'mcp'));
    expect(JSON.parse(answer.result).map((peer: { name: string }) => peer.name)).toEqual(['user']);
  }, 30_000);

  test('the stdio bridge exits when its stdin closes and names no URL when it cannot reach it', async () => {
    const { spawnSync } = await import('node:child_process');
    const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', MCP_STDIO_SHIM], {
      env: { ...process.env, [MCP_URL_ENV]: 'http://127.0.0.1:9/mcp/secret-value' },
      input: '',
      encoding: 'utf8',
      timeout: 20_000,
    });
    expect(run.stderr).not.toContain('secret-value');
    expect(run.status === 0 || run.status === 1).toBe(true);
  }, 30_000);
});

describe('profiles', () => {
  test('a profile is checked: name, fields and verified modes', () => {
    expect(() => checkProfile('claude', { command: 'x' })).toThrow(/native adapter/);
    expect(() => checkProfile('a b', { command: 'x' })).toThrow(/a name has/);
    expect(() => checkProfile('p', { command: 'x', env: {} })).toThrow(/unknown field "env"/);
    expect(() => checkProfile('p', { command: '' })).toThrow(/"command"/);
    expect(() => checkProfile('p', { command: 'x', verified: { modes: { auto: 'a' } } })).toThrow(/approval-required/);
    expect(() => checkProfile('p', { command: 'x', verified: { modes: { 'approval-required': 'a', yolo: 'b' } } })).toThrow(/not a run mode/);
    expect(() => checkProfile('p', { command: 'x', verified: { planModeId: 'plan' } })).toThrow(/needs verified.modes/);
    expect(() => checkProfile('p', { command: 'x', verified: { resume: 'yes' } })).toThrow(/true or absent/);
    expect(() => checkProfile('p', { command: 'x', verified: { modes: { 'approval-required': 'ask' }, planModeId: 'plan', resume: true } })).not.toThrow();
  });

  test('the registry has the native adapters and one per profile; a bad profile stops it', () => {
    const registry = adapterRegistry({ 'my-acp': { command: process.execPath, args: [fake] } });
    expect(Object.keys(registry)).toEqual(['claude', 'codex', 'my-acp']);
    expect(registry['my-acp']!().kind).toBe('my-acp');
    expect(() => adapterRegistry({ codex: { command: 'x' } })).toThrow(/native adapter/);
    expect(() => adapterRegistry([])).toThrow(/object of profiles/);
  });

  test('options are the host’s: a command, arguments or environment from a client are refused', () => {
    const engine = open();
    for (const options of [{ command: 'rm' }, { args: ['-rf'] }, { env: {} }, { extraArgs: [] }]) {
      expect(() => engine.addAgent({ name: 'a', adapter: acp(), options })).toThrow(/takes no option/);
    }
    expect(() => engine.addAgent({ name: 'a', adapter: acp(), mode: 'auto' })).toThrow(/no verified modes/);
    expect(() =>
      engine.addAgent({ name: 'a', adapter: acp([], { modes: { 'approval-required': 'ask' } }), mode: 'auto', options: { acpMode: 'build' } }),
    ).toThrow(/acpMode goes without mode/);
  });

  test('the capabilities follow what was verified', () => {
    expect(acp([], { resume: true, commands: true, models: true, images: true, modes: { 'approval-required': 'ask', 'full-access': 'build' }, planModeId: 'plan' }).capabilities).toEqual({
      interrupt: true,
      approvals: true,
      reasoning: true,
      streaming: true,
      resume: true,
      commands: true,
      models: true,
      attachments: { images: true, files: [], steer: false },
      modes: ['approval-required', 'full-access'],
      planMode: true,
      planApproval: false,
    });
    expect(acp().listModels).toBeUndefined();
  });

  test('acpMode sets a mode of the CLI, which the status names; one it does not offer fails the turn', async () => {
    const { engine } = withAgent(['--modes=config'], { options: { acpMode: 'ask' } });
    expect(JSON.parse(await engine.ask(USER, 'a', 'state')).mode).toBe('ask');
    expect(engine.snapshot().agents[0]!.status).toMatchObject({ permissionMode: 'ask' });
    expect(engine.snapshot().agents[0]!.status?.mode).toBeUndefined();

    const other = withAgent(['--modes=config'], { options: { acpMode: 'yolo' } });
    const failure = await failureOf(other.engine.ask(USER, 'a', 'state'));
    expect(failure.message).toMatch(/does not offer mode "yolo"/);
  });

  const verified: AcpVerified = { modes: { 'approval-required': 'ask', 'full-access': 'build' }, planModeId: 'plan' };

  test('a run mode goes to its verified id, through either API; one not verified runs at the floor', async () => {
    for (const api of ['config', 'legacy']) {
      const full = withAgent([`--modes=${api}`], { verified, mode: 'full-access' });
      expect(JSON.parse(await full.engine.ask(USER, 'a', 'state')).mode).toBe('build');
      expect(full.engine.snapshot().agents[0]!.status).toMatchObject({ mode: 'full-access', interaction: 'default', permissionMode: 'build' });

      const auto = withAgent([`--modes=${api}`], { verified, mode: 'auto' });
      expect(JSON.parse(await auto.engine.ask(USER, 'a', 'state')).mode).toBe('ask');
      expect(auto.engine.snapshot().agents[0]!.status).toMatchObject({ mode: 'approval-required', permissionMode: 'ask' });
    }
  });

  test('a verified mode the session does not offer falls back to the floor, and without the floor nothing runs', async () => {
    const missing = withAgent(['--modes=config'], { verified: { modes: { 'approval-required': 'ask', 'full-access': 'yolo' } }, mode: 'full-access' });
    expect(JSON.parse(await missing.engine.ask(USER, 'a', 'state')).mode).toBe('ask');
    expect(missing.engine.snapshot().agents[0]!.capabilities?.modes).toEqual(['approval-required']);
    expect(missing.engine.snapshot().agents[0]!.status?.mode).toBe('approval-required');

    const log = join(tempDir(), 'stdin.log');
    const floorless = withAgent(['--modes=config', '--no-ask', `--stdin-log=${log}`], { verified, mode: 'approval-required' });
    const failure = await failureOf(floorless.engine.ask(USER, 'a', 'state'));
    expect(failure.kind).toBe('permission');
    expect(sent(readLog(log), 'session/prompt')).toEqual([]);

    const none = withAgent([], { verified, mode: 'approval-required' });
    expect((await failureOf(none.engine.ask(USER, 'a', 'state'))).message).toMatch(/does not offer "ask"/);
  });

  test('plan uses the verified plan mode: the text is a plan, and leaving it goes to the floor', async () => {
    const { engine, events, deltas } = withAgent(['--modes=config'], { verified, interaction: 'plan' });
    expect(JSON.parse(await engine.ask(USER, 'a', 'state')).mode).toBe('plan');
    expect(engine.snapshot().agents[0]!.status).toMatchObject({ interaction: 'plan', permissionMode: 'plan' });
    expect(itemsOf(events).at(-1)).toMatchObject({ type: 'plan' });
    expect(deltas.at(-1)).toMatchObject({ kind: 'plan' });
    expect(await engine.ask(USER, 'a', 'plan-only')).toBe('- [ ] look');

    engine.updateAgent('a', { interaction: 'default' });
    expect(JSON.parse(await engine.ask(USER, 'a', 'state')).mode).toBe('ask');
    expect(engine.snapshot().agents[0]!.status).toMatchObject({ interaction: 'default', permissionMode: 'ask' });
  });

  test('a CLI that leaves the mode it was set to during a turn has the turn stopped and the process replaced', async () => {
    const { engine } = withAgent(['--modes=config'], { verified, mode: 'approval-required' }, { interruptGraceMs: 60_000 });
    const pid = Number(await engine.ask(USER, 'a', 'pid'));
    const failure = await failureOf(engine.ask(USER, 'a', 'mode-build'));
    expect(failure.kind).toBe('permission');
    expect(failure.message).toMatch(/changed its mode from "ask" to "build"/);
    await waitFor(() => gone(pid));
    expect(JSON.parse(await engine.ask(USER, 'a', 'state')).mode).toBe('ask');
    // A change to what allows no more is fine.
    const full = withAgent(['--modes=config'], { verified, mode: 'full-access' });
    await full.engine.ask(USER, 'a', 'ok');
    const narrowed = full.engine.ask(USER, 'a', 'mode-ask');
    await waitFor(() => full.engine.snapshot().agents[0]!.status?.permissionMode === 'ask');
    full.engine.interrupt('a');
    await expect(narrowed).rejects.toThrow(/interrupted/);
  });

  test('a model is chosen through the model selector, or the legacy API; one not offered fails before the prompt', async () => {
    for (const api of ['config', 'legacy']) {
      const { engine } = withAgent([`--models=${api}`], { model: 'big' });
      expect(JSON.parse(await engine.ask(USER, 'a', 'state')).model).toBe('big');
      expect(engine.snapshot().agents[0]!.status?.model).toBe('big');
    }
    const log = join(tempDir(), 'stdin.log');
    const { engine } = withAgent(['--models=config', `--stdin-log=${log}`], { model: 'huge' });
    const failure = await failureOf(engine.ask(USER, 'a', 'state'));
    expect(failure.message).toMatch(/does not offer model "huge"/);
    expect(failure.kind).toBe('provider');
    expect(sent(readLog(log), 'session/prompt')).toEqual([]);

    const none = withAgent([], { model: 'big' });
    expect((await failureOf(none.engine.ask(USER, 'a', 'state'))).message).toMatch(/does not let a model be chosen/);
  });

  test('a verified catalog reaches the engine under the profile name, with groups and the default', async () => {
    const { engine } = withAgent(['--models=config'], { verified: { models: true } });
    await engine.ask(USER, 'a', 'ok');
    expect(engine.snapshot().models).toEqual([
      {
        adapter: 'fake-acp',
        models: [
          { id: 'small', name: 'Small', default: true },
          { id: 'big', name: 'Big', description: 'The big one' },
        ],
        updatedAt: expect.any(Number),
      },
    ]);
    // Without the promise, the selector serves only this agent.
    const unverified = withAgent(['--models=config']);
    await unverified.engine.ask(USER, 'a', 'ok');
    expect(unverified.engine.snapshot().models).toEqual([]);
  });

  test('the passive model list is offered only by a profile verified to answer session/options', async () => {
    const engine = open();
    const models = await engine.refreshModels(acp(['--models=config', '--options'], { sessionOptions: true }, 'acp-one'));
    expect(models.map((model) => model.id)).toEqual(['small', 'big']);
    await expect(engine.refreshModels(acp(['--models=config'], { sessionOptions: true }, 'acp-two'))).rejects.toThrow(/does not offer session\/options/);
    // Not asked of a CLI that does not announce it, even if it would answer.
    const log = join(tempDir(), 'stdin.log');
    await expect(
      engine.refreshModels(acp(['--models=config', '--options-unannounced', `--stdin-log=${log}`], { sessionOptions: true }, 'acp-four')),
    ).rejects.toThrow(/does not offer session\/options/);
    expect(sent(readLog(log), 'session/options')).toEqual([]);
    await expect(engine.refreshModels(acp(['--models=config'], undefined, 'acp-three'))).rejects.toThrow(/cannot list the models/);
    expect(engine.snapshot().models.map((record) => record.adapter)).toEqual(['acp-one']);
  });

  test('commands are listed and run only with a verified profile', async () => {
    const log = join(tempDir(), 'stdin.log');
    const { engine } = withAgent(['--commands', `--stdin-log=${log}`], { verified: { commands: true } });
    expect(await engine.ask(USER, 'a', 'ok')).toBe('ok');
    await waitFor(() => engine.snapshot().commands.length === 1);
    expect(engine.snapshot().commands[0]!.commands).toEqual([
      { name: 'review', description: 'Review changes', argumentHint: '[branch]' },
      { name: 'compact', description: 'Compact the session' },
    ]);
    expect(await engine.ask(USER, 'a', '/review main')).toBe('command: /review main');
    const prompts = sent(readLog(log), 'session/prompt');
    expect(prompts.at(-1)!.params.prompt).toEqual([{ type: 'text', text: '/review main' }]);

    const unverified = withAgent(['--commands']);
    await unverified.engine.ask(USER, 'a', 'ok');
    await tick(100);
    expect(unverified.engine.snapshot().commands).toEqual([]);
  });

  test('images go in the prompt only when the profile and the session both take them', async () => {
    const PNG = new Uint8Array(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
    const taking = withAgent(['--image'], { verified: { images: true } }, { workDir: tempDir() });
    const image = taking.engine.addAttachment({ name: 'cat.png', mimeType: 'image/png', data: PNG });
    const blocks = JSON.parse(await taking.engine.ask(USER, 'a', 'prompt', 'queue', { attachments: [image.id] }));
    expect(blocks.at(-1)).toEqual({ type: 'image', mimeType: 'image/png', bytes: Buffer.from(PNG).toString('base64').length });

    // The session says it takes none: the agent's record is corrected at once, and messages carry paths.
    const refusing = withAgent([], { verified: { images: true } }, { workDir: tempDir() });
    await refusing.engine.ask(USER, 'a', 'ok');
    expect(refusing.engine.snapshot().agents[0]!.capabilities?.attachments).toEqual({ images: false, files: [], steer: false });
    const second = refusing.engine.addAttachment({ name: 'cat.png', mimeType: 'image/png', data: PNG });
    const sentBlocks = JSON.parse(await refusing.engine.ask(USER, 'a', 'prompt', 'queue', { attachments: [second.id] }));
    expect(sentBlocks.every((block: { type: string }) => block.type === 'text')).toBe(true);
    expect(sentBlocks.at(-1).text).toContain(second.id);
  });
});

describe('review of the first version', () => {
  const verified: AcpVerified = { modes: { 'approval-required': 'ask', 'full-access': 'build' }, planModeId: 'plan' };

  test('1a. a mode confirmed and left in the same burst fails the turn as permission, and no prompt goes', async () => {
    const log = join(tempDir(), 'stdin.log');
    const { engine } = withAgent(['--modes=config', '--confirm-then-switch', `--stdin-log=${log}`], { verified, mode: 'approval-required' });
    const failure = await failureOf(engine.ask(USER, 'a', 'ok'));
    expect(failure.kind).toBe('permission');
    expect(failure.message).toMatch(/did not confirm mode "ask"/);
    expect(sent(readLog(log), 'session/prompt')).toEqual([]);
  });

  test('1b. losing the mode selector during the turn is a change of mode', async () => {
    const { engine } = withAgent(['--modes=config'], { verified, mode: 'approval-required' }, { interruptGraceMs: 60_000 });
    const failure = await failureOf(engine.ask(USER, 'a', 'drop-mode'));
    expect(failure.kind).toBe('permission');
    expect(failure.message).toMatch(/stopped saying its mode/);
  });

  test('1c. after a change of mode the turn fails as permission, whatever the CLI answers to the cancel, and soon', async () => {
    for (const action of ['mode-build-error', 'mode-build-deaf']) {
      // A grace longer than the test: only the adapter's own deadline can end the deaf one in time.
      const { engine } = withAgent(['--modes=config'], { verified, mode: 'approval-required' }, { interruptGraceMs: 60_000 });
      const pid = Number(await engine.ask(USER, 'a', 'pid'));
      const started = Date.now();
      const failure = await failureOf(engine.ask(USER, 'a', action));
      expect(failure.kind).toBe('permission');
      expect(failure.message).toMatch(/changed its mode from "ask" to "build"/);
      expect(Date.now() - started).toBeLessThan(10_000);
      await waitFor(() => gone(pid));
      expect(engine.snapshot().turns.at(-1)).toMatchObject({ status: 'failed', failure: { kind: 'permission' } });
    }
  }, 40_000);

  test('2. the preparation deadline does not limit a prompt', async () => {
    const engine = open();
    engine.addAgent({ name: 'a', adapter: acp([], undefined, 'fake-acp', { timeoutMs: 800 }) });
    expect(await engine.ask(USER, 'a', 'ok')).toBe('ok');
    expect(await engine.ask(USER, 'a', 'slow')).toBe('ok');
  });

  test('3a. a permission for a tool call of an ended turn is refused without asking', async () => {
    const engine = open({ approvals: true });
    engine.addAgent({ name: 'a', adapter: acp() });
    const events: EngineEvent[] = [];
    engine.on((event) => {
      events.push(event);
      const asked = approvalAsked(event);
      if (asked) engine.resolveApproval(asked.id, { type: 'accept' });
    });
    await engine.ask(USER, 'a', 'rich');
    expect(await engine.ask(USER, 'a', 'perm-old')).toBe('perm: no');
    expect(approvalsAsked(events)).toEqual([]);
  });

  test('3b. a request refused for being too many is answered once, also when its id comes again', async () => {
    const { engine } = withAgent([], {}, { approvals: true });
    expect(await engine.ask(USER, 'a', 'perm-flood')).toBe('answers: 1');
  });

  test('4. the relay MCP URL and its secret never reach items, requests, results or errors', async () => {
    const engine = open({ approvals: true });
    await engine.start();
    const log = join(tempDir(), 'stdin.log');
    engine.addAgent({ name: 'a', adapter: acp(['--http', `--stdin-log=${log}`]) });
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    const deltas: TextDelta[] = [];
    engine.onDelta((delta) => deltas.push(delta));
    const failure = await failureOf(engine.ask(USER, 'a', 'leak'));
    const url = sent(readLog(log), 'session/new')[0]!.params.mcpServers[0].url as string;
    const secret = url.split('/').at(-1)!;
    expect(secret.length).toBeGreaterThanOrEqual(16);
    const shown = JSON.stringify([failure.message, events, deltas]);
    expect(shown).not.toContain(secret);
    expect(shown).toContain('<relay-mcp>');
    // No control characters from the CLI in the error.
    expect(failure.message).not.toMatch(/[\u0007\u001b]/);
  });

  test('5. what the CLI says right after opening the session, in the same burst, is kept', async () => {
    const { engine } = withAgent(['--commands', '--commands-sync'], { verified: { commands: true } });
    expect(await engine.ask(USER, 'a', 'ok')).toBe('ok');
    expect(engine.snapshot().commands[0]?.commands.map((command) => command.name)).toEqual(['review', 'compact']);
  });

  test('6. the stdio bridge exits on the end of stdin while its connection to the relay is pending', async () => {
    const { createServer } = await import('node:http');
    const { spawn } = await import('node:child_process');
    // Takes the connection and never answers.
    const held: Array<import('node:http').ServerResponse> = [];
    const server = createServer((_req, res) => void held.push(res));
    await new Promise<void>((res) => server.listen(0, '127.0.0.1', res));
    const port = (server.address() as import('node:net').AddressInfo).port;
    try {
      const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', MCP_STDIO_SHIM], {
        env: { ...process.env, [MCP_URL_ENV]: `http://127.0.0.1:${port}/mcp/0123456789abcdef0123` },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const exited = new Promise<number | null>((res) => child.on('exit', res));
      await waitFor(() => held.length > 0);
      child.stdin.end();
      const code = await Promise.race([exited, tick(10_000).then(() => 'still running' as const)]);
      if (code === 'still running') child.kill();
      expect(code).toBe(0);
    } finally {
      for (const res of held) res.destroy();
      server.close();
    }
  }, 30_000);

  test('7a. a response without "jsonrpc" does not end the turn', async () => {
    const { engine, events } = withAgent();
    expect(await engine.ask(USER, 'a', 'bad-envelope')).toBe('ok');
    expect(itemsOf(events).some((event) => event.type === 'notice' && /not valid JSON-RPC/.test(event.text))).toBe(true);
  });

  test('7b. the pieces of a block carry no more than its item', async () => {
    const { engine, events, deltas } = withAgent();
    const answer = await engine.ask(USER, 'a', 'huge');
    expect(answer).toHaveLength(1_000_000);
    expect(deltas.reduce((sum, delta) => sum + delta.text.length, 0)).toBe(1_000_000);
    const item = itemsOf(events).find((event) => event.type === 'text');
    expect(item && 'text' in item ? item.text.length : 0).toBe(1_000_000);
  }, 30_000);

  test('7c. a line longer than 8 MiB ends the process and the turn fails as transport', async () => {
    const { engine } = withAgent();
    const pid = Number(await engine.ask(USER, 'a', 'pid'));
    const failure = await failureOf(engine.ask(USER, 'a', 'long-line'));
    expect(failure.kind).toBe('transport');
    expect(failure.message).toMatch(/line longer than 8 MiB/);
    await waitFor(() => gone(pid));
  }, 30_000);

  test('8. a model the CLI lists and refuses fails as provider', async () => {
    const { engine } = withAgent(['--models=config', '--refuse-model=big'], { model: 'big' });
    const failure = await failureOf(engine.ask(USER, 'a', 'ok'));
    expect(failure.kind).toBe('provider');
    expect(failure.message).toMatch(/refused model "big"/);
  });

  test.skipIf(process.platform !== 'win32')('9. a profile command that is a batch file runs what an npm shim runs, or is refused', async () => {
    const dir = tempDir();
    const { copyFileSync, mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(dir, 'bin'));
    copyFileSync(fake, join(dir, 'bin', 'fake-acp.mjs'));
    writeFileSync(join(dir, 'fake.cmd'), '@ECHO off\r\n"%dp0%\\bin\\fake-acp.mjs" %*\r\n');
    const engine = open();
    engine.addAgent({ name: 'a', adapter: new AcpAdapter('fake-acp', { command: join(dir, 'fake.cmd'), args: [] }) });
    expect(await engine.ask(USER, 'a', 'ok')).toBe('ok');
    writeFileSync(join(dir, 'other.bat'), '@echo off\r\nnode something.js\r\n');
    expect(() => new AcpAdapter('fake-acp', { command: join(dir, 'other.bat') })).toThrow(/batch file that cannot be started without a shell/);
  });

  test('10. timeoutMs is a whole number of milliseconds a timer can hold', () => {
    for (const timeoutMs of [1e309, 0, 1.5, -1, 2_147_483_648, '100']) {
      expect(() => checkProfile('p', { command: 'x', timeoutMs })).toThrow(/whole number of milliseconds/);
    }
    expect(() => checkProfile('p', { command: 'x', timeoutMs: 2_147_483_647 })).not.toThrow();
  });
});

describe('with the tasks merged from main', () => {
  test('an ACP agent declares no MCP servers of its own nor tool rules, and one asking for them is refused', () => {
    expect(acp().capabilities.mcp).toBeUndefined();
    expect(acp().capabilities.toolDeny).toBeUndefined();
    const engine = open();
    expect(() =>
      engine.addAgent({ name: 'a', adapter: acp(), mcpServers: { files: { type: 'stdio', command: 'node', args: ['server.js'] } } }),
    ).toThrow();
    expect(() => engine.addAgent({ name: 'b', adapter: acp(), tools: { deny: ['bash'] } })).toThrow();
    expect(engine.hasAgent('a') || engine.hasAgent('b')).toBe(false);
  });

  test('a turn that ends before its prompt is written says it was not delivered; one written does not', async () => {
    const adapter = acp(['--models=config']);
    const input = {
      agent: 'a',
      cwd: tempDir(),
      instructions: '',
      mcp: { name: 'relay', url: '' },
      workDir: tempDir(),
      options: {},
    };
    const refused = adapter.open({ ...input, model: 'huge' });
    const before = await refused.runTurn('ok', () => {});
    expect(before).toMatchObject({ isError: true, undelivered: true });
    refused.close();
    const session = adapter.open(input);
    const written = await session.runTurn('stop-weird', () => {});
    expect(written.isError).toBe(true);
    expect(written.undelivered).toBeUndefined();
    session.close();
    await Promise.all([refused.exited, session.exited]);
  });
});

describe('closing review', () => {
  const verified: AcpVerified = { modes: { 'approval-required': 'ask', 'full-access': 'build' }, planModeId: 'plan' };

  test('1a. a change announced by the legacy API stops a turn whose mode the selector confirmed', async () => {
    const { engine } = withAgent(['--modes=config'], { verified, mode: 'approval-required' }, { interruptGraceMs: 60_000 });
    const failure = await failureOf(engine.ask(USER, 'a', 'legacy-switch'));
    expect(failure.kind).toBe('permission');
    expect(failure.message).toMatch(/changed its mode from "ask" to "build"/);
  });

  test('1b. with both APIs, losing the selector the mode was confirmed by is a violation', async () => {
    const { engine } = withAgent(['--modes=both'], { verified, mode: 'approval-required' }, { interruptGraceMs: 60_000 });
    const failure = await failureOf(engine.ask(USER, 'a', 'drop-mode'));
    expect(failure.kind).toBe('permission');
    expect(failure.message).toMatch(/stopped saying its mode/);
  });

  test('1c. an explicit refusal of the mode fails as permission, and no prompt goes', async () => {
    const log = join(tempDir(), 'stdin.log');
    const { engine } = withAgent(['--modes=config', '--refuse-mode=ask', `--stdin-log=${log}`], { verified, mode: 'approval-required' });
    const failure = await failureOf(engine.ask(USER, 'a', 'ok'));
    expect(failure.kind).toBe('permission');
    expect(failure.message).toMatch(/refused mode "ask"/);
    expect(sent(readLog(log), 'session/prompt')).toEqual([]);
  });

  test('2. a session id that holds the relay secret is refused before any event; an accepted id is the same everywhere', async () => {
    const engine = open();
    await engine.start();
    engine.addAgent({ name: 'a', adapter: acp(['--secret-session']) });
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    const failure = await failureOf(engine.ask(USER, 'a', 'ok'));
    expect(failure.kind).toBe('transport');
    expect(failure.sessionReusable).toBe(false);
    expect(engine.sessions()).toEqual({});
    expect(engine.snapshot().conversations).toEqual([]);

    const ids: string[] = [];
    const session = acp().open({ agent: 'b', cwd: tempDir(), instructions: '', mcp: { name: 'relay', url: '' }, workDir: tempDir(), options: {} });
    const result = await session.runTurn('ok', (event) => event.type === 'session' && ids.push(event.sessionId));
    expect(ids).toEqual(['sess-1']);
    expect(result.sessionId).toBe('sess-1');
    session.close();
    await session.exited;
  });

  test('3. a permission for a call past the limit of calls is refused without asking', async () => {
    const engine = open({ approvals: true });
    engine.addAgent({ name: 'a', adapter: acp() });
    const events: EngineEvent[] = [];
    engine.on((event) => {
      events.push(event);
      const asked = approvalAsked(event);
      if (asked) engine.resolveApproval(asked.id, { type: 'accept' });
    });
    expect(await engine.ask(USER, 'a', 'perm-overflow')).toBe('perm: no');
    expect(approvalsAsked(events)).toEqual([]);
  }, 30_000);

  test('4a. an error without code and message is not an answer', async () => {
    const { engine, events } = withAgent();
    expect(await engine.ask(USER, 'a', 'empty-error')).toBe('ok');
    expect(itemsOf(events).some((event) => event.type === 'notice' && /not valid JSON-RPC/.test(event.text))).toBe(true);
  });

  test('4b. the probe takes only valid JSON-RPC and lines up to 8 MiB', async () => {
    const engine = open();
    const log = join(tempDir(), 'stdin.log');
    const probe = (flags: string[], kind: string) =>
      engine.refreshModels(acp(['--models=config', '--options', ...flags], { sessionOptions: true }, kind, { timeoutMs: 3_000 }));
    await expect(probe(['--init-no-jsonrpc', `--stdin-log=${log}`], 'acp-a')).rejects.toThrow(/did not list its models/);
    expect(sent(readLog(log), 'session/options')).toEqual([]);
    await expect(probe(['--long-options'], 'acp-b')).rejects.toThrow(/line longer than/);
  }, 30_000);

  test('5. a prompt the CLI cannot read (its input closed) fails at once as transport, undelivered', async () => {
    const session = acp(['--close-stdin']).open({ agent: 'a', cwd: tempDir(), instructions: '', mcp: { name: 'relay', url: '' }, workDir: tempDir(), options: {} });
    const result = await Promise.race([session.runTurn('ok', () => {}), tick(10_000).then(() => undefined)]);
    expect(result).toMatchObject({ isError: true, failure: { kind: 'transport' }, undelivered: true });
    session.close();
    await session.exited;
  }, 20_000);

  test('6. whether a conversation is lost is read from the CLI\'s own text, not the cleaned one', async () => {
    const ctl = withAgent([], { sessionId: 'ctl' });
    expect((await failureOf(ctl.engine.ask(USER, 'a', 'ok'))).sessionReusable).toBe(true);
    const long = withAgent([], { sessionId: 'long' });
    expect((await failureOf(long.engine.ask(USER, 'a', 'ok'))).sessionReusable).toBe(false);
  });

  test.skipIf(process.platform !== 'win32')('7. a relative batch file is made absolute when the profile is built', async () => {
    const dir = tempDir();
    const { copyFileSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { relative } = await import('node:path');
    mkdirSync(join(dir, 'bin'));
    copyFileSync(fake, join(dir, 'bin', 'fake-acp.mjs'));
    writeFileSync(join(dir, 'fake.cmd'), '@ECHO off\r\n"%dp0%\\bin\\fake-acp.mjs" %*\r\n');
    // An agent directory at another depth: the relative path would point elsewhere from it.
    const cwd = join(tempDir(), 'deep', 'er');
    mkdirSync(cwd, { recursive: true });
    const engine = open();
    engine.addAgent({ name: 'a', adapter: new AcpAdapter('fake-acp', { command: relative(process.cwd(), join(dir, 'fake.cmd')) }), cwd });
    expect(await engine.ask(USER, 'a', 'ok')).toBe('ok');
  });

  test('8. a handler of events that throws fails the turn; runTurn neither rejects nor hangs', async () => {
    const session = acp().open({ agent: 'a', cwd: tempDir(), instructions: '', mcp: { name: 'relay', url: '' }, workDir: tempDir(), options: {} });
    const result = await Promise.race([
      session.runTurn('ok', (event) => {
        if (event.type === 'session') throw new Error('host broke');
      }),
      tick(10_000).then(() => undefined),
    ]);
    expect(result).toMatchObject({ isError: true, failure: { kind: 'unknown' }, text: expect.stringMatching(/host broke/) });
    session.close();
    await session.exited;
  });
});

describe('switching adapters (task 17)', () => {
  test('an agent moves from Claude to an ACP profile and back by the portable context; MCP servers or tool rules stop the move', async () => {
    const { ClaudeAdapter } = await import('../src/adapters/claude.ts');
    const fakeClaude = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
    const input = join(tempDir(), 'input.jsonl');
    const claude = () => new ClaudeAdapter(process.execPath, [fakeClaude, `--input-log=${input}`]);
    const engine = open();
    engine.addAgent({ name: 'a', adapter: claude() });
    await engine.ask(USER, 'a', 'remember KITE\npid');

    expect(engine.updateAgent('a', { adapter: acp() })).toBe(true);
    expect(engine.agentRecord('a')).toMatchObject({ adapter: 'fake-acp', contextFrom: { agent: 'a' } });
    const blocks = JSON.parse(await engine.ask(USER, 'a', 'remember HAWK\nprompt')) as Array<{ text: string }>;
    expect(blocks.map((block) => block.text).join('\n')).toContain('remember KITE');
    expect(engine.sessions()).toEqual({ a: 'sess-1' });

    expect(engine.updateAgent('a', { adapter: claude() })).toBe(true);
    await engine.ask(USER, 'a', 'pid');
    expect(readFileSync(input, 'utf8')).toContain('remember HAWK');
    expect(engine.agentRecord('a')?.adapter).toBe('claude');
    // The fake Claude names every conversation "session-1": the one it comes back to is that record.
    expect(engine.snapshot().conversations.filter((c) => c.agent === 'a').map((c) => c.adapter)).toEqual(['claude', 'fake-acp']);

    engine.addAgent({ name: 'm', adapter: claude(), mcpServers: { files: { type: 'stdio', command: 'node', args: ['server.js'] } } });
    expect(() => engine.updateAgent('m', { adapter: acp() })).toThrow();
    engine.addAgent({ name: 't', adapter: claude(), tools: { deny: ['Bash'] } });
    expect(() => engine.updateAgent('t', { adapter: acp() })).toThrow();
    expect(engine.agentRecord('m')?.adapter).toBe('claude');
    expect(engine.agentRecord('t')?.adapter).toBe('claude');
  }, 30_000);
});
