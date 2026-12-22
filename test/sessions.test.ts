import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { Engine } from '../src/engine.ts';
import {
  AgentFailure,
  USER,
  type AgentAdapter,
  type ApprovalDecision,
  type EngineEvent,
  type TextDelta,
} from '../src/types.ts';

import { approvalAsked, approvalsAsked, items, questionAsked, questionsAsked, turnsEnded, turnsStarted } from './helpers.ts';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const adapters: Record<string, () => AgentAdapter> = {
  claude: () => new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs')]),
  codex: () => new CodexAdapter(process.execPath, [fixture('fake-codex.mjs')], false),
};

const engines: Engine[] = [];
/** Folders a test makes with `scratch`, removed once its engines stopped. */
const scratched: string[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
  for (const dir of scratched.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  scratched.push(dir);
  return dir;
}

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
    planApproval: true,
    modes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'],
    commands: true,
    cost: true,
    resume: true,
    fork: true,
    reasoning: true,
    streaming: true,
    usage: true,
    steer: true,
    background: true,
    backgroundStop: true,
    subagentItems: true,
    models: true,
    attachments: { images: true, files: ['application/pdf'], steer: true },
    mcp: { stdio: true, http: true, userMcp: true },
    toolDeny: true,
  });
  expect(adapters.codex!().capabilities).toEqual({
    interrupt: true,
    approvals: true,
    questions: true,
    declineMessage: false,
    planMode: true,
    planApproval: false,
    modes: ['approval-required', 'auto-accept-edits', 'auto', 'full-access'],
    commands: true,
    cost: false,
    resume: true,
    fork: true,
    reasoning: true,
    streaming: true,
    usage: true,
    steer: true,
    background: false,
    backgroundStop: false,
    subagentItems: false,
    models: true,
    attachments: { images: true, files: [], steer: true },
    mcp: { stdio: true, http: true, userMcp: false },
    toolDeny: true,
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
    // The CLI listed its models, and the agent asked for none: its default.
    modelKnown: true,
    permissionMode: 'default',
    limits: [{ name: '5h', usedPercent: 25, resetsAt: 2000000000000 }],
    context: { usedTokens: 1000, maxTokens: 200000 },
    // The servers of the init line: the engine's own.
    mcp: [{ name: 'relay', status: 'ready' }],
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
  // In the middle of a turn the change waits for its end (0.19), whatever way the turn ends.
  expect(engine.updateAgent('a', { model: 'bigger' })).toBe(true);
  expect(engine.snapshot().agents[0]).toMatchObject({ busy: true, pendingUpdate: { model: 'bigger' } });
  expect(engine.snapshot().agents[0]!.model).toBeUndefined();
  engine.interrupt('a');
  await hanging;
  await engine.idle();
  expect(engine.snapshot().agents[0]).toMatchObject({ model: 'bigger' });
  expect(engine.snapshot().agents[0]).not.toHaveProperty('pendingUpdate');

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
    modelKnown: true,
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

/**
 * Pieces of text, joined per block, and the order in which the engine handed
 * on pieces and items: every block's pieces must come before its item.
 */
function watchText(engine: Engine) {
  const joined = new Map<string, Pick<TextDelta, 'kind' | 'text'>>();
  const order: string[] = [];
  engine.onDelta((delta) => {
    const open = joined.get(delta.id);
    joined.set(delta.id, { kind: delta.kind, text: (open?.text ?? '') + delta.text });
    order.push(`delta ${delta.id}`);
  });
  engine.on((event) => {
    if (event.type === 'item' && 'id' in event.record.event) order.push(`item ${event.record.event.id}`);
  });
  return {
    joined: () => Object.fromEntries(joined),
    /** True if no piece of a block came after its item. */
    inOrder: () => order.every((entry, i) => !entry.startsWith('delta') || !order.slice(0, i).includes(entry.replace('delta', 'item'))),
  };
}

const itemEvents = (events: EngineEvent[]) => items(events).map((item) => item.event);

test('claude: reasoning and text come in pieces, then whole with the same id, and the turn reports its tokens', async () => {
  const { engine, events, ends } = await setup('claude');
  const text = watchText(engine);
  expect(await engine.ask(USER, 'a', 'rich')).toBe('Hello');
  // The thinking block with no text gives nothing.
  expect(itemEvents(events)).toEqual([
    { type: 'reasoning', text: 'Let me think.', id: 'msg-1:0' },
    { type: 'text', text: 'Hello', id: 'msg-1:2' },
  ]);
  expect(text.joined()).toEqual({
    'msg-1:0': { kind: 'reasoning', text: 'Let me think.' },
    'msg-1:2': { kind: 'text', text: 'Hello' },
  });
  expect(text.inOrder()).toBe(true);
  // The CLI's usage is that of the turn; the cache reads and writes count as input.
  expect(ends().at(-1)!.usage).toEqual({
    inputTokens: 113,
    outputTokens: 20,
    cachedInputTokens: 100,
    cacheCreationTokens: 10,
    reasoningTokens: 5,
  });
});

test('claude: the tools it recognizes get a detail in shared terms', async () => {
  const { engine, events } = await setup('claude');
  expect(await engine.ask(USER, 'a', 'tools')).toBe('used');
  const uses = itemEvents(events).flatMap((event) => (event.type === 'tool_use' ? [[event.name, event.detail]] : []));
  expect(uses).toEqual([
    ['Bash', { kind: 'command', command: 'ls -la' }],
    ['Edit', { kind: 'file_change', changes: [{ path: 'a.txt', operation: 'update', diff: '-one\n+two\n+three' }] }],
    ['MultiEdit', { kind: 'file_change', changes: [{ path: 'b.txt', operation: 'update', diff: '-x\n+y\n-p\n+q' }] }],
    // Whether Write adds or replaces a file depends on the file being there.
    ['Write', { kind: 'file_change', changes: [{ path: 'new-file.txt', operation: 'add', diff: '+hi\n+there' }] }],
    ['Write', { kind: 'file_change', changes: [{ path: 'package.json', operation: 'update' }] }],
    ['NotebookEdit', { kind: 'file_change', changes: [{ path: 'n.ipynb', operation: 'update' }] }],
    ['WebSearch', { kind: 'web_search', query: 'node sqlite' }],
    [
      'TodoWrite',
      {
        kind: 'todo',
        steps: [
          { text: 'one', status: 'completed' },
          { text: 'two', status: 'running' },
          { text: 'three', status: 'pending' },
        ],
      },
    ],
    ['Agent', { kind: 'subagent', prompt: 'Find the tests', description: 'Look around' }],
    ['mcp__relay__ask', { kind: 'mcp', server: 'relay', tool: 'ask' }],
    ['Read', undefined],
  ]);
  expect(itemEvents(events).find((event) => event.type === 'tool_use' && event.name === 'Read')).not.toHaveProperty('detail');
});

test('claude: a compaction becomes a notice, and a command that reports no tokens has no usage', async () => {
  const { engine, events, ends } = await setup('claude');
  await engine.ask(USER, 'a', 'pid');
  await engine.ask(USER, 'a', '/compact');
  expect(itemEvents(events).at(-1)).toEqual({
    type: 'notice',
    level: 'info',
    code: 'compaction',
    text: 'Context compacted (5000 → 900 tokens).',
  });
  expect(ends().at(-1)).not.toHaveProperty('usage');
});

test('codex: reasoning and the message come in pieces, then whole with the same id', async () => {
  const { engine, events } = await setup('codex');
  const text = watchText(engine);
  expect(await engine.ask(USER, 'a', 'rich')).toBe('Hello');
  const whole = itemEvents(events).filter((event) => event.type === 'text' || event.type === 'reasoning');
  // The summary wins over the raw text, which also streamed, and its parts are joined by a blank line.
  expect(whole).toEqual([
    { type: 'reasoning', text: 'Plan it.\n\nAct.', id: 'rs-1' },
    { type: 'text', text: 'Hello', id: 'msg-turn-1' },
  ]);
  expect(text.joined()).toEqual({
    'rs-1': { kind: 'reasoning', text: 'Plan it.\n\nAct.' },
    'msg-turn-1': { kind: 'text', text: 'Hello' },
  });
  expect(text.inOrder()).toBe(true);
});

test('codex: tool items get a detail, commands their exit code, and the plan and a reroute are reported', async () => {
  const { engine, events } = await setup('codex');
  await engine.ask(USER, 'a', 'rich');
  const tools = itemEvents(events).filter((event) => event.type !== 'text' && event.type !== 'reasoning');
  expect(tools).toEqual([
    { type: 'tool_use', id: 'cmd-1', name: 'shell', input: { command: 'false', cwd: '/w' }, detail: { kind: 'command', command: 'false', cwd: '/w' } },
    { type: 'tool_result', id: 'cmd-1', isError: true, text: 'nope', exitCode: 2 },
    {
      type: 'tool_use',
      id: 'patch-1',
      name: 'apply_patch',
      input: { files: ['a.txt', 'b.txt', 'c.txt'] },
      detail: {
        kind: 'file_change',
        changes: [
          { path: 'a.txt', operation: 'add', diff: '+hi' },
          { path: 'b.txt', operation: 'update', diff: '-x\n+y' },
          { path: 'c.txt', operation: 'delete' },
        ],
      },
    },
    { type: 'tool_result', id: 'patch-1', isError: false, text: 'completed' },
    // A search that starts without its query is announced when it ends.
    { type: 'tool_use', id: 'ws-1', name: 'web_search', input: { query: 'node sqlite' }, detail: { kind: 'web_search', query: 'node sqlite' } },
    { type: 'tool_result', id: 'ws-1', isError: false, text: '' },
    { type: 'tool_use', id: 'mcp-1', name: 'mcp__relay__ask', input: { agent: 'b' }, detail: { kind: 'mcp', server: 'relay', tool: 'ask' } },
    { type: 'tool_result', id: 'mcp-1', isError: false, text: 'pong' },
    {
      type: 'tool_use',
      id: 'plan-turn-1-1',
      name: 'update_plan',
      input: expect.objectContaining({ plan: expect.any(Array) }),
      detail: {
        kind: 'todo',
        steps: [
          { text: 'one', status: 'completed' },
          { text: 'two', status: 'running' },
          { text: 'three', status: 'pending' },
        ],
      },
    },
    { type: 'notice', level: 'warning', code: 'model_rerouted', text: 'Model changed from big to small (highRiskCyberActivity).' },
  ]);
});

test("codex: a turn reports the tokens it spent, out of the thread's growing totals", async () => {
  const { engine, ends } = await setup('codex');
  const spent = {
    inputTokens: 150,
    outputTokens: 35,
    cachedInputTokens: 100,
    cacheCreationTokens: 5,
    reasoningTokens: 10,
  };
  await engine.ask(USER, 'a', 'rich');
  expect(ends().at(-1)!.usage).toEqual(spent);
  await engine.ask(USER, 'a', 'rich');
  expect(ends().at(-1)!.usage).toEqual(spent);
  // A late count of the turn before does not go to this one, nor to the next.
  await engine.ask(USER, 'a', 'late-usage');
  expect(ends().at(-1)).not.toHaveProperty('usage');
  await engine.ask(USER, 'a', 'rich');
  expect(ends().at(-1)!.usage).toEqual(spent);
});

test('codex: a compaction becomes one notice, and its count of zero tokens no usage', async () => {
  const { engine, events, ends } = await setup('codex');
  await engine.ask(USER, 'a', '/compact');
  expect(ends().at(-1)).not.toHaveProperty('usage');
  expect(itemEvents(events).filter((event) => event.type === 'notice')).toEqual([
    { type: 'notice', level: 'info', code: 'compaction', text: 'Context compacted.' },
  ]);
});

test('claude: a block takes the index its stream gave it, also after a block that got no line of its own', async () => {
  const { engine, events } = await setup('claude');
  const text = watchText(engine);
  expect(await engine.ask(USER, 'a', 'gap')).toBe('Hi');
  expect(itemEvents(events)).toEqual([{ type: 'text', text: 'Hi', id: 'msg-3:1' }]);
  expect(text.joined()).toEqual({ 'msg-3:1': { kind: 'text', text: 'Hi' } });
});

test.each(['cut', 'cut-thinking'])('claude: a block an interrupt cut short is not stored (%s)', async (action) => {
  const { engine, events, ends } = await setup('claude');
  const pieces: TextDelta[] = [];
  engine.onDelta((delta) => pieces.push(delta));
  const asked = expect(engine.ask(USER, 'a', action)).rejects.toThrow(/interrupted/);
  await waitFor(() => pieces.length > 0);
  engine.interrupt('a');
  await asked;
  expect(ends().at(-1)).toMatchObject({ status: 'interrupted' });
  expect(itemEvents(events)).toEqual([]);
  expect(engine.snapshot().items).toEqual([]);
});

// Each test opens a fake Codex once or twice in a row: under the load of the whole run that takes seconds.
describe('codex: tokens of a turn', { timeout: 30_000 }, () => {
  /** A Codex whose counts survive its process, kept in a file, as the real one restores them on resume. */
  const counted = (state: string, ...flags: string[]) =>
    new CodexAdapter(process.execPath, [fixture('fake-codex.mjs'), '--state', state, ...flags], false);
  const stateFile = () => join(mkdtempSync(join(tmpdir(), 'strelay-')), 'counts.json');

  async function withAgent(adapter: AgentAdapter, sessionId?: string) {
    const engine = new Engine({ workDir: mkdtempSync(join(tmpdir(), 'strelay-')), interruptGraceMs: 60_000 });
    engines.push(engine);
    await engine.start();
    engine.addAgent({ name: 'a', adapter, sessionId });
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    return { engine, usage: () => turnsEnded(events).at(-1)?.usage };
  }

  test('the first turn of a new thread counts everything it spent', async () => {
    const { engine, usage } = await withAgent(counted(stateFile()));
    await engine.ask(USER, 'a', 'spend');
    expect(usage()).toMatchObject({ inputTokens: 100, outputTokens: 10 });
  });

  test('a reopened process that sends the restored counts again does not charge them to the next turn', async () => {
    const adapter = counted(stateFile());
    const { engine, usage } = await withAgent(adapter);
    await engine.ask(USER, 'a', 'spend');
    // Closes the process; the next turn resumes the thread in a new one.
    expect(engine.updateAgent('a', { options: { effort: 'low' } })).toBe(true);
    await engine.ask(USER, 'a', 'resend');
    expect(usage()).toMatchObject({ inputTokens: 20, outputTokens: 2 });
  });

  test('after a restart of the engine the restored counts set the mark and are not charged', async () => {
    const state = stateFile();
    const first = await withAgent(counted(state));
    await first.engine.ask(USER, 'a', 'spend');
    await first.engine.stop();

    const again = await withAgent(counted(state), 'thread-1');
    await again.engine.ask(USER, 'a', 'resend');
    expect(again.usage()).toMatchObject({ inputTokens: 20, outputTokens: 2 });
  });

  test('the counts restored on resume are not charged, even when the thread grew elsewhere in between', async () => {
    const state = stateFile();
    const adapter = counted(state);
    const { engine, usage } = await withAgent(adapter);
    await engine.ask(USER, 'a', 'spend'); // The mark is now 100 in, 10 out.
    // Another client spent 30 on the thread: Codex restores 130 and sends it right after thread/resume.
    const saved = JSON.parse(readFileSync(state, 'utf8')) as { total: Record<string, number> };
    saved.total.inputTokens! += 30;
    saved.total.totalTokens! += 30;
    writeFileSync(state, JSON.stringify(saved));
    expect(engine.updateAgent('a', { options: { effort: 'low' } })).toBe(true);
    await engine.ask(USER, 'a', 'spend-20');
    expect(usage()).toMatchObject({ inputTokens: 20, outputTokens: 2 });
  });

  test('after a restart, the counts Codex sends on resume set the mark, and the first turn is charged exactly', async () => {
    const state = stateFile();
    const first = await withAgent(counted(state));
    await first.engine.ask(USER, 'a', 'spend');
    await first.engine.stop();

    const again = await withAgent(counted(state), 'thread-1');
    await again.engine.ask(USER, 'a', 'spend-20');
    expect(again.usage()).toMatchObject({ inputTokens: 20, outputTokens: 2 });
  });

  test('after a restart with no counts sent on resume, a first count with no mark is not charged rather than charged wrongly', async () => {
    const state = stateFile();
    const first = await withAgent(counted(state));
    await first.engine.ask(USER, 'a', 'spend');
    await first.engine.stop();

    const again = await withAgent(counted(state, '--no-replay'), 'thread-1');
    await again.engine.ask(USER, 'a', 'spend');
    expect(again.usage()).toBeUndefined();
    await again.engine.ask(USER, 'a', 'spend');
    expect(again.usage()).toMatchObject({ inputTokens: 100, outputTokens: 10 });
  });

  test('an interrupted turn keeps what it spent before the interrupt', async () => {
    const { engine, usage } = await withAgent(counted(stateFile()));
    await engine.ask(USER, 'a', 'spend');
    const stopped = expect(engine.ask(USER, 'a', 'spend-hang')).rejects.toThrow(/interrupted/);
    // The count also updates the context in the status: wait for that, not for a time.
    await waitFor(() => engine.snapshot().agents[0]!.status?.context?.usedTokens === 8);
    engine.interrupt('a');
    await stopped;
    expect(usage()).toMatchObject({ inputTokens: 7, outputTokens: 1 });
  });

  test('a count that comes before the answer to turn/start is the turn\'s too', async () => {
    const { engine, usage } = await withAgent(counted(stateFile()));
    await engine.ask(USER, 'a', 'early-count');
    expect(usage()).toMatchObject({ inputTokens: 120, outputTokens: 12 });
  });

  test('two engines that share an adapter keep their threads\' counts apart', async () => {
    const adapter = counted(stateFile());
    const one = await withAgent(adapter);
    const two = await withAgent(adapter);
    expect(one.engine.updateAgent('a', { options: { config: { fake_thread: 'thread-x' } } })).toBe(true);
    expect(two.engine.updateAgent('a', { options: { config: { fake_thread: 'thread-y' } } })).toBe(true);
    for (const { engine, usage } of [one, two, one, two]) {
      await engine.ask(USER, 'a', 'spend');
      expect(usage()).toMatchObject({ inputTokens: 100, outputTokens: 10 });
    }
  });

  test.each(['goal-before', 'goal-after'])(
    'a turn Codex ran on its own, ending in the same burst as the answer to turn/start, is not this turn (%s)',
    async (action) => {
      const { engine, usage } = await withAgent(counted(stateFile()));
      const pieces: TextDelta[] = [];
      engine.onDelta((delta) => pieces.push(delta));
      expect(await engine.ask(USER, 'a', action)).toBe('ok');
      expect(usage()).toMatchObject({ inputTokens: 20, outputTokens: 2 });
      expect(engine.snapshot().items.map((item) => item.event)).toEqual([{ type: 'text', text: 'ok', id: 'msg-turn-1' }]);
      expect(pieces.filter((piece) => piece.id === 'msg-goal')).toEqual([]);
    },
  );

  test('a count of another turn in between two of this one is not charged twice', async () => {
    const { engine, usage } = await withAgent(counted(stateFile()));
    await engine.ask(USER, 'a', 'spend');
    await engine.ask(USER, 'a', 'interleave');
    expect(usage()).toMatchObject({ inputTokens: 50, outputTokens: 5 });
  });

  test('an old count sent again does not lower the mark', async () => {
    const { engine, usage } = await withAgent(counted(stateFile()));
    await engine.ask(USER, 'a', 'spend');
    await engine.ask(USER, 'a', 'old-repeat');
    expect(usage()).toMatchObject({ inputTokens: 20, outputTokens: 2 });
  });

  test('in any order, what the turns are charged adds up to how much the total grew', () => {
    type Counts = Record<string, number>;
    const adapter = new CodexAdapter(process.execPath, [fixture('fake-codex.mjs')], false) as unknown as {
      countsOf(thread: string): { lastTotal?: Counts };
      count(thread: string, turn: string, total: Counts): void;
      spentBy(thread: string, turn: string): { inputTokens: number; outputTokens: number } | undefined;
    };
    // A small seeded generator, so that a failure can be replayed.
    let seed = 42;
    const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    const turns = ['A', 'B', 'C'];
    for (let trial = 0; trial < 200; trial++) {
      const thread = `t${trial}`;
      adapter.countsOf(thread).lastTotal = { inputTokens: 0, outputTokens: 0 }; // A new thread.
      // What the server sends, in its order: counts as the total grows, and some repeated.
      const total = { inputTokens: 0, outputTokens: 0 };
      const sent: Array<[string, Counts]> = [];
      for (let i = 0; i < 12; i++) {
        const turn = turns[Math.floor(random() * 3)]!;
        if (sent.length && random() < 0.3) {
          sent.push([turn, { ...sent[Math.floor(random() * sent.length)]![1] }]);
          continue;
        }
        total.inputTokens += 1 + Math.floor(random() * 50);
        total.outputTokens += Math.floor(random() * 5);
        sent.push([turn, { ...total }]);
      }
      // What arrives: the same, shuffled.
      for (let i = sent.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [sent[i], sent[j]] = [sent[j]!, sent[i]!];
      }
      for (const [turn, counts] of sent) adapter.count(thread, turn, counts);
      const charged = turns.map((turn) => adapter.spentBy(thread, turn));
      const sum = (key: 'inputTokens' | 'outputTokens') => charged.reduce((all, usage) => all + (usage?.[key] ?? 0), 0);
      expect([sum('inputTokens'), sum('outputTokens')]).toEqual([total.inputTokens, total.outputTokens]);
    }
  });

  test('counts are kept for the 64 most recent threads only', async () => {
    const adapter = counted(stateFile());
    const counts = (adapter as unknown as { counts: Map<string, unknown> }).counts;
    const { engine, usage } = await withAgent(adapter);
    await engine.ask(USER, 'a', 'other-threads');
    expect(counts.size).toBe(64);
    // The 70 others pushed the agent's own thread out; it came back with its count,
    // but with no mark to compare to: that turn is not charged rather than charged wrongly.
    expect(counts.has('thread-1')).toBe(true);
    expect(usage()).toBeUndefined();
    await engine.ask(USER, 'a', 'spend');
    expect(usage()).toMatchObject({ inputTokens: 100, outputTokens: 10 });
  });
});

describe.each(['claude', 'codex'])('%s: a message into the running turn', (kind) => {
  /** The turn says "waiting" once it takes messages (Claude: after its init line; Codex: once its id is known). */
  const waiting = (events: EngineEvent[]) => () =>
    items(events).some(({ event }) => event.type === 'text' && event.text === 'waiting');

  test('is taken in and answered by that turn', async () => {
    const { engine, events } = await setup(kind);
    const first = engine.ask(USER, 'a', 'steer-wait');
    await waitFor(waiting(events));
    const steered = engine.ask(USER, 'a', 'pid', 'steer');
    expect(await first).toBe('got: pid');
    expect(await steered).toBe('got: pid');
    expect(turnsStarted(events)).toHaveLength(1);
    const message = events.flatMap((event) => (event.type === 'message' && event.record.text === 'pid' ? [event.record] : [])).at(-1);
    expect(message).toMatchObject({ status: 'started', steered: true, turn: turnsStarted(events)[0]!.id });
  });

  test('refused, it waits in the queue and runs as the next turn', async () => {
    // Claude: a CLI that does not report what becomes of each message. Codex: turn/steer refused.
    const { engine, events } =
      kind === 'claude'
        ? await (async () => {
            const engine = new Engine({ workDir: mkdtempSync(join(tmpdir(), 'strelay-')) });
            engines.push(engine);
            await engine.start();
            engine.addAgent({ name: 'a', adapter: new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs'), '--no-lifecycle']) });
            const events: EngineEvent[] = [];
            engine.on((event) => events.push(event));
            return { engine, events };
          })()
        : await setup(kind);
    const first = engine.ask(USER, 'a', kind === 'claude' ? 'steer-hang' : 'steer-refuse').catch((error: Error) => error.message);
    await waitFor(waiting(events));
    const { delivery } = await engine.dispatch('a', 'pid', { mode: 'steer' });
    expect(delivery).toBe('queued');
    if (kind === 'claude') engine.interrupt('a');
    expect(await first).toMatch(kind === 'claude' ? /interrupted/ : /^refused$/);
    await waitFor(() => turnsEnded(events).length === 2);
    expect(turnsEnded(events)[1]!.text).toMatch(/^\d+$/);
  });

  test('sent as the turn ends is never lost nor run twice', async () => {
    const { engine, events, ends } = await setup(kind);
    const first = engine.ask(USER, 'a', 'steer-race');
    await waitFor(waiting(events));
    const { delivery } = await engine.dispatch('a', 'pid', { mode: 'steer' });
    await engine.idle();
    const texts = items(events).flatMap(({ event }) => (event.type === 'text' ? [event.text] : []));
    if (kind === 'claude') {
      // The CLI had it: it runs right after, as part of the same turn, whose answer is the last one.
      expect(delivery).toBe('steered');
      expect(ends()).toHaveLength(1);
      expect(await first).toMatch(/^\d+$/);
      expect(texts).toEqual(['waiting', 'first', ends()[0]!.text]);
      expect(ends()[0]!.costUsd?.toFixed(2)).toBe('0.02');
      expect(ends()[0]!.usage?.outputTokens).toBe(40);
    } else {
      // Codex refused it: it runs as the next turn.
      expect(delivery).toBe('queued');
      expect(await first).toBe('first');
      expect(ends()).toHaveLength(2);
      expect(ends()[1]!.text).toMatch(/^\d+$/);
    }
  });
});

test('codex: a steer taken in by a turn that ends in the same burst of output', async () => {
  const { engine, events } = await setup('codex');
  const first = engine.ask(USER, 'a', 'steer-burst');
  await waitFor(() => items(events).some(({ event }) => event.type === 'text' && event.text === 'waiting'));
  const { delivery } = await engine.dispatch('a', 'pid', { mode: 'steer' });
  expect(delivery).toBe('steered');
  expect(await first).toBe('got: pid');
  await engine.idle();
  expect(turnsEnded(events)).toHaveLength(1);
});

test('claude: an interrupt drops a steered message the CLI has not taken in yet', async () => {
  const { engine, events, ends } = await setup('claude');
  const pid = await engine.ask(USER, 'a', 'pid');
  const hanging = engine.ask(USER, 'a', 'steer-hang').catch((error: Error) => error.message);
  await waitFor(() => items(events).some(({ event }) => event.type === 'text' && event.text === 'waiting'));
  const steered = engine.ask(USER, 'a', 'resume', 'steer').catch((error: Error) => error.message);
  // Taken by the CLI (queued in it) and not read yet: nothing of it is stored as in the turn before it reads it.
  const internal = engine as unknown as {
    agents: Map<string, { current?: { steers: Map<string, { decided: Promise<unknown> }> } }>;
  };
  await waitFor(() => (internal.agents.get('a')?.current?.steers.size ?? 0) > 0);
  expect(await [...internal.agents.get('a')!.current!.steers.values()][0]!.decided).toBe(true);
  engine.interrupt('a');
  expect(await hanging).toMatch(/interrupted/);
  expect(await steered).toMatch(/interrupted/);
  // The CLI does not run it afterwards: the next turn is the next message, in the same process.
  expect(await engine.ask(USER, 'a', 'pid')).toBe(pid);
  await engine.idle();
  expect(ends().map((turn) => turn.status)).toEqual(['completed', 'interrupted', 'completed']);
  const texts = items(events).flatMap(({ event }) => (event.type === 'text' ? [event.text] : []));
  expect(texts).toEqual([pid, 'waiting', pid]);
});

/** An engine with one Claude agent on the fake CLI started with `args`. */
async function claudeWith(args: string[], options: { approvals?: boolean; turnTimeoutMs?: number } = {}) {
  const engine = new Engine({ workDir: mkdtempSync(join(tmpdir(), 'strelay-')), ...options });
  engines.push(engine);
  await engine.start();
  engine.addAgent({ name: 'a', adapter: new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs'), ...args]) });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  return { engine, events, ends: () => turnsEnded(events) };
}

const saidWaiting = (events: EngineEvent[]) => () =>
  items(events).some(({ event }) => event.type === 'text' && event.text === 'waiting');

/** The turn's items in order: texts, and the steered messages by text. */
const itemTexts = (events: EngineEvent[]) =>
  items(events).flatMap(({ event }) =>
    event.type === 'text' ? [event.text] : event.type === 'message' ? [`message: ${event.text}`] : [],
  );

test('claude: a steered message reported started before the turn ends still gets its own answer, not the next message', async () => {
  const { engine, events, ends } = await setup('claude');
  const first = engine.ask(USER, 'a', 'steer-started');
  await waitFor(saidWaiting(events));
  const steered = engine.ask(USER, 'a', 'pid', 'steer');
  const third = engine.ask(USER, 'a', 'resume');
  const answer = await first;
  expect(answer).toMatch(/^\d+$/);
  expect(await steered).toBe(answer);
  expect(await third).toBe('none');
  expect(ends().map((turn) => turn.text)).toEqual([answer, 'none']);
});

test.each([
  ['steer-race', 'singular'],
  ['steer-race', 'none'],
  ['steer-wait', 'singular'],
  ['steer-wait', 'none'],
])('claude: a turn (%s) whose results name the steered message as %s ends when it is answered', async (action, form) => {
  const { engine, events, ends } = await claudeWith([`--result-uuids=${form}`, '--quiet-start'], { turnTimeoutMs: 3000 });
  const first = engine.ask(USER, 'a', action);
  await waitFor(saidWaiting(events));
  expect((await engine.dispatch('a', 'pid', { mode: 'steer' })).delivery).toBe('steered');
  expect(await first).toMatch(action === 'steer-wait' ? /^got: pid$/ : /^\d+$/);
  expect(ends()).toHaveLength(1);
});

test('claude: with a cancelled approval, the steered message the CLI runs after does not turn the interruption into a success', async () => {
  const { engine, events, ends } = await setup('claude', true);
  engine.on((event) => {
    const asked = approvalAsked(event);
    if (asked) engine.resolveApproval(asked.id, { type: 'cancel' });
  });
  const first = engine.ask(USER, 'a', 'steer-go').catch((error: Error) => error.message);
  await waitFor(saidWaiting(events));
  const steered = engine.ask(USER, 'a', 'pid', 'steer').catch((error: Error) => error.message);
  expect(await first).toMatch(/interrupted/);
  expect(await steered).toMatch(/interrupted/);
  await engine.idle();
  expect(ends().map((turn) => turn.status)).toEqual(['interrupted']);
});

test('claude: a process that dies after taking a steered message in does not get it again', async () => {
  const { engine, events, ends } = await setup('claude');
  const first = engine.ask(USER, 'a', 'steer-die').catch((error: Error) => error.message);
  await waitFor(saidWaiting(events));
  const { delivery } = await engine.dispatch('a', 'pid', { mode: 'steer' });
  expect(delivery).toBe('steered');
  expect(await first).toMatch(/exited with code 3/);
  await engine.idle();
  expect(ends()).toHaveLength(1);
  expect(engine.snapshot().messages.at(-1)).toMatchObject({ text: 'pid', status: 'started', steered: true });
});

test('claude: a continuation that dies keeps the cost and tokens of the part that ended', async () => {
  const { engine, events, ends } = await setup('claude');
  const first = engine.ask(USER, 'a', 'steer-race').catch((error: Error) => error.message);
  await waitFor(saidWaiting(events));
  await engine.dispatch('a', 'die', { mode: 'steer' });
  expect(await first).toMatch(/exited/);
  expect(ends()[0]).toMatchObject({ status: 'failed', costUsd: 0.01, usage: { outputTokens: 20 } });
});

test('claude: a CLI without the lifecycle signals corrects the agent record to no steer', async () => {
  const { engine, events } = await claudeWith(['--no-lifecycle']);
  expect(engine.snapshot().agents[0]!.capabilities?.steer).toBe(true);
  await engine.ask(USER, 'a', 'pid');
  expect(engine.snapshot().agents[0]!.capabilities?.steer).toBe(false);
  void events;
});

describe.each(['claude', 'codex'])('%s: where a steered message goes in', (kind) => {
  test('its item comes before the answer, with the confirmation and the answer in one burst', async () => {
    const { engine, events } = await setup(kind);
    const first = engine.ask(USER, 'a', kind === 'claude' ? 'steer-wait' : 'steer-burst');
    await waitFor(saidWaiting(events));
    await engine.ask(USER, 'a', 'pid', 'steer');
    expect(await first).toBe('got: pid');
    expect(itemTexts(events)).toEqual(['waiting', 'message: pid', 'got: pid']);
  });
});

test('codex: a steer whose turn ends before the request is answered is not run again', async () => {
  const { engine, events, ends } = await setup('codex');
  const first = engine.ask(USER, 'a', 'steer-late');
  await waitFor(saidWaiting(events));
  expect((await engine.dispatch('a', 'pid', { mode: 'steer' })).delivery).toBe('steered');
  expect(await first).toBe('got: pid');
  await engine.idle();
  expect(ends()).toHaveLength(1);
  expect(itemTexts(events)).toEqual(['waiting', 'message: pid', 'got: pid']);
});

test('codex: a server that dies with a steer unanswered does not get it again', async () => {
  const { engine, events, ends } = await setup('codex');
  const first = engine.ask(USER, 'a', 'steer-die').catch((error: Error) => error.message);
  await waitFor(saidWaiting(events));
  expect((await engine.dispatch('a', 'pid', { mode: 'steer' })).delivery).toBe('steered');
  expect(await first).toMatch(/exited with code 3/);
  await engine.idle();
  expect(ends()).toHaveLength(1);
});

test.each(['stop', 'interrupt', 'remove'] as const)(
  'claude: a listener that acts (%s) on the first block of a two-block line does not break the reading of the line',
  async (action) => {
    const { engine, events } = await setup('claude');
    const pid = Number(await engine.ask(USER, 'a', 'pid'));
    const stops: Array<Promise<void>> = [];
    engine.on((event) => {
      if (event.type !== 'item' || event.record.event.type !== 'text' || event.record.event.text !== 'one') return;
      if (action === 'stop') stops.push(engine.stop());
      else if (action === 'interrupt') engine.interrupt('a');
      else engine.removeAgent('a');
    });
    const asked = engine.ask(USER, 'a', 'two-blocks').then(String, (error: Error) => `rejected: ${error.message}`);
    expect(await asked).toMatch(/^(two|rejected: .*)$/);
    await Promise.all(stops);
    await engine.stop();
    await waitFor(() => gone(pid));
    void events;
  },
);

test('claude: a continuation that dies does not hide the failure of the part before it', async () => {
  const { engine, events, ends } = await setup('claude');
  const first = engine.ask(USER, 'a', 'steer-401').catch((error: AgentFailure) => error);
  await waitFor(saidWaiting(events));
  await engine.dispatch('a', 'pid', { mode: 'steer' });
  const failure = await first;
  expect(failure).toBeInstanceOf(AgentFailure);
  expect((failure as AgentFailure).kind).toBe('permission');
  expect(ends()[0]).toMatchObject({ status: 'failed', failure: { kind: 'permission' }, costUsd: 0.01 });
});

test('codex: a steer taken in whose request is never answered does not take the next turn down', async () => {
  const engine = new Engine({ workDir: mkdtempSync(join(tmpdir(), 'strelay-')) });
  engines.push(engine);
  await engine.start();
  engine.addAgent({ name: 'a', adapter: adapters.codex!(), options: { requestTimeoutMs: { 'turn/steer': 300 } } });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  const pid = await engine.ask(USER, 'a', 'pid');
  const first = engine.ask(USER, 'a', 'steer-silent');
  await waitFor(saidWaiting(events));
  expect((await engine.dispatch('a', 'x', { mode: 'steer' })).delivery).toBe('steered');
  expect(await first).toBe('got it');
  // Longer than the request's time limit: nothing of it is left to fire.
  await new Promise((res) => setTimeout(res, 500));
  expect(await engine.ask(USER, 'a', 'pid')).toBe(pid);
});

test('codex: a refusal that came before the stop wins over the stop', async () => {
  const { engine, events } = await setup('codex');
  void engine.ask(USER, 'a', 'steer-refuse-note').catch(() => {});
  await waitFor(saidWaiting(events));
  let stopping: Promise<void> | undefined;
  engine.on((event) => {
    if (event.type === 'item' && event.record.event.type === 'text' && event.record.event.text === 'note') stopping ??= engine.stop();
  });
  const steered = engine.ask(USER, 'a', 'pid', 'steer').then(String, (error: Error) => `rejected: ${error.message}`);
  expect(await steered).toMatch(/^rejected: .*stopped/);
  await stopping;
  const message = events.flatMap((event) => (event.type === 'message' && event.record.text === 'pid' ? [event.record] : [])).at(-1);
  expect(message).toMatchObject({ status: 'dropped' });
  expect(message?.steered).toBeUndefined();
});

test('codex: a steer the server accepted but the turn never took in goes to the queue and runs next', async () => {
  const { engine, events, ends } = await setup('codex');
  const first = engine.ask(USER, 'a', 'steer-ack');
  await waitFor(saidWaiting(events));
  const steered = engine.ask(USER, 'a', 'pid', 'steer');
  expect(await first).toBe('first');
  expect(await steered).toMatch(/^\d+$/);
  expect(ends()).toHaveLength(2);
  expect(itemTexts(events)).not.toContain('message: pid');
});

/** An engine with agent `a` of `kind` on the fake CLI started with `flags`. */
async function forking(
  kind: string,
  flags: string[] = [],
  spec: { sessionId?: string; model?: string; options?: Record<string, unknown> } = {},
  options: { interruptGraceMs?: number } = {},
) {
  const engine = new Engine({ workDir: mkdtempSync(join(tmpdir(), 'strelay-')), ...options });
  engines.push(engine);
  await engine.start();
  const adapter =
    kind === 'claude'
      ? new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs'), ...flags])
      : new CodexAdapter(process.execPath, [fixture('fake-codex.mjs'), ...flags], false);
  engine.addAgent({ name: 'a', adapter, ...spec });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  return { engine, events };
}

const conversationsOf = (engine: Engine, agent: string) =>
  engine.snapshot().conversations.filter((conversation) => conversation.agent === agent);

test('claude: a fork resumes the original with --fork-session, and its own id comes in the first turn', async () => {
  const { engine, events } = await forking('claude');
  await engine.ask(USER, 'a', 'pid');
  engine.forkAgent('a', { name: 'b' });
  const before = events.length;
  const args = JSON.parse(await engine.ask(USER, 'b', 'args')) as string[];
  const resume = args.indexOf('--resume');
  expect(args.slice(resume, resume + 3)).toEqual(['--resume', 'session-1', '--fork-session']);
  // The copy's id was stored as the turn ran, with the record that says where it came from.
  const during = events.slice(before).filter((event) => event.type === 'conversation' || (event.type === 'agent' && event.record.name === 'b'));
  expect(during.find((event) => event.type === 'conversation')?.record).toMatchObject({
    agent: 'b',
    sessionId: 'session-1-fork',
    forkedFrom: { agent: 'a', sessionId: 'session-1' },
  });
  expect(engine.agentRecord('b')).toMatchObject({ sessionId: 'session-1-fork' });
  expect(engine.agentRecord('b')).not.toHaveProperty('forkFrom');
  expect(engine.agentRecord('a')!.sessionId).toBe('session-1');
  // Its next process continues the copy, not the original.
  engine.updateAgent('b', { role: 'again' });
  const again = JSON.parse(await engine.ask(USER, 'b', 'args')) as string[];
  expect(again).not.toContain('--fork-session');
  expect(again[again.indexOf('--resume') + 1]).toBe('session-1-fork');
});

test('claude: a line that names the conversation being copied is not taken as the copy\'s', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'strelay-'));
  const adapter = new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs'), '--leak-origin']);
  const session = adapter.open({
    agent: 'b',
    forkFrom: 'session-1',
    cwd: workDir,
    instructions: '',
    mcp: { name: 'relay', url: 'http://127.0.0.1:1/mcp/x' },
    workDir,
    options: {},
  });
  const reported: string[] = [];
  const result = await session.runTurn('pid', (event) => {
    if (event.type === 'session') reported.push(event.sessionId);
  });
  session.close();
  expect(reported).toEqual(['session-1-fork']);
  expect(result.sessionId).toBe('session-1-fork');
});

test.each(['claude', 'codex'])('%s: a fork of a conversation the CLI no longer has fails as lost, and the agent still waits to fork', async (kind) => {
  const { engine } = await forking(kind, [], { sessionId: 'missing' });
  engine.forkAgent('a', { name: 'b' });
  const failure = await engine.ask(USER, 'b', 'pid').catch((error: AgentFailure) => error);
  expect(failure).toBeInstanceOf(AgentFailure);
  expect(failure).toMatchObject({ kind: 'transport', sessionReusable: false });
  expect(engine.agentRecord('b')).toMatchObject({ forkFrom: { agent: 'a', sessionId: 'missing' } });
  expect(engine.agentRecord('b')!.sessionId).toBeUndefined();
  expect(conversationsOf(engine, 'b')).toEqual([]);
  // A reset gives the copy up and starts anew.
  engine.resetSession('b');
  expect(Number(await engine.ask(USER, 'b', 'pid'))).toBeGreaterThan(0);
});

test.each([
  ['claude', '--old-cli'],
  ['codex', '--no-fork'],
])('%s: a CLI that cannot fork corrects the agent record and fails for good', async (kind, flag) => {
  const { engine } = await forking(kind, [flag]);
  await engine.ask(USER, 'a', 'pid');
  engine.forkAgent('a', { name: 'b' });
  await expect(engine.ask(USER, 'b', 'pid')).rejects.toMatchObject({ kind: 'transport', sessionReusable: false });
  expect(engine.agentRecord('b')!.capabilities?.fork).toBe(false);
  // The next turn does not try to start anew in its place.
  await expect(engine.ask(USER, 'b', 'pid')).rejects.toMatchObject({ sessionReusable: false });
});

test.each([[[]], [['--fork-late']]])('codex: a fork is a thread of its own, with the model and policies given again (%j)', async (flags) => {
  const { engine } = await forking('codex', flags, { model: 'm1', options: { sandbox: 'workspace-write', effort: 'low' } });
  await engine.ask(USER, 'a', 'pid');
  engine.forkAgent('a', { name: 'b' });
  const thread = JSON.parse(await engine.ask(USER, 'b', 'thread')) as Record<string, unknown>;
  expect(thread).toMatchObject({ forkedFrom: 'thread-1', model: 'm1', sandbox: 'workspace-write', approvalPolicy: 'never' });
  expect(engine.agentRecord('b')!.sessionId).toBe('thread-1-fork');
  expect(engine.agentRecord('a')!.sessionId).toBe('thread-1');
  expect(conversationsOf(engine, 'b')).toMatchObject([{ sessionId: 'thread-1-fork', forkedFrom: { agent: 'a', sessionId: 'thread-1' } }]);
  // The totals the copy came with, before or after the answer, are not what its first turn spent.
  await engine.ask(USER, 'b', 'spend');
  expect(engine.snapshot().turns.at(-1)!.usage).toMatchObject({ inputTokens: 100, outputTokens: 10 });
});

test('codex: a fork with no count before its first turn, as from Codex 0.175.0, takes the copied thread\'s totals as its mark', async () => {
  const state = join(mkdtempSync(join(tmpdir(), 'strelay-')), 'counts.json');
  const { engine } = await forking('codex', ['--state', state, '--fork-silent']);
  await engine.ask(USER, 'a', 'spend');
  engine.forkAgent('a', { name: 'b' });
  await engine.ask(USER, 'b', 'spend');
  expect(engine.snapshot().turns.at(-1)!.usage).toMatchObject({ inputTokens: 100, outputTokens: 10 });
});

test('codex: a turn quiet while Codex retries says so, and still ends with its answer', async () => {
  const { engine, events } = await forking('codex');
  expect(await engine.ask(USER, 'a', 'retry')).toBe('ok');
  expect(items(events).map(({ event }) => event)).toContainEqual({
    type: 'notice',
    level: 'info',
    code: 'retrying',
    text: 'Reconnecting... 1/5 Selected model is at capacity.',
  });
  expect(engine.snapshot().turns.at(-1)).toMatchObject({ status: 'completed' });
});

test('claude: what one agent\'s CLI takes as a command is its own, also when the adapter serves a copy of it', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'strelay-'));
  const adapter = new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs')]);
  const base = { cwd: workDir, instructions: '', mcp: { name: 'relay', url: 'http://127.0.0.1:1/mcp/x' }, workDir, options: {} };
  const original = adapter.open({ ...base, agent: 'a' });
  const listed: Record<string, string[]> = {};
  await original.runTurn('pid', () => {});
  const copy = adapter.open({ ...base, agent: 'b', forkFrom: 'session-1', onCommands: (list) => (listed.b = list.map((c) => c.name)) });
  await copy.runTurn('pid', () => {});
  try {
    expect(listed.b).toContain('child-only');
    // The copy's init line did not teach the original's session its command.
    expect(original.runCommand!('/child-only', () => {})).toBeUndefined();
    const own = copy.runCommand!('/child-only', () => {});
    expect(own).toBeDefined();
    await own;
  } finally {
    original.close();
    copy.close();
  }
});

