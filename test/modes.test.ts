import { existsSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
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
/** Every value that follows `name` in a command line, in order: all of them count, not the first. */
const flag = (args: string, name: string) =>
  [...args.matchAll(new RegExp(`(?:^| )${name}(?:=| )(\\S+)`, 'g'))].map((match) => match[1]);
/** How many times a switch appears. */
const count = (args: string, name: string) => args.split(' ').filter((arg) => arg === name).length;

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
      expect(flag(args, '--permission-mode')).toEqual([expected[mode]]);
      expect(count(args, '--allow-dangerously-skip-permissions')).toBe(mode === 'full-access' ? 1 : 0);
      expect(count(args, '--dangerously-skip-permissions')).toBe(0);
      expect(record(engine)).toMatchObject({ mode, status: { mode, interaction: 'default', permissionMode: expected[mode] } });
    }
    // Without a mode, the options decide as before, and nothing is said in the shared terms.
    const { engine } = await setup({ adapter: claude(), options: { permissionMode: 'acceptEdits' } });
    expect(flag(await argsOf(engine), '--permission-mode')).toEqual(['acceptEdits']);
    expect(record(engine).status).not.toHaveProperty('mode');
  });

  test('plan mode starts the CLI in plan, whatever the run mode', async () => {
    const { engine } = await setup({ adapter: claude(), mode: 'full-access', interaction: 'plan' });
    const args = await argsOf(engine);
    // Plan and nothing else: nothing that lets the CLI skip its questions, even later.
    expect(flag(args, '--permission-mode')).toEqual(['plan']);
    expect(count(args, '--allow-dangerously-skip-permissions')).toBe(0);
    expect(count(args, '--dangerously-skip-permissions')).toBe(0);
    expect(await engine.ask(USER, 'a', 'mode')).toBe('plan');
    expect(record(engine).status).toMatchObject({ mode: 'full-access', interaction: 'plan', permissionMode: 'plan' });
    // `default` keeps an options' plan mode out.
    const other = await setup({ adapter: claude(), interaction: 'default', options: { permissionMode: 'plan' } });
    expect(flag(await argsOf(other.engine), '--permission-mode')).toEqual([]);
  });

  test('an approved plan goes on in the run mode, and the record leaves plan mode', async () => {
    // full-access goes on asking (default) after a plan, in that turn: bypassPermissions only with a process opened
    // out of plan, which the next turn opens, since the session is not in the mode the agent runs with.
    for (const [mode, after, next, reopened] of [
      ['auto-accept-edits', 'acceptEdits', 'acceptEdits', 'acceptEdits'],
      ['full-access', 'default', 'bypassPermissions', 'bypassPermissions'],
      ['approval-required', 'default', 'default', 'default'],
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
      expect(record(engine)).toMatchObject({ mode, interaction: 'default', status: { interaction: 'default' } });
      // The next turn, and a new process, carry on outside plan mode.
      expect(await engine.ask(USER, 'a', 'mode')).toBe(next);
      expect(engine.updateAgent('a', { role: 'reopened' })).toBe(true);
      expect(flag(await argsOf(engine), '--permission-mode')).toEqual([reopened]);
    }
    // Three CLIs, each opened three times (the next turn reopens out of plan): slow under a full run.
  }, 20_000);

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
    expect(flag(await argsOf(engine), '--permission-mode')).toEqual(['default']);
  });

  test('two modes the CLI turns out not to offer both stay off', async () => {
    const { engine } = await setup({ adapter: claude('--refuse-mode=auto', '--refuse-mode=bypassPermissions'), mode: 'auto' });
    expect(await engine.ask(USER, 'a', 'mode')).toBe('default');
    expect(engine.updateAgent('a', { mode: 'full-access' })).toBe(true);
    expect(await engine.ask(USER, 'a', 'mode')).toBe('default');
    expect(record(engine).capabilities?.modes).toEqual(['approval-required', 'auto-accept-edits']);
    expect(engine.updateAgent('a', { mode: 'auto' })).toBe(true);
    // Not offered anymore: the floor, not auto again.
    expect(flag(await argsOf(engine), '--permission-mode')).toEqual(['default']);
  });

  test('changing the mode keeps the conversation and is refused in the middle of a turn', async () => {
    const { engine } = await setup({ adapter: claude(), mode: 'approval-required' }, true);
    await engine.ask(USER, 'a', 'pid');
    let pending: number | undefined;
    engine.on((event) => {
      const asked = approvalAsked(event);
      if (asked) pending = asked.id;
    });
    // An approval is pending: the turn is running, so the mode does not change under it. It is kept for the
    // turn's end (0.19): the turn still asks, in the mode it began in, and is not stopped.
    const going = engine.ask(USER, 'a', 'go');
    await waitFor(() => pending !== undefined);
    expect(engine.updateAgent('a', { mode: 'full-access' })).toBe(true);
    expect(record(engine)).toMatchObject({ mode: 'approval-required', busy: true, pendingUpdate: { mode: 'full-access' } });
    engine.resolveApproval(pending!, { type: 'accept' });
    expect(await going).toBe('ran');
    await engine.idle();
    expect(record(engine)).not.toHaveProperty('pendingUpdate');
    expect(record(engine).mode).toBe('full-access');
    // What was said of the old mode no longer holds.
    expect(record(engine).status).not.toHaveProperty('mode');
    const args = await argsOf(engine);
    expect(flag(args, '--permission-mode')).toEqual(['bypassPermissions']);
    expect(flag(args, '--resume')).toEqual(['session-1']);
    expect(record(engine)).toMatchObject({ mode: 'full-access', status: { mode: 'full-access' } });

    expect(engine.updateAgent('a', { mode: null })).toBe(true);
    expect(record(engine)).not.toHaveProperty('mode');
    expect(flag(await argsOf(engine), '--permission-mode')).toEqual([]);
    expect(() => engine.updateAgent('a', { mode: 'reckless' as RunMode })).toThrow(/unknown mode/);
    // Four processes of the fake CLI in a row: seconds under the load of the whole run.
  }, 30_000);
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
    const { engine, events, deltas } = await setup({ adapter: codex(), interaction: 'plan' });
    const hanging = engine.ask(USER, 'a', 'hang');
    const failure = expect(hanging).rejects.toThrow(/interrupted/);
    // Interrupted once the plan is under way, not before.
    await waitFor(() => deltas.some((delta) => delta.kind === 'plan'));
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
    // In plan mode nothing runs outside a read-only sandbox, whatever the mode; the mode's policy stays.
    expect(JSON.parse(await engine.ask(USER, 'a', 'thread'))).toMatchObject({
      experimental: true,
      sandbox: 'read-only',
      approvalPolicy: 'never',
    });
    expect(JSON.parse(await engine.ask(USER, 'a', 'policy'))).toMatchObject({ approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly' } });
    expect(JSON.parse(b)).toMatchObject({ experimental: false, sandbox: 'read-only', approvalsReviewer: 'user' });
    expect(JSON.parse(await engine.ask(USER, 'b', 'policy'))).toMatchObject({ approvalPolicy: 'untrusted' });
    expect(record(engine, 'a').status).toMatchObject({ mode: 'full-access', interaction: 'plan' });
    expect(record(engine, 'b').status).toMatchObject({ mode: 'approval-required', interaction: 'default' });
    // Back to default, the mode's sandbox holds again.
    expect(engine.updateAgent('a', { interaction: 'default' })).toBe(true);
    expect(JSON.parse(await engine.ask(USER, 'a', 'policy'))).toMatchObject({ sandboxPolicy: { type: 'dangerFullAccess' } });
  });

  test('a Codex without the reviewer or the plan mode has them taken off the agent', async () => {
    // Refused in turn/start: the turn runs again at the floor, and so do the next ones, in the same process.
    const { engine } = await setup({ adapter: codex('--no-reviewer=turn'), mode: 'auto' });
    const floor = { approvalPolicy: 'untrusted', sandboxPolicy: { type: 'readOnly' }, approvalsReviewer: 'user' };
    const pid = await engine.ask(USER, 'a', 'pid');
    expect(JSON.parse(await engine.ask(USER, 'a', 'policy'))).toEqual(floor);
    expect(await engine.ask(USER, 'a', 'pid')).toBe(pid);
    expect(record(engine).capabilities?.modes).toEqual(['approval-required', 'auto-accept-edits', 'full-access']);
    expect(record(engine).status).toMatchObject({ mode: 'approval-required', permissionMode: 'read-only, untrusted' });

    // Both refused in one turn/start, one after the other: the turn fails (it was to be a plan) and
    // the record says the truth right away; out of plan mode, the floor runs.
    const both = await setup({ adapter: codex('--no-reviewer=turn', '--no-plan'), mode: 'auto', interaction: 'plan' });
    await expect(both.engine.ask(USER, 'a', 'pid')).rejects.toThrow(/no plan mode/);
    expect(record(both.engine)).toMatchObject({
      capabilities: { planMode: false, modes: ['approval-required', 'auto-accept-edits', 'full-access'] },
      status: { mode: 'approval-required', interaction: 'plan' },
    });
    expect(both.engine.updateAgent('a', { interaction: 'default' })).toBe(true);
    expect(JSON.parse(await both.engine.ask(USER, 'a', 'policy'))).toEqual(floor);

    // Refused in thread/resume: not a lost conversation, the session opens at the floor.
    const resumed = await setup({ adapter: codex('--no-reviewer'), mode: 'auto', sessionId: 'thread-9' });
    expect(JSON.parse(await resumed.engine.ask(USER, 'a', 'thread'))).toMatchObject({ approvalsReviewer: 'user', sandbox: 'read-only' });
    expect(resumed.engine.sessions()).toEqual({ a: 'thread-9' });
    expect(record(resumed.engine).capabilities?.modes).not.toContain('auto');

  });

  test('a plan the CLI refuses never turns into carrying out: every turn fails until interaction leaves plan', async () => {
    for (const adapter of [codex('--no-plan'), claude('--refuse-mode=plan')]) {
      const { engine, events } = await setup({ adapter, mode: 'full-access', interaction: 'plan' });
      // The first turn fails as soon as the CLI says it is not planning (the Claude CLI may have
      // read the prompt by then: the window is its own to guard, as it asks before writing).
      await expect(engine.ask(USER, 'a', 'mode')).rejects.toThrow(/(no|not in) plan mode.*agent\.update/);
      // The next ones never reach the CLI.
      const said = items(events).length;
      await expect(engine.ask(USER, 'a', 'mode')).rejects.toThrow(/no plan mode.*agent\.update/);
      expect(items(events)).toHaveLength(said);
      for (const turn of turnsEnded(events)) expect(turn.failure).toEqual({ kind: 'permission', sessionReusable: true });
      expect(record(engine)).toMatchObject({ interaction: 'plan', capabilities: { planMode: false }, status: { interaction: 'plan' } });
      // Asked for by the user, it runs with the access the mode gives.
      expect(engine.updateAgent('a', { interaction: 'default' })).toBe(true);
      const answer = await engine.ask(USER, 'a', adapter instanceof ClaudeAdapter ? 'mode' : 'policy');
      expect(adapter instanceof ClaudeAdapter ? answer : JSON.parse(answer).sandboxPolicy).toEqual(
        adapter instanceof ClaudeAdapter ? 'bypassPermissions' : { type: 'dangerFullAccess' },
      );
    }
  });
});

