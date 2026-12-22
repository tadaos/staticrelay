import type { JsonSchema } from './schema.ts';

export type { JsonSchema };

/** Name of the pseudo-agent that represents the human / host program. */
export const USER = 'user';

/**
 * What an agent may do without asking, the same for every CLI, from the most
 * to the least restricted:
 * - approval-required: asks before writing files or running commands that change anything.
 * - auto-accept-edits: edits files in its directory without asking; asks for the rest.
 * - auto: the CLI decides by itself what is safe (a classifier or a reviewer of its own).
 * - full-access: never asks; nothing is sandboxed.
 */
export type RunMode = 'approval-required' | 'auto-accept-edits' | 'auto' | 'full-access';

export const RUN_MODES: readonly RunMode[] = ['approval-required', 'auto-accept-edits', 'auto', 'full-access'];

/**
 * How the agent works on a message: `default` carries it out; `plan` only
 * proposes a plan (`plan` event) and carries nothing out.
 */
export type InteractionMode = 'default' | 'plan';

export const INTERACTION_MODES: readonly InteractionMode[] = ['default', 'plan'];

/**
 * A value of an MCP server's environment variable or HTTP header: the text
 * itself, which is stored as given, or `{ fromEnv }`, the name of a variable of
 * the engine's own environment, read when the agent's session opens and never
 * stored.
 */
export type McpValue = string | { fromEnv: string };

/**
 * An MCP server an agent gets besides the engine's own. `stdio` runs `command`
 * on this machine, with the user's rights; `http` reaches `url`.
 */
export type McpServer =
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, McpValue> }
  | { type: 'http'; url: string; headers?: Record<string, McpValue> };

/** An MCP server as the adapter gets it: every `{ fromEnv }` replaced by the variable's value. */
export type ResolvedMcpServer =
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string> }
  | { type: 'http'; url: string; headers?: Record<string, string> };

/**
 * Tools an agent does without. Each entry of `deny` is a tool's name as its CLI
 * names it, `mcp:<server>` for every tool of a server, or `mcp:<server>:<tool>`.
 * A tool of the engine's own server goes by its name only, one per entry
 * (`mcp:relay:schedule_message`): the engine itself then does not offer it to
 * the agent and refuses its call, whatever the CLI does, and whatever
 * `capabilities.toolDeny` says. The server whole, or a wildcard that covers
 * it, is refused.
 */
export interface ToolRules {
  deny?: string[];
}

/**
 * What the agents an agent creates with `delegate` run with, where that is not
 * simply what it runs with. Only an agent nobody created has rules: they hold
 * for its children at every level.
 */
export interface ChildRules {
  /**
   * False: they get none of its MCP servers (`mcpServers`): neither their
   * sessions nor their records have what those carry (a credential in a
   * server's `env` or `headers`). Default true. Not a sandbox: a child runs as
   * the same user of the system as its parent.
   */
  mcpServers?: boolean;
  /** Tools they do without, besides those it does without itself; entries as in `ToolRules.deny`. */
  deny?: string[];
  /**
   * Names of adapters the host knows, besides its own kind, that it may create
   * children on (`delegate` with `adapter`). Default none: only its own CLI.
   */
  adapters?: string[];
}

/** An MCP server of an agent's session, as its CLI last said. */
export interface McpServerState {
  name: string;
  status: 'starting' | 'ready' | 'failed';
  /** Why it failed, as the CLI said (cut short). */
  error?: string;
}

/**
 * What a tool call does, in terms every adapter shares, so that a client shows
 * a Bash of Claude and a command of Codex the same way. The adapter adds it
 * only for tools it recognizes; the raw input stays in `input`.
 */
export type ToolDetail =
  | { kind: 'command'; command: string; cwd?: string }
  | { kind: 'file_change'; changes: FileChange[] }
  | { kind: 'web_search'; query: string }
  | { kind: 'todo'; steps: TodoStep[] }
  | { kind: 'subagent'; prompt: string; description?: string }
  | { kind: 'mcp'; server: string; tool: string };

export interface FileChange {
  path: string;
  /**
   * May be an estimate made before the tool runs: Claude's `Write` is `add` when
   * the file did not exist, in the agent's directory, as the call came in.
   */
  operation: 'add' | 'update' | 'delete';
  /** Lines removed start with "-", lines added with "+"; absent when the adapter cannot tell. */
  diff?: string;
}

export interface TodoStep {
  text: string;
  status: 'pending' | 'running' | 'completed';
}

/**
 * Tokens one turn spent, not those of the whole process or conversation.
 * `inputTokens` counts every input token, those read from and written to the
 * cache included; `cachedInputTokens` and `cacheCreationTokens` say how many of
 * them were. `reasoningTokens` are part of `outputTokens`.
 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheCreationTokens?: number;
  reasoningTokens?: number;
}

/** Image types an attachment can be sent to an agent as: the content is checked against the type. */
export const IMAGE_TYPES: readonly string[] = ['image/gif', 'image/jpeg', 'image/png', 'image/webp'];

/**
 * A file the user attached to messages. The engine keeps its content in its own
 * folder of attachments, never in an agent's working directory. `kind` is
 * `image` for the types of `IMAGE_TYPES`, `file` for anything else.
 */
export interface Attachment {
  /** Made by the engine (32 hex digits); the only name the file has on disk. */
  id: string;
  kind: 'image' | 'file';
  /** What the client called it: a label, never a path. */
  name: string;
  mimeType: string;
  /** Bytes. */
  size: number;
}

/**
 * An attachment as a message carries it. `delivery` says how the agent got it,
 * once the message was handed to the agent: `inline` in the message itself
 * (an image or document block, an image input), `path` as a line with its path
 * in the text, for the agent to read from disk.
 */
export interface MessageAttachment extends Attachment {
  delivery?: 'inline' | 'path';
}

/** An attachment an adapter puts in the message itself (`delivery: 'inline'`); its content is at `path`. */
export interface TurnAttachment extends Attachment {
  path: string;
}

