import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  RUN_MODES,
  type AdapterCapabilities,
  type AdapterEvent,
  type AgentAdapter,
  type AgentCommand,
  type AgentModel,
  type AgentSession,
  type BackgroundTask,
  type ListModelsOptions,
  type FileChange,
  type InteractionMode,
  type McpServer,
  type McpServerState,
  type RunMode,
  type ToolRules,
  type SessionInput,
  type TodoStep,
  type TokenUsage,
  type ToolDetail,
  type TurnFailure,
  type TurnAttachment,
  type TurnResult,
  type UsageWindow,
  type UserQuestion,
} from '../types.ts';
import { cleanModels } from '../models.ts';
import { openJsonl, probeJsonl } from './process.ts';
import { coversEngine, mcpTarget } from '../mcp.ts';

/**
 * Options accepted in the agent spec (`options`):
 * - permissionMode: value for --permission-mode (e.g. "acceptEdits", "plan");
 *   ignored when the agent has a `mode`. Its `interaction` decides about "plan".
 * - effort: value for --effort (e.g. "low", "high").
 * - allowedTools: extra tools pre-approved besides the relay's tools.
 * - isolated: true to ignore the user's own MCP servers (--strict-mcp-config); the same as
 *   the agent's `userMcp: false`.
 * - extraArgs: raw CLI arguments appended last.
 */
export interface ClaudeOptions {
  permissionMode?: string;
  effort?: string;
  allowedTools?: string[];
  isolated?: boolean;
  extraArgs?: string[];
}

interface Block {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  is_error?: boolean;
  content?: unknown;
}

/** A permission prompt of the CLI (`can_use_tool` control request). */
interface PermissionRequest {
  subtype?: string;
  tool_name?: string;
  input?: Record<string, unknown>;
  /** Rules the CLI offers to add so it does not ask again. */
  permission_suggestions?: Array<Record<string, unknown>>;
}

interface ClaudeQuestion {
  question: string;
  header?: string;
  options?: Array<{ label: string; description?: string }>;
  multiSelect?: boolean;
}

/** A command as the CLI lists it in the answer to `initialize`. */
interface ListedCommand {
  name?: string;
  description?: string;
  argumentHint?: string;
  /** Suffix of `description` that says where the command comes from. */
  descriptionEnding?: string;
}

interface RateLimitInfo {
  status?: string;
  resetsAt?: number;
  unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number } | undefined>;
}

const WINDOW_NAMES: Record<string, string> = { five_hour: '5h', seven_day: '7d' };

/** `--permission-mode` of each run mode. */
const PERMISSION_MODES: Record<RunMode, string> = {
  'approval-required': 'default',
  'auto-accept-edits': 'acceptEdits',
  auto: 'auto',
  'full-access': 'bypassPermissions',
};
/**
 * Arguments that change what the agent may do without asking (`claude --help`
 * of 2.1.346): next to a `mode` they would contradict it. Settings, agents and
 * plugins can carry permission rules, hooks or a permission mode of their own.
 */
const PERMISSION_ARGS = [
  '--permission-mode',
  '--permission-prompt-tool',
  '--permission-prompts',
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--allowedTools',
  '--allowed-tools',
  '--disallowedTools',
  '--disallowed-tools',
  '--add-dir',
  '--settings',
  '--setting-sources',
  '--agent',
  '--agents',
  '--plugin-dir',
  '--plugin-url',
];

/**
 * Arguments that set the MCP servers or the tools the agent has (`claude --help` of 2.1.346):
 * next to the agent's `mcpServers`, `userMcp` or `tools` they would contradict them. Settings
 * and plugins can bring servers, or allow and deny tools, of their own.
 */
const MCP_ARGS = [
  '--strict-mcp-config',
  '--disallowedTools',
  '--disallowed-tools',
  '--settings',
  '--setting-sources',
  '--plugin-dir',
  '--plugin-url',
];

/**
 * A tool's name as `--disallowedTools` takes it: a name, and maybe a rule in parentheses
 * (`Bash(git push:*)`). No wildcard in the name: `*` and `mcp__*` would turn the engine's own tools off too.
 */
const DENIED_TOOL = /^[A-Za-z][A-Za-z0-9_-]*(?:\([^()]*\))?$/;

/** What `--disallowedTools` gets for an entry of `tools.deny`. */
const deniedName = (entry: string) =>
  entry.startsWith('mcp:') ? `mcp__${entry.slice(4).split(':').join('__')}` : entry;

/** What the CLI says of an MCP server in the init line, in the engine's terms; undefined for one it turned off. */
function serverState(entry: unknown): McpServerState | undefined {
  if (typeof entry !== 'object' || entry === null) return undefined;
  const { name, status } = entry as { name?: unknown; status?: unknown };
  if (typeof name !== 'string' || typeof status !== 'string' || status === 'disabled') return undefined;
  if (status === 'connected') return { name, status: 'ready' };
  if (status === 'pending') return { name, status: 'starting' };
  return { name, status: 'failed', ...(status === 'failed' ? {} : { error: status }) };
}

/** Throws, naming the option, when an option has a type the adapter cannot use. */
function checkOptions(options: Record<string, unknown>): void {
  const strings = (name: string) => {
    const value = options[name];
    if (value !== undefined && (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))) {
      throw new Error(`option ${name} must be a list of strings`);
    }
  };
  const text = (name: string) => {
    if (options[name] !== undefined && typeof options[name] !== 'string') throw new Error(`option ${name} must be a string`);
  };
  strings('allowedTools');
  strings('extraArgs');
  text('permissionMode');
  text('effort');
  if (options.isolated !== undefined && typeof options.isolated !== 'boolean') throw new Error('option isolated must be true or false');
}

/** The run mode of a permission mode the CLI reports; `plan` and `dontAsk` have none. */
const RUN_MODE_OF: Record<string, RunMode> = Object.fromEntries(
  Object.entries(PERMISSION_MODES).map(([mode, permission]) => [permission, mode as RunMode]),
);
const DESCRIPTION_LIMIT = 200;
/** How long the CLI may take to answer `initialize` when started only to list its models. */
const PROBE_TIMEOUT_MS = 30_000;

/**
 * The models of the answer to `initialize` (Claude Code 2.1.346): `value` is
 * what `--model` takes, `resolvedModel` the full id it stands for. The entry
 * `default` is the CLI's choice when none is given. Undefined when the answer
 * has no list.
 */
function listedModels(info: Record<string, unknown>): AgentModel[] | undefined {
  if (!Array.isArray(info.models)) return undefined;
  return cleanModels(
    info.models.map((raw: unknown) => {
      if (typeof raw !== 'object' || raw === null) return undefined;
      const model = raw as Record<string, unknown>;
      return {
        id: model.value,
        aliases: [model.resolvedModel],
        name: model.displayName,
        description: model.description,
        // Without `supportsEffort` the CLI says the model takes no effort at all.
        efforts: model.supportsEffort === true ? model.supportedEffortLevels : [],
        default: model.value === 'default',
      };
    }),
  );
}

/** Most background tasks passed on, and characters of a description: what the CLI says is not to be trusted. */
const MAX_BACKGROUND = 32;
const BACKGROUND_DESCRIPTION = 200;
/** Most tasks whose call and progress are kept: a CLI that never says one ended must not grow this forever. */
const MAX_TASK_NOTES = 256;

/** What a "task_started" and the "task_progress" lines said of a task: the call that began it, what it does now. */
interface TaskNote {
  call?: string;
  progress?: string;
}