test.each(['claude', 'codex'])('%s: a conversation the CLI refuses to resume is neither titled nor used by the message', async (kind) => {
  const { engine } = await forking(kind, [], { sessionId: 'missing' });
  const before = engine.snapshot().conversations;
  expect(before).toMatchObject([{ sessionId: 'missing', used: 0 }]);
  await expect(engine.ask(USER, 'a', 'pid')).rejects.toMatchObject({ sessionReusable: false });
  expect(engine.snapshot().conversations).toEqual(before);
});

test('codex: a fork whose first turn in plan mode is refused leaves its new conversation untitled and unused', async () => {
  const { engine } = await forking('codex', ['--no-plan']);
  await engine.ask(USER, 'a', 'pid');
  engine.forkAgent('a', { name: 'b', interaction: 'plan' });
  await expect(engine.ask(USER, 'b', 'plan this')).rejects.toThrow();
  const copy = conversationsOf(engine, 'b');
  expect(copy).toMatchObject([{ sessionId: 'thread-1-fork', used: 0 }]);
  expect(copy[0]).not.toHaveProperty('title');
});

test.each(
  ['claude', 'codex'].flatMap((kind) => [10_000, 0].map((grace) => [kind, grace] as const)),
)('%s: a restored agent\'s process starts only once the removed one\'s is gone (grace %i ms)', async (kind, grace) => {
  const { engine, events } = await forking(kind, [], {}, { interruptGraceMs: grace });
  const old = Number(await engine.ask(USER, 'a', 'pid'));
  const hanging = engine.ask(USER, 'a', 'hang').catch(() => 'removed');
  await waitFor(() => turnsStarted(events).length === 2);
  engine.removeAgent('a');
  engine.restoreAgent('a', adapters[kind]!());
  let oldGoneAtOpen: boolean | undefined;
  const opened = engine.ask(USER, 'a', 'pid');
  engine.on((event) => {
    if (event.type === 'turn' && event.record.status === 'running' && oldGoneAtOpen === undefined) oldGoneAtOpen = gone(old);
  });
  expect(await hanging).toBe('removed');
  const now = Number(await opened);
  expect(now).not.toBe(old);
  expect(oldGoneAtOpen).toBe(true);
});