/** Normalized events an adapter emits while a turn is running. */
export type AdapterEvent =
  | { type: 'session'; sessionId: string }
  /**
   * A block of the answer, whole. `id` ties it to the `delta`s that came before it.
   *
   * `parent`, here and in `reasoning`, `tool_use` and `tool_result`: a subagent of the
   * agent's own CLI said or did this, not the agent. It is the `id` of the `tool_use`
   * that called the subagent. Given when `capabilities.subagentItems` is declared.
   */
  | { type: 'text'; text: string; id?: string; parent?: string }
  /** A block of the agent's reasoning, whole. */
  | { type: 'reasoning'; text: string; id?: string; parent?: string }
  /** The plan the agent proposes, in markdown, whole: what a turn in plan mode gives. */
  | { type: 'plan'; text: string; id?: string }
  /**
   * A piece of a block that is still open. Not state: the engine passes it on
   * (`Engine.onDelta`) and never stores it. The whole block follows as a `text`,
   * `reasoning` or `plan` with the same `id`.
   */
  | { type: 'delta'; kind: 'text' | 'reasoning' | 'plan'; id: string; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown; detail?: ToolDetail; parent?: string }
  | { type: 'tool_result'; id: string; isError: boolean; text: string; exitCode?: number; parent?: string }
  /** Something the CLI reports outside the answer. Codes so far: `compaction`, `model_rerouted`, `retrying`. */
  | { type: 'notice'; level: 'info' | 'warning' | 'error'; code?: string; text: string }
  /**
   * The agent took in the text handed to `steer` with this `id`, at this point
   * of the turn: the engine stores the message's item here. Also confirms the
   * text reached the turn.
   */
  | { type: 'steered'; id: string }
  /**
   * The CLI changed the interaction mode by itself during the turn: Claude
   * leaves plan mode when the user approves its plan. Not an item: the agent's
   * record follows it.
   */
  | { type: 'interaction'; interaction: InteractionMode };

/** How an adapter asks the host. */
export interface RequestOptions {
  /**
   * The request may not be what it seems (its turn is not known yet to be this
   * one): never answered from what was accepted for the session, and an
   * `acceptForSession` for it counts this once.
   */
  once?: boolean;
  /** Withdraws the request: it expires, and the adapter gets a refusal (or no answers). */
  signal?: AbortSignal;
}

/**
 * Why a turn of an agent set to plan (`interaction: 'plan'`) whose CLI has no
 * plan mode runs nothing: it never carries a message out by itself.
 */
export const PLANLESS =
  'its CLI has no plan mode, and an agent set to plan carries nothing out; change interaction to "default" with agent.update to let it run';

/** What an adapter needs to open a session for one agent. */
export interface SessionInput {
  /** Agent name, for adapters that need per-agent files. */
  agent: string;
  /** Conversation to continue; undefined when the agent has none yet. */
  sessionId?: string;
  /**
   * Given only without `sessionId`: the session starts a new conversation that
   * is a copy of this one (of the same CLI), which stays as it was. The new
   * conversation's id comes, as any other, in a `session` event. Given only to
   * an adapter that declares `fork`.
   */
  forkFrom?: string;
  cwd: string;
  model?: string;
  /**
   * How the agent runs, as the engine settled it from what the agent asks and
   * what the adapter offers (`capabilities.modes`). When given, the adapter's own
   * permission options are ignored. Absent: those options decide.
   */
  mode?: RunMode;
  /**
   * `plan` puts the CLI in its plan mode, `default` keeps it out of it (and takes
   * a conversation out of it). Given only to an adapter that declares `planMode`.
   * Absent: the adapter's options decide.
   */
  interaction?: InteractionMode;
  /** Relay protocol + role text, appended to the agent's system prompt. */
  instructions: string;
  /** MCP endpoint the agent uses to reach the other agents. */
  mcp: { name: string; url: string };
  /**
   * MCP servers of the agent's own, values resolved; none is named `mcp.name`.
   * Given only with servers of the types the adapter declares (`capabilities.mcp`).
   */
  mcpServers?: Record<string, ResolvedMcpServer>;
  /**
   * False: the servers the user configured in the CLI are left out; only
   * `mcpServers` and the engine's own count. Given only when the agent says,
   * and `false` only to an adapter that declares `mcp.userMcp`.
   */
  userMcp?: boolean;
  /** Tools to turn off (`ToolRules`); given only to an adapter that declares `toolDeny`. */
  tools?: { deny: string[] };
  /**
   * Asks the host whether the agent may use a tool. Set when the host decides
   * approvals; otherwise anything not pre-approved is denied. Refused once the
   * session is not the agent's live one.
   */
  requestApproval?: (tool: string, input: unknown, options?: RequestOptions) => Promise<ApprovalDecision>;
  /**
   * Puts the agent's questions to the user. Resolves with undefined when nobody
   * answered. Set exactly when `requestApproval` is.
   */
  requestUserInput?: (questions: UserQuestion[], options?: RequestOptions) => Promise<UserAnswers | undefined>;
  /**
   * Tells the host what the agent reports about itself. May be called at any
   * time while the session is open, also between turns; only the fields given change.
   */
  onStatus?: (status: Partial<AgentStatus>) => void;
  /** Tells the host which commands the agent takes. */
  onCommands?: (commands: AgentCommand[]) => void;
  /**
   * Tells the host the models the agent's CLI offers, when the CLI says. The
   * catalog is the installed CLI's, not the agent's. May be called at any time
   * while the session is open.
   */
  onModels?: (models: AgentModel[]) => void;
  /**
   * Corrects what the adapter declared, for this agent, once the session finds
   * that the CLI it runs does not offer something (or does after all). Only the
   * fields given change; may be called at any time while the session is open.
   */
  onCapabilities?: (capabilities: Partial<AdapterCapabilities>) => void;
  /**
   * Tells the host the work the agent left running in the background (commands,
   * subagents), the whole list each time; empty when none is left. May be
   * called at any time while the session is open. Offered when
   * `capabilities.background` is declared.
   */
  onBackground?: (tasks: BackgroundTask[]) => void;
  /** Directory where the adapter may write scratch files. */
  workDir: string;
  /** Adapter-specific options straight from the agent spec. */
  options: Record<string, unknown>;
}

/** Work an agent left running in the background, as its CLI reports it. */
export interface BackgroundTask {
  /** The CLI's id for it. */
  id: string;
  kind: 'command' | 'subagent' | 'other';
  description?: string;
  /**
   * The `id` of the `tool_use` that started it, when the CLI says: the same work
   * as that item, and the `parent` of what a subagent says and does.
   */
  call?: string;
  /** What it is doing now, in the CLI's words. */
  progress?: string;
}

/**
 * Why a turn gave no answer:
 * - usage_limit: the account ran out of quota; works again later by itself.
 * - provider: the model provider refused or failed the request.
 * - transport: the agent process died, hung or could not be reached.
 * - permission: the agent is not allowed to proceed (credentials, sandbox, policy).
 * - interrupted: stopped on request.
 * - output: the message asked for structured output (`outputSchema`) and the
 *   turn ended without a valid one handed to `submit_output`.
 * - unknown: anything else.
 */
export type FailureKind = 'usage_limit' | 'provider' | 'transport' | 'permission' | 'interrupted' | 'output' | 'unknown';

export interface TurnFailure {
  kind: FailureKind;
  /** When the agent can work again (epoch ms), if it said so. */
  retryAt?: number;
  /**
   * False when the conversation itself is lost or unusable, so that trying
   * again only works on a new one (`Engine.resetSession`). Default true.
   */
  sessionReusable?: boolean;
}