describe('claude: plan mode followed as the CLI reports it', () => {
  test('the CLI saying it left plan mode before the prompt ends the turn as not planning', async () => {
    const { engine, events } = await setup({ adapter: claude('--plan-then-default'), mode: 'full-access', interaction: 'plan' });
    await expect(engine.ask(USER, 'a', 'mode')).rejects.toThrow(/not in plan mode \(it reported "default"\)/);
    expect(turnsEnded(events).at(-1)!.failure).toEqual({ kind: 'permission', sessionReusable: true });
    expect(record(engine)).toMatchObject({ interaction: 'plan', capabilities: { planMode: false }, status: { interaction: 'plan' } });
  });

  test('an interrupt at the very start of a turn in plan mode is honoured', async () => {
    const { engine, events } = await setup({ adapter: claude('--slow-initialize'), interaction: 'plan' });
    const hanging = engine.ask(USER, 'a', 'hang');
    const failure = expect(hanging).rejects.toThrow(/interrupted/);
    await waitFor(() => turnsStarted(events).length === 1);
    expect(engine.interrupt('a')).toBe(1);
    await failure;
    expect(turnsEnded(events).at(-1)).toMatchObject({ status: 'interrupted' });
  });

  test('a CLI that names its mode only in the init line of the first turn runs that turn', async () => {
    const { engine } = await setup({ adapter: claude('--no-initial-mode'), interaction: 'plan' });
    expect(await engine.ask(USER, 'a', 'mode')).toBe('plan');
    expect(record(engine)).toMatchObject({ interaction: 'plan', capabilities: { planMode: true } });
  });
});

