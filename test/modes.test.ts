import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { ClaudeAdapter } from '../src/adapters/claude.ts';
import { CodexAdapter } from '../src/adapters/codex.ts';
import { Engine } from '../src/engine.ts';
import {
  RUN_MODES,
  USER,
  type AdapterCapabilities,
  type AgentAdapter,
  type AgentRecord,
  type AgentSpec,
  type EngineEvent,
  type RunMode,
  type SessionInput,
  type TextDelta,
} from '../src/types.ts';
import { approvalAsked, approvalsAsked, items, turnsEnded, turnsStarted } from './helpers.ts';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const claude = (...extra: string[]) => new ClaudeAdapter(process.execPath, [fixture('fake-claude.mjs'), ...extra]);
const codex = (...extra: string[]) => new CodexAdapter(process.execPath, [fixture('fake-codex.mjs'), ...extra], false);

const engines: Engine[] = [];
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.stop();
});

async function setup(agent: Omit<AgentSpec, 'name'> & { name?: string }, approvals = false) {
  const engine = new Engine({ workDir: mkdtempSync(join(tmpdir(), 'strelay-')), approvals });
  engines.push(engine);
  await engine.start();
  engine.addAgent({ name: 'a', ...agent });
  const events: EngineEvent[] = [];
  engine.on((event) => events.push(event));
  const deltas: TextDelta[] = [];
  engine.onDelta((delta) => deltas.push(delta));
  return { engine, events, deltas };
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !check(); i++) await new Promise((res) => setTimeout(res, 10));
  expect(check()).toBe(true);
}

const record = (engine: Engine, name = 'a'): AgentRecord => engine.snapshot().agents.find((agent) => agent.name === name)!;
const argsOf = async (engine: Engine, name = 'a') => (JSON.parse(await engine.ask(USER, name, 'args')) as string[]).join(' ');
/** The value that follows `flag` in a command line, if any. */
const flag = (args: string, name: string) => new RegExp(`${name} (\\S+)`).exec(args)?.[1];

/** Adapter that records what each session was opened with, and declares `capabilities`. */
function recorder(capabilities: AdapterCapabilities) {
  const opens: SessionInput[] = [];
  const adapter: AgentAdapter = {
    kind: 'fake',
    capabilities,
    open(input) {
      opens.push(input);
      return {
        alive: true,
        async runTurn() {
          return { text: 'ok', isError: false };
        },
        interrupt() {},
        close() {},
      };
    },
  };
  return { adapter, opens };
}