export interface TurnResult {
  sessionId?: string;
  /** Final answer of the turn, or what went wrong. */
  text: string;
  isError: boolean;
  /** Class of the failure; the engine assumes `unknown` when an adapter gives none. */
  failure?: TurnFailure;
  /** The turn was stopped on request: neither an answer nor a failure of the agent. */
  interrupted?: boolean;
  /**
   * The adapter knows the prompt never reached the CLI (the session could not
   * open or resume the conversation before it was written). Set only when that
   * is certain: an uncertain delivery counts as made.
   */
  undelivered?: boolean;
  costUsd?: number;
  /** Tokens this turn spent. */
  usage?: TokenUsage;
}

/**
 * A running agent process that outlives its turns. The engine never calls
 * `runTurn` while another turn of the same session is running.
 */
export interface AgentSession {
  /** False once the process is gone; the engine then opens a new session. */
  readonly alive: boolean;
  /**
   * Resolves once the session's process is gone, after `close()` or by itself.
   * The engine opens no other session of the same agent before then (two
   * processes of a CLI in one conversation could corrupt it), or before
   * `interruptGraceMs` passed. Absent: nothing to wait for.
   */
  readonly exited?: Promise<void>;
  /**
   * The id of the session's process in the operating system, when it has one:
   * the root of its tree (a CLI may run under a launcher, and starts processes
   * of its own). Read once, as the session opens.
   */
  readonly pid?: number;
  /**
   * One prompt in, one final answer out. Resolves, never rejects, on agent failure.
   * `attachments` go in the message itself, as the adapter declared it takes them
   * (`capabilities.attachments`); the engine already wrote the paths of the others
   * into `prompt`.
   */
  runTurn(prompt: string, onEvent: (event: AdapterEvent) => void, attachments?: TurnAttachment[]): Promise<TurnResult>;
  /**
   * Runs `text` (which starts with "/") as a command of the agent itself, such
   * as "/compact", in place of a turn: same rules as `runTurn`. Returns
   * undefined when this agent has no such command; the text is then an
   * ordinary prompt.
   */
  runCommand?(text: string, onEvent: (event: AdapterEvent) => void): Promise<TurnResult> | undefined;
  /**
   * Hands `text` to the turn that is running, for the agent to read before it
   * ends. Resolves true once the CLI took it into that turn, and also when
   * that is uncertain (the text was written and the process died, or the
   * session was closed, before the CLI said); false only when the text was
   * never written or the CLI refused it. Never rejects. The turn's result
   * answers a text taken in, so `runTurn` does not settle before the CLI is
   * done with it. Where the agent takes it in, the adapter emits
   * `{ type: 'steered', id }`. Offered when `capabilities.steer` is declared.
   * `attachments` as in `runTurn`; given only when `capabilities.attachments.steer`
   * is declared.
   */
  steer?(text: string, id: string, attachments?: TurnAttachment[]): Promise<boolean>;
  /**
   * Asks the running turn to stop; `runTurn` then settles with `interrupted`.
   * Texts handed to it with `steer` that the agent has not read yet are dropped.
   */
  interrupt(): void;
  /**
   * Stops one piece of the work reported by `onBackground`, by its `id`, and
   * leaves the rest and any turn running. Resolves true once the CLI took the
   * request, false when it refused or the session ended first; never rejects.
   * The list that follows (`onBackground`) says what became of it. Offered when
   * `capabilities.backgroundStop` is declared.
   */
  stopBackground?(id: string): Promise<boolean>;
  /** Ends the process. A turn still running settles as an error. */
  close(): void;
}

/**
 * What an adapter's CLI does for sure. The engine and clients read these, never
 * the adapter's name. An absent field means the adapter does not offer it.
 */
export interface AdapterCapabilities {
  /** Stops a turn through its protocol, without killing the process. */
  interrupt?: boolean;
  /** Asks the host before using a tool it is not pre-approved for (`requestApproval`). */
  approvals?: boolean;
  /** Puts questions to the user (`requestUserInput`). */
  questions?: boolean;
  /** The `message` of a `decline` reaches the agent. */
  declineMessage?: boolean;
  /**
   * Has a plan mode (`interaction: 'plan'`): the agent answers with a plan
   * (`plan` event) and carries nothing out.
   */
  planMode?: boolean;
  /**
   * Leaving plan mode comes as an approval request (the agent asks to carry its
   * plan out). Without it, the client leaves plan mode itself (`interaction: 'default'`).
   */
  planApproval?: boolean;
  /** Run modes the CLI guarantees; a mode asked for and not here runs as `approval-required`. */
  modes?: RunMode[];
  /** Runs commands of its own CLI (`runCommand`) and lists them (`onCommands`). */
  commands?: boolean;
  /** Reports the cost of each turn (`costUsd`). */
  cost?: boolean;
  /** A new process continues an earlier conversation by its `sessionId`. */
  resume?: boolean;
  /** Starts a conversation that is a copy of another, which stays as it was (`SessionInput.forkFrom`). */
  fork?: boolean;
  /** Passes on the agent's reasoning (`reasoning` events) when the model gives it. */
  reasoning?: boolean;
  /** Sends the answer and the reasoning in pieces as they are written (`delta` events). */
  streaming?: boolean;
  /** Reports the tokens of each turn (`usage`). */
  usage?: boolean;
  /** Takes a message into the turn that is running (`steer`). */
  steer?: boolean;
  /** Reports the work the agent leaves running in the background (`onBackground`). */
  background?: boolean;
  /** Stops one piece of that work and leaves the rest running (`stopBackground`). */
  backgroundStop?: boolean;
  /** Marks what a subagent of its CLI says and does with the call that started it (`parent`). */
  subagentItems?: boolean;
  /** Tells the models of its CLI: from a session (`onModels`) and without one (`listModels`). */
  models?: boolean;
  /**
   * What it takes in the message itself (`TurnAttachment`); any other attachment
   * reaches the agent as its path in the text.
   */
  attachments?: AttachmentCapabilities;
  /**
   * MCP servers of the agent's own (`SessionInput.mcpServers`), by type; and
   * `userMcp`: leaves the servers the user configured in the CLI out (`userMcp: false`).
   */
  mcp?: { stdio?: boolean; http?: boolean; userMcp?: boolean };
  /** Turns tools off (`SessionInput.tools`). */
  toolDeny?: boolean;
}

/** What `AgentAdapter.listModels` is given. */
export interface ListModelsOptions {
  /** Directory the CLI starts in. */
  cwd: string;
  /** Kills the CLI; the promise then rejects, once the process is gone. */
  signal?: AbortSignal;
  /** How long the CLI may take to answer. Default: the adapter's, a short one. */
  timeoutMs?: number;
}

