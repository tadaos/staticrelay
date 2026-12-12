import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { Engine } from '../src/engine.ts';
import { AgentFailure, USER, type AgentAdapter, type ApprovalDecision, type EngineEvent } from '../src/types.ts';

import { approvalAsked, approvalsAsked, items, questionAsked, questionsAsked, turnsEnded, turnsStarted } from './helpers.ts';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const adapters: Record<string, () => AgentAdapter> = {
  claude: () => new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs')]),
  codex: () => new CodexAdapter(process.execPath, [fixture('fake-codex.mjs')], false),
};

const engines: Engine[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
});

async function setup(kind: string, approvals = false) {
  const engine = new Engine({ workDir: mkdtempSync(join(tmpdir(), 'strelay-')), approvals });
  engines.push(engine);
  await engine.start();
  engine.addAgent({ name: 'a', adapter: adapters[kind]!() });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  const ends = () => turnsEnded(events);
  return { engine, events, ends };
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((res) => setTimeout(res, 10));
  expect(check()).toBe(true);
}

const gone = (pid: number) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

describe.each(['claude', 'codex'])('%s session', (kind) => {
  test('consecutive turns run in the same process', async () => {
    const { engine } = await setup(kind);
    const first = await engine.ask(USER, 'a', 'pid');
    expect(Number(first)).toBeGreaterThan(0);
    expect(await engine.ask(USER, 'a', 'pid')).toBe(first);
  });

  test('an interrupted turn ends as interrupted and the process takes the next turn', async () => {
    const { engine, events, ends } = await setup(kind);
    const pid = await engine.ask(USER, 'a', 'pid');

    const hanging = engine.ask(USER, 'a', 'hang');
    const failure = expect(hanging).rejects.toThrow(/interrupted/);
    await waitFor(() => turnsStarted(events).length === 2);
    await new Promise((res) => setTimeout(res, 50)); // Let the prompt reach the agent.
    expect(engine.interrupt('a')).toBe(1);
    await failure;
    expect(ends().at(-1)).toMatchObject({ status: 'interrupted' });

    expect(await engine.ask(USER, 'a', 'pid')).toBe(pid);
    // Nothing of the interrupted turn leaks into the next one.
    const texts = items(events).flatMap(({ event }) => (event.type === 'text' ? [event.text] : []));
    expect(texts).toEqual([pid, pid]);
  });

  test('a process that dies mid-turn fails the turn and is replaced', async () => {
    const { engine } = await setup(kind);
    const pid = await engine.ask(USER, 'a', 'pid');
    await expect(engine.ask(USER, 'a', 'die')).rejects.toThrow(/exited with code 3/);
    const next = await engine.ask(USER, 'a', 'pid');
    expect(next).not.toBe(pid);
    expect(Object.keys(engine.sessions())).toEqual(['a']);
  });

  test('a process killed between turns is replaced on the next message', async () => {
    const { engine } = await setup(kind);
    const pid = Number(await engine.ask(USER, 'a', 'pid'));
    process.kill(pid);
    await waitFor(() => gone(pid));
    await new Promise((res) => setTimeout(res, 100)); // Let the adapter notice.
    expect(Number(await engine.ask(USER, 'a', 'pid'))).not.toBe(pid);
  });

  test('each approval decision reaches the agent in its own terms', async () => {
    const { engine, events } = await setup(kind, true);
    let decision: ApprovalDecision = { type: 'accept' };
    engine.on((event) => {
      const asked = approvalAsked(event);
      if (asked) engine.resolveApproval(asked.id, decision);
    });

    expect(await engine.ask(USER, 'a', 'go')).toBe('ran');
    expect(approvalsAsked(events)[0]).toMatchObject({
      tool: kind === 'claude' ? 'Bash' : 'shell',
      input: { command: 'touch x' },
    });

    decision = { type: 'decline', message: 'not that' };
    // Codex has no way to carry the reason in this request form.
    expect(await engine.ask(USER, 'a', 'go')).toBe(kind === 'claude' ? 'denied: not that' : 'decline');

    decision = { type: 'acceptForSession' };
    expect(await engine.ask(USER, 'a', 'go')).toBe(kind === 'claude' ? 'ran, allowed for session' : 'acceptForSession');
    const asked = approvalsAsked(events).length;
    decision = { type: 'decline' };
    // The same request again is answered without asking.
    expect(await engine.ask(USER, 'a', 'go')).toBe('ran');
    expect(approvalsAsked(events).length).toBe(asked);
  });

  test('cancelling an approval stops the turn and the process takes the next one', async () => {
    const { engine, ends } = await setup(kind, true);
    const pid = await engine.ask(USER, 'a', 'pid');
    engine.on((event) => {
      const asked = approvalAsked(event);
      if (asked) engine.resolveApproval(asked.id, { type: 'cancel' });
    });
    await expect(engine.ask(USER, 'a', 'go')).rejects.toThrow(/interrupted/);
    expect(ends().at(-1)).toMatchObject({ status: 'interrupted' });
    expect(await engine.ask(USER, 'a', 'pid')).toBe(pid);
  });

  test("the agent's question arrives structured and gets its answer", async () => {
    const { engine, events } = await setup(kind, true);
    engine.on((event) => {
      const asked = questionAsked(event);
      if (asked) engine.answerQuestion(asked.id, { [asked.questions[0]!.id]: ['Blue', 'Red'] });
    });
    const answer = JSON.parse(await engine.ask(USER, 'a', 'question'));
    expect(answer).toEqual(
      kind === 'claude' ? { 'Which color?': 'Blue, Red' } : { color: { answers: ['Blue', 'Red'] } },
    );
    expect(questionsAsked(events)[0]).toMatchObject({
      questions: [{ header: 'Color', question: 'Which color?', options: [{ label: 'Red' }, { label: 'Blue' }] }],
    });
  });

  test('without a host, approvals are denied and nothing is asked', async () => {
    const { engine, events } = await setup(kind);
    expect(await engine.ask(USER, 'a', 'go')).toMatch(/^(denied: nobody to ask|decline)$/);
    expect(approvalsAsked(events)).toEqual([]);
  });
});