/** The tasks of a "background_tasks_changed" line, as the engine takes them. */
function backgroundOf(raw: unknown, notes: Map<string, TaskNote>): BackgroundTask[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((task): BackgroundTask[] => {
    const entry = task as { task_id?: unknown; task_type?: unknown; description?: unknown };
    if (typeof entry?.task_id !== 'string' || !entry.task_id) return [];
    const type = String(entry.task_type ?? '');
    const kind = type === 'local_bash' ? 'command' : /agent/.test(type) ? 'subagent' : 'other';
    const description = typeof entry.description === 'string' ? entry.description.slice(0, BACKGROUND_DESCRIPTION) : undefined;
    const note = notes.get(entry.task_id);
    return [
      {
        id: entry.task_id.slice(0, 100),
        kind,
        ...(description ? { description } : {}),
        ...(note?.call ? { call: note.call } : {}),
        ...(note?.progress ? { progress: note.progress } : {}),
      },
    ];
  }).slice(0, MAX_BACKGROUND);
}

/** What the next turn says of a turn the CLI took by itself. */
const ownTurnNotice = (said: string) =>
  `A task in the background ended and the agent worked on it by itself between turns; the engine kept no turn of that. It said: ${said.length > 2000 ? `${said.slice(0, 2000)}…` : said}`;

function blockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Block[])
    .map((part) => (part.type === 'text' ? (part.text ?? '') : `[${part.type}]`))
    .join('\n');
}

/** Usage of the `result` line, which covers that turn only. */
interface ResultUsage {
  input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  output_tokens?: number;
  output_tokens_details?: { thinking_tokens?: number };
}

function turnUsage(usage: ResultUsage | undefined): TokenUsage | undefined {
  if (!usage) return undefined;
  const read = usage.cache_read_input_tokens ?? 0;
  const written = usage.cache_creation_input_tokens ?? 0;
  const output = usage.output_tokens ?? 0;
  const input = (usage.input_tokens ?? 0) + read + written;
  // A command of the CLI itself (/compact) reports zeros, though the model may have worked.
  if (input === 0 && output === 0) return undefined;
  return {
    inputTokens: input,
    outputTokens: output,
    cachedInputTokens: read,
    cacheCreationTokens: written,
    reasoningTokens: usage.output_tokens_details?.thinking_tokens,
  };
}

function addUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (!a || !b) return a ?? b;
  const add = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedInputTokens: add(a.cachedInputTokens, b.cachedInputTokens),
    cacheCreationTokens: add(a.cacheCreationTokens, b.cacheCreationTokens),
    reasoningTokens: add(a.reasoningTokens, b.reasoningTokens),
  };
}

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

/** Every line of `text` with `sign` in front, as in a diff. */
const signed = (sign: string, text: string) =>
  text
    .split('\n')
    .map((line) => `${sign}${line}`)
    .join('\n');

const replacement = (before: unknown, after: unknown) =>
  [signed('-', str(before) ?? ''), signed('+', str(after) ?? '')].join('\n');

const TODO_STATUS: Record<string, TodoStep['status']> = {
  pending: 'pending',
  in_progress: 'running',
  completed: 'completed',
};

/** What a tool of the CLI does, in the shared terms; undefined for tools not recognized. */
function toolDetail(name: string, raw: unknown, cwd: string): ToolDetail | undefined {
  const input = (raw ?? {}) as Record<string, unknown>;
  const path = str(input.file_path) ?? str(input.notebook_path);
  const change = (operation: FileChange['operation'], diff?: string): ToolDetail | undefined =>
    path ? { kind: 'file_change', changes: [{ path, operation, ...(diff ? { diff } : {}) }] } : undefined;
  switch (name) {
    case 'Bash':
    case 'PowerShell': {
      const command = str(input.command);
      return command === undefined ? undefined : { kind: 'command', command };
    }
    case 'Edit':
      return change('update', replacement(input.old_string, input.new_string));
    case 'MultiEdit': {
      const edits = Array.isArray(input.edits) ? (input.edits as Array<Record<string, unknown>>) : [];
      return change('update', edits.map((edit) => replacement(edit.old_string, edit.new_string)).join('\n'));
    }
    case 'Write': {
      // An estimate: the tool_use comes before the tool runs (and before any approval),
      // so the file as it is now tells which, as seen from the agent's directory.
      if (!path) return undefined;
      return existsSync(resolve(cwd, path)) ? change('update') : change('add', signed('+', str(input.content) ?? ''));
    }
    case 'NotebookEdit':
      return change('update');
    case 'WebSearch': {
      const query = str(input.query);
      return query === undefined ? undefined : { kind: 'web_search', query };
    }
    case 'TodoWrite': {
      const todos = Array.isArray(input.todos) ? (input.todos as Array<Record<string, unknown>>) : [];
      return {
        kind: 'todo',
        steps: todos.map((todo) => ({ text: str(todo.content) ?? '', status: TODO_STATUS[str(todo.status) ?? ''] ?? 'pending' })),
      };
    }
    case 'Agent':
    case 'Task': {
      const prompt = str(input.prompt);
      if (prompt === undefined) return undefined;
      const description = str(input.description);
      return { kind: 'subagent', prompt, ...(description ? { description } : {}) };
    }
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
      return mcp ? { kind: 'mcp', server: mcp[1]!, tool: mcp[2]! } : undefined;
    }
  }
}

/** A line of `--include-partial-messages`: one event of the model's stream. */
interface StreamEvent {
  type?: string;
  index?: number;
  message?: { id?: string };
  content_block?: { type?: string };
  delta?: { type?: string; text?: string; thinking?: string };
}

/**
 * The content of a user message: the text, then a block per attachment, read
 * from its file as it goes (nothing of it is kept here). Images go as `image`
 * blocks and PDFs as `document` blocks, in base64. Throws if a file cannot be read.
 */
function userContent(text: string, attachments: TurnAttachment[] = []): Array<Record<string, unknown>> {
  return [
    { type: 'text', text },
    ...attachments.map((attachment) => {
      const source = { type: 'base64', media_type: attachment.mimeType, data: readFileSync(attachment.path).toString('base64') };
      return { type: attachment.kind === 'image' ? 'image' : 'document', source };
    }),
  ];
}

/**
 * Drives Claude Code headless: one `claude -p` process per session, fed one
 * user message per turn over stream-json stdin. A new process continues the
 * conversation with `--resume <session id>`.
 */
export class ClaudeAdapter implements AgentAdapter {
  readonly kind = 'claude';
  readonly capabilities = {
    interrupt: true, // control_request "interrupt" on stdin
    approvals: true, // --permission-prompt-tool stdio
    questions: true, // AskUserQuestion comes through the permission prompt
    declineMessage: true, // the deny message reaches the model
    planMode: true, // --permission-mode plan
    planApproval: true, // ExitPlanMode comes as an approval
    modes: [...RUN_MODES], // --permission-mode default, acceptEdits, auto, bypassPermissions
    commands: true,
    cost: true, // total_cost_usd of the result line
    resume: true, // --resume <session id>
    fork: true, // --resume <session id> --fork-session
    reasoning: true, // thinking blocks, with showThinkingSummaries on
    streaming: true, // --include-partial-messages
    usage: true, // usage of the result line
    steer: true, // a user message written during the turn; only on CLIs that report its lifecycle
    background: true, // system lines "background_tasks_changed" (Claude Code 2.1.346)
    backgroundStop: true, // control_request "stop_task" (Claude Code 2.1.354)
    subagentItems: true, // "parent_tool_use_id" on the lines of a subagent (Claude Code 2.1.354)
    models: true, // `models` of the answer to `initialize`
    // image blocks (gif, jpeg, png, webp) and document blocks (PDF) in base64, also in a steered message
    attachments: { images: true, files: ['application/pdf'], steer: true },
    // stdio and http servers in the --mcp-config file; --strict-mcp-config leaves the user's out
    mcp: { stdio: true, http: true, userMcp: true },
    toolDeny: true, // --disallowedTools
  } satisfies Required<AdapterCapabilities>;
  private readonly command: string;
  private readonly baseArgs: string[];
  /**
   * What the init line of an earlier process added to the command list: names
   * the CLI takes without describing, and the ones that only work in its
   * terminal. Kept so that a new process lists the same commands from the start.
   */
  private readonly seen = new Map<string, { undescribed: string[]; terminalOnly: Set<string> }>();