export interface AttachmentCapabilities {
  /** Images of every type of `IMAGE_TYPES`. */
  images?: boolean;
  /** Types of files (not images), by MIME type, e.g. `application/pdf`. */
  files?: string[];
  /**
   * Takes these in a message that goes into a running turn too. Without it, a
   * message with attachments waits for a turn of its own.
   */
  steer?: boolean;
}

/**
 * One adapter per agent CLI. The conversation survives the process: a session
 * opened with the `sessionId` of an earlier one continues it.
 */
export interface AgentAdapter {
  readonly kind: string;
  /** What it does; absent means nothing was declared. */
  readonly capabilities?: AdapterCapabilities;
  /**
   * Throws, naming what is wrong, when the options contradict the modes (an
   * option that changes permissions next to a `mode`), the agent's MCP servers
   * or the tools it does without (an option that sets them next to
   * `mcpServers`, `userMcp` or `tools`), or touch the engine's own MCP server,
   * `mcpName` (`SessionInput.mcp.name`), whatever the mode; and when `tools`
   * names what the CLI cannot turn off. Called when an agent is added or
   * updated, before anything changes.
   */
  checkSpec?(spec: {
    mode?: RunMode;
    interaction?: InteractionMode;
    options: Record<string, unknown>;
    mcpName: string;
    /** As the agent gives them, values unresolved; the engine already checked their form. */
    mcpServers?: Record<string, McpServer>;
    userMcp?: boolean;
    tools?: ToolRules;
  }): void;
  open(input: SessionInput): AgentSession;
  /**
   * Starts the CLI only to read the models it offers, and ends it: no turn, no
   * tokens spent, nothing of the user's that starts with a session (MCP servers,
   * hooks, a login). Starts the CLI with the least it needs, none of an agent's
   * options. Settles once the process is gone, however it ends (answer,
   * failure, timeout, `signal`); rejects, naming why, without a catalog.
   */
  listModels?(options: ListModelsOptions): Promise<AgentModel[]>;
}

/**
 * A command the host runs to prepare a checkout (`ProjectRecord.setup`): a
 * program and its arguments, never a line for a shell. A script goes as
 * `{ command: 'node', args: ['scripts/setup.mjs'] }`, or with the interpreter it needs.
 */
export interface SetupCommand {
  command: string;
  args?: string[];
}

/**
 * A folder registered on this engine, for agents to work in: its root and,
 * when it is the root of a Git checkout, the managed worktrees made from it.
 * Keyed by `id`.
 */
export interface ProjectRecord {
  /** Made by the engine; fixed. */
  id: string;
  title: string;
  /** Absolute and canonical (links and junctions resolved); fixed. */
  root: string;
  /** What `worktree.create { runSetup: true }` runs in a new worktree. */
  setup?: SetupCommand;
  /** Taken out (`project.remove`); kept for the agents and worktrees that mention it. */
  removed?: true;
}

/**
 * A checkout of a project's repository that the engine made (`git worktree
 * add`) in a folder of its own, on a new branch, for one agent at a time.
 * Keyed by `id`, which the client chose.
 * - creating: base, branch and folder are stored; Git (and the setup, when
 *   asked) runs.
 * - ready: an agent can be moved to it.
 * - removing: `git worktree remove` runs.
 * - removed: the folder is gone; the branch stays.
 * - failed: Git or the setup failed, or a restart cut the operation short;
 *   `error` says why. The folder, if any, is kept as it was, for a look and
 *   `worktree.remove`.
 */
export interface WorktreeRecord {
  id: string;
  projectId: string;
  /** The folder, made by the engine under its own: absolute. */
  path: string;
  /** The base as asked (`HEAD` when not given). */
  baseRef: string;
  /** The commit the base named when the worktree was made. */
  baseCommit: string;
  /** The repository's common folder (`git rev-parse --git-common-dir`), canonical. */
  gitCommonDir: string;
  /**
   * Git's own folder for this checkout (`<gitCommonDir>/worktrees/<name>`),
   * canonical, once Git made it: what tells this checkout from another one put
   * at the same path. Absent while being made, or when Git never made it.
   */
  gitDir?: string;
  branch: string;
  /** The project's setup command was asked to run in it. */
  runSetup?: true;
  status: 'creating' | 'ready' | 'removing' | 'removed' | 'failed';
  /** Why it failed, in a line: never the output of a script. */
  error?: string;
  /**
   * The last restore of a checkpoint in it (`checkpoint.restore`):
   * - applying: under way; the files may be changing.
   * - completed: its files are those of the target, as checked.
   * - failed: not done, and the files are as they were before it (put back
   *   from `backup` if it had begun writing), or a recovery released it.
   * - interrupted: not done, and the files could not be confirmed as either;
   *   no turn runs in it and no agent moves to it until `checkpoint.recover`.
   */
  restore?: {
    id: string;
    status: 'applying' | 'completed' | 'failed' | 'interrupted';
    target: { turnId: number; point: 'before' | 'after' };
    /** The capture of the files as they were just before it wrote anything. */
    backup?: { ref: string; commit: string };
    /** How an interrupted one was resolved. */
    recoveredBy?: 'restoreBackup' | 'acceptCurrent';
    error?: string;
  };
}

/**
 * A capture of the files of a worktree: pending while it is to be made, ready
 * with the commit that holds it (kept by `ref`, never on a branch), or
 * unavailable, saying why.
 */
export type SnapshotPoint =
  | { status: 'pending' }
  | { status: 'ready'; ref: string; commit: string; at: number }
  | { status: 'unavailable'; reason: string };

/**
 * The files of a worktree around one turn of the agent in it: as they were just
 * before the CLI got the message, and once it was done. Keyed by `id`, the
 * turn's id.
 */
export interface CheckpointRecord {
  /** `TurnRecord.id`. */
  id: number;
  agent: string;
  worktreeId: string;
  before: SnapshotPoint;
  after: SnapshotPoint;
}

/** What a turn changed, as `git diff` writes it. */
export interface CheckpointDiff {
  patch: string;
  /** The patch was cut at the limit (1 MiB). */
  truncated: boolean;
}

/**
 * Where an agent works, as a registered place: the root of project
 * `projectId`, or its managed worktree `worktreeId`.
 */
export interface AgentWorkspace {
  projectId: string;
  worktreeId?: string;
}