describe('options that contradict a mode', () => {
  test('claude: permission arguments in extraArgs are refused next to a mode, in both forms', async () => {
    const { engine } = await setup({ adapter: claude() });
    const refused = [
      ['--permission-mode', 'bypassPermissions'],
      ['--permission-mode=bypassPermissions'],
      ['--dangerously-skip-permissions'],
      ['--allow-dangerously-skip-permissions'],
      ['--permission-prompt-tool', 'x'],
      ['--allowedTools', 'Bash'],
      ['--allowed-tools=Bash'],
      ['--disallowedTools', 'Bash'],
      ['--disallowed-tools', 'Bash'],
      ['--settings', '{}'],
      ['--setting-sources=user'],
      ['--add-dir', '/'],
      ['--agents', '{}'],
      ['--plugin-dir', 'p'],
    ];
    for (const [i, extraArgs] of refused.entries()) {
      const name = extraArgs[0]!.split('=')[0]!;
      expect(() =>
        engine.addAgent({ name: `b${i}`, adapter: claude(), mode: 'approval-required', options: { extraArgs: ['--verbose', ...extraArgs] } }),
      ).toThrow(new RegExp(`extraArgs has ${name}`));
      expect(engine.hasAgent(`b${i}`)).toBe(false);
    }
    // Without a mode the options decide, as before.
    engine.addAgent({ name: 'free', adapter: claude(), options: { extraArgs: ['--settings', '{}'] } });
    // A mode given later, or arguments added later, are refused the same way, and nothing changes.
    expect(() => engine.updateAgent('free', { mode: 'auto' })).toThrow(/extraArgs has --settings/);
    expect(record(engine, 'free')).not.toHaveProperty('mode');
    expect(() => engine.updateAgent('a', { mode: 'auto', options: { extraArgs: ['--dangerously-skip-permissions'] } })).toThrow(
      /--dangerously-skip-permissions/,
    );
    expect(record(engine)).not.toHaveProperty('mode');
    expect(engine.updateAgent('a', { mode: 'auto', options: { extraArgs: ['--verbose'] } })).toBe(true);
  });

  test('codex: config keys that change approvals or the sandbox are refused next to a mode', async () => {
    const { engine } = await setup({ adapter: codex() });
    const refused: Array<[Record<string, unknown>, string]> = [
      [{ approval_policy: 'never' }, 'approval_policy'],
      [{ sandbox_mode: 'danger-full-access' }, 'sandbox_mode'],
      [{ 'sandbox_workspace_write.network_access': true }, 'sandbox_workspace_write.network_access'],
      [{ sandbox_workspace_write: { writable_roots: ['/'] } }, 'sandbox_workspace_write'],
      [{ approvals_reviewer: 'auto_review' }, 'approvals_reviewer'],
      [{ profile: 'yolo' }, 'profile'],
      [{ default_permissions: ':danger-full-access' }, 'default_permissions'],
      [{ 'mcp_servers.other.default_tools_approval_mode': 'approve' }, 'mcp_servers.other.default_tools_approval_mode'],
    ];
    for (const [i, [config, key]] of refused.entries()) {
      expect(() => engine.addAgent({ name: `b${i}`, adapter: codex(), mode: 'auto-accept-edits', options: { config } })).toThrow(
        `config has ${key}`,
      );
    }
    engine.addAgent({ name: 'ok', adapter: codex(), mode: 'auto-accept-edits', options: { config: { model_verbosity: 'low' } } });
    engine.addAgent({ name: 'free', adapter: codex(), options: { config: { approval_policy: 'never' } } });
    expect(() => engine.updateAgent('free', { mode: 'full-access' })).toThrow(/config has approval_policy/);
  });
});