test('each adapter declares what its CLI does, and the agent record carries it', async () => {
  expect(adapters.claude!().capabilities).toEqual({
    interrupt: true,
    approvals: true,
    questions: true,
    declineMessage: true,
    planMode: true,
    commands: true,
    cost: true,
    resume: true,
  });
  expect(adapters.codex!().capabilities).toEqual({
    interrupt: true,
    approvals: true,
    questions: true,
    declineMessage: false,
    planMode: false,
    commands: true,
    cost: false,
    resume: true,
  });
  for (const kind of ['claude', 'codex']) {
    const { engine } = await setup(kind);
    expect(engine.snapshot().agents[0]!.capabilities).toEqual(adapters[kind]!().capabilities);
  }
});

test('claude: a replaced process resumes the conversation and turns report their own cost', async () => {
  const { engine, ends } = await setup('claude');
  expect(await engine.ask(USER, 'a', 'resume')).toBe('none');
  await engine.ask(USER, 'a', 'pid');
  expect(ends().map((turn) => turn.costUsd?.toFixed(2))).toEqual(['0.01', '0.01']);

  await expect(engine.ask(USER, 'a', 'die')).rejects.toThrow();
  expect(await engine.ask(USER, 'a', 'resume')).toBe('session-1');
});

/** The failure of the last turn, as the event reports it. */
const failureOf = (events: EngineEvent[]) => turnsEnded(events).at(-1)?.failure;

test('claude: failures are classified from what the CLI reports', async () => {
  const { engine, events } = await setup('claude');
  const cases = [
    ['api-429', { kind: 'usage_limit', retryAt: 2000000000000, sessionReusable: true }],
    ['api-401', { kind: 'permission', sessionReusable: true }],
    ['api-500', { kind: 'provider', sessionReusable: true }],
    ['die', { kind: 'transport', sessionReusable: true }],
  ] as const;
  for (const [action, failure] of cases) {
    const error = await engine.ask(USER, 'a', action).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AgentFailure);
    expect(error).toMatchObject({ agent: 'a', kind: failure.kind });
    expect(failureOf(events)).toEqual(failure);
  }
  expect(await engine.ask(USER, 'a', 'pid')).toMatch(/^\d+$/);
});

test('codex: failures are classified from what the server reports', async () => {
  const { engine, events } = await setup('codex');
  const cases = [
    ['fail-usageLimitExceeded', { kind: 'usage_limit', retryAt: 2000000000000, sessionReusable: true }],
    ['fail-sandboxError', { kind: 'permission', sessionReusable: true }],
    ['fail-serverOverloaded', { kind: 'provider', sessionReusable: true }],
    ['fail-contextWindowExceeded', { kind: 'provider', sessionReusable: false }],
    ['fail-other', { kind: 'unknown', sessionReusable: true }],
    ['die', { kind: 'transport', sessionReusable: true }],
  ] as const;
  for (const [action, failure] of cases) {
    await expect(engine.ask(USER, 'a', action)).rejects.toThrow(/a failed/);
    expect(failureOf(events)).toEqual(failure);
  }
});

test.each(['claude', 'codex'])('%s: a conversation that cannot be resumed says so, and a reset recovers', async (kind) => {
  const engine = new Engine({ workDir: mkdtempSync(join(tmpdir(), 'strelay-')) });
  engines.push(engine);
  await engine.start();
  engine.addAgent({ name: 'a', adapter: adapters[kind]!(), sessionId: 'missing' });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));

  await expect(engine.ask(USER, 'a', 'pid')).rejects.toThrow(/could not be continued/);
  expect(failureOf(events)).toEqual({ kind: 'transport', sessionReusable: false });
  expect(engine.resetSession('a')).toBe(true);
  expect(await engine.ask(USER, 'a', 'pid')).toMatch(/^\d+$/);
});

const statusOf = (engine: Engine) => engine.snapshot().agents[0]!.status;