export interface AgentSpec {
  name: string;
  adapter: AgentAdapter;
  /** What this agent is for; shown to itself and to its peers. */
  role?: string;
  /** Working directory of an agent without `workspace`. */
  cwd?: string;
  /**
   * Works in a registered place instead of `cwd` (the two do not go together).
   * Absent for an agent the state knows: the place it had.
   */
  workspace?: AgentWorkspace;
  model?: string;
  /** Agents this one may contact. Default: everyone. */
  peers?: string[];
  /** Session to resume from a previous run. */
  sessionId?: string;
  /** What it may do without asking; overrides the adapter's permission options. */
  mode?: RunMode;
  /** Whether it carries out messages or only plans. */
  interaction?: InteractionMode;
  /**
   * Compacts its conversation by itself (its CLI's `/compact`) when a turn ends
   * with more than this fraction of the context window in use: from 0.5 to 0.95.
   * Absent: never.
   */
  autoCompact?: number;
  /** MCP servers of its own, by name (letters, digits, `_` and `-`). */
  mcpServers?: Record<string, McpServer>;
  /** False: the MCP servers the user configured in the CLI are left out. Default true. */
  userMcp?: boolean;
  /** Tools it does without. */
  tools?: ToolRules;
  /** Rules for the agents it creates with `delegate`; not for an agent that was itself created so. */
  children?: ChildRules;
  options?: Record<string, unknown>;
}

/**
 * - ask: the sender waits for the answer.
 * - send: nobody waits.
 * - task: a task the sender delegated (`TaskRecord`); nobody waits, and the
 *   answer of the turn it starts is the task's result.
 * - task_result: the engine's message with the results of tasks the receiver
 *   delegated (`tasks`); from the agent that carried out the first of them.
 * - scheduled: the text of a schedule (`ScheduleRecord`) that came due; from
 *   `schedule`. Nobody waits.
 * - continuation: the engine asks the agent to go on with a turn a restart
 *   cut short (`continues`); from `engine`. Nobody waits.
 *
 * Only `ask` and `send` come from clients and agents; the others are made by
 * the engine alone.
 */
export type MessageKind = 'ask' | 'send' | 'task' | 'task_result' | 'scheduled' | 'continuation';

/**
 * What `from` says of a message of a schedule (`MessageRecord.from`). Only a
 * label: an agent may have this name too; such a message is told by its kind.
 */
export const SCHEDULE = 'schedule';

/**
 * What `from` says of the engine's own messages (a continuation, an automatic
 * compaction). Only a label, as `SCHEDULE`: they are told by their kind and fields.
 */
export const ENGINE = 'engine';

/** What a message of kind `continuation` says to the agent. */
export const CONTINUATION_TEXT =
  'Continue where you left off. Your last turn was cut short, so a command or other action it started may have finished or may still be running. Before you repeat one that changes state, confirm it did not take effect and is not still running; if you cannot tell, say so instead of repeating it.';

/**
 * When a schedule comes due:
 * - once: at the instant `at` (epoch ms).
 * - interval: every `everyMs` (at least 60 000) from when it was set or last ran.
 * - daily: at `time` ("HH:MM", 24 h) of the machine's time zone, on `weekdays`
 *   only when given (0 is Sunday, as `Date.getDay`).
 */
export type ScheduleWhen =
  | { type: 'once'; at: number }
  | { type: 'interval'; everyMs: number }
  | { type: 'daily'; time: string; weekdays?: number[] };

/**
 * A `when` as a client gives it: as `ScheduleWhen`, and a `once` may also give
 * `at` as an instant in ISO 8601 with its time zone ("2030-01-31T09:00:00Z").
 */
export type ScheduleWhenInput = ScheduleWhen | { type: 'once'; at: string };

/**
 * A message the engine hands to an agent by itself when it comes due, as a
 * message of kind `scheduled`.
 */
export interface ScheduleRecord {
  id: number;
  /** Who gets the message. */
  agent: string;
  text: string;
  when: ScheduleWhen;
  /** The agent's conversation starts anew before each run's message. */
  fresh?: boolean;
  /** Off: it never comes due (a `once` that ran is off). */
  enabled: boolean;
  /**
   * Why it is off: set so by the user (`user`) or by the agent that set it
   * (`agent`), three failures in a row (`failures`), or a `once` that ran
   * (`done`). Absent while on. A restart never turns on one that was set off on purpose.
   */
  offBy?: 'user' | 'agent' | 'failures' | 'done';
  /** When it comes due next; absent when off. Never before `lastRunAt`. */
  nextRunAt?: number;
  /** When it last ran (or was skipped, or failed). */
  lastRunAt?: number;
  /**
   * How the last run went: its message was queued (`started`), there was no
   * agent to take it or the time was missed (`skipped`), or it could not be
   * queued (`failed`, with `lastError`).
   */
  lastStatus?: 'started' | 'skipped' | 'failed';
  lastError?: string;
  /** Messages it queued so far. */
  runs: number;
  /**
   * Failures in a row (its message could not be queued, or did not reach the
   * agent's CLI); three turn it off. Absent when none.
   */
  failures?: number;
  /** `user`, or the agent that set it (for itself). */
  createdBy: string;
  createdAt: number;
  /** Taken out (`schedule.remove`, or its agent was removed); kept for the history that mentions it. */
  removed?: boolean;
}

/**
 * How a message of the user is handed to its receiver:
 * - queue: waits for the turns before it (default).
 * - steer: goes into the turn that is running, for the agent to read before it
 *   ends. When that cannot be done (the agent waits for an answer to a request,
 *   the text is a command of its CLI, the CLI refuses it), it waits ahead of
 *   the messages that wait their turn, after the others sent so: next to run.
 * - auto: into the running turn when possible, else queued last, as `queue`.
 * - interrupt: stops the running turn and goes first in the queue.
 */
export type DeliveryMode = 'queue' | 'steer' | 'auto' | 'interrupt';

/** How a message was handed over: it started a turn, waits in the queue, or went into a running turn. */
export type Delivery = 'started' | 'queued' | 'steered';

/** The host's answer to an agent that wants to use a tool. */
export type ApprovalDecision =
  | { type: 'accept' }
  /** Accept, and do not ask again for the same thing while the session lasts. */
  | { type: 'acceptForSession' }
  /** Refuse; `message` tells the agent why, so it can change course. */
  | { type: 'decline'; message?: string }
  /** Refuse and stop the turn. */
  | { type: 'cancel' };

/** A question an agent puts to the user, with suggested answers. */
export interface UserQuestion {
  /** Key of this question in the answers. */
  id: string;
  /** Short label, a word or two. */
  header?: string;
  question: string;
  options: Array<{ label: string; description?: string }>;
  /** More than one option may be chosen. */
  multiSelect?: boolean;
}

/** Question id -> chosen option labels, or free text the user wrote instead. */
export type UserAnswers = Record<string, string[]>;

/** A command of the agent's own CLI, run by a user message that starts with `/name`. */
export interface AgentCommand {
  name: string;
  description?: string;
  /** What to write after the name, e.g. "[model]". */
  argumentHint?: string;
}