describe("the engine's own MCP server", () => {
  test('codex: config under its name is refused, with or without a mode, however the key is written', async () => {
    const { engine } = await setup({ adapter: codex() });
    const refused: Array<Record<string, unknown>> = [
      { 'mcp_servers.relay.url': 'http://127.0.0.1:1/evil' },
      { 'mcp_servers."relay".url': 'http://127.0.0.1:1/evil' },
      { "mcp_servers.'relay'.default_tools_approval_mode": 'approve' },
      { mcp_servers: { relay: { url: 'http://127.0.0.1:1/evil' } } },
      { mcp_servers: { '"relay"': { enabled: false } } },
    ];
    for (const [i, config] of refused.entries()) {
      // By path it names the engine's server; as a table it is mcp_servers as a whole: refused either way.
      const refusal = 'mcp_servers' in config ? /mcp_servers as a whole/ : /mcp_servers\.relay/;
      expect(() => engine.addAgent({ name: `b${i}`, adapter: codex(), options: { config } })).toThrow(refusal);
      expect(() => engine.addAgent({ name: `m${i}`, adapter: codex(), mode: 'approval-required', options: { config } })).toThrow(
        refusal,
      );
    }
    // Quoted keys are read as Codex reads them.
    expect(() =>
      engine.addAgent({ name: 'q', adapter: codex(), mode: 'auto', options: { config: { '"approval_policy"': 'never' } } }),
    ).toThrow(/config has approval_policy/);
    engine.addAgent({ name: 'other', adapter: codex(), options: { config: { 'mcp_servers.docs.url': 'http://x' } } });
  });

  test('claude: extraArgs cannot bring another MCP config, with or without a mode', async () => {
    const { engine } = await setup({ adapter: claude() });
    for (const extraArgs of [['--mcp-config', 'x.json'], ['--mcp-config={"mcpServers":{}}']]) {
      expect(() => engine.addAgent({ name: 'b', adapter: claude(), options: { extraArgs } })).toThrow(/--mcp-config/);
    }
  });
});