test.each(['claude', 'codex'])('%s: a stop while a restored agent waits resolves only once the old process is gone', async (kind) => {
  const { engine, events } = await forking(kind, [], {}, { interruptGraceMs: 0 });
  const old = Number(await engine.ask(USER, 'a', 'pid'));
  const hanging = engine.ask(USER, 'a', 'hang').catch(() => 'removed');
  await waitFor(() => turnsStarted(events).length === 2);
  engine.removeAgent('a');
  engine.restoreAgent('a', adapters[kind]!());
  const waiting = engine.ask(USER, 'a', 'pid').catch(() => 'dropped');
  await engine.stop();
  expect(gone(old)).toBe(true);
  expect(await hanging).toBe('removed');
  expect(await waiting).toBe('dropped');
});

test('claude: after the adapter kills its own process (plan mode left without leave), the next session opens only once it is gone', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'strelay-'));
  const pids = join(dir, 'pids.txt');
  const engine = new Engine({ workDir: dir, approvals: true, interruptGraceMs: 0 });
  engines.push(engine);
  await engine.start();
  const adapter = new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs'), '--leave-plan', '--ack-only-interrupt', '--pid-file', pids]);
  engine.addAgent({ name: 'a', adapter, interaction: 'plan' });
  await expect(engine.ask(USER, 'a', 'go')).rejects.toThrow(/not in plan mode/);
  const [killed] = readFileSync(pids, 'utf8').trim().split('\n').map(Number);
  let killedGoneAtStart: boolean | undefined;
  engine.on((event) => {
    if (event.type === 'turn' && event.record.status === 'running' && killedGoneAtStart === undefined) killedGoneAtStart = gone(killed!);
  });
  expect(engine.updateAgent('a', { interaction: 'default' })).toBe(true);
  const now = Number(await engine.ask(USER, 'a', 'pid'));
  expect(now).not.toBe(killed);
  expect(killedGoneAtStart).toBe(true);
});