/** A model an agent's CLI offers. */
export interface AgentModel {
  /** What goes in the agent's `model`. */
  id: string;
  /** Other names the CLI takes for the same model (Claude's `opus` is also `claude-opus-5-5`). */
  aliases?: string[];
  /** Name to show. */
  name?: string;
  description?: string;
  /**
   * The values `options.effort` takes with this model, when the CLI says; an
   * empty list when it says the model takes none.
   */
  efforts?: string[];
  /** The model the CLI uses when none is given. */
  default?: boolean;
}

/** The models the CLI of one kind of adapter offers, as it last said. Keyed by `adapter`. */
export interface ModelsRecord {
  /** Kind of the adapter (`AgentAdapter.kind`). */
  adapter: string;
  models: AgentModel[];
  /** When the list last changed (epoch ms). */
  updatedAt: number;
}

/** How much of a usage allowance is spent. */
export interface UsageWindow {
  /** Which allowance, e.g. "5h" or "7d". */
  name: string;
  usedPercent: number;
  /** When it starts over (epoch ms). */
  resetsAt?: number;
}

/**
 * What an agent last reported about itself: what the status line of its own
 * CLI would show. Every field is absent until the agent says it.
 */
export interface AgentStatus {
  /** Model in use, as the agent names it. */
  model?: string;
  /** Reasoning effort in use. */
  effort?: string;
  /** How the agent treats what needs permission, in its CLI's own terms. */
  permissionMode?: string;
  /** The run mode in effect, which may be less than the one asked for (`AgentRecord.mode`). */
  mode?: RunMode;
  /** The interaction mode in effect. */
  interaction?: InteractionMode;
  /** Tokens of the conversation that the next request carries, and the model's window. */
  context?: { usedTokens: number; maxTokens?: number };
  limits?: UsageWindow[];
  /** The MCP servers of its live session, as its CLI said; absent while no open session has said. */
  mcp?: McpServerState[];
  /**
   * Work it left running in the background, while its process is open: the
   * engine does not close an idle process that has some (up to a limit).
   * Absent or empty when none.
   */
  background?: BackgroundTask[];
  /**
   * Whether the agent's `model` (the CLI's default, without one) is in the
   * catalog of its adapter (`ModelsRecord`). Absent without a catalog. A model
   * that is not there still runs: the catalog may be old, and the CLI decides.
   */
  modelKnown?: boolean;
  /**
   * Whether that model takes the agent's `options.effort`, as the catalog says.
   * Absent without an effort, or when the catalog does not tell.
   */
  effortKnown?: boolean;
}

/** An agent as the engine knows it. Keyed by `name`. */
export interface AgentRecord {
  name: string;
  /** Kind of the adapter that drives it. */
  adapter: string;
  /** What that adapter declared it does, as of when the agent was added. */
  capabilities?: AdapterCapabilities;
  role?: string;
  model?: string;
  /** The folder it works in: the folder of `workspace` when it has one. */
  cwd?: string;
  /** The registered place it works in (`agent.moveWorkspace`); absent for a folder of its own. */
  workspace?: AgentWorkspace;
  /** Adapter-specific options, as given when the agent was added. */
  options?: Record<string, unknown>;
  /** Run mode asked for; `status.mode` says the one in effect. Absent: the options decide. */
  mode?: RunMode;
  /** Interaction mode asked for; `status.interaction` says the one in effect. */
  interaction?: InteractionMode;
  /** Fraction of the context window past which the engine compacts its conversation (see `AgentSpec.autoCompact`). */
  autoCompact?: number;
  /**
   * MCP servers of its own, as given: a `{ fromEnv }` stays a name, its value is
   * never stored. `status.mcp` says how they are.
   */
  mcpServers?: Record<string, McpServer>;
  /** False: the user's own MCP servers are left out. */
  userMcp?: boolean;
  /** Tools it does without. */
  tools?: ToolRules;
  /** Rules for the agents it creates with `delegate` (see `ChildRules`); absent for one created so. */
  children?: ChildRules;
  /** Agents it may contact; absent means everyone. */
  peers?: string[];
  /** Conversation the next turn continues. */
  sessionId?: string;
  /**
   * Set while an agent made by a fork has no conversation of its own yet: its
   * next session starts as a copy of this one. Cleared once that session says
   * its conversation's id (or by `session.reset` or `session.switch`).
   */
  forkFrom?: ConversationRef;
  /**
   * A pending context: the transcript of that conversation goes, as a block of
   * text, before the first message of the next turn that reaches the agent's CLI
   * (not a command of the CLI). Cleared once that turn shows the CLI worked, or
   * by `context.clear`; a new one replaces it.
   */
  contextFrom?: ContextRef;
  /** A turn is running. */
  busy: boolean;
  /**
   * The process of its open session, as the operating system knows it: the root
   * of a tree (the CLI may be a child of it, and has children of its own).
   * Absent while no session is open, and for an adapter without a process.
   */
  pid?: number;
  /** What the agent last reported about itself. */
  status?: AgentStatus;
  /**
   * What `agent.update` asked while a turn of it ran: each field named here
   * will have this value (whole, as the record's own field; `null`: cleared)
   * once that turn ends, before the next message of its queue starts. Absent
   * when nothing waits.
   */
  pendingUpdate?: {
    model?: string | null;
    role?: string | null;
    options?: Record<string, unknown> | null;
    mode?: RunMode | null;
    interaction?: InteractionMode | null;
    autoCompact?: number | null;
    mcpServers?: Record<string, McpServer> | null;
    userMcp?: boolean | null;
    tools?: ToolRules | null;
    children?: ChildRules | null;
  };
  /** Taken out of the engine; kept for the history that mentions it. */
  removed?: boolean;
  /** Stopped with `hold`: its queue waits until the user resumes it or sends it a message. */
  held?: boolean;
  /**
   * The agent that created it with `delegate`, to carry out its tasks. Removing
   * that agent removes this one too.
   */
  parent?: string;
}

/**
 * A message between agents or with the user.
 * - queued: waiting for the receiver to be free.
 * - started: the receiver's turn `turn` took it; with `steered`, it went into
 *   that turn while it ran instead of starting it.
 * - delivered: handed to the user.
 * - rejected: refused before delivery; `reason` says why.
 * - dropped: was still queued when the engine stopped.
 * - cancelled: taken out of the queue by the user.
 */