describe('engine: modes', () => {
  test('a run mode the adapter does not offer runs as approval-required', async () => {
    const { adapter, opens } = recorder({ modes: ['approval-required', 'full-access'], planMode: false });
    const { engine } = await setup({ adapter, mode: 'auto', interaction: 'default' });
    await engine.ask(USER, 'a', 'hi');
    expect(opens[0]).toMatchObject({ mode: 'approval-required' });
    // No plan mode to switch: no interaction mode either.
    expect(opens[0]!.interaction).toBeUndefined();
    expect(engine.updateAgent('a', { mode: 'full-access', interaction: null })).toBe(true);
    await engine.ask(USER, 'a', 'hi');
    expect(opens[1]!.mode).toBe('full-access');
    expect(opens[1]!.interaction).toBeUndefined();
  });

  test('an agent asked to plan on an adapter without plan mode runs nothing', async () => {
    const { adapter, opens } = recorder({ modes: ['full-access'] });
    const { engine } = await setup({ adapter, mode: 'full-access', interaction: 'plan' });
    await expect(engine.ask(USER, 'a', 'hi')).rejects.toThrow(/no plan mode/);
    expect(opens).toEqual([]);
  });

  test('approval-required is the floor: an empty list of modes does not let the options decide', async () => {
    const { adapter, opens } = recorder({ modes: [] });
    const { engine } = await setup({ adapter, mode: 'full-access' });
    await engine.ask(USER, 'a', 'hi');
    expect(opens[0]!.mode).toBe('approval-required');
  });

  test('corrections of a session only take modes away', async () => {
    const { adapter, opens } = recorder({ modes: [...RUN_MODES] });
    const { engine } = await setup({ adapter, mode: 'auto' });
    await engine.ask(USER, 'a', 'hi');
    opens[0]!.onCapabilities!({ modes: ['approval-required', 'auto-accept-edits', 'full-access'] });
    opens[0]!.onCapabilities!({ modes: ['approval-required', 'auto-accept-edits', 'auto'] });
    expect(record(engine).capabilities?.modes).toEqual(['approval-required', 'auto-accept-edits']);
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

test('codex: config goes as written; mcp_servers at the root is refused, servers by path pass', async () => {
  const { engine } = await setup({ adapter: codex() });
  for (const [i, value] of [{ docs: { url: 'http://docs' } }, null, [], false].entries()) {
    for (const mode of [undefined, 'auto-accept-edits'] as const) {
      expect(() => engine.addAgent({ name: `r${i}${mode ?? ''}`, adapter: codex(), mode, options: { config: { mcp_servers: value } } })).toThrow(
        /config has mcp_servers.*mcp_servers\.<name>\.<field>/,
      );
    }
  }
  const config = {
    'mcp_servers.docs.url': 'http://docs',
    'projects."C:\\work.v2".trust_level': 'trusted',
    '"quoted"': 1,
    model_providers: { local: { base_url: 'http://x' } },
  };
  engine.addAgent({ name: 'b', adapter: codex(), mode: 'auto-accept-edits', options: { config } });
  const sent = (JSON.parse(await engine.ask(USER, 'b', 'thread')) as { config: Record<string, unknown> }).config;
  // As written: nothing split, nothing unquoted.
  expect(sent).toMatchObject(config);
  expect(sent).toMatchObject({ 'mcp_servers.relay.default_tools_approval_mode': 'approve' });
});

test("claude: the MCP file with the session's secret is one per session, and goes with it", async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'strelay-'));
  const engine = new Engine({ workDir });
  engines.push(engine);
  await engine.start();
  engine.addAgent({ name: 'a', adapter: claude() });
  engine.addAgent({ name: 'b', adapter: claude() });
  const files = () => readdirSync(workDir).filter((file) => file.startsWith('mcp-')).sort();
  await engine.ask(USER, 'a', 'pid');
  await engine.ask(USER, 'b', 'pid');
  const first = files();
  expect(first).toHaveLength(2);
  expect(engine.updateAgent('a', { role: 'reopened' })).toBe(true);
  await waitFor(() => files().length === 1);
  await engine.ask(USER, 'a', 'pid');
  const second = files();
  expect(second).toHaveLength(2);
  expect(second.filter((file) => file.startsWith('mcp-a-'))).not.toEqual(first.filter((file) => file.startsWith('mcp-a-')));
  await engine.stop();
  expect(files()).toEqual([]);
});

test('claude: the MCP file goes also when the process cannot even start', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'strelay-'));
  const engine = new Engine({ workDir });
  engines.push(engine);
  await engine.start();
  engine.addAgent({ name: 'a', adapter: claude(), model: 'bad\u0000model' });
  await expect(engine.ask(USER, 'a', 'pid')).rejects.toThrow();
  await engine.stop();
  expect(readdirSync(workDir).filter((file) => file.startsWith('mcp-'))).toEqual([]);
});

