/**
 * Wire contract between the engine server and its clients. Types and one
 * constant only: a client can import this file without pulling in the engine.
 *
 * Frames are JSON text messages:
 * - client -> server: `Request`
 * - server -> client: `Response` (one per request) and `StreamFrame` (pushed)
 *
 * The first request of a connection must be `auth`. A second `subscribe`
 * replaces the first.
 */
import type {
  AdapterCapabilities,
  AgentModel,
  AgentRecord,
  AgentWorkspace,
  ApprovalDecision,
  Attachment,
  ChildRules,
  ClientPermission,
  Delivery,
  DeliveryMode,
  EngineEvent,
  InteractionMode,
  JsonSchema,
  McpServer,
  MessageKind,
  PairedClient,
  RunMode,
  ProjectRecord,
  ScheduleRecord,
  ScheduleWhenInput,
  SetupCommand,
  Snapshot,
  WorktreeRecord,
  CheckpointDiff,
  TaskRecord,
  TextDelta,
  ToolRules,
  UserAnswers,
} from './types.ts';

/**
 * Version of this contract. It goes up only when a change breaks a client that
 * already exists (a field removed, renamed or given another meaning); additions
 * leave it as it is. A client that states another version is refused.
 */
export const PROTOCOL_VERSION = 1;

export type {
  AdapterCapabilities,
  Attachment,
  ClientPermission,
  PairedClient,
  AttachmentCapabilities,
  MessageAttachment,
  AgentCommand,
  AgentRecord,
  AgentStatus,
  AgentWorkspace,
  BackgroundTask,
  CommandsRecord,
  AgentModel,
  ModelsRecord,
  ConversationRecord,
  ConversationRef,
  ContextRef,
  InteractionMode,
  JsonSchema,
  McpServer,
  McpServerState,
  McpValue,
  ToolRules,
  ChildRules,
  RunMode,
  FailureKind,
  MessageKind,
  DeliveryMode,
  Delivery,
  ItemEvent,
  UsageWindow,
  ApprovalDecision,
  EngineEvent,
  ItemRecord,
  MessageRecord,
  RequestRecord,
  Snapshot,
  ScheduleRecord,
  ScheduleWhen,
  ScheduleWhenInput,
  ProjectRecord,
  SetupCommand,
  WorktreeRecord,
  CheckpointRecord,
  CheckpointDiff,
  SnapshotPoint,
  TaskRecord,
  TurnRecord,
  UserAnswers,
  UserQuestion,
  TextDelta,
  TokenUsage,
  ToolDetail,
  FileChange,
  TodoStep,
} from './types.ts';

/** An agent a client asks the server to create. */
export interface AgentDefinition {
  name: string;
  /** Name of an adapter the server knows, e.g. "claude" or "codex". */
  adapter: string;
  role?: string;
  /**
   * Working directory; relative paths are taken from the server's base directory.
   * Default: that directory, for an agent without a `workspace` (given, or one
   * the engine knows it by). With a `workspace`, only its folder.
   */
  cwd?: string;
  /**
   * Works at the root of a registered project (`project.add`) instead of `cwd`.
   * Absent for an agent the engine knows: the place it had, a managed worktree
   * included. A worktree is reached with `agent.moveWorkspace`.
   */
  workspace?: AgentWorkspace;
  model?: string;
  /** Agents it may contact; absent means everyone. */
  peers?: string[];
  /** What it may do without asking; overrides the adapter's permission options. */
  mode?: RunMode;
  /** `plan`: it only proposes plans, when the adapter has a plan mode. */
  interaction?: InteractionMode;
  /** Compacts its conversation by itself past this fraction of the context window (0.5 to 0.95). */
  autoCompact?: number;
  /**
   * MCP servers of its own (`capabilities.mcp` says which types). A `stdio`
   * server is a command run on the server's machine: as powerful as running a program.
   */
  mcpServers?: Record<string, McpServer>;
  /** False: the MCP servers the user configured in the CLI are left out (`capabilities.mcp.userMcp`). */
  userMcp?: boolean;
  /**
   * Tools it does without (`capabilities.toolDeny`). A tool of the engine's own
   * server (`mcp:relay:<tool>`) can be named whatever the adapter declares: the
   * engine keeps it from the agent itself.
   */
  tools?: ToolRules;
  /** Rules for the agents it creates with `delegate`: see `ChildRules`. */
  children?: ChildRules;
  options?: Record<string, unknown>;
}