describe('claude: modes', () => {
  test('each run mode is a permission mode, and the options give way to it', async () => {
    const expected: Record<RunMode, string> = {
      'approval-required': 'default',
      'auto-accept-edits': 'acceptEdits',
      auto: 'auto',
      'full-access': 'bypassPermissions',
    };
    for (const mode of RUN_MODES) {
      const { engine } = await setup({ adapter: claude(), mode, options: { permissionMode: 'dontAsk' } });
      const args = await argsOf(engine);
      expect(flag(args, '--permission-mode')).toBe(expected[mode]);
      expect(args.includes('--allow-dangerously-skip-permissions')).toBe(mode === 'full-access');
      expect(record(engine)).toMatchObject({ mode, status: { mode, interaction: 'default', permissionMode: expected[mode] } });
    }
    // Without a mode, the options decide as before, and nothing is said in the shared terms.
    const { engine } = await setup({ adapter: claude(), options: { permissionMode: 'acceptEdits' } });
    expect(flag(await argsOf(engine), '--permission-mode')).toBe('acceptEdits');
    expect(record(engine).status).not.toHaveProperty('mode');
  });

  test('plan mode starts the CLI in plan, whatever the run mode', async () => {
    const { engine } = await setup({ adapter: claude(), mode: 'full-access', interaction: 'plan' });
    const args = await argsOf(engine);
    expect(flag(args, '--permission-mode')).toBe('plan');
    expect(args).toContain('--allow-dangerously-skip-permissions');
    expect(record(engine).status).toMatchObject({ mode: 'full-access', interaction: 'plan', permissionMode: 'plan' });
    // `default` keeps an options' plan mode out.
    const other = await setup({ adapter: claude(), interaction: 'default', options: { permissionMode: 'plan' } });
    expect(flag(await argsOf(other.engine), '--permission-mode')).toBeUndefined();
  });

  test('an approved plan goes on in the run mode, and the record leaves plan mode', async () => {
    for (const [mode, after] of [
      ['auto-accept-edits', 'acceptEdits'],
      ['full-access', 'bypassPermissions'],
      ['approval-required', 'default'],
    ] as const) {
      const { engine, events } = await setup({ adapter: claude(), mode, interaction: 'plan' }, true);
      engine.on((event) => {
        const asked = approvalAsked(event);
        if (asked) engine.resolveApproval(asked.id, { type: 'accept' });
      });
      expect(await engine.ask(USER, 'a', 'plan')).toBe(`executed in ${after}`);
      expect(approvalsAsked(events).map((request) => request.tool)).toEqual(['ExitPlanMode']);
      // The plan comes as an item of its own, before the request to carry it out.
      const plan = items(events).find((item) => item.event.type === 'plan')!;
      expect(plan.event).toEqual({ type: 'plan', text: '# Plan\n1. Write the file', id: 'tool-plan:plan' });
      expect(plan.id).toBeLessThan(items(events).find((item) => item.event.type === 'tool_use')!.id);
      expect(record(engine)).toMatchObject({ mode, interaction: 'default', status: { mode, interaction: 'default' } });
      // The same process, and a new one, carry on outside plan mode.
      expect(await engine.ask(USER, 'a', 'mode')).toBe(after);
      expect(engine.updateAgent('a', { role: 'reopened' })).toBe(true);
      expect(flag(await argsOf(engine), '--permission-mode')).toBe(after);
    }
  });

  test('a declined plan stays in plan mode', async () => {
    const { engine } = await setup({ adapter: claude(), mode: 'auto-accept-edits', interaction: 'plan' }, true);
    engine.on((event) => {
      const asked = approvalAsked(event);
      if (asked) engine.resolveApproval(asked.id, { type: 'decline', message: 'not yet' });
    });
    expect(await engine.ask(USER, 'a', 'plan')).toBe('denied: not yet');
    expect(record(engine)).toMatchObject({ interaction: 'plan', status: { interaction: 'plan' } });
    expect(await engine.ask(USER, 'a', 'mode')).toBe('plan');
  });

  test('a mode the CLI does not start in is taken off the agent, which then runs approval-required', async () => {
    const { engine } = await setup({ adapter: claude('--refuse-mode=auto'), mode: 'auto' });
    expect(await engine.ask(USER, 'a', 'mode')).toBe('default');
    expect(record(engine).status).toMatchObject({ mode: 'approval-required', permissionMode: 'default' });
    expect(record(engine).capabilities?.modes).toEqual(['approval-required', 'auto-accept-edits', 'full-access']);
    // The request stays as asked.
    expect(record(engine).mode).toBe('auto');
    expect(engine.updateAgent('a', { role: 'reopened' })).toBe(true);
    expect(flag(await argsOf(engine), '--permission-mode')).toBe('default');
  });

  test('changing the mode keeps the conversation and is refused in the middle of a turn', async () => {
    const { engine } = await setup({ adapter: claude(), mode: 'approval-required' }, true);
    await engine.ask(USER, 'a', 'pid');
    let pending: number | undefined;
    engine.on((event) => {
      const asked = approvalAsked(event);
      if (asked) pending = asked.id;
    });
    // An approval is pending: the turn is running, so the mode cannot change under it.
    const going = engine.ask(USER, 'a', 'go');
    await waitFor(() => pending !== undefined);
    expect(engine.updateAgent('a', { mode: 'full-access' })).toBe(false);
    engine.resolveApproval(pending!, { type: 'accept' });
    expect(await going).toBe('ran');

    expect(engine.updateAgent('a', { mode: 'full-access' })).toBe(true);
    // What was said of the old mode no longer holds.
    expect(record(engine).status).not.toHaveProperty('mode');
    const args = await argsOf(engine);
    expect(flag(args, '--permission-mode')).toBe('bypassPermissions');
    expect(flag(args, '--resume')).toBe('session-1');
    expect(record(engine)).toMatchObject({ mode: 'full-access', status: { mode: 'full-access' } });

    expect(engine.updateAgent('a', { mode: null })).toBe(true);
    expect(record(engine)).not.toHaveProperty('mode');
    expect(flag(await argsOf(engine), '--permission-mode')).toBeUndefined();
    expect(() => engine.updateAgent('a', { mode: 'reckless' as RunMode })).toThrow(/unknown mode/);
  });
});