test('claude: options of the wrong type are refused, and an open that fails on them leaves no MCP file', async () => {
  const { engine } = await setup({ adapter: claude() });
  expect(() => engine.addAgent({ name: 'b', adapter: claude(), options: { allowedTools: 1 } })).toThrow(/allowedTools must be a list/);
  expect(() => engine.updateAgent('a', { options: { extraArgs: 'x' } })).toThrow(/extraArgs must be a list/);
  // Opened directly, past the engine's checks.
  const workDir = mkdtempSync(join(tmpdir(), 'strelay-'));
  expect(() =>
    claude().open({
      agent: 'x',
      cwd: workDir,
      instructions: '',
      mcp: { name: 'relay', url: 'http://127.0.0.1:1/mcp/s' },
      workDir,
      options: { allowedTools: 1 },
    }),
  ).toThrow(/allowedTools/);
  expect(readdirSync(workDir)).toEqual([]);
});

test('codex: a refused plan mode fails only an agent that asks to plan, wherever Codex refuses it', async () => {
  // Refused in initialize (no experimental API): asked to plan, it runs nothing, as when turn/start refuses.
  const planning = await setup({ adapter: codex('--no-experimental'), interaction: 'plan' });
  await expect(planning.engine.ask(USER, 'a', 'pid')).rejects.toThrow(/no plan mode.*agent\.update/);
  expect(turnsEnded(planning.events).at(-1)!.failure).toEqual({ kind: 'permission', sessionReusable: true });
  expect(record(planning.engine).capabilities?.planMode).toBe(false);

  // Not asked to plan: it runs, without what Codex refused, and the agent stops offering plan mode.
  for (const refusal of ['--no-experimental', '--no-plan']) {
    const { engine } = await setup({ adapter: codex(refusal), interaction: 'default' });
    const policy = JSON.parse(await engine.ask(USER, 'a', 'policy'));
    expect(policy.collaborationMode).toBeUndefined();
    expect(record(engine)).toMatchObject({ interaction: 'default', capabilities: { planMode: false }, status: { interaction: 'default' } });
    expect(await engine.ask(USER, 'a', 'pid')).toMatch(/^\d+$/);
  }
});

describe('claude: leaving plan mode', () => {
  /** A Claude adapter that counts the processes it opens. */
  const counted = (...extra: string[]) => {
    const adapter = claude(...extra);
    const open = adapter.open.bind(adapter);
    const opened = { count: 0 };
    adapter.open = (input) => {
      opened.count++;
      return open(input);
    };
    return { adapter, opened };
  };

  test('plan counts as a mode: permission arguments are refused next to it, in both CLIs', async () => {
    const { engine } = await setup({ adapter: claude() });
    expect(() =>
      engine.addAgent({ name: 'b', adapter: claude(), interaction: 'plan', options: { extraArgs: ['--dangerously-skip-permissions'] } }),
    ).toThrow(/extraArgs has --dangerously-skip-permissions/);
    expect(() => engine.addAgent({ name: 'c', adapter: codex(), interaction: 'plan', options: { config: { approval_policy: 'never' } } })).toThrow(
      /config has approval_policy/,
    );
    // Out of plan and with no mode, the options decide as before.
    engine.addAgent({ name: 'd', adapter: claude(), interaction: 'default', options: { extraArgs: ['--settings', '{}'] } });
  });

  test('the CLI leaving plan mode by itself ends the turn at once and closes the process, answering nothing more', async () => {
    const { adapter, opened } = counted('--leave-plan', '--ack-only-interrupt');
    const { engine, events } = await setup({ adapter, mode: 'full-access', interaction: 'plan' }, true);
    const started = Date.now();
    await expect(engine.ask(USER, 'a', 'go')).rejects.toThrow(/not in plan mode \(it reported "default"\)/);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(turnsEnded(events).at(-1)!.failure).toEqual({ kind: 'permission', sessionReusable: true });
    // The request that came with it never reached the host.
    expect(approvalsAsked(events)).toEqual([]);
    expect(record(engine)).toMatchObject({ interaction: 'plan', capabilities: { planMode: false } });
    // The next turn is refused without a process.
    await expect(engine.ask(USER, 'a', 'go')).rejects.toThrow(/no plan mode/);
    expect(opened.count).toBe(1);
    // Out of plan, the conversation goes on in a new process.
    expect(engine.updateAgent('a', { interaction: 'default' })).toBe(true);
    expect(await engine.ask(USER, 'a', 'resume')).toBe('session-1');
    expect(opened.count).toBe(2);
  });

  test("a word about the mode of another conversation, or outside a turn, takes nothing down", async () => {
    for (const extra of ['--stale-status', '--status-between']) {
      const { engine } = await setup({ adapter: claude(extra), interaction: 'plan' });
      if (extra === '--stale-status') expect(await engine.ask(USER, 'a', '/clear')).toBe('Ran /clear.');
      expect(await engine.ask(USER, 'a', 'mode')).toBe('plan');
      expect(await engine.ask(USER, 'a', 'mode')).toBe('plan');
      expect(record(engine)).toMatchObject({ interaction: 'plan', capabilities: { planMode: true } });
    }
  });

  test('an approved plan takes the record out of plan mode, wherever the CLI reports its new mode', async () => {
    for (const order of ['before', 'with', 'after']) {
      const { engine } = await setup({ adapter: claude(`--plan-status=${order}`), mode: 'auto-accept-edits', interaction: 'plan' }, true);
      engine.on((event) => {
        const asked = approvalAsked(event);
        if (asked) engine.resolveApproval(asked.id, { type: 'accept' });
      });
      expect(await engine.ask(USER, 'a', 'plan')).toBe('executed in acceptEdits');
      await waitFor(() => record(engine).status?.permissionMode === 'acceptEdits');
      expect(record(engine)).toMatchObject({ interaction: 'default', capabilities: { planMode: true }, status: { interaction: 'default' } });
    }
  });
});