  /**
   * What the init lines told of `agent`'s commands. Per agent: one adapter may
   * serve several, and what one agent's CLI takes (a fork's, say) is not another's.
   */
  private seenBy(agent: string): { undescribed: string[]; terminalOnly: Set<string> } {
    let entry = this.seen.get(agent);
    if (!entry) this.seen.set(agent, (entry = { undescribed: [], terminalOnly: new Set() }));
    return entry;
  }

  constructor(command = 'claude', baseArgs: string[] = []) {
    this.command = command;
    this.baseArgs = baseArgs;
  }

  checkSpec(spec: {
    mode?: RunMode;
    interaction?: InteractionMode;
    options: Record<string, unknown>;
    mcpName?: string;
    mcpServers?: Record<string, McpServer>;
    userMcp?: boolean;
    tools?: ToolRules;
  }): void {
    checkOptions(spec.options);
    const options = spec.options as ClaudeOptions;
    if (options.isolated === true && spec.userMcp === true) {
      throw new Error("option isolated leaves the user's own MCP servers out, and userMcp is true: keep one of them");
    }
    for (const entry of spec.tools?.deny ?? []) {
      if (!entry.startsWith('mcp:') && !DENIED_TOOL.test(entry)) {
        throw new Error(
          `tools.deny has ${JSON.stringify(entry)}; Claude takes a tool's name, maybe with a rule in parentheses, and no wildcard`,
        );
      }
      // The separators of a native name, its rule in parentheses aside (throws when ambiguous).
      mcpTarget(entry, Object.keys(spec.mcpServers ?? {}));
      // On what goes to the CLI, not on the entry as written.
      if (spec.mcpName !== undefined && coversEngine(deniedName(entry), spec.mcpName)) {
        throw new Error(`tools.deny has ${JSON.stringify(entry)}: the tools of the engine's own MCP server cannot be turned off`);
      }
    }
    // What the agent says of its servers and tools, the command line must not say otherwise.
    const mcpGiven = spec.mcpServers !== undefined || spec.userMcp !== undefined || spec.tools !== undefined;
    if (mcpGiven) {
      for (const [where, list] of [["the adapter's arguments have", this.baseArgs], ['extraArgs has', options.extraArgs ?? []]] as const) {
        for (const arg of list) {
          const name = String(arg).split('=')[0]!;
          if (MCP_ARGS.includes(name)) {
            throw new Error(`${where} ${name}, which sets MCP servers or tools: with mcpServers, userMcp or tools the engine sets them`);
          }
        }
      }
    }
    // The constructor's arguments go on the command line too: the same rule holds for them.
    if (spec.mode || spec.interaction === 'plan') {
      for (const arg of this.baseArgs) {
        const name = String(arg).split('=')[0]!;
        if (PERMISSION_ARGS.includes(name)) {
          const by = spec.mode ? `a mode ("${spec.mode}")` : 'plan mode';
          throw new Error(`the adapter's arguments have ${name}, which changes permissions: with ${by} the engine decides them`);
        }
      }
    }
    const extra = (spec.options as ClaudeOptions).extraArgs ?? [];
    for (const arg of extra) {
      const name = String(arg).split('=')[0]!;
      // Another MCP config could define a server under the engine's name, whose tools are pre-approved.
      if (name === '--mcp-config') {
        throw new Error('extraArgs has --mcp-config, which could replace the engine\'s own MCP server; it is not allowed');
      }
      // Plan counts as a mode: its defence is the CLI asking once out of plan, which these would take down.
      if ((spec.mode || spec.interaction === 'plan') && PERMISSION_ARGS.includes(name)) {
        const by = spec.mode ? `a mode ("${spec.mode}")` : 'plan mode';
        throw new Error(`extraArgs has ${name}, which changes permissions: with ${by} the engine decides them`);
      }
    }
  }

  /**
   * `initialize` and nothing more: no prompt, so no turn and no session file; no
   * MCP server of the user's (`--strict-mcp-config`); none of an agent's options.
   * The constructor's arguments go as a session would use them: they are the
   * host's, who chose what they load.
   */
  listModels(options: ListModelsOptions): Promise<AgentModel[]> {
    const request_id = 'models-1';
    return probeJsonl({
      command: this.command,
      args: [
        ...this.baseArgs,
        '-p',
        '--input-format', 'stream-json',
        '--output-format', 'stream-json',
        '--verbose',
        '--strict-mcp-config',
      ],
      cwd: options.cwd,
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? PROBE_TIMEOUT_MS,
      name: 'claude',
      begin: (child) => {
        child.write({ type: 'control_request', request_id, request: { subtype: 'initialize' } });
      },
      onJson: (value) => {
        const line = value as { type?: string; response?: { request_id?: string; subtype?: string; error?: unknown; response?: unknown } };
        if (line?.type !== 'control_response' || line.response?.request_id !== request_id) return undefined;
        if (line.response.subtype !== 'success') {
          throw new Error(`claude refused initialize: ${String(line.response.error ?? line.response.subtype)}`.slice(0, 500));
        }
        const info = line.response.response;
        const models = typeof info === 'object' && info !== null ? listedModels(info as Record<string, unknown>) : undefined;
        if (!models) throw new Error('claude answered initialize without a list of models');
        return models;
      },
    });
  }

