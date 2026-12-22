import {
  PLANLESS,
  RUN_MODES,
  type AdapterCapabilities,
  type AdapterEvent,
  type ApprovalDecision,
  type AgentAdapter,
  type AgentModel,
  type AgentSession,
  type ListModelsOptions,
  type FileChange,
  type McpServer,
  type McpServerState,
  type RunMode,
  type SessionInput,
  type TodoStep,
  type TokenUsage,
  type ToolDetail,
  type ToolRules,
  type TurnAttachment,
  type TurnFailure,
  type TurnResult,
  type UsageWindow,
} from '../types.ts';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { MODEL_LIMIT, cleanModels } from '../models.ts';
import { openJsonl, probeJsonl } from './process.ts';
import { mcpTarget, scrubDeep, scrubber, type McpTarget } from '../mcp.ts';

/**
 * Options accepted in the agent spec (`options`):
 * - sandbox: "read-only" (default), "workspace-write" or "danger-full-access".
 * - approvalPolicy: when the host answers approvals, how often Codex asks:
 *   "on-request" (default) or "untrusted". Without a host it is always "never".
 *   Both are ignored when the agent has a `mode`.
 * - effort: reasoning effort (e.g. "low", "high"); default: Codex's own.
 * - config: extra Codex config overrides, as dotted keys.
 * - requestTimeoutMs: how long to wait for the server to answer a request
 *   (default: 30 s for `initialize`, 2 min for the others): one number for
 *   all, or one per method (`{ "turn/start": 300 }`; the others keep theirs).
 */
export interface CodexOptions {
  sandbox?: 'read-only' | 'workspace-write' | 'danger-full-access';
  approvalPolicy?: 'on-request' | 'untrusted';
  effort?: string;
  config?: Record<string, unknown>;
  requestTimeoutMs?: number | Record<string, number>;
}

/** A failed request to the server, with what it means for the turn. */
class RequestFailure extends Error {
  readonly failure: TurnFailure;
  constructor(message: string, failure: TurnFailure) {
    super(message);
    this.failure = failure;
  }
}

/** The request could not even be written: the server surely never saw it. */
class NotWritten extends RequestFailure {}

interface TurnError {
  message?: string;
  /** A name, or an object whose only key is the name. */
  codexErrorInfo?: string | Record<string, unknown> | null;
  additionalDetails?: string | null;
}

interface RateLimitWindow {
  usedPercent?: number;
  windowDurationMins?: number | null;
  resetsAt?: number | null;
}

interface RateLimits {
  primary?: RateLimitWindow | null;
  secondary?: RateLimitWindow | null;
}

/** "5h", "7d": how the CLIs name an allowance of that many minutes. */
function windowName(minutes: number | null | undefined, fallback: string): string {
  if (!minutes) return fallback;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}min`;
}

function usageWindows(limits: RateLimits): UsageWindow[] {
  return ([['primary', limits.primary], ['secondary', limits.secondary]] as const).flatMap(([slot, window]) =>
    typeof window?.usedPercent === 'number'
      ? [
          {
            name: windowName(window.windowDurationMins, slot),
            usedPercent: Math.round(window.usedPercent),
            resetsAt: window.resetsAt ? window.resetsAt * 1000 : undefined,
          },
        ]
      : [],
  );
}

/** The only command of the Codex CLI that the server can run for us. */
const COMPACT = { name: 'compact', description: 'Summarize the conversation so far to free up context.' };

const LIMIT_ERRORS = new Set([
  'usageLimitExceeded',
  'rateLimitExceeded',
  'sessionBudgetExceeded',
  'apiKeySpendLimitExceeded',
  'projectSpendLimitExceeded',
  'organizationSpendLimitExceeded',
]);
const PERMISSION_ERRORS = new Set([
  'unauthorized',
  'sandboxError',
  'tooManyDenials',
  'inferenceHookDenied',
  'cyberPolicy',
  'bioPolicy',
  'misalignmentPolicyViolation',
]);
/** Errors after which the same thread will not work again. */
const BROKEN_THREAD_ERRORS = new Set(['contextWindowExceeded', 'threadRollbackFailed']);

function classify(error: TurnError | null | undefined, limits: RateLimits | undefined): TurnFailure {
  const info = error?.codexErrorInfo;
  const name = typeof info === 'string' ? info : info ? Object.keys(info)[0] : undefined;
  if (!name || name === 'other') return { kind: 'unknown' };
  if (LIMIT_ERRORS.has(name)) {
    // The fullest window is the one that ran out.
    const windows = [limits?.primary, limits?.secondary].filter((w) => w?.resetsAt);
    windows.sort((a, b) => (b?.usedPercent ?? 0) - (a?.usedPercent ?? 0));
    const resetsAt = windows[0]?.resetsAt;
    return { kind: 'usage_limit', retryAt: resetsAt ? resetsAt * 1000 : undefined };
  }
  if (PERMISSION_ERRORS.has(name)) return { kind: 'permission' };
  return { kind: 'provider', sessionReusable: !BROKEN_THREAD_ERRORS.has(name) };
}

const INITIALIZE_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 2 * 60_000;

type Sandbox = NonNullable<CodexOptions['sandbox']>;

/** What each run mode is in Codex's terms. `auto` has Codex's own reviewer answer what would be asked. */
const POLICIES: Record<RunMode, { sandbox: Sandbox; approvalPolicy: string; reviewer: 'user' | 'auto_review' }> = {
  'approval-required': { sandbox: 'read-only', approvalPolicy: 'untrusted', reviewer: 'user' },
  'auto-accept-edits': { sandbox: 'workspace-write', approvalPolicy: 'on-request', reviewer: 'user' },
  auto: { sandbox: 'workspace-write', approvalPolicy: 'on-request', reviewer: 'auto_review' },
  'full-access': { sandbox: 'danger-full-access', approvalPolicy: 'never', reviewer: 'user' },
};

/** Fields of a request that name this occurrence of it, not what it asks for. */
const OCCURRENCE = new Set(['threadId', 'turnId', 'itemId', 'startedAtMs', 'approvalId', 'conversationId', 'callId', 'elicitationId']);

/**
 * What a request asks for: its parameters, but for the ids of the occurrence.
 * The engine tells requests apart by this, so nothing that may tell one from
 * another is left out (a network request names its destination only in
 * `networkApprovalContext`).
 */
function asked(params: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(params).filter(([key]) => !OCCURRENCE.has(key)));
}

/** What each kind of request gets when it is refused without asking anyone. */
const REFUSALS: Record<string, unknown> = {
  'item/commandExecution/requestApproval': { decision: 'decline' },
  'item/fileChange/requestApproval': { decision: 'decline' },
  'item/permissions/requestApproval': { permissions: {}, scope: 'turn' },
  'mcpServer/elicitation/request': { action: 'decline', content: null, _meta: null },
  'item/tool/requestUserInput': { answers: {} },
  execCommandApproval: { decision: { denied: { rejection: 'Not a request of this session.' } } },
  applyPatchApproval: { decision: { denied: { rejection: 'Not a request of this session.' } } },
};

/** Throws when a config path touches the engine's own server, or loosens what a mode or plan holds back. */
function checkConfig(
  paths: string[][],
  where: string,
  spec: { mode?: RunMode; interaction?: string; mcpName: string; mcpGiven?: boolean },
): void {
  for (const segments of paths) {
    const path = segments.join('.');
    // A whole `mcp_servers`, whatever its value, would replace the table the engine's own server is in.
    if (segments.length === 1 && segments[0] === 'mcp_servers') {
      throw new Error(
        `${where} mcp_servers as a whole, which would replace the engine's own MCP server; set other servers by path (mcp_servers.<name>.<field>)`,
      );
    }
    // The engine's own server is the engine's: its address and its pre-approval are not to be replaced.
    if (segments[0] === 'mcp_servers' && segments[1] === spec.mcpName) {
      throw new Error(`${where} ${path}, which belongs to the engine's own MCP server "${spec.mcpName}"`);
    }
    // The agent's servers and the tools it does without are the engine's to set: no key may say otherwise.
    if (spec.mcpGiven && segments[0] === 'mcp_servers') {
      throw new Error(`${where} ${path}, which sets MCP servers or tools: with mcpServers, userMcp or tools the engine sets them`);
    }
    // Plan counts as a mode: nothing may loosen what it holds back.
    if (!spec.mode && spec.interaction !== 'plan') continue;
    if (PERMISSION_KEYS.has(segments[0]!) || segments.some((segment) => /approv/i.test(segment))) {
      const by = spec.mode ? `a mode ("${spec.mode}")` : 'plan mode';
      throw new Error(`${where} ${path}, which changes approvals or the sandbox: with ${by} the engine decides them`);
    }
  }
}