describe('codex: modes', () => {
  test('each run mode is a policy, a sandbox and a reviewer, stated every turn', async () => {
    const expected: Record<RunMode, object> = {
      'approval-required': { approvalPolicy: 'untrusted', sandboxPolicy: { type: 'readOnly' }, approvalsReviewer: 'user' },
      'auto-accept-edits': { approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite' }, approvalsReviewer: 'user' },
      auto: { approvalPolicy: 'on-request', sandboxPolicy: { type: 'workspaceWrite' }, approvalsReviewer: 'auto_review' },
      'full-access': { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' }, approvalsReviewer: 'user' },
    };
    const sandboxes: Record<RunMode, string> = {
      'approval-required': 'read-only',
      'auto-accept-edits': 'workspace-write',
      auto: 'workspace-write',
      'full-access': 'danger-full-access',
    };
    for (const mode of RUN_MODES) {
      // Without a host too: the mode is not changed under it.
      const { engine } = await setup({ adapter: codex(), mode, options: { sandbox: 'read-only', approvalPolicy: 'untrusted' } });
      for (let turn = 0; turn < 2; turn++) expect(JSON.parse(await engine.ask(USER, 'a', 'policy'))).toEqual(expected[mode]);
      const thread = JSON.parse(await engine.ask(USER, 'a', 'thread'));
      expect(thread).toMatchObject({ sandbox: sandboxes[mode], approvalsReviewer: (expected[mode] as { approvalsReviewer: string }).approvalsReviewer });
      // No plan mode asked: the experimental API stays off.
      expect(thread.experimental).toBe(false);
      expect(record(engine)).toMatchObject({ mode, status: { mode, interaction: 'default' } });
    }
  });

  test('plan mode writes a plan in pieces and an item, and a turn in default mode leaves it', async () => {
    const { engine, events, deltas } = await setup({ adapter: codex(), mode: 'auto-accept-edits', interaction: 'plan' });
    expect(await engine.ask(USER, 'a', 'write hello.txt')).toBe('# Plan\n1. write hello.txt');
    const policy = JSON.parse(await engine.ask(USER, 'a', 'policy'));
    expect(policy.collaborationMode).toEqual({
      mode: 'plan',
      settings: { model: 'fake-model', reasoning_effort: 'medium', developer_instructions: null },
    });
    expect(deltas.filter((delta) => delta.kind === 'plan').map((delta) => delta.text).join('')).toBe('# Plan\n1. write hello.txt');
    const plans = items(events).filter((item) => item.event.type === 'plan');
    expect(plans[0]!.event).toEqual({ type: 'plan', text: '# Plan\n1. write hello.txt', id: 'plan-turn-1' });
    // Nothing else is said in plan mode.
    expect(items(events).filter((item) => item.event.type === 'text' && item.turn === plans[0]!.turn)).toEqual([]);
    expect(record(engine).status).toMatchObject({ interaction: 'plan' });

    expect(engine.updateAgent('a', { interaction: 'default' })).toBe(true);
    const thread = JSON.parse(await engine.ask(USER, 'a', 'thread'));
    expect(thread).toMatchObject({ experimental: true, threadMode: 'default' });
    expect(JSON.parse(await engine.ask(USER, 'a', 'policy')).collaborationMode.mode).toBe('default');
    expect(record(engine)).toMatchObject({ interaction: 'default', status: { interaction: 'default' } });
  });

  test('a plan interrupted midway ends as interrupted, without a plan item', async () => {
    const { engine, events } = await setup({ adapter: codex(), interaction: 'plan' });
    const hanging = engine.ask(USER, 'a', 'hang');
    const failure = expect(hanging).rejects.toThrow(/interrupted/);
    await waitFor(() => turnsStarted(events).length === 1);
    await new Promise((res) => setTimeout(res, 100));
    expect(engine.interrupt('a')).toBe(1);
    await failure;
    expect(turnsEnded(events).at(-1)).toMatchObject({ status: 'interrupted' });
    expect(items(events).filter((item) => item.event.type === 'plan')).toEqual([]);
    // Still in plan mode for the next turn.
    expect(await engine.ask(USER, 'a', 'next')).toBe('# Plan\n1. next');
  });

  test('two agents on one adapter keep their own modes', async () => {
    const adapter = codex();
    const { engine } = await setup({ adapter, interaction: 'plan', mode: 'full-access' });
    engine.addAgent({ name: 'b', adapter, mode: 'approval-required' });
    const [a, b] = await Promise.all([engine.ask(USER, 'a', 'pid'), engine.ask(USER, 'b', 'thread')]);
    expect(a).toBe('# Plan\n1. pid');
    expect(JSON.parse(await engine.ask(USER, 'a', 'thread'))).toMatchObject({ experimental: true, sandbox: 'danger-full-access' });
    expect(JSON.parse(b)).toMatchObject({ experimental: false, sandbox: 'read-only', approvalsReviewer: 'user' });
    expect(JSON.parse(await engine.ask(USER, 'b', 'policy'))).toMatchObject({ approvalPolicy: 'untrusted' });
    expect(record(engine, 'a').status).toMatchObject({ mode: 'full-access', interaction: 'plan' });
    expect(record(engine, 'b').status).toMatchObject({ mode: 'approval-required', interaction: 'default' });
  });

  test('a Codex without the reviewer or the plan mode has them taken off the agent', async () => {
    const { engine } = await setup({ adapter: codex('--no-reviewer'), mode: 'auto' });
    await expect(engine.ask(USER, 'a', 'policy')).rejects.toThrow(/auto_review/);
    expect(record(engine).capabilities?.modes).toEqual(['approval-required', 'auto-accept-edits', 'full-access']);
    expect(engine.updateAgent('a', { role: 'reopened' })).toBe(true);
    expect(JSON.parse(await engine.ask(USER, 'a', 'policy'))).toMatchObject({ approvalPolicy: 'untrusted', approvalsReviewer: 'user' });
    expect(record(engine).status).toMatchObject({ mode: 'approval-required' });

    const other = await setup({ adapter: codex('--no-plan'), interaction: 'plan' });
    await expect(other.engine.ask(USER, 'a', 'pid')).rejects.toThrow(/collaborationMode/);
    expect(record(other.engine).capabilities?.planMode).toBe(false);
    expect(other.engine.updateAgent('a', { role: 'reopened' })).toBe(true);
    // Plan mode is not offered anymore: the agent runs out of it, and says so.
    expect(await other.engine.ask(USER, 'a', 'pid')).toMatch(/^\d+$/);
    expect(record(other.engine)).toMatchObject({ interaction: 'plan', status: { interaction: 'default' } });
  });
});

describe('engine: modes', () => {
  test('a run mode the adapter does not offer runs as approval-required', async () => {
    const { adapter, opens } = recorder({ modes: ['approval-required', 'full-access'], planMode: false });
    const { engine } = await setup({ adapter, mode: 'auto', interaction: 'plan' });
    await engine.ask(USER, 'a', 'hi');
    expect(opens[0]).toMatchObject({ mode: 'approval-required' });
    // No plan mode to switch: no interaction mode either.
    expect(opens[0]!.interaction).toBeUndefined();
    expect(engine.updateAgent('a', { mode: 'full-access', interaction: null })).toBe(true);
    await engine.ask(USER, 'a', 'hi');
    expect(opens[1]!.mode).toBe('full-access');
    expect(opens[1]!.interaction).toBeUndefined();
  });

  test('an adapter that declares no modes gets none and goes by its options', async () => {
    const { adapter, opens } = recorder({});
    const { engine } = await setup({ adapter, mode: 'full-access', options: { x: 1 } });
    await engine.ask(USER, 'a', 'hi');
    expect(opens[0]!.mode).toBeUndefined();
    expect(opens[0]!.options).toEqual({ x: 1 });
    expect(record(engine).mode).toBe('full-access');
  });

  test('a mode that does not exist is refused', async () => {
    const { adapter } = recorder({});
    const { engine } = await setup({ adapter });
    expect(() => engine.addAgent({ name: 'b', adapter, mode: 'yolo' as RunMode })).toThrow(/unknown mode/);
    expect(() => engine.addAgent({ name: 'c', adapter, interaction: 'think' as 'plan' })).toThrow(/unknown interaction/);
    expect(engine.hasAgent('b')).toBe(false);
  });

  test('the CLI leaving plan mode in a turn changes the record, not in another turn', async () => {
    let leave: (() => void) | undefined;
    const adapter: AgentAdapter = {
      kind: 'fake',
      capabilities: { planMode: true, modes: ['approval-required'] },
      open: () => ({
        alive: true,
        runTurn(prompt, onEvent) {
          if (prompt.endsWith('late')) {
            leave = () => onEvent({ type: 'interaction', interaction: 'default' });
            return Promise.resolve({ text: 'ok', isError: false });
          }
          onEvent({ type: 'interaction', interaction: 'default' });
          return Promise.resolve({ text: 'ok', isError: false });
        },
        interrupt() {},
        close() {},
      }),
    };
    const { engine } = await setup({ adapter, interaction: 'plan' });
    await engine.ask(USER, 'a', 'late');
    leave!();
    expect(record(engine).interaction).toBe('plan');
    await engine.ask(USER, 'a', 'now');
    expect(record(engine)).toMatchObject({ interaction: 'default', status: { interaction: 'default' } });
    // Not part of the conversation: no item.
    expect(engine.snapshot().items).toEqual([]);
  });
});