test("claude: the user's commands reach the CLI as typed; anything else is a framed message", async () => {
  const { engine } = await setup('claude');
  engine.addAgent({ name: 'b', adapter: adapters.claude!() });
  const pid = await engine.ask(USER, 'a', 'pid');
  // The CLI has listed its commands by now.
  expect(await engine.ask(USER, 'a', '/compact now')).toBe('ran /compact now');
  // Not a command of this CLI, or one that needs its terminal: an ordinary prompt.
  expect(await engine.ask(USER, 'a', '/nope\npid')).toBe(pid);
  expect(await engine.ask(USER, 'a', '/doctor\npid')).toBe(pid);
  // Another agent cannot run commands on this one.
  expect(await engine.ask('b', 'a', '/compact\npid')).toBe(pid);
});

test('claude: the commands and the status the CLI reports are published', async () => {
  const { engine, events } = await setup('claude');
  await engine.ask(USER, 'a', 'pid');
  await waitFor(() => statusOf(engine)?.context !== undefined);
  expect(statusOf(engine)).toEqual({
    model: 'fake-model',
    permissionMode: 'default',
    limits: [{ name: '5h', usedPercent: 25, resetsAt: 2000000000000 }],
    context: { usedTokens: 1000, maxTokens: 200000 },
  });
  expect(engine.snapshot().commands).toEqual([
    { agent: 'a', commands: [{ name: 'compact', description: 'Frees context' }, { name: 'clear' }] },
  ]);
  // A new agent of the same CLI starts with that list.
  engine.addAgent({ name: 'b', adapter: adapters.claude!() });
  engine.addAgent({ name: 'c', adapter: adapters.codex!() });
  expect(engine.snapshot().commands.map((list) => [list.agent, list.commands.length])).toEqual([['a', 2], ['b', 2]]);
  // A list that did not change is not published again.
  await engine.ask(USER, 'a', 'pid');
  expect(events.filter((event) => event.type === 'commands')).toHaveLength(3);
});

test('claude: /clear starts a new conversation and the cost count with it', async () => {
  const { engine, ends } = await setup('claude');
  await engine.ask(USER, 'a', 'pid');
  await engine.ask(USER, 'a', 'pid');
  expect(await engine.ask(USER, 'a', '/clear')).toBe('Ran /clear.');
  expect(engine.sessions()).toEqual({ a: 'session-2' });
  expect(ends().map((turn) => turn.sessionId)).toEqual(['session-1', 'session-1', 'session-2']);
  expect(ends().at(-1)!.costUsd).toBeCloseTo(0.01);
});

test('an updated agent keeps its conversation and runs with the new settings', async () => {
  const { engine } = await setup('claude');
  const pid = await engine.ask(USER, 'a', 'pid');
  const hanging = engine.ask(USER, 'a', 'hang').catch(() => 'stopped');
  await waitFor(() => engine.snapshot().agents[0]!.busy);
  expect(engine.updateAgent('a', { model: 'big' })).toBe(false);
  engine.interrupt('a');
  await hanging;

  expect(engine.updateAgent('a', { model: 'big', options: { effort: 'high', isolated: true } })).toBe(true);
  expect(engine.updateAgent('a', { options: { isolated: null } })).toBe(true);
  expect(engine.snapshot().agents[0]).toMatchObject({ model: 'big', options: { effort: 'high' } });
  const args = JSON.parse(await engine.ask(USER, 'a', 'args')) as string[];
  expect(args.join(' ')).toContain('--model big');
  expect(args.join(' ')).toContain('--effort high');
  expect(args.join(' ')).toContain('--resume session-1');
  expect(args).not.toContain('--strict-mcp-config');
  expect(await engine.ask(USER, 'a', 'pid')).not.toBe(pid);
  expect(engine.updateAgent('nobody', {})).toBe(false);
});

test('codex: /compact runs a compaction, and usage and quotas are published', async () => {
  const { engine, ends } = await setup('codex');
  expect(await engine.ask(USER, 'a', 'usage')).toBe('ok');
  expect(statusOf(engine)).toEqual({
    model: 'fake-model',
    effort: 'medium',
    permissionMode: 'read-only, never',
    context: { usedTokens: 1234, maxTokens: 100000 },
    limits: [
      { name: '5h', usedPercent: 12, resetsAt: 2000000000000 },
      { name: '7d', usedPercent: 40 },
    ],
  });
  expect(engine.snapshot().commands).toEqual([{ agent: 'a', commands: [expect.objectContaining({ name: 'compact' })] }]);

  expect(await engine.ask(USER, 'a', '/compact')).toBe('Context compacted.');
  expect(ends().at(-1)!.status).toBe('completed');
  // Codex has no other command: the text is a prompt like any other.
  expect(await engine.ask(USER, 'a', '/model\npid')).toMatch(/^\d+$/);

  expect(engine.updateAgent('a', { options: { effort: 'low' } })).toBe(true);
  expect(JSON.parse(await engine.ask(USER, 'a', 'policy'))).toMatchObject({ effort: 'low' });
});