export type Command =
  /**
   * A message from the user to an agent. The answer is the text of the turn it
   * starts, or of the running turn it goes into. A text that starts with
   * `/name`, `name` being one of the agent's commands, runs that command of
   * the agent's CLI instead (e.g. "/compact"). `mode` (default `queue`) says
   * what to do when the agent is busy; see `DeliveryMode`. A message of the
   * user also lets a held agent go on. `attachments` are ids `attachment.add`
   * gave; refused with a command (a text that starts with "/"). With
   * `outputSchema` (a JSON Schema of the supported subset) the agent must hand
   * a value that fits it to `submit_output`; it lands in `TurnRecord.output`,
   * and the turn fails as `output` without one. Such a message always waits in
   * the queue and cannot be a command; an unsupported schema is `rejected`.
   * `origin`: the message is not the user's; the client passes it on for
   * something of its own (a terminal, a card), which it calls this (one line,
   * at most 100 characters). The agent is told so (`from=external`), and the
   * text never runs as a command.
   */
  | {
      type: 'message.send';
      to: string;
      text: string;
      kind?: MessageKind;
      mode?: DeliveryMode;
      attachments?: string[];
      outputSchema?: JsonSchema;
      origin?: string;
    }
  /**
   * Keeps a file for messages to attach (`message.send`): `data` is its content
   * in base64. The answer gives its id. One that no message uses within an hour
   * is deleted. Refused when too large or of a type its content does not match.
   */
  | { type: 'attachment.add'; name: string; mimeType: string; data: string }
  /**
   * An attachment of this engine and its content in base64, to show one of a
   * message. Not remembered by `commandId`: reading twice changes nothing.
   */
  | { type: 'attachment.read'; id: string }
  /** Changes the text of a queued message of the user. */
  | { type: 'message.edit'; messageId: number; text: string }
  /**
   * Keeps a queued message of the user where it is (`MessageRecord.held`) while
   * the user edits it: its turn does not start, nor that of the messages behind
   * it, until `message.release`. `already_settled` when it is no longer queued.
   */
  | { type: 'message.hold'; messageId: number }
  /** Lets a message kept with `message.hold` start in its turn. */
  | { type: 'message.release'; messageId: number }
  /**
   * Stops one piece of the work an agent left running in the background, by its
   * `id` in `AgentStatus.background`, and leaves the rest and the turn running.
   * Only with `capabilities.backgroundStop`. `already_settled` when the work is
   * not listed anymore, the session is closed or the CLI refused.
   */
  | { type: 'background.stop'; agent: string; id: string }
  /** Takes a queued message out of the queue; an agent that asked it is told so. */
  | { type: 'message.cancel'; messageId: number }
  /** Moves a queued message just ahead of `before`, in the same queue, or to the end with `null`. */
  | { type: 'message.move'; messageId: number; before: number | null }
  /** Decides a pending approval request. */
  | { type: 'request.resolve'; requestId: number; decision: ApprovalDecision }
  /**
   * Answers a pending question request; `answers: null` when the user will not
   * answer. `answers: null` also refuses a secret request.
   */
  | { type: 'request.answer'; requestId: number; answers: UserAnswers | null }
  /**
   * Gives the value a pending secret request asks for (at most 64 KiB). The
   * value is never stored nor sent back: the agent gets a file that holds it.
   */
  | { type: 'request.secret'; requestId: number; value: string }
  /**
   * Stops the turn of `agent`, or every running turn when omitted. With `hold`,
   * the agent keeps its queue waiting (`held`) until `agent.resume` or a new
   * message of the user. With `tasks`, the tasks each turn delegated are
   * cancelled too, and theirs in turn.
   */
  | { type: 'turn.interrupt'; agent?: string; hold?: boolean; tasks?: boolean }
  /**
   * The user hands `text` to agent `to` as a task (`TaskRecord`): a turn of it
   * whose answer is the task's result. Also lets a held agent go on. With
   * `outputSchema`, as in `message.send`: the task ends with the value its turn
   * handed to `submit_output` in `TaskRecord.output`, or fails as `output`.
   * `from`: an agent of the engine the client starts the task for. The task is
   * that agent's (`TaskRecord.from`, the header `to` reads), and its result
   * wakes it as a `task_result` message, as one it delegated itself; its peers
   * are not looked at. `origin`, instead: as in `message.send`, for a task that
   * comes from something outside the engine. Not both.
   */
  | { type: 'task.start'; to: string; text: string; outputSchema?: JsonSchema; from?: string; origin?: string }
  /**
   * Stops a task: taken out of the queue, or its turn interrupted along with
   * what that turn delegated. The answer comes once it ended, with the task as
   * it ended (maybe otherwise first). An agent that delegated it is woken with the outcome.
   */
  | { type: 'task.cancel'; taskId: number }
  /** Lets a held agent go on with its queue. */
  | { type: 'agent.resume'; name: string }
  | { type: 'agent.add'; agent: AgentDefinition }
  | { type: 'agent.remove'; name: string }
  /** Changes who an agent may contact; `peers: null` means everyone. */
  | { type: 'agent.setPeers'; name: string; peers: string[] | null }
  /**
   * Changes how an agent runs from its next turn on, keeping its conversation.
   * Only the fields given change; `null` clears one. `options` is merged key by
   * key, a `null` value removing the key. In the middle of a turn the change is
   * checked and kept (`AgentRecord.pendingUpdate`; the answer says `deferred`)
   * and holds from the end of that turn, before the next message of the queue
   * starts; the running turn is not stopped. Only `adapter` is refused then.
   */
  | {
      type: 'agent.update';
      name: string;
      model?: string | null;
      role?: string | null;
      options?: Record<string, unknown> | null;
      mode?: RunMode | null;
      interaction?: InteractionMode | null;
      autoCompact?: number | null;
      /** Replaced whole; `null` clears it. */
      mcpServers?: Record<string, McpServer> | null;
      userMcp?: boolean | null;
      /** Replaced whole; `null` clears it. */
      tools?: ToolRules | null;
      /** Replaced whole; `null` clears it. */
      children?: ChildRules | null;
      /**
       * Name of an adapter the server knows: the agent runs on that CLI from its
       * next turn on, in a new conversation that gets the transcript of the one
       * it leaves (`contextFrom`), which stays in its history. `options` of the
       * old adapter are dropped (but those given here), `model` goes back to the
       * default unless given; modes, role and peers stay, checked by the new
       * adapter. Refused for a child and for an agent with children.
       */
      adapter?: string;
    }
  /**
   * Brings back an agent the engine has a record of and is not running (removed,
   * or of an earlier run), with its adapter, options, peers, conversation and
   * history. Refused if the name is in use or its adapter is not one the server knows.
   */
  | { type: 'agent.restore'; name: string }
  /**
   * Creates the agent `agent` describes (what it leaves out comes from `from`,
   * the adapter included) with the current conversation of `from`: a copy the
   * CLI makes on its first turn when the adapter is of the same kind and
   * declares `fork`; else a new conversation that gets its transcript
   * (`contextFrom`). In the middle of a turn of `from` the new agent always gets
   * the transcript, with what that turn said and did so far, and `from` goes on
   * undisturbed: a way to ask about its work without a word reaching its
   * conversation. Refused when `from` has no conversation, or the name is in use
   * or belongs to an agent the engine knows.
   */
  | { type: 'agent.fork'; from: string; agent: Partial<Omit<AgentDefinition, 'name'>> & { name: string } }
  /**
   * Starts the agent's next turn in a new conversation. The one it leaves stays
   * in its history.
   */
  | { type: 'session.reset'; agent: string }
  /**
   * Makes a conversation of the agent's history (`ConversationRecord`) the one
   * its next turn continues. Refused in the middle of a turn.
   */
  | { type: 'session.switch'; agent: string; sessionId: string }
  /**
   * Takes a conversation out of the agent's history; the CLI keeps it. Not the
   * current one. `adapter` is the kind of CLI it is of (a conversation is one
   * per kind and id); by default, the agent's.
   */
  | { type: 'session.forget'; agent: string; sessionId: string; adapter?: string }
  /** Gives a conversation of the agent's history a title (one line, at most 200 characters); `adapter` as in `session.forget`. */
  | { type: 'session.rename'; agent: string; sessionId: string; title: string; adapter?: string }
  /**
   * Gives `to` the transcript of the current conversation of `from` as a pending
   * context (`AgentRecord.contextFrom`), to read before the first message of its
   * next turn. Replaces one `to` had. Refused when `from` has no conversation.
   */
  | { type: 'context.send'; from: string; to: string }
  /** Takes away the pending context of an agent, if it has one. */
  | { type: 'context.clear'; agent: string }
  /**
   * Sets a message for `agent` to get when `when` comes due (`ScheduleRecord`),
   * as a message of kind `scheduled`. `fresh`: its conversation starts anew
   * before each run. `enabled: false` sets it off. The answer gives the schedule.
   */
  | { type: 'schedule.add'; agent: string; text: string; when: ScheduleWhenInput; fresh?: boolean; enabled?: boolean }
  /**
   * Changes a schedule: only the fields given. A new `when`, or setting it on,
   * counts the next run from now.
   */
  | { type: 'schedule.update'; scheduleId: number; text?: string; when?: ScheduleWhenInput; fresh?: boolean; enabled?: boolean }
  /** Takes a schedule out (`removed`): it never runs again. */
  | { type: 'schedule.remove'; scheduleId: number }
  /** Runs a schedule now, as if it came due; its next run counts from now (a `once` is then off). */
  | { type: 'schedule.run'; scheduleId: number }
  /**
   * Goes on with the last turn of `agent` (of every agent when omitted) that a
   * restart of the engine cut short: queues a message of kind `continuation`.
   * With `agent`, refused saying why when it cannot.
   */
  | { type: 'turn.continue'; agent?: string }
  /**
   * Starts the CLI of the adapter the server knows by the name `adapter` only to
   * read the models it offers (no turn, no tokens), stores them as the catalog
   * of its kind (`ModelsRecord`, `models` event) and answers with them. Refused
   * for an adapter the server does not know or that cannot list its models, and
   * when the CLI fails. Two at once for the same kind share one run of the CLI.
   */
  | { type: 'models.refresh'; adapter: string }
  /**
   * Registers a folder (`root`, relative to the server's base directory; it must
   * exist) as a project (`ProjectRecord`). Its title is the folder's name unless
   * given. Refused when another project has the same root, by any alias.
   */
  | { type: 'project.add'; root: string; title?: string; setup?: SetupCommand }
  /** Changes the title or the setup command of a project; `setup: null` takes it away. */
  | { type: 'project.update'; id: string; title?: string; setup?: SetupCommand | null }
  /**
   * Takes a project out (`removed`); its folder and history stay. Refused while
   * an agent (a removed one too) works in it or a worktree of it is there.
   */
  | { type: 'project.remove'; id: string }
  /**
   * Moves an agent (in the engine, or one it knows) from `expected`, where it
   * must be, to `target`: a registered place or a folder (`{ cwd }`, relative to
   * the server's base directory). Refused with a turn, a message waiting or a
   * task it delegated running. When the folder changes, its process is closed
   * first and its next turn starts a new conversation there.
   */
  | {
      type: 'agent.moveWorkspace';
      name: string;
      expected: AgentWorkspace | { cwd: string };
      target: AgentWorkspace | { cwd: string };
    }
  /**
   * Makes a worktree of a project (`WorktreeRecord`): a checkout of `baseRef`
   * (default `HEAD`) on a new branch (default `relay/` and the start of the id)
   * in a folder of the engine's. `id` is a UUID the client chooses: the same
   * request again gets the same record. With `runSetup`, the project's setup
   * command runs in it. The answer comes once it is over: `ready`, or `failed`
   * with why. Refused when the server keeps its state in memory.
   */
  | { type: 'worktree.create'; id: string; projectId: string; baseRef?: string; branch?: string; runSetup?: boolean }
  /**
   * Removes a worktree with `git worktree remove` (never forced); its branch
   * stays. Refused while an agent works in it, and when Git refuses (changes
   * not committed, a lock). The answer comes once it is over.
   */
  | { type: 'worktree.remove'; id: string }
  /**
   * What turn `turnId` changed in its worktree: `git diff` from its `before`
   * capture to its `after` one, cut at 1 MiB (`truncated`). Refused when a point
   * is not ready, or its ref is gone or was changed. Not remembered by
   * `commandId`: reading twice changes nothing. Still there once the worktree is
   * removed, while the repository and the refs are.
   */
  | { type: 'checkpoint.diff'; turnId: number }
  /**
   * Puts the files of the worktree of turn `turnId` back as they were at its
   * `point`. `id` is a UUID for this attempt; `expectedRestoreId` is the
   * `restore.id` the client last saw on the worktree (null for none): a request
   * made before another restore is refused. Refused with a turn, a message
   * waiting or a capture under way in it. The answer comes once the files are
   * checked; the index, `HEAD` and the branch are never touched.
   */
  | { type: 'checkpoint.restore'; turnId: number; point: 'before' | 'after'; id: string; expectedRestoreId: string | null }
  /**
   * Resolves an `interrupted` restore: `restoreBackup` puts back the files as
   * they were before it (checked), `acceptCurrent` keeps them as they are.
   */
  | { type: 'checkpoint.recover'; worktreeId: string; restoreId: string; action: 'restoreBackup' | 'acceptCurrent' };

