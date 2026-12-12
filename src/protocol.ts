/**
 * Wire contract between the engine server and its clients. Types only: a
 * client can import this file without pulling in the engine.
 *
 * Frames are JSON text messages:
 * - client -> server: `Request`
 * - server -> client: `Response` (one per request) and `StreamFrame` (pushed)
 *
 * The first request of a connection must be `auth`. A second `subscribe`
 * replaces the first.
 */
import type {
  ApprovalDecision,
  EngineEvent,
  MessageKind,
  Snapshot,
  UserAnswers,
} from './types.ts';

export type {
  AgentCommand,
  AgentRecord,
  AgentStatus,
  CommandsRecord,
  FailureKind,
  MessageKind,
  UsageWindow,
  ApprovalDecision,
  EngineEvent,
  ItemRecord,
  MessageRecord,
  RequestRecord,
  Snapshot,
  TurnRecord,
  UserAnswers,
  UserQuestion,
} from './types.ts';

/** An agent a client asks the server to create. */
export interface AgentDefinition {
  name: string;
  /** Name of an adapter the server knows, e.g. "claude" or "codex". */
  adapter: string;
  role?: string;
  /** Working directory; relative paths are taken from the server's base directory. */
  cwd?: string;
  model?: string;
  /** Agents it may contact; absent means everyone. */
  peers?: string[];
  options?: Record<string, unknown>;
}

export type Command =
  /**
   * A message from the user to an agent. The answer is the text of the turn it
   * starts. A text that starts with `/name`, `name` being one of the agent's
   * commands, runs that command of the agent's CLI instead (e.g. "/compact").
   */
  | { type: 'message.send'; to: string; text: string; kind?: MessageKind }
  /** Decides a pending approval request. */
  | { type: 'request.resolve'; requestId: number; decision: ApprovalDecision }
  /** Answers a pending question request; `answers: null` when the user will not answer. */
  | { type: 'request.answer'; requestId: number; answers: UserAnswers | null }
  /** Stops the turn of `agent`, or every running turn when omitted. */
  | { type: 'turn.interrupt'; agent?: string }
  | { type: 'agent.add'; agent: AgentDefinition }
  | { type: 'agent.remove'; name: string }
  /** Changes who an agent may contact; `peers: null` means everyone. */
  | { type: 'agent.setPeers'; name: string; peers: string[] | null }
  /**
   * Changes how an agent runs from its next turn on, keeping its conversation.
   * Only the fields given change; `null` clears one. `options` is merged key by
   * key, a `null` value removing the key. Refused in the middle of a turn.
   */
  | { type: 'agent.update'; name: string; model?: string | null; role?: string | null; options?: Record<string, unknown> | null }
  /** Forgets an agent's conversation, so its next turn starts a new one. */
  | { type: 'session.reset'; agent: string };

export interface Methods {
  auth: { params: { token: string }; result: { ok: true } };
  /**
   * Starts the event stream. Without `afterSequence` (or when the log no longer
   * reaches it) the first frame is a snapshot; otherwise only the events the
   * client missed. Either way live events follow, in `seq` order.
   */
  subscribe: { params: { afterSequence?: number }; result: { mode: 'snapshot' | 'events'; seq: number } };
  /**
   * Runs a command. `commandId` is chosen by the client: sending the same id
   * again returns the first outcome without running the command twice.
   */
  command: { params: { commandId: string; command: Command }; result: CommandResult };
}

export type CommandResult =
  | { type: 'message.send'; messageId: number }
  | { type: 'turn.interrupt'; interrupted: number }
  | { type: Exclude<Command['type'], 'message.send' | 'turn.interrupt'> };

export type Request = {
  [M in keyof Methods]: { id: number | string; method: M; params: Methods[M]['params'] };
}[keyof Methods];

export type ErrorCode =
  /** `auth` was not the first request, or the token is wrong. */
  | 'unauthorized'
  /** Malformed frame, unknown method or command, missing field. */
  | 'bad_request'
  /** The engine refused: unknown agent, turn budget, name in use... */
  | 'rejected'
  /** The request was already answered (by this or another client) or expired. */
  | 'already_settled';

export type Response =
  | { id: number | string; result: Methods[keyof Methods]['result'] }
  | { id: number | string | null; error: { code: ErrorCode; message: string } };

export type StreamItem = { kind: 'snapshot'; snapshot: Snapshot } | { kind: 'event'; event: EngineEvent };

export interface StreamFrame {
  stream: 'events';
  item: StreamItem;
}

export type ServerFrame = Response | StreamFrame;

/** What the server writes for whoever starts it to find and reach it. */
export interface ConnectionFile {
  port: number;
  pid: number;
  /** Absent when the token was handed to the server on stdin. */
  token?: string;
}