/**
 * Options of the Codex command line (`codex --help`, 0.175.0) that set approvals, the sandbox,
 * a profile (which may set both) or what may be written, besides `-c`. Their short forms are
 * `-s`, `-a` and `-p`.
 */
const PERMISSION_FLAGS = [
  '--sandbox',
  '--ask-for-approval',
  '--profile',
  '--dangerously-bypass-approvals-and-sandbox',
  '--dangerously-bypass-hook-trust',
  '--approve-for-me',
  '--full-auto',
  '--add-dir',
];

/** Config keys that change approvals or the sandbox; next to a `mode` they would contradict it. */
const PERMISSION_KEYS = new Set([
  'approval_policy',
  'approvals_reviewer',
  'sandbox_mode',
  'sandbox_workspace_write',
  'permissions',
  'default_permissions',
  'profile',
  'profiles',
]);

/** The segments of a dotted config key, as Codex reads them: `a."b.c"` is `a`, `b.c`. */
function keySegments(key: string): string[] {
  return [...key.matchAll(/\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^.]+?))\s*(?:\.|$)/g)]
    .map((match) => (match[1] !== undefined ? match[1].replace(/\\(.)/g, '$1') : (match[2] ?? match[3] ?? '').trim()))
    .filter((segment, index, all) => segment !== '' || index < all.length - 1);
}

/** Every key of `config` as its segments, the keys of nested objects included. */
function configPaths(config: Record<string, unknown>, prefix: string[] = []): string[][] {
  return Object.entries(config).flatMap(([key, value]) => {
    const path = [...prefix, ...keySegments(key)];
    return value && typeof value === 'object' && !Array.isArray(value)
      ? [path, ...configPaths(value as Record<string, unknown>, path)]
      : [path];
  });
}

/**
 * The config keys of the agent's own servers (`mcp_servers.<name>.<field>`, as Codex 0.175.0
 * reads them), with the tools it does without: `mcp:<server>` turns the server off
 * (`enabled`), `mcp:<server>:<tool>` lists the tool in `disabled_tools`. `approve`: their tools
 * need no approval (full access, where Codex refuses whatever would be asked).
 */
function serverKeys(
  servers: NonNullable<SessionInput['mcpServers']>,
  denied: string[],
  approve: boolean,
): Record<string, unknown> {
  const keys: Record<string, unknown> = {};
  // Both forms of an entry (`mcp:<server>:<tool>`, `mcp__<server>__<tool>`) say the same.
  const deny = denied.flatMap((entry): McpTarget[] => {
    const target = mcpTarget(entry, Object.keys(servers));
    return target ? [target] : [];
  });
  for (const [name, server] of Object.entries(servers)) {
    const key = (field: string) => `mcp_servers.${name}.${field}`;
    if (server.type === 'stdio') {
      keys[key('command')] = server.command;
      if (server.args) keys[key('args')] = server.args;
      if (server.env) keys[key('env')] = server.env;
    } else {
      keys[key('url')] = server.url;
      if (server.headers) keys[key('http_headers')] = server.headers;
    }
    if (deny.some((target) => target.server === name && target.tool === undefined)) keys[key('enabled')] = false;
    const tools = [...new Set(deny.flatMap((target) => (target.server === name && target.tool !== undefined ? [target.tool] : [])))];
    if (tools.length) keys[key('disabled_tools')] = tools;
    if (approve) keys[key('default_tools_approval_mode')] = 'approve';
  }
  return keys;
}

/** What Codex says of an MCP server's startup, in the engine's terms. */
function startupState(params: Record<string, unknown>): McpServerState | undefined {
  const { name, status, error } = params;
  if (typeof name !== 'string' || typeof status !== 'string') return undefined;
  const reason = typeof error === 'string' && error ? { error } : {};
  if (status === 'starting' || status === 'ready') return { name, status };
  return { name, status: 'failed', ...(status === 'failed' ? reason : { error: typeof error === 'string' && error ? error : status }) };
}

/** The per-turn form of the sandbox mode; fields left out take Codex's defaults. */
function sandboxPolicy(mode: NonNullable<CodexOptions['sandbox']>): { type: string } {
  switch (mode) {
    case 'workspace-write':
      return { type: 'workspaceWrite' };
    case 'danger-full-access':
      return { type: 'dangerFullAccess' };
    default:
      return { type: 'readOnly' };
  }
}

/**
 * The input of a user message: the text, then each image as a `localImage`,
 * which the Codex server reads from its path itself (not the agent's sandbox).
 * Codex has no input for other files: the engine sends them as paths.
 */
function userInput(text: string, attachments: TurnAttachment[] = []): Array<Record<string, unknown>> {
  return [
    { type: 'text', text, text_elements: [] },
    ...attachments.filter((attachment) => attachment.kind === 'image').map((attachment) => ({ type: 'localImage', path: attachment.path })),
  ];
}

/**
 * On Windows `codex` is an npm shim (.cmd), which only a shell can start, and
 * a shell-started server cannot be detached from the console. The shim only
 * runs a script with node, so do that directly when the script can be found.
 */
function resolveWindowsShim(): { command: string; args: string[] } | undefined {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir || !existsSync(join(dir, 'codex.cmd'))) continue;
    const script = join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (!existsSync(script)) return undefined;
    const node = join(dir, 'node.exe');
    return { command: existsSync(node) ? node : 'node', args: [script] };
  }
  return undefined;
}

interface Item {
  type?: string;
  id?: string;
  /** A user message: the `clientUserMessageId` it was sent with. */
  clientId?: string | null;
  text?: string;
  command?: string;
  cwd?: string;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  changes?: Array<{ path: string; kind: { type?: string } | null; diff: string }>;
  status?: string;
  server?: string;
  tool?: string;
  arguments?: unknown;
  result?: { content?: Array<{ type?: string; text?: string }> } | null;
  error?: { message?: string } | null;
  /** Reasoning: the summary the model gives, in parts, and its raw text, if any. */
  summary?: string[];
  content?: string[];
  /** Web search. */
  query?: string;
  action?: { type?: string; query?: string | null } | null;
}

/** A count of `thread/tokenUsage/updated`. */
interface TokenBreakdown {
  inputTokens?: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  outputTokens?: number;
  reasoningOutputTokens?: number;
  totalTokens?: number;
}

const COUNTS = ['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens'] as const;

const NOTHING_SPENT: TokenBreakdown = Object.fromEntries(COUNTS.map((key) => [key, 0]));

/** How much `now` is over `before`, count by count; a count that is not over adds nothing. */
function growth(before: TokenBreakdown, now: TokenBreakdown): TokenBreakdown {
  return Object.fromEntries(COUNTS.map((key) => [key, Math.max(0, (now[key] ?? 0) - (before[key] ?? 0))]));
}

function sum(a: TokenBreakdown, b: TokenBreakdown): TokenBreakdown {
  return Object.fromEntries(COUNTS.map((key) => [key, (a[key] ?? 0) + (b[key] ?? 0)]));
}

const grew = (spent: TokenBreakdown) => COUNTS.some((key) => (spent[key] ?? 0) > 0);

/** The spending of a turn, or undefined when nothing was counted (a compaction counts zero). */
function turnUsage(spent: TokenBreakdown | undefined): TokenUsage | undefined {
  if (!spent?.inputTokens && !spent?.outputTokens) return undefined;
  return {
    // Codex counts the cache reads and writes inside inputTokens, as TokenUsage does.
    inputTokens: spent.inputTokens ?? 0,
    outputTokens: spent.outputTokens ?? 0,
    cachedInputTokens: spent.cachedInputTokens ?? 0,
    cacheCreationTokens: spent.cacheWriteInputTokens ?? 0,
    reasoningTokens: spent.reasoningOutputTokens ?? 0,
  };
}

/**
 * Token counts of a thread. Codex reports thread-wide totals and sends them
 * again with nothing new spent (quota updates, compaction, and right after
 * `thread/resume` with the restored totals and the id of an old turn). So
 * `lastTotal` only grows: a count not over it is old or repeated and changes
 * nothing, and one that is over it gives what it grew by to the turn it names.
 * The turns' spending thus adds up to the growth of `lastTotal`, in any order.
 */
interface ThreadCounts {
  /** Highest total seen; absent until a count says it (a thread resumed in another run of the engine). */
  lastTotal?: TokenBreakdown;
  /** What each turn spent, by Codex turn id. */
  turns: Map<string, TokenBreakdown>;
}