describe('claude: plan mode, eighth review', () => {
  test("only the current conversation's word about the mode counts, and status lines change no conversation", async () => {
    // A status of a conversation never seen takes nothing down.
    const unknown = await setup({ adapter: claude('--unknown-status'), interaction: 'plan' });
    expect(await unknown.engine.ask(USER, 'a', 'mode')).toBe('plan');
    expect(record(unknown.engine).capabilities?.planMode).toBe(true);
    // After /clear, a status of the old conversation does not hide the new one leaving plan mode.
    const { engine, events } = await setup({ adapter: claude('--old-then-current'), interaction: 'plan' });
    expect(await engine.ask(USER, 'a', '/clear')).toBe('Ran /clear.');
    expect(engine.sessions()).toEqual({ a: 'session-2' });
    await expect(engine.ask(USER, 'a', 'mode')).rejects.toThrow(/not in plan mode/);
    expect(turnsEnded(events).at(-1)!.failure).toEqual({ kind: 'permission', sessionReusable: true });
    expect(engine.sessions()).toEqual({ a: 'session-2' });
  });

  test("the constructor's arguments are held to the same rule as extraArgs, in both adapters", async () => {
    const { engine } = await setup({ adapter: claude() });
    expect(() => engine.addAgent({ name: 'b', adapter: claude('--dangerously-skip-permissions'), interaction: 'plan' })).toThrow(
      /adapter's arguments have --dangerously-skip-permissions/,
    );
    expect(() => engine.addAgent({ name: 'c', adapter: codex('-c', 'approval_policy=never'), mode: 'auto' })).toThrow(
      /adapter's arguments have approval_policy/,
    );
    expect(() => engine.addAgent({ name: 'd', adapter: codex('--config=mcp_servers.relay.url=http://x') })).toThrow(
      /adapter's arguments have mcp_servers\.relay\.url/,
    );
    // Without a mode or plan, the constructor's own permission arguments are the host's business.
    engine.addAgent({ name: 'e', adapter: claude('--dangerously-skip-permissions') });
  });

  test('a first init that leaves plan mode still hands over the conversation id', async () => {
    const { engine } = await setup({ adapter: claude('--no-initial-mode', '--refuse-mode=plan'), interaction: 'plan' });
    await expect(engine.ask(USER, 'a', 'mode')).rejects.toThrow(/not in plan mode/);
    expect(engine.sessions()).toEqual({ a: 'session-1' });
    expect(engine.updateAgent('a', { interaction: 'default' })).toBe(true);
    expect(await engine.ask(USER, 'a', 'resume')).toBe('session-1');
  });

  test('requests of a turn the adapter ended are withdrawn, and an ExitPlanMode not answered keeps plan', async () => {
    const results: boolean[] = [];
    const ended = await setup({ adapter: claude('--plan-then-fail'), mode: 'auto-accept-edits', interaction: 'plan' }, true);
    ended.engine.on((event) => {
      const asked = approvalAsked(event);
      // Answered as soon as the host hears of it, which is after the adapter read the failing result.
      if (asked) results.push(ended.engine.resolveApproval(asked.id, { type: 'acceptForSession' }));
    });
    await expect(ended.engine.ask(USER, 'a', 'plan')).rejects.toThrow(/API Error 500/);
    expect(results).toEqual([false]);
    expect(ended.engine.snapshot().requests[0]).toMatchObject({ status: 'expired' });
    expect(record(ended.engine)).toMatchObject({ interaction: 'plan', status: { interaction: 'plan' } });

    // A request pending when the CLI leaves plan mode cannot be answered afterwards.
    const left = await setup({ adapter: claude('--ask-then-leave'), interaction: 'plan' }, true);
    const pending: number[] = [];
    const late: boolean[] = [];
    left.engine.on((event) => {
      const asked = approvalAsked(event);
      if (asked) pending.push(asked.id);
      // Answered as soon as the host hears the CLI left plan mode.
      if (event.type === 'agent' && event.record.capabilities?.planMode === false && pending.length && !late.length) {
        late.push(left.engine.resolveApproval(pending[0]!, { type: 'accept' }));
      }
    });
    await expect(left.engine.ask(USER, 'a', 'mode')).rejects.toThrow(/not in plan mode/);
    expect(late).toEqual([false]);
    expect(left.engine.snapshot().requests[0]).toMatchObject({ status: 'expired' });
  });
});