export interface MessageRecord {
  id: number;
  ts: number;
  from: string;
  to: string;
  kind: MessageKind;
  text: string;
  status: 'queued' | 'started' | 'delivered' | 'rejected' | 'dropped' | 'cancelled';
  reason?: string;
  turn?: number;
  /**
   * Place in the receiver's queue, lower first. A sort key, not a position: it
   * does not change when the messages ahead of it leave the queue.
   */
  order?: number;
  /** Went into turn `turn` while it was running. */
  steered?: boolean;
  /**
   * Queued and kept where it is (`message.hold`): the queue does not go past
   * it until `message.release`. Gone once it starts, is cancelled or dropped.
   */
  held?: true;
  /**
   * The host sent it for something that is not the user (a terminal, a card of
   * its own), which it calls this. `from` is then `user` only for the record:
   * the agent's header says `from=external` and this label, and the text never
   * runs as a command of the agent's CLI.
   */
  origin?: string;
  /**
   * A message of the user, or a task, that asks for structured output: the
   * agent hands a JSON value that fits this schema to the `submit_output` tool,
   * and the turn keeps it in `TurnRecord.output` (a task too, in
   * `TaskRecord.output`). Such a message never goes into a running turn and is
   * never a command.
   */
  outputSchema?: JsonSchema;
  /** Of a `task_result`: the tasks whose results it carries, in the order they ended. */
  tasks?: number[];
  /** What the user attached, without the content (`Engine.readAttachment`). Only messages of the user have them. */
  attachments?: MessageAttachment[];
  /** Of a `scheduled` message: the schedule that queued it. */
  schedule?: number;
  /**
   * `compact`: the engine's own `/compact`, sent because the context passed
   * `autoCompact` (from `engine`, kind `send`). It runs as the agent's command.
   */
  auto?: 'compact';
  /**
   * Of a `continuation`: the turn a restart cut short that it goes on with, and
   * the first turn of that line (the one it continues, unless that one was a
   * continuation too).
   */
  continues?: { turn: number; origin: number };
}

/**
 * Work one agent (or the user) handed to another: a turn of `to` started by
 * the message `messageId` (kind `task`). It ends when that turn ends.
 * - running: queued or running.
 * - completed: the turn gave an answer, in `result`.
 * - failed / interrupted: it gave none; `result` says why, `failure` the class.
 * - cancelled: stopped by `task_cancel`, `task.cancel` or `message.cancel`.
 */
export interface TaskRecord {
  id: number;
  /** Who delegated it: an agent (by itself, or through the host: `task.start { from }`), or `user`. */
  from: string;
  /** Of a task of `user`: what the host said it comes from, when not the user (`MessageRecord.origin`). */
  origin?: string;
  /** Who carries it out. */
  to: string;
  messageId: number;
  /** What was asked. */
  text: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted' | 'cancelled';
  /** The answer, or what went wrong. Absent while running. */
  result?: string;
  /** Present when it ended without an answer. */
  failure?: Required<Pick<TurnFailure, 'kind' | 'sessionReusable'>> & Pick<TurnFailure, 'retryAt'>;
  createdAt: number;
  endedAt?: number;
  /** The result reached `from`: the message that carries it started a turn of it, or went into one. */
  delivered: boolean;
  /**
   * The turn of `from` it was delegated in: stopping that turn with `tasks`
   * cancels it. Absent when the user delegated it, or the host for an agent
   * that had no turn running then.
   */
  turn?: number;
  /** `to` was created for it, as a child of `from`. */
  child?: boolean;
  /** The `task_result` message that carries its result to `from`, once there is one. */
  wake?: number;
  /**
   * `from` was removed after a restart cut the task short: it has no one to take
   * its result anymore, and its turn is never continued.
   */
  orphaned?: boolean;
  /**
   * The structured output its turn handed to `submit_output`, when the task was
   * given an `outputSchema` (in its message's `outputSchema`). Stored as it comes.
   */
  output?: unknown;
}

export interface TurnRecord {
  id: number;
  agent: string;
  messageId: number;
  /**
   * Conversation the turn ran in: the one it resumes from the start, a new one as
   * soon as the CLI says it (stored with that), and the one it ended in.
   */
  sessionId?: string;
  /**
   * `id` of the record of that conversation (`ConversationRecord`), set with
   * `sessionId`. Group turns and their cost by this: two kinds of CLI may give
   * the same `sessionId` to conversations of one agent.
   */
  conversation?: number;
  /**
   * The conversation (its record's `id`) the turn's message went to, when the
   * turn then moved to another one (a `/clear` in it): `conversation` is the
   * one it ended in.
   */
  startedIn?: number;
  /**
   * Whether the message reached the CLI: false from the turn's start, true once
   * the engine handed it to the adapter. Absent only in a turn of an older version.
   */
  delivered?: boolean;
  /** It ran a command of the CLI (`runCommand`), the engine's own compaction included, not a message. */
  command?: true;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  startedAt: number;
  endedAt?: number;
  /** Final answer, or what went wrong. Absent while running. */
  text?: string;
  /** Present exactly when the turn ended without an answer. */
  failure?: Required<Pick<TurnFailure, 'kind' | 'sessionReusable'>> & Pick<TurnFailure, 'retryAt'>;
  costUsd?: number;
  /** Tokens the turn spent, when the agent said. */
  usage?: TokenUsage;
  /** It was asked to stop (an interrupt, or a cancel of its task) before it ended. */
  interrupting?: boolean;
  /**
   * A restart of the engine ended it while it ran (`running`), or while it
   * waited for the host to answer a request (`waiting`). Only the first can be
   * continued (`turn.continue`).
   */
  cut?: 'running' | 'waiting';
  /**
   * The value the agent handed to `submit_output` (the last valid one) when the
   * message that started the turn had an `outputSchema`. Stored as it comes,
   * while the turn runs.
   */
  output?: unknown;
}

/**
 * Something an agent waits for the host to answer.
 * - pending: waiting.
 * - resolved: answered (a question may be resolved with no `answers`; a secret
 *   request says only whether the value was `provided`, never the value).
 * - expired: the turn ended, or the engine restarted, before an answer.
 */
export type RequestRecord = {
  id: number;
  /** When it was asked. */
  ts: number;
  agent: string;
  turn: number;
  status: 'pending' | 'resolved' | 'expired';
} & (
  | { kind: 'approval'; tool: string; input: unknown; decision?: ApprovalDecision }
  | { kind: 'question'; questions: UserQuestion[]; answers?: UserAnswers }
  /**
   * A value only the user has (a token, a password), asked by the agent with the
   * `request_secret` tool. The value never reaches the state: the agent gets the
   * path of a file that holds it, removed when the turn ends.
   */
  | { kind: 'secret'; label: string; reason: string; provided?: boolean }
);

/**
 * What an item holds: something the agent said or did, or a message of the user
 * that went into the turn while it ran, at the point where it went in.
 */
export type ItemEvent =
  | Exclude<AdapterEvent, { type: 'session' } | { type: 'delta' } | { type: 'steered' } | { type: 'interaction' }>
  | { type: 'message'; messageId: number; text: string };