/** Threads whose counts are kept, most recent last; turns kept per thread. */
const KEPT_THREADS = 64;
const KEPT_TURNS = 16;

const STEP_STATUS: Record<string, TodoStep['status']> = {
  pending: 'pending',
  inProgress: 'running',
  completed: 'completed',
};

const OPERATIONS = new Set<FileChange['operation']>(['add', 'update', 'delete']);

function searchQuery(item: Item): string {
  return item.query || item.action?.query || '';
}

interface Incoming {
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

/** How Codex refuses a method it does not have (as for `thread/fork`). */
const UNKNOWN_METHOD = /unknown variant `model\/list`|method not found/i;
/** JSON-RPC's code for a method the server does not have. */
const METHOD_NOT_FOUND = -32601;

/** Pages of `model/list` read at most: what comes from the server is not trusted. */
const MODEL_PAGES = 5;

/**
 * Takes one page of the answer to `model/list` (Codex 0.175.0, `ModelListResponse`)
 * into `found`, by id, as cleaned `AgentModel`s, up to `MODEL_LIMIT` different
 * ids: repeated ones, and ones the cleaning drops, do not count. Returns the cursor of the next page.
 * `model` is what `thread/start` takes; hidden models are left out.
 */
function addPage(result: Record<string, unknown>, found: Map<string, AgentModel>): string | undefined {
  if (!Array.isArray(result.data)) throw new Error('codex answered model/list without a list of models');
  for (const raw of result.data as unknown[]) {
    if (found.size >= MODEL_LIMIT) break;
    if (typeof raw !== 'object' || raw === null) continue;
    const model = raw as Record<string, unknown>;
    if (model.hidden === true) continue;
    const efforts = Array.isArray(model.supportedReasoningEfforts)
      ? model.supportedReasoningEfforts.map((option: unknown) =>
          typeof option === 'object' && option !== null ? (option as Record<string, unknown>).reasoningEffort : undefined,
        )
      : undefined;
    const id = typeof model.model === 'string' && model.model ? model.model : model.id;
    // Cleaned here, one by one: only a model that survives the cleaning takes a place under the limit.
    const [kept] = cleanModels([
      { id, aliases: [model.id], name: model.displayName, description: model.description, efforts, default: model.isDefault === true },
    ]);
    if (!kept || found.has(kept.id)) continue;
    found.set(kept.id, kept);
  }
  return typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
}

/** Prints a raw message of Codex with `STRELAY_DEBUG`, without `hidden` (the values of the agent's servers). */
const debugger_ = (hidden: string[]) => {
  if (!process.env.STRELAY_DEBUG) return undefined;
  // Every form a value may take in each text of the message (as it is, inside a JSON string, in a URL),
  // replaced before the message is written out as JSON, which would escape those forms once more.
  const hide = scrubber(hidden);
  return (line: unknown) => console.error('[codex]', JSON.stringify(scrubDeep(line, hide)));
};

function toolUse(item: Item): AdapterEvent | undefined {
  const id = item.id ?? '';
  switch (item.type) {
    case 'commandExecution': {
      const detail: ToolDetail = { kind: 'command', command: item.command ?? '', ...(item.cwd ? { cwd: item.cwd } : {}) };
      return { type: 'tool_use', id, name: 'shell', input: { command: item.command, cwd: item.cwd }, detail };
    }
    case 'fileChange': {
      const changes = (item.changes ?? []).map((change): FileChange => {
        const kind = change.kind?.type as FileChange['operation'] | undefined;
        return {
          path: change.path,
          operation: kind && OPERATIONS.has(kind) ? kind : 'update',
          ...(change.diff ? { diff: change.diff } : {}),
        };
      });
      return {
        type: 'tool_use',
        id,
        name: 'apply_patch',
        input: { files: changes.map((change) => change.path) },
        detail: { kind: 'file_change', changes },
      };
    }
    case 'mcpToolCall':
      return {
        type: 'tool_use',
        id,
        name: `mcp__${item.server}__${item.tool}`,
        input: item.arguments,
        detail: { kind: 'mcp', server: item.server ?? '', tool: item.tool ?? '' },
      };
    case 'webSearch': {
      const query = searchQuery(item);
      return { type: 'tool_use', id, name: 'web_search', input: { query }, detail: { kind: 'web_search', query } };
    }
    default:
      return undefined;
  }
}

function toolResult(item: Item): AdapterEvent | undefined {
  const id = item.id ?? '';
  switch (item.type) {
    case 'commandExecution':
      return {
        type: 'tool_result',
        id,
        isError: item.status !== 'completed' || (item.exitCode ?? 0) !== 0,
        text: item.aggregatedOutput || (item.status === 'completed' ? '' : (item.status ?? '')),
        ...(typeof item.exitCode === 'number' ? { exitCode: item.exitCode } : {}),
      };
    case 'webSearch':
      return { type: 'tool_result', id, isError: false, text: '' };
    case 'fileChange':
      return { type: 'tool_result', id, isError: item.status !== 'completed', text: item.status ?? '' };
    case 'mcpToolCall':
      return {
        type: 'tool_result',
        id,
        isError: item.status !== 'completed',
        text:
          item.error?.message ??
          (item.result?.content ?? []).map((part) => part.text ?? `[${part.type}]`).join('\n'),
      };
    default:
      return undefined;
  }
}

/**
 * Drives Codex through `codex app-server` (JSON-RPC over stdio): one server
 * process per session, holding one thread. A new process continues the
 * conversation with `thread/resume`.
 */
export class CodexAdapter implements AgentAdapter {
  readonly kind = 'codex';
  readonly capabilities = {
    interrupt: true, // turn/interrupt
    approvals: true,
    questions: true, // item/tool/requestUserInput
    // Only the legacy request forms carry a reason; the current ones do not.
    declineMessage: false,
    planMode: true, // collaborationMode "plan", with experimentalApi
    planApproval: false, // nothing asks to leave plan mode: the client does
    // approvalPolicy + sandboxPolicy per turn; auto with approvalsReviewer "auto_review"
    modes: [...RUN_MODES],
    // mcp_servers.<name>.* keys in the thread's config; nothing leaves the user's own servers out
    mcp: { stdio: true, http: true, userMcp: false },
    toolDeny: true, // disabled_tools and enabled of the agent's own servers

    commands: true, // only /compact
    cost: false,
    resume: true, // thread/resume
    fork: true, // thread/fork
    reasoning: true, // reasoning items
    streaming: true, // item/agentMessage/delta, item/reasoning/*Delta
    usage: true, // thread/tokenUsage/updated
    steer: true, // turn/steer
    // 0.175.0 has no notification of what runs in the background, only an experimental list to poll
    // (thread/backgroundTerminals/list): not declared.
    background: false,
    backgroundStop: false,
    // 0.175.0 has no notification of a subagent.
    subagentItems: false,
    models: true, // model/list
    // localImage in turn/start and turn/steer; no input for other files
    attachments: { images: true, files: [], steer: true },
  } satisfies Required<AdapterCapabilities>;
  private readonly command: string;
  private readonly args: string[];
  private readonly shell: boolean;
  /**
   * Token counts by Codex thread id, kept across processes and shared by every
   * engine that uses this adapter: a process that resumes a thread sends the
   * restored totals again before it spends anything.
   */
  private readonly counts = new Map<string, ThreadCounts>();

  /** The counts of `threadId`, made the most recent. */
  private countsOf(threadId: string): ThreadCounts {
    const counts = this.counts.get(threadId) ?? { turns: new Map() };
    this.counts.delete(threadId);
    this.counts.set(threadId, counts);
    if (this.counts.size > KEPT_THREADS) this.counts.delete(this.counts.keys().next().value!);
    return counts;
  }

  private count(threadId: string, turnId: string | undefined, total: TokenBreakdown): void {
    const counts = this.countsOf(threadId);
    // With nothing to compare to, the first count only sets the mark.
    if (!counts.lastTotal) {
      counts.lastTotal = { ...total };
      return;
    }
    const spent = growth(counts.lastTotal, total);
    if (!grew(spent)) return;
    counts.lastTotal = sum(counts.lastTotal, spent);
    if (turnId === undefined) return;
    counts.turns.set(turnId, sum(counts.turns.get(turnId) ?? NOTHING_SPENT, spent));
    if (counts.turns.size > KEPT_TURNS) counts.turns.delete(counts.turns.keys().next().value!);
  }