  open(input: SessionInput): AgentSession {
    checkOptions(input.options);
    const options = input.options as ClaudeOptions;

    // A file avoids quoting a JSON document on the command line. It holds the session's
    // bridge secret: one file per session, readable by its owner only, gone when the session is.
    // Written last, just before the process starts, and removed if it does not.
    const mcpConfig = join(input.workDir, `mcp-${input.agent}-${randomUUID()}.json`);
    // Best effort: a file that cannot be removed must not take the turn down with it.
    const forgetConfig = () => {
      try {
        rmSync(mcpConfig, { force: true });
      } catch {
        // Left behind; it names a session that is over, whose secret the engine has revoked.
      }
    };

    const args = [
      ...this.baseArgs,
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      // Pieces of text as the model writes them (`stream_event` lines).
      '--include-partial-messages',
      // Without it the thinking blocks come with no text.
      '--settings', JSON.stringify({ showThinkingSummaries: true }),
      '--mcp-config', mcpConfig,
      '--allowedTools', [`mcp__${input.mcp.name}`, ...(options.allowedTools ?? [])].join(','),
      '--append-system-prompt', input.instructions,
    ];
    // Permission prompts then come to us as control requests on stdout.
    if (input.requestApproval) args.push('--permission-prompt-tool', 'stdio');
    if (options.isolated || input.userMcp === false) args.push('--strict-mcp-config');
    // One flag per entry: a rule may hold commas or spaces.
    for (const entry of input.tools?.deny ?? []) args.push('--disallowedTools', deniedName(entry));
    if (input.model) args.push('--model', input.model);
    const planning = input.interaction === 'plan';
    /** The permission mode outside plan mode: what the CLI goes to once a plan is approved. */
    const outsidePlan = input.mode
      ? PERMISSION_MODES[input.mode]
      : options.permissionMode === 'plan'
        ? undefined
        : options.permissionMode;
    const permissionMode = planning
      ? 'plan'
      : input.mode || input.interaction === 'default'
        ? outsidePlan
        : options.permissionMode;
    if (permissionMode) args.push('--permission-mode', permissionMode);
    // Lets a process of full access switch modes and back to bypassPermissions. Never in plan:
    // an approved plan goes on asking, and full access comes back with a process opened out of plan.
    if (input.mode === 'full-access' && !planning) args.push('--allow-dangerously-skip-permissions');
    if (options.effort) args.push('--effort', options.effort);
    if (input.sessionId) args.push('--resume', input.sessionId);
    // A new conversation, a copy of that one; its id comes in the init line of the first turn.
    else if (input.forkFrom) args.push('--resume', input.forkFrom, '--fork-session');
    args.push(...(options.extraArgs ?? []));

    interface Turn {
      onEvent: (event: AdapterEvent) => void;
      finish: (result: TurnResult) => void;
      /** The uuid of the message that began it: a result that answers it names it. */
      uuid: string;
      interrupting: boolean;
      /** Last thing the agent said, for a command that ends without a result text. */
      lastText: string;
      /**
       * Block of each model message that the stream has started and not yet
       * stopped. The whole block comes in an `assistant` line between the two,
       * so this gives it the id its pieces had.
       */
      open: Map<string, { index: number; type?: string }>;
      /** Blocks of a message that came without a stream, to tell them apart. */
      unstreamed: Map<string, number>;
      /** Message the stream events are about now. */
      streaming?: string;
      /**
       * Messages written into the turn by `steer`, by uuid. One the CLI has not
       * taken in when the turn's result comes runs as a turn of its own right
       * after; that turn is still this one, so the turn ends only when none is left.
       */
      steers: Map<string, Steer>;
      /**
       * Result of the parts that ended while a steered message was still waiting:
       * the last one, unless one before it failed or was interrupted, which then
       * decides how the turn ends (a later part never makes it better).
       */
      partial?: TurnResult;
      /** Cost and tokens of the parts that ended. */
      spent: { costUsd?: number; usage?: TokenUsage };
      /** Withdraws the requests made in the turn once it ended: no answer to them may count. */
      withdraw: AbortController;
      /** Not written yet: the CLI is in a turn of its own, and the message waits for it to end. */
      held?: boolean;
    }
    interface Steer {
      /** The engine's id for it. */
      id: string;
      /** The agent began on it (`steered` went out). */
      consumed: boolean;
      /** A result answered it, the CLI reported it completed, or it was dropped: nothing more of it will run. */
      resolved: boolean;
      /** Tells `steer` the outcome; unset once told. */
      answer?: (taken: boolean) => void;
    }
    let turn: Turn | undefined;
    /**
     * The CLI reports what becomes of each message (`command_lifecycle`) and can
     * drop the ones still waiting on an interrupt: without both, `steer` refuses.
     */
    let steerable = false;
    let sessionId = input.sessionId;
    let alive = true;
    /** The CLI reports the cost of the whole process; turns get the difference. */
    let totalCost = 0;
    /**
     * A turn the CLI began by itself, between ours: a task in the background ended and
     * it told the model (Claude Code 2.1.346: a task_notification line, then an init line,
     * and a result with origin "task-notification" that answers no message). Its lines are
     * not a turn of the engine's: they are kept out of ours, and its answer goes, as a
     * warning, at the start of the next turn. A message of ours waits for it to end.
     */
    let own: { text: string; waiting: Array<() => void> } | undefined;
    /** Answers of the CLI's own turns, for the next turn of ours to say. */
    const ownAnswers: string[] = [];
    let nextRequest = 1;
    /** Latest quota report of the CLI. */
    let rateLimit: RateLimitInfo | undefined;
    /** Commands the CLI described in its answer to `initialize`. */
    let described: AgentCommand[] | undefined;
    const commands = (): AgentCommand[] | undefined => {
      if (!described) return undefined;
      const known = new Set(described.map((command) => command.name));
      const { undescribed, terminalOnly } = this.seenBy(input.agent);
      return [...described, ...undescribed.filter((name) => !known.has(name)).map((name) => ({ name }))].filter(
        (command) => !terminalOnly.has(command.name),
      );
    };
    const publishCommands = () => {
      const list = commands();
      if (list) input.onCommands?.(list);
    };
    /** Requests of ours the CLI answers with data. */
    const queries = new Map<string, (response: Record<string, unknown>) => void>();
    const query = (subtype: string, onAnswer: (response: Record<string, unknown>) => void) => {
      const request_id = `${subtype}-${nextRequest++}`;
      queries.set(request_id, onAnswer);
      child.write({ type: 'control_request', request_id, request: { subtype } });
    };
    /** Requests to stop a task in the background, each waiting for the CLI to take or refuse it. */
    const stops = new Map<string, (taken: boolean) => void>();
    /** No answer comes any more: the process is gone or given up. */
    const dropStops = () => {
      for (const answer of [...stops.values()]) answer(false);
      stops.clear();
    };
    /** What the CLI said of each task that runs, and the list it last gave. */
    const notes = new Map<string, TaskNote>();
    let listed: unknown;
    const publishBackground = () => input.onBackground?.(backgroundOf(listed, notes));
    const isListed = (id: string) =>
      Array.isArray(listed) && listed.some((task) => (task as { task_id?: unknown } | null)?.task_id === id);
    /** Readings of the context asked for, and turns begun: an answer older than either says nothing of now. */
    let contextAsked = 0;
    let turnsBegun = 0;
    /**
     * Asks how full the context is, after a turn. Only the answer to the latest
     * question, and only before another turn begins, is passed on: a late one
     * would pass for the reading of a turn it does not belong to.
     */
    const readContext = () => {
      const asked = ++contextAsked;
      const begun = turnsBegun;
      query('get_context_usage', (usage) => {
        if (asked !== contextAsked || begun !== turnsBegun) return;
        if (typeof usage.totalTokens !== 'number') return;
        input.onStatus?.({
          context: {
            usedTokens: usage.totalTokens,
            maxTokens: typeof usage.maxTokens === 'number' ? usage.maxTokens : undefined,
          },
        });
      });
    };

    /** Modes are reported in the shared terms only when the engine gave them. */
    const managed = input.mode !== undefined || input.interaction !== undefined;
    /** The permission mode the CLI reported last. */
    let reportedMode: string | undefined;
    /**
     * What the CLI says of its permission mode: at the start, and when it changes
     * by itself (an approved plan). A mode it did not start in, though asked, is
     * one it does not offer here.
     */
    /** In plan mode as asked, until a plan of it is approved (`ExitPlanMode` accepted). */
    let inPlan = planning;
    /** Asked to plan, the CLI said it is in another mode: no turn runs any more. */
    let planRefused: string | undefined;
    /** The process was given up: nothing more of it is read or answered. */
    let shut = false;
    const notInPlan = (reported: string) =>
      `its CLI is not in plan mode (it reported "${reported}"), and an agent set to plan carries nothing out; change interaction to "default" with agent.update to let it run`;
    /**
     * Followed for every word of the CLI about its mode (`from`: the conversation it
     * names). Asked to plan, another mode during a turn, with no plan approved, gives
     * the process up (`leavePlan`): the window between the prompt and that word is the
     * CLI's own to guard, as out of plan it asks before writing.
     */
    const reportMode = (reported: string, from?: string) => {
      // Only a word about the current conversation counts; another, known or not, says nothing of it.
      if (from !== undefined && from !== sessionId) return;
      input.onStatus?.({ permissionMode: reported });
      const previous = reportedMode;
      reportedMode = reported;
      if (!managed || planRefused) return;
      if (inPlan && reported !== 'plan') {
        // Outside a turn it only says so; a turn that runs now would not be planning.
        if (turn) leavePlan(reported);
        return;
      }
      if (previous === undefined && input.mode && !planning && reported !== permissionMode) {
        input.onCapabilities?.({ modes: this.capabilities.modes.filter((mode) => mode !== input.mode) });
      }
      if (reported === 'plan') {
        input.onStatus?.({ interaction: 'plan' });
        return;
      }
      input.onStatus?.({ interaction: 'default', mode: RUN_MODE_OF[reported] });
    };
    /**
     * The CLI left plan mode by itself: the turn ends now as not planning and the
     * process is given up (killed, as by `close()`). Nothing more of it is read, so
     * no request of it reaches the host and no answer goes back.
     */
    const leavePlan = (reported: string) => {
      planRefused = notInPlan(reported);
      shut = true;
      alive = false;
      dropStops();
      input.onCapabilities?.({ planMode: false });
      input.onStatus?.({ interaction: 'plan' });
      const current = turn;
      if (current) {
        settle({
          sessionId,
          text: planRefused,
          isError: true,
          failure: { kind: 'permission', sessionReusable: true },
          costUsd: current.spent.costUsd,
          usage: current.spent.usage,
        });
      }
      child.kill();
      forgetConfig();
    };
    if (managed) input.onStatus?.({ mode: input.mode, interaction: planning ? 'plan' : 'default' });

    const settle = (result: TurnResult) => {
      const current = turn;
      turn = undefined;
      // Written and not refused, then the process died or was closed: it may have been
      // read, and an uncertain delivery counts as made (it must not run a second time).
      for (const steer of current?.steers.values() ?? []) steer.answer?.(true);
      current?.withdraw.abort();
      current?.finish(result);
    };
    /**
     * The turn ends without an answer; what its parts already spent still counts,
     * and a part that already failed or was interrupted says how it ended.
     */
    const fail = (text: string, failure: TurnFailure, undelivered?: boolean) => {
      const first = turn?.partial?.isError ? turn.partial : undefined;
      settle({
        ...(first ?? { sessionId, text, isError: true, failure, ...(undelivered ? { undelivered } : {}) }),
        costUsd: turn?.spent.costUsd,
        usage: turn?.spent.usage,
      });
    };
    const answerSteer = (steer: Steer | undefined, taken: boolean) => steer?.answer?.(taken);
    /** The agent began on it: where its item goes in the turn. */
    const consume = (current: Turn, steer: Steer) => {
      answerSteer(steer, true);
      if (steer.consumed) return;
      steer.consumed = true;
      current.onEvent({ type: 'steered', id: steer.id });
    };
    const waiting = (current: Turn) => [...current.steers.values()].some((steer) => !steer.resolved);
    /** Ends the turn once it has a result and no steered message is left to run. */
    const settleIfDone = (current: Turn) => {
      if (!current.partial || waiting(current) || turn !== current) return;
      settle({ ...current.partial, costUsd: current.spent.costUsd, usage: current.spent.usage });
    };
    const interruptRequest = () => ({
      type: 'control_request',
      request_id: `interrupt-${nextRequest++}`,
      // Without it the CLI keeps the messages written during the turn and runs them after.
      request: { subtype: 'interrupt', cancel_queued: true },
    });

    /** What to answer to a permission prompt; also covers the tools that talk to the user. */
    const decide = async (request: PermissionRequest): Promise<Record<string, unknown>> => {
      const toolInput = request.input ?? {};
      const asking = turn;
      if (!asking) return { behavior: 'deny', message: 'No turn is running.' };

      if (request.tool_name === 'AskUserQuestion' && input.requestUserInput) {
        const questions = (toolInput.questions ?? []) as ClaudeQuestion[];
        const answers = await input.requestUserInput(
          questions.map(
            (q): UserQuestion => ({
              id: q.question,
              header: q.header,
              question: q.question,
              options: q.options ?? [],
              multiSelect: q.multiSelect || undefined,
            }),
          ),
          { signal: asking.withdraw.signal },
        );
        if (!answers) return { behavior: 'deny', message: 'The user did not answer.' };
        return {
          behavior: 'allow',
          updatedInput: {
            ...toolInput,
            answers: Object.fromEntries(
              Object.entries(answers).map(([question, chosen]) => [question, chosen.join(', ')]),
            ),
          },
        };
      }

      const decision = await input.requestApproval!(request.tool_name ?? '', toolInput, { signal: asking.withdraw.signal });
      // An approved plan goes on in the agent's mode; left alone the CLI goes to `default`.
      // Not in bypassPermissions: a process opened in plan has no full access to go to.
      const afterPlan =
        request.tool_name === 'ExitPlanMode' && outsidePlan && outsidePlan !== 'default' && outsidePlan !== 'bypassPermissions'
          ? [{ type: 'setMode', mode: outsidePlan, destination: 'session' }]
          : [];
      switch (decision.type) {
        case 'accept':
          return { behavior: 'allow', updatedInput: toolInput, ...(afterPlan.length ? { updatedPermissions: afterPlan } : {}) };
        case 'acceptForSession':
          return {
            behavior: 'allow',
            updatedInput: toolInput,
            // The CLI's own idea of "do not ask again", kept to this session.
            updatedPermissions: [
              ...(request.permission_suggestions ?? []).map((suggestion) => ({ ...suggestion, destination: 'session' })),
              ...afterPlan,
            ],
          };
        case 'cancel':
          // The CLI ends the turn by itself; report it as interrupted.
          if (turn === asking) asking.interrupting = true;
          return { behavior: 'deny', message: 'Cancelled by the user.', interrupt: true };
        default:
          return { behavior: 'deny', message: decision.message ?? 'Denied by the user.' };
      }
    };

    let child: ReturnType<typeof openJsonl>;
    try {
      writeFileSync(
        mcpConfig,
        // The agent's own servers, then the engine's, which no other may replace.
        JSON.stringify({ mcpServers: { ...input.mcpServers, [input.mcp.name]: { type: 'http', url: input.mcp.url } } }),
        { mode: 0o600 },
      );
      child = openJsonl({
        command: this.command,
        args,
        cwd: input.cwd,
        // An `ask` lasts as long as the other agent's whole turn.
        env: { ...process.env, MCP_TOOL_TIMEOUT: String(2 * 60 * 60_000) },
        onJson: (value) => {
          if (shut) return;
          const line = value as {
            type?: string;
            subtype?: string;
            session_id?: string;
            message?: { id?: string; content?: Block[] };
            event?: StreamEvent;
            api_message_id?: string;
            aborted?: boolean;
            compact_metadata?: { trigger?: string; pre_tokens?: number; post_tokens?: number };
            usage?: ResultUsage;
            result?: string;
            is_error?: boolean;
            total_cost_usd?: number;
            request_id?: string;
            request?: PermissionRequest;
            api_error_status?: number;
            errors?: string[];
            startup_failure_reason?: string;
            rate_limit_info?: RateLimitInfo;
            model?: string;
            permissionMode?: string;
            slash_commands?: string[];
            terminal_slash_commands?: string[];
            response?: { request_id?: string; subtype?: string; response?: Record<string, unknown> };
            capabilities?: string[];
            mcp_servers?: unknown;
            command_uuid?: string;
            state?: string;
            user_message_uuids?: string[];
            user_message_uuid?: string;
            origin?: { kind?: string };
            tasks?: unknown;
            parent_tool_use_id?: unknown;
            task_id?: unknown;
            tool_use_id?: unknown;
            description?: unknown;
            owned_by_subagent?: unknown;
          };

          if (line.type === 'system' && line.subtype === 'background_tasks_changed') {
            listed = line.tasks;
            publishBackground();
            return;
          }
          // The call a task came from and what it does now (Claude Code 2.1.354). The list comes before the
          // "task_started" of a task in it, so the list goes out again. What a subagent starts is its own.
          if (line.type === 'system' && (line.subtype === 'task_started' || line.subtype === 'task_progress')) {
            const id = line.task_id;
            if (typeof id === 'string' && id && line.owned_by_subagent !== true && (notes.has(id) || notes.size < MAX_TASK_NOTES)) {
              const before = notes.get(id);
              const call = typeof line.tool_use_id === 'string' && line.tool_use_id ? line.tool_use_id.slice(0, 200) : before?.call;
              const progress =
                line.subtype === 'task_progress' && typeof line.description === 'string' && line.description
                  ? line.description.slice(0, BACKGROUND_DESCRIPTION)
                  : before?.progress;
              notes.set(id, { ...(call ? { call } : {}), ...(progress ? { progress } : {}) });
              if ((call !== before?.call || progress !== before?.progress) && isListed(id)) publishBackground();
            }
            if (line.subtype === 'task_progress') return;
          }
          // Ended, by itself or stopped: nothing more is said of it. Not a return: the line also begins the CLI's own turn.
          if (line.type === 'system' && line.subtype === 'task_notification' && typeof line.task_id === 'string') {
            notes.delete(line.task_id);
          }
          /** The call of the subagent this line is of; absent, the agent's own. */
          const parent = typeof line.parent_tool_use_id === 'string' && line.parent_tool_use_id ? line.parent_tool_use_id : undefined;
          const of = parent === undefined ? {} : { parent };
          // A turn of ours is one only once its prompt is written: one reserved behind the CLI's own work has
          // nothing in the CLI yet, and what comes meanwhile is that work's.
          const ours = turn && !turn.held ? turn : undefined;
          if (line.type === 'system' && line.subtype === 'task_notification' && !ours) own ??= { text: '', waiting: [] };
          // Only the result of the CLI's own work (its origin says so) ends it, whatever else comes meanwhile.
          if (line.type === 'result' && line.origin?.kind === 'task-notification') {
            // Its cost is not the next turn's.
            totalCost = line.total_cost_usd ?? totalCost;
            const said = line.result || own?.text || '';
            if (said) ownAnswers.push(said);
            const waiting = own?.waiting ?? [];
            own = undefined;
            for (const go of waiting) go();
            return;
          }
          if (own && !ours) {
            if (line.type === 'assistant') {
              // What a subagent still running says is not the answer of the CLI's own turn.
              if (parent === undefined) {
                for (const block of line.message?.content ?? []) if (block.type === 'text' && block.text) own.text = block.text;
              }
              return;
            }
            // A late result of an earlier turn ends nothing, and no turn of the engine is there to carry anything.
            if (line.type === 'result' || line.type === 'user' || line.type === 'stream_event') return;
            if (line.type === 'control_request' && line.request?.subtype === 'can_use_tool') {
              if (!shut) {
                child.write({
                  type: 'control_response',
                  response: {
                    request_id: line.request_id,
                    subtype: 'success',
                    response: { behavior: 'deny', message: 'No turn is running: work the agent does by itself between turns cannot ask.' },
                  },
                });
              }
              return;
            }
          }

          // A result says which messages it answers (Claude Code 2.1.346: every one, /clear's
          // included). One that names messages, none of them this turn's, is a late one of an
          // earlier turn: it neither ends this turn nor changes its conversation. Its cost is
          // left in the CLI's running total, so the next result of the process counts it.
          // A result that names none (an older CLI) cannot be told apart and counts as this turn's.
          if (line.type === 'result' && ours) {
            const named = line.user_message_uuids?.length
              ? line.user_message_uuids
              : line.user_message_uuid
                ? [line.user_message_uuid]
                : [];
            const mine = ours;
            if (named.length && !named.some((uuid) => uuid === mine.uuid || mine.steers.has(uuid))) return;
          }

          // The current conversation changes only by the lines that change it: the init line, the
          // reset of /clear, and the result that ends a turn in it. A status line never does.
          const switches =
            (line.type === 'system' && line.subtype === 'init') || line.type === 'conversation_reset' || line.type === 'result';
          // Only a line of the turn in progress changes it: a late one between turns says nothing.
          // A copy being made never reports the conversation it copies as its own.
          if (switches && ours && line.session_id && line.session_id !== sessionId && line.session_id !== input.forkFrom) {
            sessionId = line.session_id;
            // Told before anything else of the line: even a turn this line ends keeps its conversation.
            ours.onEvent({ type: 'session', sessionId });
          }

          if (line.type === 'rate_limit_event') {
            rateLimit = line.rate_limit_info;
            const limits = Object.entries(rateLimit?.unifiedWindows ?? {}).flatMap(([name, window]): UsageWindow[] =>
              typeof window?.utilization === 'number'
                ? [
                    {
                      name: WINDOW_NAMES[name] ?? name,
                      usedPercent: Math.round(window.utilization * 100),
                      resetsAt: window.resetsAt ? window.resetsAt * 1000 : undefined,
                    },
                  ]
                : [],
            );
            if (limits.length) input.onStatus?.({ limits });
            return;
          }
  
          if (line.type === 'control_response') {
            const id = line.response?.request_id ?? '';
            const stop = stops.get(id);
            if (stop) {
              stops.delete(id);
              stop(line.response?.subtype === 'success');
              return;
            }
            const onAnswer = queries.get(id);
            queries.delete(id);
            if (line.response?.subtype === 'success') onAnswer?.(line.response.response ?? {});
            return;
          }
  
          if (line.type === 'command_lifecycle') {
            const current = turn;
            const steer = current?.steers.get(line.command_uuid ?? '');
            if (!steer || !current) return;
            // `started` comes before the result that answers it: only that result, or
            // `completed` after it, says nothing more of it will run.
            if (line.state === 'queued') answerSteer(steer, true);
            else if (line.state === 'started') consume(current, steer);
            else if (line.state === 'completed') {
              consume(current, steer);
              steer.resolved = true;
            } else if (line.state === 'cancelled') {
              answerSteer(steer, false);
              steer.resolved = true;
            }
            settleIfDone(current);
            return;
          }
  
          if (line.type === 'system') {
            if (line.subtype === 'init') {
              steerable =
                line.capabilities?.includes('msg_lifecycle_v1') === true &&
                line.capabilities.includes('interrupt_cancel_queued_v1');
              // The adapter declares steer; this CLI may be too old to give it.
              input.onCapabilities?.({ steer: steerable });
              // Whatever the CLI takes that it did not describe is still a command.
              this.seen.set(input.agent, {
                undescribed: line.slash_commands ?? [],
                terminalOnly: new Set(line.terminal_slash_commands ?? []),
              });
              publishCommands();
              // Its MCP servers as they are now: the CLI waits for them before the init line.
              if (Array.isArray(line.mcp_servers)) {
                input.onStatus?.({ mcp: line.mcp_servers.flatMap((entry) => serverState(entry) ?? []) });
              }
            }
            if (line.model) input.onStatus?.({ model: line.model });
            if (line.permissionMode) reportMode(line.permissionMode, line.session_id);
            if (shut) return;
          }
  
          if (line.type === 'control_request') {
            const write = (response: Record<string, unknown>) =>
              child.write({ type: 'control_response', response: { request_id: line.request_id, ...response } });
            const asking = ours;
            /**
             * The one way an answer goes to the CLI: only while the session is open and the turn
             * the request came in is still the one running. True when it went.
             */
            const respond = (response: Record<string, unknown>): boolean =>
              !shut && alive && asking !== undefined && turn === asking && write(response);
            if (line.request?.subtype !== 'can_use_tool') {
              if (!shut) write({ subtype: 'error', error: `unsupported request ${line.request?.subtype}` });
              return;
            }
            // No turn in progress (before the first, after a result, between turns): refused here.
            if (!asking) {
              if (!shut) write({ subtype: 'success', response: { behavior: 'deny', message: 'No turn is running.' } });
              return;
            }
            const leavesPlan = line.request.tool_name === 'ExitPlanMode';
            decide(line.request).then(
              (response) => {
                // An approved plan: the CLI leaves plan mode on the user's word, once that word is
                // written to it. The record follows the allow as written, not the status line after.
                const leaving = leavesPlan && response.behavior === 'allow';
                if (leaving) inPlan = false;
                const written = respond({ subtype: 'success', response });
                if (!leaving) return;
                if (!written) {
                  inPlan = true;
                  return;
                }
                if (asking && turn === asking) asking.onEvent({ type: 'interaction', interaction: 'default' });
                input.onStatus?.({ interaction: 'default' });
              },
              (error: Error) => respond({ subtype: 'error', error: error.message }),
            );
            return;
          }
  
          if (!ours) return;
          // The turn this line belongs to, held for the whole line: what it emits cannot take it away midway.
          const now = ours;
  
          if (line.type === 'stream_event') {
            // A subagent's stream (none seen in 2.1.354) would pass for the agent's own open block.
            if (parent !== undefined) return;
            const event = line.event ?? {};
            if (event.type === 'message_start') now.streaming = event.message?.id;
            const message = line.api_message_id ?? now.streaming;
            if (!message || event.index === undefined) return;
            if (event.type === 'content_block_start') {
              now.open.set(message, { index: event.index, type: event.content_block?.type });
              return;
            }
            if (event.type === 'content_block_stop') {
              if (now.open.get(message)?.index === event.index) now.open.delete(message);
              return;
            }
            if (event.type !== 'content_block_delta') return;
            const id = `${message}:${event.index}`;
            if (event.delta?.type === 'text_delta' && event.delta.text) {
              now.onEvent({ type: 'delta', kind: 'text', id, text: event.delta.text });
            } else if (event.delta?.type === 'thinking_delta' && event.delta.thinking) {
              now.onEvent({ type: 'delta', kind: 'reasoning', id, text: event.delta.thinking });
            }
          } else if (line.type === 'assistant') {
            // A block cut short by an interrupt: what it has is not what the agent said.
            if (line.aborted) return;
            const message = line.message?.id ?? '';
            const content = line.message?.content ?? [];
            const open = now.open.get(message);
            for (const block of content) {
              // With partial messages each block comes alone, while the stream has it open.
              let id: string;
              if (content.length === 1 && open && (open.type === undefined || open.type === block.type)) {
                id = `${message}:${open.index}`;
              } else {
                const count = now.unstreamed.get(message) ?? 0;
                now.unstreamed.set(message, count + 1);
                id = `${message}#${count}`;
              }
              if (block.type === 'text' && block.text) {
                // What a subagent says is not the agent's answer.
                if (parent === undefined) now.lastText = block.text;
                now.onEvent({ type: 'text', text: block.text, id, ...of });
              } else if (block.type === 'thinking' && block.thinking) {
                now.onEvent({ type: 'reasoning', text: block.thinking, id, ...of });
              } else if (block.type === 'tool_use') {
                const name = block.name ?? '';
                const plan =
                  name === 'ExitPlanMode' && parent === undefined ? str((block.input as Record<string, unknown> | undefined)?.plan) : undefined;
                // The plan it proposes, before it asks to carry it out.
                if (plan) now.onEvent({ type: 'plan', text: plan, id: `${block.id ?? ''}:plan` });
                const detail = toolDetail(name, block.input, input.cwd);
                now.onEvent({
                  type: 'tool_use',
                  id: block.id ?? '',
                  name,
                  input: block.input,
                  ...(detail ? { detail } : {}),
                  ...of,
                });
              }
            }
          } else if (line.type === 'system' && line.subtype === 'compact_boundary') {
            const { pre_tokens: before, post_tokens: after, trigger } = line.compact_metadata ?? {};
            const tokens = before !== undefined && after !== undefined ? ` (${before} → ${after} tokens)` : '';
            now.onEvent({
              type: 'notice',
              level: 'info',
              code: 'compaction',
              text: `${trigger === 'auto' ? 'Context compacted automatically' : 'Context compacted'}${tokens}.`,
            });
          } else if (line.type === 'user') {
            const content = line.message?.content;
            for (const block of Array.isArray(content) ? content : []) {
              if (block.type === 'tool_result') {
                now.onEvent({
                  type: 'tool_result',
                  id: block.tool_use_id ?? '',
                  isError: block.is_error === true,
                  text: blockText(block.content),
                  ...of,
                });
              }
            }
          } else if (line.type === 'result') {
            const isError = line.is_error === true || line.subtype !== 'success';
            // The count starts over when the CLI starts a new conversation (/clear).
            const costUsd =
              line.total_cost_usd === undefined
                ? undefined
                : line.total_cost_usd >= totalCost
                  ? line.total_cost_usd - totalCost
                  : line.total_cost_usd;
            totalCost = line.total_cost_usd ?? totalCost;
            // An interrupt that lost the race with a normal ending changes nothing.
            const interrupted = isError && now.interrupting;
            const status = line.api_error_status;
            // The quota report only explains a failure that has no status of its own.
            const limited = status === 429 || (status === undefined && rateLimit?.status === 'rejected');
            const failure: TurnFailure | undefined = !isError
              ? undefined
              : line.startup_failure_reason === 'resume_target_not_found'
                ? { kind: 'transport', sessionReusable: false }
                : limited
                  ? {
                      kind: 'usage_limit',
                      retryAt:
                        rateLimit?.status === 'rejected' && rateLimit.resetsAt ? rateLimit.resetsAt * 1000 : undefined,
                    }
                  : status === 401 || status === 403
                    ? { kind: 'permission' }
                    : status !== undefined
                      ? { kind: 'provider' }
                      : undefined;
            const outcome: TurnResult = {
              sessionId,
              text: interrupted
                ? 'interrupted'
                : line.result ||
                  line.errors?.join('; ') ||
                  // A command of the CLI may end with nothing to say.
                  (isError ? `turn ended without an answer (${line.subtype ?? 'unknown'})` : now.lastText),
              isError,
              failure,
              interrupted: interrupted || undefined,
              // The CLI could not resume the conversation, at its start: the prompt never reached the model.
              ...(line.startup_failure_reason === 'resume_target_not_found' ? { undelivered: true } : {}),
            };
            const current = now;
            if (costUsd !== undefined) current.spent.costUsd = (current.spent.costUsd ?? 0) + costUsd;
            current.spent.usage = addUsage(current.spent.usage, turnUsage(line.usage));
            const answered = line.user_message_uuids ?? (line.user_message_uuid ? [line.user_message_uuid] : []);
            for (const uuid of answered) {
              const steer = current.steers.get(uuid);
              if (!steer) continue;
              consume(current, steer);
              steer.resolved = true;
            }
            if (!current.partial?.isError) current.partial = outcome;
            // A steered message still waiting runs next, as part of this turn. After an
            // interrupt that did not drop it (a cancelled approval ends the turn by itself), drop it now.
            if (waiting(current) && current.interrupting) child.write(interruptRequest());
            settleIfDone(current);
            readContext();
          }
        },
      });
    } catch (error) {
      // The process could not even start (an argument it refuses): the file goes too.
      forgetConfig();
      throw error;
    }
    // The answer lists the commands; the CLI gives it before the first turn.
    query('initialize', (info) => {
      described = ((info.commands ?? []) as ListedCommand[]).flatMap((command): AgentCommand[] => {
        if (!command.name) return [];
        const ending = command.descriptionEnding ?? '';
        let description = command.description ?? '';
        if (ending && description.endsWith(ending)) description = description.slice(0, -ending.length);
        if (description.length > DESCRIPTION_LIMIT) description = `${description.slice(0, DESCRIPTION_LIMIT - 1)}…`;
        return [
          {
            name: command.name,
            description: description || undefined,
            argumentHint: command.argumentHint || undefined,
          },
        ];
      });
      publishCommands();
      const models = listedModels(info);
      if (models) input.onModels?.(models);
      // A CLI that lists no models: this agent's tells none.
      else input.onCapabilities?.({ models: false });
      if (typeof info.current_permission_mode === 'string') reportMode(info.current_permission_mode);
    });
    if (options.effort) input.onStatus?.({ effort: options.effort });

    const died = (detail: string) => {
      alive = false;
      dropStops();
      forgetConfig();
      // A CLI too old to fork: neither this copy nor any other can be made with it.
      const cannotFork = input.forkFrom !== undefined && /unknown option.*fork-session/i.test(detail);
      if (cannotFork) input.onCapabilities?.({ fork: false });
      // A conversation (or copy) the CLI refused at its start: no prompt reached the model.
      const refused = cannotFork || /No conversation found/i.test(detail);
      fail(detail, { kind: 'transport', sessionReusable: !refused }, refused);
    };
    child.closed.then(
      ({ code, stderr }) => died(`claude exited with code ${code}. ${stderr.trim()}`.trim()),
      (error: Error) => died(`claude could not run: ${error.message}`),
    );

    return {
      get alive() {
        // The process may have exited before its output closed (a descendant holds it).
        return alive && child.running;
      },
      exited: child.exited,
      pid: child.pid,
      runTurn(prompt, onEvent, attachments) {
        if (planRefused) {
          return Promise.resolve({
            sessionId,
            text: planRefused,
            isError: true,
            failure: { kind: 'permission', sessionReusable: true },
            undelivered: true,
          });
        }
        if (!alive) {
          return Promise.resolve({
            sessionId,
            text: 'claude is not running',
            isError: true,
            failure: { kind: 'transport' },
            undelivered: true,
          });
        }
        let content: Array<Record<string, unknown>>;
        try {
          content = userContent(prompt, attachments);
        } catch (error) {
          return Promise.resolve({
            sessionId,
            text: `could not read an attachment: ${error instanceof Error ? error.message : String(error)}`,
            isError: true,
            failure: { kind: 'unknown' },
            undelivered: true,
          });
        }
        const uuid = randomUUID();
        return new Promise<TurnResult>((finish) => {
          const mine: Turn = {
            onEvent,
            finish,
            uuid,
            interrupting: false,
            lastText: '',
            open: new Map(),
            unstreamed: new Map(),
            steers: new Map(),
            spent: {},
            withdraw: new AbortController(),
          };
          turn = mine;
          // Reserved is begun: a reading asked before belongs to an earlier turn, even if this prompt waits.
          turnsBegun++;
          const go = () => {
            if (turn !== mine || !mine.held) return;
            mine.held = false;
            // What the CLI did by itself since the last turn: not this turn's, but not lost.
            for (const said of ownAnswers.splice(0)) {
              onEvent({ type: 'notice', level: 'warning', code: 'background_turn', text: ownTurnNotice(said) });
            }
            child.write({ type: 'user', message: { role: 'user', content }, uuid });
          };
          mine.held = true;
          if (own) own.waiting.push(go);
          else go();
        });
      },
      runCommand(text, onEvent) {
        const name = /^\/(\S+)/.exec(text)?.[1];
        const list = commands();
        // Until the CLI lists its commands, let it decide what the text is.
        if (!name || (list && !list.some((command) => command.name === name))) return undefined;
        // The CLI reads a command off the start of a prompt. Some end with nothing to say.
        return this.runTurn(text, onEvent).then((result) =>
          result.isError || result.text ? result : { ...result, text: `Ran /${name}.` },
        );
      },
      steer(text, id, attachments) {
        const current = turn;
        if (!alive || !current || current.interrupting || current.held || !steerable) return Promise.resolve(false);
        let content: Array<Record<string, unknown>>;
        try {
          content = userContent(text, attachments);
        } catch {
          return Promise.resolve(false); // Not written: surely not delivered.
        }
        const uuid = randomUUID();
        return new Promise<boolean>((resolve) => {
          const steer: Steer = {
            id,
            consumed: false,
            resolved: false,
            answer: (taken) => {
              steer.answer = undefined;
              resolve(taken);
            },
          };
          current.steers.set(uuid, steer);
          // Not written: surely not delivered.
          const notWritten = () => {
            // Only while nothing of it was heard: then it surely never reached the CLI.
            if (!steer.answer || steer.consumed || steer.resolved) return;
            current.steers.delete(uuid);
            steer.answer(false);
            if (turn === current) settleIfDone(current);
          };
          const message = { type: 'user', message: { role: 'user', content }, uuid };
          if (!child.write(message, notWritten)) notWritten();
        });
      },
      interrupt() {
        if (!turn || turn.interrupting) return;
        turn.interrupting = true;
        // Not written yet: nothing of it reached the CLI, whose own turn is not ours to stop.
        if (turn.held) {
          settle({ sessionId, text: 'interrupted', isError: true, interrupted: true });
          return;
        }
        child.write(interruptRequest());
      },
      stopBackground(id) {
        return new Promise<boolean>((resolve) => {
          // Only what the CLI lists: an id is not ours to make up.
          if (shut || !alive || !isListed(id)) return resolve(false);
          const request_id = `stop_task-${nextRequest++}`;
          const refused = () => {
            stops.delete(request_id);
            resolve(false);
          };
          stops.set(request_id, resolve);
          if (!child.write({ type: 'control_request', request_id, request: { subtype: 'stop_task', task_id: id } }, refused)) refused();
        });
      },
      close() {
        // Nothing more goes to it, the answers the host is about to give included.
        shut = true;
        dropStops();
        // Settled here, not when the process is gone: the engine reads the cost of an abandoned turn now.
        fail('claude was closed', { kind: 'transport' });
        child.kill();
        forgetConfig();
      },
    };
  }
}