/**
 * What `auth` takes. On the local listener: the owner's token. On the remote
 * listener (`startServer`'s `remote`): a device's credential (`issuedToken` of
 * the pairing), or a pairing code the owner issued with `client.invite`, once.
 * Each listener refuses the other's credential.
 */
export type AuthParams =
  | { token: string; protocol?: number; pairingCode?: never; label?: never }
  /** `label` is what the device suggests to be called; the owner's, given in the invite, wins. */
  | { pairingCode: string; protocol?: number; label?: string; token?: never };

export interface Methods {
  /**
   * `protocol` is the version the client speaks; when given and different from
   * `PROTOCOL_VERSION`, the answer is `incompatible` and the connection closes,
   * before a pairing code is spent.
   */
  auth: {
    params: AuthParams;
    result: {
      ok: true;
      /** `PROTOCOL_VERSION` of the server. */
      protocol: number;
      /** Version of the server's package. */
      version: string;
      /** What each adapter a client may create agents with does, by name. */
      adapters: Record<string, AdapterCapabilities>;
      /**
       * The host takes secret requests: requests of `kind: "secret"` may come,
       * to answer with `request.secret` or refuse with `request.answer`. Absent
       * or false: none ever comes (the agent's `request_secret` is refused).
       */
      secretRequests?: boolean;
      /** On the remote listener: the device that authenticated, with what it may do. */
      client?: PairedClient;
      /**
       * Only in the answer that spent a pairing code: the device's credential,
       * given this once. Keep it private, outside any URL; `auth { token }` with
       * it on the remote listener from then on. Valid 30 days, not renewed.
       */
      issuedToken?: string;
    };
  };
  /**
   * Starts the event stream. Without `afterSequence` (or when the log no longer
   * reaches it) the first frame is a snapshot; otherwise only the events the
   * client missed. Either way live events follow, in `seq` order. With
   * `deltas: true`, `DeltaFrame`s come too: pieces of the text the agents are
   * writing, dropped for a connection that has more than 8 MiB waiting to go out.
   * A connection with more than 32 MiB waiting is closed with code 4413; the
   * client subscribes again from its cursor.
   */
  subscribe: {
    params: { afterSequence?: number; deltas?: boolean };
    result: { mode: 'snapshot' | 'events'; seq: number };
  };
  /**
   * Runs a command. `commandId` is chosen by the client: sending the same id
   * again returns the first outcome without running the command twice.
   */
  command: { params: { commandId: string; command: Command }; result: CommandResult };
  /**
   * The owner (local listener only) opens the one pairing invite, replacing any
   * earlier one: a code of 8 symbols, valid once, for 5 minutes, for a device
   * that will hold `permissions` (default `["read"]`). The code is in this
   * answer only. Refused when the server has no remote listener.
   */
  'client.invite': {
    params: { permissions?: ClientPermission[]; label?: string };
    result: { code: string; expiresAt: number };
  };
  /** The owner cancels the pending invite; `cancelled` says whether there was one. */
  'client.inviteCancel': { params: Record<string, never>; result: { cancelled: boolean } };
  /** The owner lists the paired devices (no credentials). */
  'client.list': { params: Record<string, never>; result: { clients: PairedClient[] } };
  /** The owner takes a device's access away; its connections close at once. */
  'client.revoke': { params: { clientId: string }; result: { revoked: boolean } };
  /** The owner replaces what a device may do; its connections close, to authenticate again. */
  'client.setPermissions': {
    params: { clientId: string; permissions: ClientPermission[] };
    result: { client: PairedClient };
  };
}