  /** What a turn of `threadId` spent; the record of it is let go. */
  private spentBy(threadId: string | undefined, turnId: string | undefined): TokenUsage | undefined {
    if (threadId === undefined || turnId === undefined) return undefined;
    const turns = this.counts.get(threadId)?.turns;
    const spent = turns?.get(turnId);
    turns?.delete(turnId);
    return turnUsage(spent);
  }

  checkSpec(spec: {
    mode?: RunMode;
    interaction?: string;
    options: Record<string, unknown>;
    mcpName: string;
    mcpServers?: Record<string, McpServer>;
    userMcp?: boolean;
    tools?: ToolRules;
  }): void {
    // Codex turns off only tools of servers it is given here: a key for a server it does not have breaks its config.
    for (const entry of spec.tools?.deny ?? []) {
      // A rule in parentheses is Claude's: Codex turns off a tool whole.
      if (entry.includes('(')) {
        throw new Error(`tools.deny has ${JSON.stringify(entry)}: Codex takes no rule in parentheses; name the tool (mcp:<server>:<tool>)`);
      }
      const server = mcpTarget(entry, Object.keys(spec.mcpServers ?? {}))?.server;
      if (server === undefined) {
        throw new Error(`tools.deny has ${JSON.stringify(entry)}: Codex can only turn off tools of MCP servers (mcp:<server>:<tool> or mcp__<server>__<tool>)`);
      }
      if (!spec.mcpServers || !Object.hasOwn(spec.mcpServers, server)) {
        throw new Error(`tools.deny has ${JSON.stringify(entry)}: Codex can only turn off tools of the agent's own MCP servers (mcpServers)`);
      }
    }
    const rules = { ...spec, mcpGiven: spec.mcpServers !== undefined || spec.userMcp !== undefined || spec.tools !== undefined };
    checkConfig(configPaths((spec.options as CodexOptions).config ?? {}), 'config has', rules);
    // The constructor's `-c key=value` overrides reach Codex too: the same rule holds for them.
    const overrides: string[][] = [];
    const args = this.args;
    args.forEach((arg, index) => {
      // `-c k=v`, `-ck=v`, `-c=k=v`, `--config k=v`, `--config=k=v`: Codex takes them all.
      const value =
        arg === '-c' || arg === '--config'
          ? args[index + 1]
          : /^--config=(.*)$/.exec(arg)?.[1] ?? /^-c=?(.+)$/.exec(arg)?.[1];
      if (value !== undefined) overrides.push(keySegments(value.split('=')[0]!));
      // Options of the command line that set approvals or the sandbox themselves.
      if (!spec.mode && spec.interaction !== 'plan') return;
      const long = arg.split('=')[0]!;
      const short = /^-([sap])/.exec(arg)?.[0];
      const flag = PERMISSION_FLAGS.includes(long) ? long : short;
      if (flag) {
        const by = spec.mode ? `a mode ("${spec.mode}")` : 'plan mode';
        throw new Error(`the adapter's arguments have ${flag}, which changes approvals or the sandbox: with ${by} the engine decides them`);
      }
    });
    checkConfig(overrides, "the adapter's arguments have", rules);
  }

  constructor(command = 'codex', args = ['app-server'], shell?: boolean) {
    const shim =
      shell === undefined && process.platform === 'win32' && command === 'codex' ? resolveWindowsShim() : undefined;
    this.command = shim?.command ?? command;
    this.args = [...(shim?.args ?? []), ...args];
    // Last resort for a shim we could not resolve: let the shell start it.
    this.shell = shell ?? (!shim && process.platform === 'win32' && command === 'codex');
  }

  /**
   * `initialize` and `model/list`, no thread: nothing runs, no MCP server
   * starts. None of an agent's options (`config`, policies) goes to it.
   */
  listModels(options: ListModelsOptions): Promise<AgentModel[]> {
    let nextId = 1;
    let waiting = 0;
    let pages = 0;
    const found = new Map<string, AgentModel>();
    const ask = (child: { write(value: unknown): boolean }, method: string, params: unknown) => {
      waiting = nextId++;
      child.write({ method, id: waiting, params });
    };
    return probeJsonl({
      command: this.command,
      args: this.args,
      cwd: options.cwd,
      shell: this.shell,
      signal: options.signal,
      timeoutMs: options.timeoutMs ?? INITIALIZE_TIMEOUT_MS,
      name: 'codex app-server',
      begin: (child) =>
        ask(child, 'initialize', { clientInfo: { name: 'staticrelay', title: 'staticRelay', version: '0.2.0' }, capabilities: null }),
      onJson: (value, child) => {
        const message = value as Incoming | null;
        if (typeof message !== 'object' || message === null || message.method !== undefined || message.id !== waiting) return undefined;
        const method = waiting === 1 ? 'initialize' : 'model/list';
        if (message.error || typeof message.result !== 'object' || message.result === null) {
          throw new Error(`codex app-server refused ${method}: ${String(message.error?.message ?? 'no result')}`.slice(0, 500));
        }
        if (waiting === 1) {
          child.write({ method: 'initialized' });
          ask(child, 'model/list', {});
          return undefined;
        }
        const next = addPage(message.result, found);
        pages++;
        if (next && pages < MODEL_PAGES && found.size < MODEL_LIMIT) {
          ask(child, 'model/list', { cursor: next });
          return undefined;
        }
        return cleanModels([...found.values()]);
      },
    });
  }