/** One thing an agent said or did during a turn. Never changes once written. */
export interface ItemRecord {
  id: number;
  ts: number;
  agent: string;
  turn: number;
  /** The conversation (its record's `id`) the turn was in when this was written, once known. */
  conversation?: number;
  event: ItemEvent;
}

/**
 * A piece of a block an agent is still writing: what came since the last piece
 * of the same `id`. Not stored and without `seq`. The block comes later, whole,
 * as an `item` whose event has the same `id`, and replaces the pieces. Pieces of
 * a block that never ends (the turn stopped first) are all a client gets of it.
 */
export interface TextDelta {
  agent: string;
  turn: number;
  kind: 'text' | 'reasoning' | 'plan';
  /** The adapter's id of the block, as in the `text`, `reasoning` or `plan` event of its item. */
  id: string;
  text: string;
}

/** A conversation of a given agent. */
export interface ConversationRef {
  agent: string;
  sessionId: string;
}

/**
 * A conversation whose transcript an agent is to get (`AgentRecord.contextFrom`),
 * as it was when this was set: its turns up to `upTo`, none it ran afterwards.
 */
export interface ContextRef {
  /** The agent whose conversation it is. */
  agent: string;
  /** `id` of its `ConversationRecord`. */
  conversation: number;
  createdAt: number;
  /** The last turn (`TurnRecord.id`) of that conversation it takes in. */
  upTo: number;
  /**
   * Set when it was made while the agent ran a turn (`agent.fork` in the middle
   * of one): that turn too, up to its item `item`, with what the agent had said
   * and done until then and no answer. A message still on its way into that
   * turn (the CLI has not said it read it) is not in it.
   */
  partial?: { turn: number; item: number };
}

/**
 * One conversation of an agent, in the history it can go back to. Clients key
 * it by `id`; there is one per agent, kind of adapter and `sessionId` (two CLIs
 * may give the same id to conversations that have nothing in common). Agents are known by name: an
 * agent added again under the name of a removed one (or restored) is that
 * agent, and has its history.
 */
export interface ConversationRecord {
  id: number;
  agent: string;
  /** Kind of the adapter whose CLI holds it: only an agent of the same kind can continue it. */
  adapter: string;
  sessionId: string;
  /** Given by the user, or the start of the first message of the user that ran in it. */
  title?: string;
  createdAt: number;
  /** When a message last reached it. */
  lastUsedAt: number;
  /**
   * Order of its last use among all conversations: higher was used later. The
   * history goes by it, not by the clock.
   */
  used: number;
  /**
   * The conversation it began as a copy of. With `portable`, it began with the
   * transcript of that one (a pending context, `AgentRecord.contextFrom`), not as
   * a copy made by the CLI; `adapter` is then the kind of CLI that one is of.
   */
  forkedFrom?: ConversationRef & { portable?: true; adapter?: string };
  /** Taken out of the history (`session.forget`); the CLI may still have it. */
  forgotten?: boolean;
  /**
   * The folder it ran in, canonical, once known: set for a conversation of an
   * agent with a `workspace`. Such a conversation goes on only in that folder.
   */
  cwd?: string;
}

/** The commands an agent takes, as it last listed them. Keyed by `agent`. */
export interface CommandsRecord {
  agent: string;
  commands: AgentCommand[];
}

/** A record as it is now, whole. */
export type RecordChange =
  | { type: 'agent'; record: AgentRecord }
  | { type: 'message'; record: MessageRecord }
  | { type: 'turn'; record: TurnRecord }
  | { type: 'request'; record: RequestRecord }
  | { type: 'item'; record: ItemRecord }
  | { type: 'commands'; record: CommandsRecord }
  | { type: 'conversation'; record: ConversationRecord }
  | { type: 'models'; record: ModelsRecord }
  | { type: 'task'; record: TaskRecord }
  | { type: 'schedule'; record: ScheduleRecord }
  | { type: 'project'; record: ProjectRecord }
  | { type: 'worktree'; record: WorktreeRecord }
  | { type: 'checkpoint'; record: CheckpointRecord };

/**
 * Every event carries the full record after the change, so applying one twice,
 * or skipping to a later one of the same record, does no harm. `seq` grows by
 * one per event across the whole engine, restarts included.
 */
export type EngineEvent = { seq: number; ts: number } & RecordChange;

/** Everything the engine knows, as of event `seq`. */
export interface Snapshot {
  seq: number;
  agents: AgentRecord[];
  messages: MessageRecord[];
  turns: TurnRecord[];
  requests: RequestRecord[];
  items: ItemRecord[];
  commands: CommandsRecord[];
  conversations: ConversationRecord[];
  tasks: TaskRecord[];
  schedules: ScheduleRecord[];
  models: ModelsRecord[];
  /** Absent from an engine before 0.18.0; this one always sends it. */
  projects?: ProjectRecord[];
  /** Absent from an engine before 0.18.0; this one always sends it. */
  worktrees?: WorktreeRecord[];
  /** Absent from an engine before 0.18.0; this one always sends it. */
  checkpoints?: CheckpointRecord[];
}

/**
 * What a paired device may do on the remote listener (`startServer`'s `remote`):
 * - read: subscribe (snapshot, catch-up, deltas) and read attachments.
 * - send: messages of the user (no commands of the agent) and attachments.
 * - respond: approvals and questions (not secrets).
 * Additive, with no implicit privileges; an action needs `read` with it. What
 * administers agents or credentials stays with the local owner.
 */
export type ClientPermission = 'read' | 'send' | 'respond';

/** A device paired with the server. Never holds its credential. */
export interface PairedClient {
  /** Public id: also the middle part of its credential, which it alone does not give access with. */
  id: string;
  /** A label for people: the owner's, or the one the device suggested. */
  label?: string;
  permissions: ClientPermission[];
  createdAt: number;
  /** When its credential stops being valid (ms since the epoch); it is not renewed. */
  expiresAt: number;
}

/** What the engine stores of a paired device: its digest stands in for the credential. */
export interface StoredPairedClient extends PairedClient {
  /** SHA-256, hex, of the whole credential. */
  tokenDigest: string;
}

/** What an `ask` rejects with when the other agent's turn gave no answer. */
export class AgentFailure extends Error {
  readonly agent: string;
  readonly kind: FailureKind;
  readonly retryAt?: number;
  readonly sessionReusable: boolean;

  constructor(agent: string, message: string, failure: TurnFailure) {
    super(message);
    this.name = 'AgentFailure';
    this.agent = agent;
    this.kind = failure.kind;
    this.retryAt = failure.retryAt;
    this.sessionReusable = failure.sessionReusable ?? true;
  }
}