export type CommandResult =
  | { type: 'message.send'; messageId: number; delivery: Delivery }
  | { type: 'turn.interrupt'; interrupted: number }
  | { type: 'task.start'; taskId: number; messageId: number }
  | { type: 'task.cancel'; task: TaskRecord }
  /** `deferred`: the agent is in the middle of a turn, and the change holds from its end. */
  | { type: 'agent.update'; deferred?: true }
  | { type: 'attachment.add'; attachment: Attachment }
  | { type: 'attachment.read'; attachment: Attachment; data: string }
  | { type: 'schedule.add' | 'schedule.update' | 'schedule.remove' | 'schedule.run'; schedule: ScheduleRecord }
  /** The continuation messages queued. */
  | { type: 'turn.continue'; messageIds: number[] }
  | { type: 'models.refresh'; models: AgentModel[] }
  | { type: 'project.add' | 'project.update' | 'project.remove'; project: ProjectRecord }
  | { type: 'agent.moveWorkspace'; agent: AgentRecord }
  | { type: 'worktree.create' | 'worktree.remove' | 'checkpoint.restore' | 'checkpoint.recover'; worktree: WorktreeRecord }
  | { type: 'checkpoint.diff'; diff: CheckpointDiff }
  | {
      type: Exclude<
        Command['type'],
        | 'message.send'
        | 'turn.interrupt'
        | 'task.start'
        | 'task.cancel'
        | 'agent.update'
        | 'attachment.add'
        | 'attachment.read'
        | 'schedule.add'
        | 'schedule.update'
        | 'schedule.remove'
        | 'schedule.run'
        | 'turn.continue'
        | 'models.refresh'
        | 'project.add'
        | 'project.update'
        | 'project.remove'
        | 'agent.moveWorkspace'
        | 'worktree.create'
        | 'worktree.remove'
        | 'checkpoint.diff'
        | 'checkpoint.restore'
        | 'checkpoint.recover'
      >;
    };