  open(input: SessionInput): AgentSession {
    const options = input.options as CodexOptions;
    // The values of the agent's servers go to Codex in the thread's config, and nowhere else.
    const hidden = Object.values(input.mcpServers ?? {}).flatMap((server) =>
      Object.values((server.type === 'stdio' ? server.env : server.headers) ?? {}).filter((value) => value !== ''),
    );
    const debug = debugger_(hidden);
    /** The MCP servers of this process's thread, as Codex last said; bounded, since Codex says what it likes. */
    const servers = new Map<string, McpServerState>();
    const items = new Map<string, Item>();
    const pending = new Map<
      number,
      { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; forget: () => void }
    >();
    /** Stops waiting for the answer to a request, whatever it would have said. */
    const forget = (requestId: number) => {
      pending.get(requestId)?.forget();
      pending.delete(requestId);
    };
    let nextId = 1;
    let sessionId = input.sessionId;
    let alive = true;

    interface Turn {
      onEvent: (event: AdapterEvent) => void;
      finish: (result: TurnResult) => void;
      /** Known once `turn/start` is answered, or `turn/started` arrives when `idFromStarted`. */
      id?: string;
      /** The request that began it answers without the turn (`thread/compact/start`). */
      idFromStarted: boolean;
      interrupting: boolean;
      /** `turn/interrupt` went out; it is sent once. */
      interruptSent?: boolean;
      lastMessage: string;
      lastError?: TurnError;
      /** A compaction notice went out; the deprecated notification repeats the item. */
      compacted?: boolean;
      /** Web searches whose tool_use went out; one that starts without its query waits for the end. */
      searches: Set<string>;
      /** Which text of a reasoning item streams: the summary or the raw text, whichever came first. */
      reasoning: Map<string, { source: 'summary' | 'content'; part: number }>;
      /** Plan updates so far, for their ids. */
      plans: number;
      /** `turn/start` was answered: from then on `id` says which events are this turn's. */
      answered?: boolean;
      /**
       * Events naming a turn that came before the answer to `turn/start`: Codex may
       * start the work first, and a turn of its own (`/goal`) may be ending. They are
       * handled once the answer says which turn is this one.
       */
      early: Incoming[];
      /**
       * Requests of a turn not yet known to be this one: they went to the host at once
       * (Codex waits for them before it answers), and are withdrawn if the answer shows
       * their turn is another.
       */
      unconfirmed: Array<{ turnId?: string; withdraw: AbortController }>;
      /** Withdraws the requests made in the turn once it ended here. */
      withdraw: AbortController;
    }
    /** Latest quota report of the server. */
    let rateLimits: RateLimits | undefined;
    let turn: Turn | undefined;
    /**
     * Texts handed to `turn/steer`, by the `clientUserMessageId` sent with them.
     * Kept past the turn's end: the answer to the request may come after it.
     */
    const steers = new Map<string, { id: string; turn: Turn; answer: (taken: boolean) => void }>();
    /** Turns already settled here; Codex may still send events for them. */
    const stale = new Set<string>();

    /**
     * `died`: the server went away, so a steer it did not confirm may still have
     * reached the agent. Otherwise the turn ended without its `userMessage`: not delivered.
     */
    const settle = (result: TurnResult, died = false) => {
      const current = turn;
      turn = undefined;
      current?.withdraw.abort();
      if (current?.id) stale.add(current.id);
      // Nothing of a steer outlives its turn: no request left waiting, no record.
      for (const [clientId, steer] of steers) {
        if (steer.turn !== current) continue;
        steers.delete(clientId);
        steer.answer(died);
      }
      current?.finish(result);
    };

    /** Answers a request Codex sent us (approvals and the like). */
    /**
     * Answers a request Codex sent us. `unconfirmed`: its turn is not known yet to
     * be this one; it is told apart from every other request and counts once.
     */
    const answerRequest = async (
      message: Incoming,
      unconfirmed: boolean,
      /** Withdraws it: its turn ended, or it turned out to be another turn's. */
      signal?: AbortSignal,
    ): Promise<unknown> => {
      const params = message.params ?? {};
      const ask = async (tool: string, detail: Record<string, unknown>): Promise<ApprovalDecision> => {
        if (!input.requestApproval) return { type: 'decline' };
        if (!unconfirmed) return input.requestApproval(tool, detail, { signal });
        const decision = await input.requestApproval(
          tool,
          { ...detail, turnUnconfirmed: randomUUID() },
          { once: true, signal },
        );
        return decision.type === 'acceptForSession' ? { type: 'accept' } : decision;
      };
      // The current request forms take our decision names as they are, but no message.
      const legacy = (decision: ApprovalDecision) =>
        decision.type === 'accept'
          ? 'approved'
          : decision.type === 'acceptForSession'
            ? 'approved_for_session'
            : decision.type === 'cancel'
              ? 'abort'
              : { denied: { rejection: decision.message ?? 'The user declined the request.' } };

      switch (message.method) {
        // Every form passes on all it asks for (`asked`): the engine tells requests apart by it.
        case 'item/commandExecution/requestApproval': {
          const decision = await ask('shell', asked(params));
          return { decision: decision.type };
        }
        case 'item/fileChange/requestApproval': {
          // The changes are in the item the request is about. Not known, they are unknown: a mark
          // of its own keeps the request from matching any other (missing information never makes two equal).
          const itemId = String(params.itemId);
          // An item that came before the answer to turn/start may still wait with the early events.
          const early = turn?.early
            .map((event) => event.params?.item as Item | undefined)
            .find((item) => item?.id === itemId);
          const changes = (items.get(itemId) ?? early)?.changes;
          const decision = await ask('apply_patch', {
            ...asked(params),
            ...(changes?.length ? { changes } : { changesUnknown: randomUUID() }),
          });
          return { decision: decision.type };
        }
        // Older request forms, still sent by some Codex flows.
        case 'execCommandApproval':
          return { decision: legacy(await ask('shell', asked(params))) };
        case 'applyPatchApproval':
          return { decision: legacy(await ask('apply_patch', asked(params))) };
        case 'item/permissions/requestApproval': {
          const decision = await ask('permissions', asked(params));
          const granted = decision.type === 'accept' || decision.type === 'acceptForSession';
          return {
            permissions: granted ? params.permissions : {},
            scope: decision.type === 'acceptForSession' ? 'session' : 'turn',
          };
        }
        case 'mcpServer/elicitation/request': {
          // Calls to the relay itself are the engine's business; anything else is the host's.
          const decision: ApprovalDecision =
            params.serverName === input.mcp.name
              ? { type: 'accept' }
              : await ask(`mcp__${String(params.serverName)}`, asked(params));
          const action =
            decision.type === 'cancel' ? 'cancel' : decision.type === 'decline' ? 'decline' : 'accept';
          return { action, content: null, _meta: null };
        }
        case 'item/tool/requestUserInput': {
          const questions = (params.questions ?? []) as Array<{
            id: string;
            header?: string;
            question: string;
            options?: Array<{ label: string; description?: string }> | null;
          }>;
          const answers = await input.requestUserInput?.(
            questions.map(({ id, header, question, options }) => ({
              id,
              header: header || undefined,
              question,
              options: options ?? [],
            })),
            { signal },
          );
          return {
            answers: Object.fromEntries(
              Object.entries(answers ?? {}).map(([id, chosen]) => [id, { answers: chosen }]),
            ),
          };
        }
        default:
          throw new Error(`unsupported request ${message.method}`);
      }
    };

    let onMessage!: (value: unknown) => void;
    const child = openJsonl({
      command: this.command,
      args: this.args,
      cwd: input.cwd,
      shell: this.shell,
      onJson: (onMessage = (value) => {
        const message = value as Incoming;
        debug?.(message);

        if (message.method === undefined) {
          const waiter = typeof message.id === 'number' ? pending.get(message.id) : undefined;
          if (!waiter) return;
          pending.delete(message.id as number);
          // The JSON-RPC code goes with it: what a refusal means may be only there (-32601).
          if (message.error) waiter.reject(Object.assign(new Error(message.error.message ?? 'codex error'), { code: message.error.code }));
          else waiter.resolve(message.result ?? {});
          return;
        }

        if (message.id !== undefined) {
          // A closed session answers nothing, not even a refusal: the process is on its way out.
          if (!alive) return;
          const { id } = message;
          const asking = message.params ?? {};
          // Only this session's thread, and only the running turn, reach the host.
          const thread = asking.threadId ?? asking.conversationId;
          const named = typeof asking.turnId === 'string' ? asking.turnId : undefined;
          const current = turn;
          // No turn in progress (before the first, after turn/completed, between turns): refused
          // here, named turn or not. Lines are handled in order, so one that comes after the end
          // of the turn in the same write finds it ended.
          let refused = sessionId === undefined || thread !== sessionId || !current;
          let unconfirmed: AbortController | undefined;
          if (!refused && current) {
            if (named !== undefined && stale.has(named)) refused = true;
            // A turn ended while the answer to turn/start is still on its way (its turn/completed waits
            // with the early events): a request that names it, or names no turn, comes after that end.
            // Which turn ended is not known yet; if it was this one, the request cannot be this turn's,
            // and if it was another, a request naming none may still be. Refused, never granted unseen.
            else if (current.id === undefined && endedEarly(current, named)) refused = true;
            // The turn is not confirmed yet (no answer to turn/start, or no turn/started for a
            // compaction): whatever comes now, naming a turn or not, may not be this turn's.
            // Codex waits for the answer before it confirms, so it goes to the host at once, once.
            else if (current.id === undefined) {
              unconfirmed = new AbortController();
              current.unconfirmed.push({ turnId: named, withdraw: unconfirmed });
            } else if (named !== undefined) refused = current.id !== named;
          }
          const refusal = message.method && Object.hasOwn(REFUSALS, message.method) ? REFUSALS[message.method] : undefined;
          /**
           * The one way an answer goes to Codex: only while the session is open (not closed, its
           * server alive) and the turn the request came in is still the one running. Otherwise,
           * with the session open, the server, which waits for an answer, gets the refusal of the request's kind.
           */
          const reply = (answer: { result: unknown } | { error: { code: number; message: string } }) => {
            if (!alive) return;
            if (turn === current && current !== undefined) child.write({ id, ...answer });
            else if (refusal !== undefined) child.write({ id, result: refusal });
            else child.write({ id, error: { code: -32601, message: 'the turn of this request is over' } });
          };
          if (refused && refusal !== undefined) {
            child.write({ id, result: refusal });
            return;
          }
          // A request of a turn is withdrawn when the turn ends here: no answer to it may count then.
          const signals = [current?.withdraw.signal, unconfirmed?.signal].filter((one): one is AbortSignal => one !== undefined);
          const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
          answerRequest(message, unconfirmed !== undefined, signal).then(
            (result) => reply({ result }),
            (error: Error) => reply({ error: { code: -32601, message: error.message } }),
          );
          return;
        }

        const params = message.params ?? {};
        // One thread per process: every server it reports is this session's.
        if (message.method === 'mcpServer/startupStatus/updated') {
          const state = startupState(params);
          if (state && (servers.has(state.name) || servers.size < 64)) {
            servers.set(state.name, state);
            input.onStatus?.({ mcp: [...servers.values()] });
          }
          return;
        }
        if (message.method === 'account/rateLimits/updated') {
          rateLimits = { ...rateLimits, ...(params.rateLimits as RateLimits) };
          const limits = usageWindows(rateLimits);
          if (limits.length) input.onStatus?.({ limits });
          return;
        }
        const completed = params.turn as
          | { id?: string; status?: string; error?: TurnError | null }
          | undefined;
        const turnId = (params.turnId as string | undefined) ?? completed?.id;
        // Leftovers of a turn that was interrupted or abandoned.
        const current =
          !turn || (turnId !== undefined && (stale.has(turnId) || (turn.id && turn.id !== turnId))) ? undefined : turn;

        if (message.method === 'thread/tokenUsage/updated') {
          const usage = params.tokenUsage as
            | { total?: TokenBreakdown; last?: TokenBreakdown; modelContextWindow?: number | null }
            | undefined;
          if (typeof usage?.last?.totalTokens === 'number') {
            input.onStatus?.({
              context: { usedTokens: usage.last.totalTokens, maxTokens: usage.modelContextWindow ?? undefined },
            });
          }
          const threadId = typeof params.threadId === 'string' ? params.threadId : sessionId;
          // Counted by the turn the count names, whether or not it is the one running here.
          if (usage?.total && threadId) this.count(threadId, typeof params.turnId === 'string' ? params.turnId : undefined, usage.total);
          return;
        }
        if (turn && !turn.answered && !turn.idFromStarted && turnId !== undefined) {
          turn.early.push(message);
          return;
        }
        if (!turn || !current) return;

        const item = params.item as Item | undefined;
        const itemId = typeof params.itemId === 'string' ? params.itemId : undefined;
        if ((message.method === 'item/started' || message.method === 'item/completed') && item?.type === 'userMessage') {
          // The steered text, in the turn: delivered, whatever the answer to the request says or when.
          const clientId = item.clientId ?? '';
          const steer = steers.get(clientId);
          if (!steer) return;
          steers.delete(clientId);
          steer.answer(true);
          turn.onEvent({ type: 'steered', id: steer.id });
          return;
        }
        if (message.method === 'item/started' && item) {
          if (item.id) items.set(item.id, item);
          if (item.type === 'webSearch' && !searchQuery(item)) return;
          const event = toolUse(item);
          if (event) {
            if (item.type === 'webSearch') turn.searches.add(item.id ?? '');
            turn.onEvent(event);
          }
        } else if (message.method === 'item/completed' && item) {
          if (item.id) items.set(item.id, item);
          if (item.type === 'agentMessage' && item.text) {
            turn.lastMessage = item.text;
            turn.onEvent({ type: 'text', text: item.text, id: item.id });
          } else if (item.type === 'reasoning') {
            const text = (item.summary?.length ? item.summary : (item.content ?? [])).join('\n\n');
            if (text) turn.onEvent({ type: 'reasoning', text, id: item.id });
          } else if (item.type === 'plan' && item.text) {
            // A turn in plan mode says nothing else: the plan is its answer.
            turn.lastMessage = item.text;
            turn.onEvent({ type: 'plan', text: item.text, id: item.id });
          } else if (item.type === 'contextCompaction') {
            compactionNotice(turn);
          } else if (item.type === 'webSearch' && !turn.searches.has(item.id ?? '')) {
            const event = toolUse(item);
            if (event) turn.onEvent(event);
          }
          const event = toolResult(item);
          if (event) turn.onEvent(event);
        } else if (message.method === 'item/agentMessage/delta' && itemId && typeof params.delta === 'string') {
          turn.onEvent({ type: 'delta', kind: 'text', id: itemId, text: params.delta });
        } else if (message.method === 'item/plan/delta' && itemId && typeof params.delta === 'string') {
          turn.onEvent({ type: 'delta', kind: 'plan', id: itemId, text: params.delta });
        } else if (
          (message.method === 'item/reasoning/summaryTextDelta' || message.method === 'item/reasoning/textDelta') &&
          itemId &&
          typeof params.delta === 'string'
        ) {
          const source = message.method === 'item/reasoning/summaryTextDelta' ? 'summary' : 'content';
          const part = Number(source === 'summary' ? params.summaryIndex : params.contentIndex) || 0;
          const seen = turn.reasoning.get(itemId) ?? { source, part };
          if (seen.source !== source) return;
          // The item joins its parts with a blank line; the pieces do the same.
          const gap = part > seen.part ? '\n\n' : '';
          turn.reasoning.set(itemId, { source, part: Math.max(part, seen.part) });
          turn.onEvent({ type: 'delta', kind: 'reasoning', id: itemId, text: gap + params.delta });
        } else if (message.method === 'turn/plan/updated') {
          const plan = (params.plan ?? []) as Array<{ step?: string; status?: string }>;
          turn.onEvent({
            type: 'tool_use',
            id: `plan-${turnId ?? ''}-${++turn.plans}`,
            name: 'update_plan',
            input: { explanation: params.explanation ?? null, plan },
            detail: {
              kind: 'todo',
              steps: plan.map((step) => ({ text: step.step ?? '', status: STEP_STATUS[step.status ?? ''] ?? 'pending' })),
            },
          });
        } else if (message.method === 'thread/compacted') {
          compactionNotice(turn);
        } else if (message.method === 'model/rerouted') {
          turn.onEvent({
            type: 'notice',
            level: 'warning',
            code: 'model_rerouted',
            text: `Model changed from ${String(params.fromModel)} to ${String(params.toModel)} (${String(params.reason)}).`,
          });
        } else if (message.method === 'warning' && typeof params.message === 'string') {
          turn.onEvent({ type: 'notice', level: 'warning', text: params.message });
        } else if (message.method === 'turn/started' && completed?.id && turn.idFromStarted && !turn.id) {
          // Only for a turn with no other source: a late one of an earlier turn
          // must not replace an id the answer to `turn/start` gave.
          turn.id = completed.id;
          confirmed(turn);
          followUp(turn);
        } else if (message.method === 'error') {
          const error = params.error as TurnError | undefined;
          // One the server will retry by itself is not the turn's failure yet; it only says why the turn is quiet.
          if (params.willRetry === true) {
            const text = [error?.message, error?.additionalDetails].filter((part) => typeof part === 'string' && part).join(' ');
            turn.onEvent({ type: 'notice', level: 'info', code: 'retrying', text: text || 'Retrying.' });
          } else turn.lastError = error ?? turn.lastError;
        } else if (message.method === 'turn/completed' && completed) {
          const ok = completed.status === 'completed';
          const interrupted = completed.status === 'interrupted';
          const error = completed.error ?? turn.lastError;
          settle({
            sessionId,
            text: ok ? turn.lastMessage : interrupted ? 'interrupted' : error?.message || `turn ${completed.status}`,
            isError: !ok,
            failure: ok || interrupted ? undefined : classify(error, rateLimits),
            interrupted: interrupted || undefined,
            // A compaction reports zeros, though the model worked: better nothing than a wrong count.
            usage: this.spentBy(sessionId, completed.id ?? turn.id),
          });
        }
      }),
    });

    const compactionNotice = (current: Turn) => {
      if (current.compacted) return;
      current.compacted = true;
      current.onEvent({ type: 'notice', level: 'info', code: 'compaction', text: 'Context compacted.' });
    };

    const timeoutFor = (method: string): number => {
      const given = options.requestTimeoutMs;
      const own = typeof given === 'number' ? given : given?.[method];
      return own ?? (method === 'initialize' ? INITIALIZE_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
    };
    const request = (
      method: string,
      params: unknown,
      timeoutMs = timeoutFor(method),
      /** Runs as the answer is read, before any line that came after it. */
      onAnswer?: (value: Record<string, unknown>) => void,
      /** Told the request's id, for `forget`. */
      sent?: (id: number) => void,
    ): Promise<Record<string, unknown>> => {
      if (!alive) return Promise.reject(new NotWritten('codex app-server is not running', { kind: 'transport' }));
      const id = nextId++;
      sent?.(id);
      return new Promise((resolve, reject) => {
        // A server that stops answering is of no use: replace it.
        const timer = setTimeout(() => {
          pending.delete(id);
          alive = false;
          child.kill();
          reject(
            new RequestFailure(
              `codex app-server did not answer ${method} within ${Math.round(timeoutMs / 1000)} s`,
              { kind: 'transport' },
            ),
          );
        }, timeoutMs);
        pending.set(id, {
          resolve: (value) => {
            clearTimeout(timer);
            onAnswer?.(value);
            resolve(value);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
          forget: () => clearTimeout(timer),
        });
        const notWritten = () => {
          if (!pending.has(id)) return;
          forget(id);
          reject(new NotWritten(`could not write ${method} to codex app-server`, { kind: 'transport' }));
        };
        if (!child.write({ method, id, params }, notWritten)) notWritten();
      });
    };

    // If the server dies, nothing else will settle what is waiting on it.
    const died = (detail: string) => {
      alive = false;
      const error = new RequestFailure(detail, { kind: 'transport' });
      for (const waiter of pending.values()) waiter.reject(error);
      pending.clear();
      settle({ sessionId, text: detail, isError: true, failure: error.failure }, true);
    };
    child.closed.then(
      ({ code, stderr }) => died(`codex app-server exited with code ${code}. ${stderr.trim()}`.trim()),
      (error: Error) => died(`codex app-server could not run: ${error.message}`),
    );

    /** The run mode in effect: the one given, until Codex refuses what it needs. */
    let mode = input.mode;
    /** Plan mode needs the experimental API; `default` is sent too, to take a thread out of plan. */
    const experimental = input.interaction !== undefined;
    /** Whether turns state `collaborationMode`: until Codex refuses it. */
    let collaborating = experimental;
    // Asked to plan: so it stays, with nothing carried out, also once Codex refused plan mode.
    const planning = () => input.interaction === 'plan';
    // In plan mode nothing may be carried out, whatever the run mode.
    const sandbox = () => (planning() ? 'read-only' : ((mode && POLICIES[mode].sandbox) ?? options.sandbox ?? 'read-only'));
    // A mode keeps its policy without a host too: what it would ask is then declined.
    const approvalPolicy = () =>
      (mode && POLICIES[mode].approvalPolicy) ??
      (input.requestApproval ? (options.approvalPolicy ?? 'on-request') : 'never');
    // Stated with a mode only: some accounts default to Codex's own reviewer.
    const reviewer = () => (mode ? { approvalsReviewer: POLICIES[mode].reviewer } : {});
    const permissionMode = () =>
      [sandbox(), approvalPolicy(), ...(mode && POLICIES[mode].reviewer === 'auto_review' ? ['auto_review'] : [])].join(', ');
    const reportModes = () => {
      if (input.mode || experimental) {
        input.onStatus?.({ mode, interaction: planning() ? 'plan' : 'default' });
      }
    };
    /** Model and effort in use, which `collaborationMode` has to repeat. */
    let model = input.model;
    let effort = options.effort;
    reportModes();
    /**
     * Codex refused what a mode needs: this session goes on without it, and the
     * agent's record stops offering it. True if the refusal was that.
     */
    const refusedReviewer = (error: unknown) =>
      !(error instanceof RequestFailure) &&
      mode !== undefined &&
      POLICIES[mode].reviewer === 'auto_review' &&
      /approvalsReviewer|auto_review/i.test(error instanceof Error ? error.message : String(error));
    const dropReviewer = () => {
      input.onCapabilities?.({ modes: this.capabilities.modes.filter((offered) => offered !== 'auto') });
      // The floor: nothing in Codex answers what would be asked.
      mode = 'approval-required';
      reportModes();
      input.onStatus?.({ permissionMode: permissionMode() });
    };
    /** The server refused `localImage` (a version without it): what it says is a guess, never seen. */
    const refusedImages = (error: unknown, attachments: TurnAttachment[] | undefined) =>
      !(error instanceof RequestFailure) &&
      (attachments?.some((attachment) => attachment.kind === 'image') ?? false) &&
      /localImage|local_image/i.test(error instanceof Error ? error.message : String(error));
    const refusedPlan = (error: unknown) =>
      !(error instanceof RequestFailure) &&
      collaborating &&
      /collaborationMode|experimentalApi/i.test(error instanceof Error ? error.message : String(error));
    const dropPlan = () => {
      input.onCapabilities?.({ planMode: false });
      collaborating = false;
      reportModes();
      input.onStatus?.({ permissionMode: permissionMode() });
    };

    /**
     * A request with no timeout: a server that does not answer it is not
     * replaced for that. What it waits for is let go when the process dies.
     */
    const ask = (method: string, params: unknown): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        if (!alive) return reject(new Error('codex app-server is not running'));
        const id = nextId++;
        pending.set(id, { resolve, reject, forget: () => {} });
        const notWritten = () => {
          if (!pending.delete(id)) return;
          reject(new Error(`could not write ${method} to codex app-server`));
        };
        if (!child.write({ method, id, params }, notWritten)) notWritten();
      });
    /** The catalog, for the host; nothing depends on it, so a failure only means no catalog. */
    const listModels = async () => {
      const found = new Map<string, AgentModel>();
      let cursor: string | undefined;
      try {
        for (let page = 0; page < MODEL_PAGES && found.size < MODEL_LIMIT; page++) {
          const next = addPage(await ask('model/list', cursor ? { cursor } : {}), found);
          if (!next) break;
          cursor = next;
        }
      } catch (error) {
        // A Codex without the method: this agent's CLI tells no models.
        const unknown =
          error instanceof Error &&
          !(error instanceof RequestFailure) &&
          ((error as { code?: unknown }).code === METHOD_NOT_FOUND || UNKNOWN_METHOD.test(error.message));
        if (alive && unknown) {
          input.onCapabilities?.({ models: false });
        }
        // Part of a list would call models unknown that are not: nothing rather than that.
        return;
      }
      if (alive) input.onModels?.(cleanModels([...found.values()]));
    };

    const start = async (): Promise<string> => {
      const initialize = (experimentalApi: boolean) =>
        request(
          'initialize',
          {
            clientInfo: { name: 'staticrelay', title: 'staticRelay', version: '0.2.0' },
            // Only plan mode (`collaborationMode`) needs the experimental methods and fields.
            capabilities: experimentalApi ? { experimentalApi: true } : null,
          },
          timeoutFor('initialize'),
        );
      await initialize(collaborating).catch((error: unknown) => {
        // A Codex without the experimental API has no plan mode, wherever it says so.
        if (!refusedPlan(error)) throw error;
        dropPlan();
        if (planning()) throw new RequestFailure(PLANLESS, { kind: 'permission', sessionReusable: true });
        return initialize(false);
      });
      child.write({ method: 'initialized' });
      void listModels();

      const settings = () => ({
        cwd: input.cwd,
        model: input.model ?? null,
        sandbox: sandbox(),
        approvalPolicy: approvalPolicy(),
        ...reviewer(),
        developerInstructions: input.instructions,
        config: {
          // As the user wrote it: Codex reads its keys its own way.
          ...options.config,
          // The agent's own servers; with mcpServers, the options set none (checkSpec).
          ...serverKeys(input.mcpServers ?? {}, input.tools?.deny ?? [], mode === 'full-access' && !planning()),
          // After the options: the engine's own server is not theirs to change.
          [`mcp_servers.${input.mcp.name}.url`]: input.mcp.url,
          // An `ask` lasts as long as the other agent's whole turn.
          [`mcp_servers.${input.mcp.name}.tool_timeout_sec`]: 2 * 60 * 60,
          // Talking to other agents needs no approval, whatever the policy.
          [`mcp_servers.${input.mcp.name}.default_tools_approval_mode`]: 'approve',
          // Lets the agent put questions to the user outside plan mode too.
          ...(input.requestUserInput ? { 'features.default_mode_request_user_input': true } : {}),
        },
      });
      // A fork does not keep the model and policies of the thread it copies: they are given as for any other.
      const open = (): Promise<Record<string, unknown>> =>
        sessionId
          ? request('thread/resume', { threadId: sessionId, ...settings() })
          : input.forkFrom
            ? request('thread/fork', { threadId: input.forkFrom, ...settings(), excludeTurns: true })
            : request('thread/start', settings());
      const opened = await open()
        .catch((error: unknown) => {
          // A refusal of the mode is not a lost conversation: once more, without it.
          if (!refusedReviewer(error)) throw error;
          dropReviewer();
          return open();
        })
        .catch((error: Error) => {
          if ((!sessionId && !input.forkFrom) || error instanceof RequestFailure) throw error;
          // The server answered, with a refusal: this thread cannot be continued, or copied.
          if (!sessionId) {
            // A Codex without the method: no copy can be made with it.
            if (/unknown variant `thread\/fork`|method not found/i.test(error.message)) input.onCapabilities?.({ fork: false });
            throw new RequestFailure(`could not fork the conversation: ${error.message}`, {
              kind: 'transport',
              sessionReusable: false,
            });
          }
          throw new RequestFailure(`could not resume the conversation: ${error.message}`, {
            kind: 'transport',
            sessionReusable: false,
          });
        });
      model = typeof opened.model === 'string' ? opened.model : model;
      effort = options.effort ?? (typeof opened.reasoningEffort === 'string' ? opened.reasoningEffort : undefined);
      input.onStatus?.({
        model: typeof opened.model === 'string' ? opened.model : undefined,
        effort,
        permissionMode: permissionMode(),
      });
      const id = (opened.thread as { id: string }).id;
      if (!sessionId) {
        const counts = this.countsOf(id);
        // A new thread has spent nothing yet: its first count is all spending.
        if (!input.forkFrom) counts.lastTotal = NOTHING_SPENT;
        // A fork comes with the totals of the thread it copies, and Codex 0.175.0 does not send them
        // before the first turn: the copied thread's, when known here, are the mark. A count that
        // already came (another version may send one) is kept; with neither, the first count is the mark.
        else if (!counts.lastTotal) {
          const copied = this.counts.get(input.forkFrom)?.lastTotal;
          if (copied) counts.lastTotal = { ...copied };
        }
      }
      return id;
    };
    const thread = start();
    // Reported by the turn that awaits it; a server without a thread is of no use.
    thread.catch(() => child.kill());
    input.onCommands?.([COMPACT]);

    /**
     * A `turn/completed` waits among the early events of `current` for the turn the request
     * names, or for any turn when it names none. Only one that may be the end of `current`
     * counts: not one of another thread, nor of a turn already known here to be over.
     */
    const endedEarly = (current: Turn, named: string | undefined) =>
      current.early.some((event) => {
        if (event.method !== 'turn/completed') return false;
        const params = event.params ?? {};
        const thread = params.threadId ?? params.conversationId;
        if (thread !== undefined && thread !== sessionId) return false;
        const ended = (params.turn as { id?: string } | undefined)?.id;
        if (ended !== undefined && stale.has(ended)) return false;
        return named === undefined || ended === named;
      });

    /** The turn's id is known: the requests that named another turn are withdrawn. */
    const confirmed = (current: Turn) => {
      for (const { turnId, withdraw } of current.unconfirmed.splice(0)) {
        if (turnId !== undefined && turnId !== current.id) withdraw.abort();
      }
    };

    /** Sends the interrupt a turn asked for, once its id is known. */
    const followUp = (current: Turn) => {
      if (!current.interrupting || current.interruptSent || !current.id || !sessionId || turn !== current) return;
      current.interruptSent = true;
      request('turn/interrupt', { threadId: sessionId, turnId: current.id }).catch(() => {});
    };

    /** One turn: `begin` asks the server for it, the events that follow settle it. */
    const run = async (
      onEvent: (event: AdapterEvent) => void,
      /** Answer of a turn in which the agent says nothing. */
      silentText: string,
      begin: (threadId: string, answered: (value: Record<string, unknown>) => void) => Promise<Record<string, unknown>>,
      idFromStarted = false,
    ): Promise<TurnResult> => {
      const finished = new Promise<TurnResult>((finish) => {
        turn = {
          onEvent,
          finish,
          interrupting: false,
          lastMessage: silentText,
          idFromStarted,
          searches: new Set(),
          reasoning: new Map(),
          plans: 0,
          early: [],
          unconfirmed: [],
          withdraw: new AbortController(),
        };
      });
      const mine = turn!;
      /** The request that carries the prompt went out: from then on, delivery is not known not to have happened. */
      let asked = false;
      try {
        const threadId = await thread;
        if (threadId !== sessionId) {
          sessionId = threadId;
          onEvent({ type: 'session', sessionId });
        }
        // Taken as the answer is read: the events after it in the same burst of output need it.
        asked = true;
        await begin(threadId, (started) => {
          if (idFromStarted || mine.answered) return;
          mine.id = (started.turn as { id?: string } | undefined)?.id;
          mine.answered = true;
          confirmed(mine);
          for (const message of mine.early.splice(0)) onMessage(message);
        });
        // It may have ended in the same burst of output as the answer, before its id was known.
        if (turn !== mine && mine.id) stale.add(mine.id);
        followUp(mine);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        if (turn === mine) {
          settle({
            sessionId,
            text,
            isError: true,
            failure: error instanceof RequestFailure ? error.failure : undefined,
            // The thread never opened (or resumed), or the request was never written: the prompt never went.
            ...(!asked || error instanceof NotWritten ? { undelivered: true } : {}),
          });
        }
      }
      return finished;
    };

    return {
      get alive() {
        // The process may have exited before its output closed (a descendant holds it).
        return alive && child.running;
      },
      exited: child.exited,
      pid: child.pid,
      runTurn(prompt, onEvent, attachments) {
        const params = (threadId: string) => {
          // The mode stays with the thread until a turn says another: state both, every turn.
          const collaborationMode =
            collaborating && model
              ? {
                  mode: input.interaction,
                  settings: { model, reasoning_effort: effort ?? null, developer_instructions: null },
                }
              : undefined;
          return {
            threadId,
            input: userInput(prompt, attachments),
            // A resumed thread only takes a coarse mode; state the policies every turn.
            approvalPolicy: approvalPolicy(),
            sandboxPolicy: sandboxPolicy(sandbox()),
            ...reviewer(),
            ...(options.effort ? { effort: options.effort } : {}),
            ...(collaborationMode ? { collaborationMode } : {}),
          };
        };
        // Each refusal is handled whichever attempt it comes in; each can come once, so this ends.
        const attempt = (threadId: string, answered: (value: Record<string, unknown>) => void): Promise<Record<string, unknown>> =>
          request('turn/start', params(threadId), undefined, answered).catch((error: unknown) => {
            // Without the reviewer, the turn runs at the floor: more restricted, so it may run now.
            if (refusedReviewer(error)) {
              dropReviewer();
              return attempt(threadId, answered);
            }
            // Without plan mode, this turn fails rather than carry out what was only to be planned;
            // the next ones run out of plan mode, as the agent's status then says.
            if (refusedPlan(error)) {
              dropPlan();
              // Asked to plan: nothing runs. Not asked to: it runs, without the field Codex refused.
              if (planning()) throw new RequestFailure(PLANLESS, { kind: 'permission', sessionReusable: true });
              return attempt(threadId, answered);
            }
            // A Codex without image inputs: this message fails (its images cannot go as they were
            // to), and the next ones get theirs as paths in the text.
            if (refusedImages(error, attachments)) {
              input.onCapabilities?.({ attachments: { images: false, files: [], steer: false } });
              throw new RequestFailure(
                `this Codex does not take images in a message (${error instanceof Error ? error.message : String(error)}); send the message again: its images will go as paths`,
                { kind: 'unknown', sessionReusable: true },
              );
            }
            throw error;
          });
        return run(onEvent, '', attempt);
      },
      runCommand(text, onEvent) {
        if (text !== `/${COMPACT.name}`) return undefined;
        // The server runs the compaction as a turn of its own.
        return run(onEvent, 'Context compacted.', (threadId) => request('thread/compact/start', { threadId }), true);
      },
      steer(text, id, attachments) {
        const current = turn;
        // Only into a turn whose id is known: `turn/steer` names the turn it expects.
        if (!alive || !current || !current.answered || !current.id || !sessionId || current.interrupting) {
          return Promise.resolve(false);
        }
        const clientId = randomUUID();
        return new Promise<boolean>((resolve) => {
          let requestId: number | undefined;
          let told = false;
          const steer = {
            id,
            turn: current,
            /**
             * Settles the steer once, and stops waiting for the request. Its record stays
             * while it may be taken in: the `userMessage` item says where, and the turn's end clears it.
             */
            answer: (taken: boolean) => {
              if (told) return;
              told = true;
              if (requestId !== undefined) forget(requestId);
              if (!taken) steers.delete(clientId);
              resolve(taken);
            },
          };
          steers.set(clientId, steer);
          request(
            'turn/steer',
            {
              threadId: sessionId,
              expectedTurnId: current.id,
              clientUserMessageId: clientId,
              input: userInput(text, attachments),
            },
            undefined,
            // Accepted is not delivered: only the `userMessage` item says that, and a turn that
            // ends without it did not get it.
            undefined,
            (sent) => (requestId = sent),
          ).catch((error: unknown) =>
            // Not written, or refused (-32600: no such turn running): surely not delivered.
            // A server that died or went silent after reading it may have delivered it.
            steer.answer(!(error instanceof NotWritten) && error instanceof RequestFailure),
          );
        });
      },
      interrupt() {
        if (!turn || turn.interrupting) return;
        turn.interrupting = true;
        // Without an id yet, whatever brings it follows up.
        followUp(turn);
      },
      close() {
        // Nothing more goes to it, the answers the host is about to give included.
        alive = false;
        child.kill();
      },
    };
  }
}