describe.each(['claude', 'codex'])('%s: attachments', (kind) => {
  const PNG = new Uint8Array(Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
  const PDF = new TextEncoder().encode('%PDF-1.4\n%%EOF\n');

  /** An engine whose agent's CLI logs the input of every message it gets. */
  async function logged() {
    const log = join(scratch(), 'input.jsonl');
    const args = [fixture(kind === 'claude' ? 'fake-claude.mjs' : 'fake-codex.mjs'), `--input-log=${log}`];
    const engine = new Engine({ workDir: scratch() });
    engines.push(engine);
    await engine.start();
    engine.addAgent({
      name: 'a',
      adapter: kind === 'claude' ? new ClaudeAdapter(process.execPath, args) : new CodexAdapter(process.execPath, args, false),
    });
    const events: EngineEvent[] = [];
    engine.on((event) => events.push(event));
    const inputs = () =>
      readFileSync(log, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    const files = {
      image: engine.addAttachment({ name: 'cat.png', mimeType: 'image/png', data: PNG }),
      pdf: engine.addAttachment({ name: 'doc.pdf', mimeType: 'application/pdf', data: PDF }),
      text: engine.addAttachment({ name: 'notes.txt', mimeType: 'text/plain', data: new TextEncoder().encode('hi') }),
    };
    return { engine, events, inputs, files };
  }

  /** What the CLI got of one message: its text, and what came in the message itself. */
  function got(input: Record<string, unknown>): { text: string; inline: unknown[] } {
    if (kind === 'claude') {
      const [first, ...rest] = input.blocks as Array<Record<string, unknown>>;
      return { text: first!.text as string, inline: rest };
    }
    const [first, ...rest] = input.input as Array<Record<string, unknown>>;
    return { text: first!.text as string, inline: rest };
  }

  test('images (and PDFs in Claude) go in the message itself, the other files as paths', async () => {
    const { engine, inputs, files } = await logged();
    const pid = await engine.ask(USER, 'a', 'pid', 'queue', { attachments: [files.image.id, files.pdf.id, files.text.id] });
    expect(Number(pid)).toBeGreaterThan(0);
    const { text, inline } = got(inputs()[0]!);
    const image = expect.stringMatching(new RegExp(`${files.image.id}\\.png$`));
    if (kind === 'claude') {
      expect(inline).toEqual([
        { type: 'image', media_type: 'image/png', bytes: PNG.length, head: '89504e470d0a1a0a' },
        { type: 'document', media_type: 'application/pdf', bytes: PDF.length, head: Buffer.from(PDF.subarray(0, 8)).toString('hex') },
      ]);
    } else {
      expect(inline).toEqual([{ type: 'localImage', path: image }]);
    }
    const lines = text.split('\n');
    expect(lines[0]).toBe('[relay from=user kind=ask]');
    expect(lines.at(-1)).toBe('pid');
    const listed = lines.filter((line) => line.startsWith('- '));
    expect(listed).toEqual([
      ...(kind === 'codex' ? [expect.stringMatching(new RegExp(`^- "doc.pdf" \\(application/pdf, ${PDF.length} bytes\\): .*${files.pdf.id}\\.pdf$`))] : []),
      expect.stringMatching(new RegExp(`^- "notes.txt" \\(text/plain, 2 bytes\\): .*${files.text.id}\\.txt$`)),
    ]);
  });

  test('a steered message takes its image into the running turn', async () => {
    const { engine, events, inputs, files } = await logged();
    const first = engine.ask(USER, 'a', 'steer-wait');
    await waitFor(() => items(events).some(({ event }) => event.type === 'text' && event.text === 'waiting'));
    const { delivery } = await engine.dispatch('a', 'pid', { mode: 'steer', attachments: [files.image.id] });
    expect(delivery).toBe('steered');
    expect(await first).toBe('got: pid');
    const steered = inputs()[1]!;
    if (kind === 'claude') expect(steered.during).toBe(true);
    else expect(steered.method).toBe('turn/steer');
    const { text, inline } = got(steered);
    expect(text.split('\n').at(-1)).toBe('pid');
    expect(inline).toEqual(
      kind === 'claude'
        ? [{ type: 'image', media_type: 'image/png', bytes: PNG.length, head: '89504e470d0a1a0a' }]
        : [{ type: 'localImage', path: expect.stringMatching(new RegExp(`${files.image.id}\\.png$`)) }],
    );
    expect(turnsStarted(events)).toHaveLength(1);
  });
});

test('claude: an attachment that cannot be read fails the turn instead of rejecting', async () => {
  const dir = scratch();
  const session = adapters.claude!().open({
    agent: 'a',
    cwd: dir,
    instructions: '',
    mcp: { name: 'relay', url: '' },
    workDir: dir,
    options: {},
  });
  try {
    const missing = { id: '0'.repeat(32), kind: 'image' as const, name: 'x.png', mimeType: 'image/png', size: 1, path: join(dir, 'missing.png') };
    const result = await session.runTurn('pid', () => {}, [missing]);
    expect(result).toMatchObject({ isError: true, failure: { kind: 'unknown' } });
    expect(result.text).toMatch(/could not read an attachment/);
    // Into a turn that takes messages: the steer is refused for the attachment, not for want of a turn.
    const texts: string[] = [];
    const running = session.runTurn('steer-wait', (event) => event.type === 'text' && texts.push(event.text));
    await waitFor(() => texts.includes('waiting'));
    expect(await session.steer!('pid', '1', [missing])).toBe(false);
    expect(await session.steer!('pid', '2')).toBe(true);
    expect((await running).text).toBe('got: pid');
  } finally {
    session.close();
    await session.exited;
  }
});

test('codex: a server that refuses image inputs fails that message, and the next ones send images as paths', async () => {
  const log = join(scratch(), 'input.jsonl');
  const engine = new Engine({ workDir: scratch() });
  engines.push(engine);
  await engine.start();
  engine.addAgent({
    name: 'a',
    adapter: new CodexAdapter(process.execPath, [fixture('fake-codex.mjs'), '--no-images', `--input-log=${log}`], false),
  });
  const image = engine.addAttachment({ name: 'cat.png', mimeType: 'image/png', data: new Uint8Array(Buffer.from('89504e470d0a1a0a', 'hex')) });
  await expect(engine.ask(USER, 'a', 'pid', 'queue', { attachments: [image.id] })).rejects.toThrow(/does not take images/);
  expect(engine.agentRecord('a')!.capabilities!.attachments).toEqual({ images: false, files: [], steer: false });
  expect(Number(await engine.ask(USER, 'a', 'pid', 'queue', { attachments: [image.id] }))).toBeGreaterThan(0);
  const last = JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1)!) as { input: Array<{ type: string; text?: string }> };
  expect(last.input.map((item) => item.type)).toEqual(['text']);
  expect(last.input[0]!.text).toContain(`${image.id}.png`);
});