export type Request = {
  [M in keyof Methods]: { id: number | string; method: M; params: Methods[M]['params'] };
}[keyof Methods];

export type ErrorCode =
  /**
   * `auth` was not the first request, or the token is wrong. On the remote
   * listener every failed authentication says only this: a wrong, expired,
   * spent or blocked code, an unknown or revoked credential.
   */
  | 'unauthorized'
  /** The authenticated device lacks the permission (or the method is the owner's). */
  | 'forbidden'
  /** Too many attempts or requests: wait and try again. */
  | 'rate_limited'
  /** The client speaks another version of the protocol. */
  | 'incompatible'
  /** Malformed frame, unknown method or command, missing field. */
  | 'bad_request'
  /** The engine refused: unknown agent, turn budget, name in use... */
  | 'rejected'
  /**
   * The request was already answered (by this or another client) or expired;
   * the message is no longer queued (or is on its way into a running turn).
   */
  | 'already_settled';

export type Response =
  | { id: number | string; result: Methods[keyof Methods]['result'] }
  | { id: number | string | null; error: { code: ErrorCode; message: string } };

export type StreamItem = { kind: 'snapshot'; snapshot: Snapshot } | { kind: 'event'; event: EngineEvent };

export interface StreamFrame {
  stream: 'events';
  item: StreamItem;
}

/** A piece of text, for a client that subscribed with `deltas: true`. Not an event: no `seq`. */
export interface DeltaFrame {
  stream: 'deltas';
  item: TextDelta;
}

export type ServerFrame = Response | StreamFrame | DeltaFrame;

/** What the server writes for whoever starts it to find and reach it. */
export interface ConnectionFile {
  port: number;
  pid: number;
  /** `PROTOCOL_VERSION` of the server. */
  protocol: number;
  /** Absent when the token was handed to the server on stdin. */
  token?: string;
}