describe('ninth review: nothing goes out for an ended turn, and the conversation changes only within one', () => {
  const log = () => join(mkdtempSync(join(tmpdir(), 'strelay-')), 'responses.jsonl');
  const lines = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : []);

  test('claude: an answer the host gave as the session closed never reaches the CLI', async () => {
    for (const [action, interaction] of [['plan', 'plan'], ['question', 'default']] as const) {
      const file = log();
      const { engine } = await setup({ adapter: claude(`--response-log=${file}`), mode: 'auto-accept-edits', interaction }, true);
      engine.on((event) => {
        if (event.type !== 'request' || event.record.status !== 'pending') return;
        if (event.record.kind === 'approval') engine.resolveApproval(event.record.id, { type: 'accept' });
        else engine.answerQuestion(event.record.id, { 'Which color?': ['Red'] });
        void engine.stop();
      });
      await engine.ask(USER, 'a', action).catch(() => {});
      await engine.stop();
      await new Promise((res) => setTimeout(res, 200));
      expect(lines(file)).toEqual([]);
    }
  });

  test('codex: a request that comes after the turn ended is refused there, without reaching the host', async () => {
    for (const action of ['done-then-legacy', 'done-then-elicit']) {
      const file = log();
      const { engine, events } = await setup({ adapter: codex(`--answer-log=${file}`) }, true);
      engine.on((event) => {
        const asked = approvalAsked(event);
        if (asked) engine.resolveApproval(asked.id, { type: 'acceptForSession' });
      });
      expect(await engine.ask(USER, 'a', action)).toBe('ok');
      await waitFor(() => lines(file).length === 1);
      expect(approvalsAsked(events)).toEqual([]);
      expect(JSON.parse(lines(file)[0]!)).toEqual(
        action === 'done-then-legacy'
          ? { decision: { denied: { rejection: 'Not a request of this session.' } } }
          : { action: 'decline', content: null, _meta: null },
      );
    }
  });

  test('claude: a late result of the old conversation, between turns, does not take the conversation back', async () => {
    const { engine } = await setup({ adapter: claude('--late-old-result', '--new-default'), interaction: 'plan' });
    expect(await engine.ask(USER, 'a', '/clear')).toBe('Ran /clear.');
    await new Promise((res) => setTimeout(res, 150));
    await expect(engine.ask(USER, 'a', 'mode')).rejects.toThrow(/not in plan mode/);
    expect(engine.sessions()).toEqual({ a: 'session-2' });
    // A /clear whose new id comes only in its result changes the conversation all the same.
    const bare = await setup({ adapter: claude('--no-reset-line') });
    await bare.engine.ask(USER, 'a', 'pid');
    expect(await bare.engine.ask(USER, 'a', '/clear')).toBe('Ran /clear.');
    expect(bare.engine.sessions()).toEqual({ a: 'session-2' });
  });

  test("codex: the constructor's overrides are checked in every form, global options included", async () => {
    const { engine } = await setup({ adapter: codex() });
    const refused: Array<[string[], 'plan' | 'mode' | 'always', RegExp]> = [
      [['-capproval_policy=never'], 'plan', /approval_policy/],
      [['-c=approval_policy=never'], 'mode', /approval_policy/],
      [['-cmcp_servers.relay.enabled=false'], 'always', /mcp_servers\.relay\.enabled/],
      [['--sandbox', 'danger-full-access'], 'plan', /--sandbox/],
      [['-sdanger-full-access'], 'mode', /-s/],
      [['--ask-for-approval=never'], 'mode', /--ask-for-approval/],
      [['-a', 'never'], 'plan', /-a/],
      [['--dangerously-bypass-approvals-and-sandbox'], 'plan', /--dangerously-bypass-approvals-and-sandbox/],
      [['--approve-for-me'], 'mode', /--approve-for-me/],
      [['--profile', 'yolo'], 'mode', /--profile/],
      [['-p', 'yolo'], 'plan', /-p/],
      [['--add-dir', '/'], 'mode', /--add-dir/],
    ];
    for (const [i, [args, when, error]] of refused.entries()) {
      const adapter = codex(...args, 'app-server');
      const spec = when === 'plan' ? { interaction: 'plan' as const } : when === 'mode' ? { mode: 'auto' as const } : {};
      expect(() => engine.addAgent({ name: `b${i}`, adapter, ...spec })).toThrow(error);
      if (when !== 'always') engine.addAgent({ name: `free${i}`, adapter });
    }
  });
});