test.each(['claude', 'codex'])('%s: one adapter in two engines sends each its own attachments', async (kind) => {
  const log = join(scratch(), 'input.jsonl');
  const args = [fixture(kind === 'claude' ? 'fake-claude.mjs' : 'fake-codex.mjs'), `--input-log=${log}`];
  const adapter = kind === 'claude' ? new ClaudeAdapter(process.execPath, args) : new CodexAdapter(process.execPath, args, false);
  // Told apart by their size.
  const pngOf = (n: number) => new Uint8Array([...Buffer.from('89504e470d0a1a0a', 'hex'), ...new Uint8Array(n)]);
  const sent: string[] = [];
  for (const n of [1, 2]) {
    const engine = new Engine({ workDir: scratch() });
    engines.push(engine);
    await engine.start();
    engine.addAgent({ name: 'a', adapter });
    const image = engine.addAttachment({ name: `${n}.png`, mimeType: 'image/png', data: pngOf(n) });
    sent.push(image.id);
    await engine.ask(USER, 'a', 'pid', 'queue', { attachments: [image.id] });
  }
  const inputs = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, any>);
  if (kind === 'claude') {
    expect(inputs.map((input) => input.blocks[1].bytes)).toEqual([9, 10]);
  } else {
    expect(inputs.map((input) => input.input[1].path)).toEqual([
      expect.stringMatching(new RegExp(`${sent[0]}\\.png$`)),
      expect.stringMatching(new RegExp(`${sent[1]}\\.png$`)),
    ]);
  }
});
