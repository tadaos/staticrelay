import { randomBytes } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startBridge, type Bridge, type BridgeCaller } from './bridge.ts';
import { cleanModels, knownFlags } from './models.ts';
import { Store, type InternalChange, type Migration } from './store.ts';
import {
  AgentFailure,
  IMAGE_TYPES,
  INTERACTION_MODES,
  PLANLESS,
  RUN_MODES,
  USER,
  type AdapterCapabilities,
  type AgentAdapter,
  type Attachment,
  type MessageAttachment,
  type TurnAttachment,
  type ConversationRecord,
  type ConversationRef,
  type InteractionMode,
  type RunMode,
  type AgentCommand,
  type AgentModel,
  type ModelsRecord,
  type AgentRecord,
  type AgentSession,
  type AgentStatus,
  type CommandsRecord,
  type AgentSpec,
  type ApprovalDecision,
  type Delivery,
  type DeliveryMode,
  type ItemEvent,
  type EngineEvent,
  type MessageKind,
  type MessageRecord,
  type RecordChange,
  type RequestOptions,
  type RequestRecord,
  type Snapshot,
  type AdapterEvent,
  type TurnRecord,
  type TurnFailure,
  type TextDelta,
  type TurnResult,
  type UserAnswers,
  type UserQuestion,
} from './types.ts';

/** What the engine takes as attachments. */
export interface AttachmentLimits {
  /** Bytes of an image (`IMAGE_TYPES`). Default 10 MiB. */
  maxImageBytes?: number;
  /** Bytes of any other file. Default 20 MiB. */
  maxFileBytes?: number;
  /** Attachments of one message. Default 10. */
  maxPerMessage?: number;
  /** Attachments added and not used by a message yet, at once. Default 64. */
  maxPending?: number;
  /** Bytes of those, all together. Default 256 MiB. */
  maxPendingBytes?: number;
}

export interface EngineOptions {
  /**
   * Hard cap on the turns that follow one message of the user; stops runaway
   * ping-pong. Every message of the user starts the count again. Default 40.
   */
  maxTurns?: number;
  /** Per-turn timeout. Default 30 min. */
  turnTimeoutMs?: number;
  /** How long an interrupted turn may take to stop before its process is killed. Default 10 s. */
  interruptGraceMs?: number;
  /** An agent process with no turn for this long is closed; the next message reopens it. Default 10 min. */
  idleCloseMs?: number;
  /**
   * Scratch directory for adapters. Default `.relay` in the cwd. The attachments
   * are kept in `attachments/<state id>` inside it.
   */
  workDir?: string;
  /** Limits of the attachments (`addAttachment`). */
  attachments?: AttachmentLimits;
  /**
   * SQLite file that keeps the state across runs. Opening one that a previous
   * run left behind recovers it: see `Engine.recovered`. Default: in memory.
   */
  dbPath?: string;
  /** @internal Replaces the state file's migrations (`MIGRATIONS`); for tests, kept out of the published types. */
  migrations?: readonly Migration[];
  /** @internal Replaces `EXIT_CAP_MS`; for tests, kept out of the published types. */
  exitCapMs?: number;
  /**
   * Answers `ask` calls addressed to the user. Without it they are refused.
   * `session` puts questions to the user for the session that asked (as a
   * question request), refused once that session is over.
   */
  onUserAsk?: (from: string, text: string, session?: UserAskSession) => Promise<string>;
  /**
   * True when the host answers the agents' requests: each permission prompt
   * becomes an `approval.request` event to settle with `resolveApproval`, each
   * question to the user a `question.request` to settle with `answerQuestion`.
   * False (default): whatever an agent has not been pre-approved for is denied.
   */
  approvals?: boolean;
  /**
   * Called once the engine has shut itself down because its state could not be
   * saved (`failure`). The host should end too: nothing more can be done with it.
   */
  onFailure?: (failure: StateFailure) => void;
}

/** A turn the engine ends itself, before the agent's process hears of it. */
class TurnRefusal extends Error {
  readonly result: TurnResult;
  constructor(result: TurnResult) {
    super(result.text);
    this.result = result;
  }
}

/** What `onUserAsk` gets to reach the user on behalf of the session that asked. */
export interface UserAskSession {
  /** A question request bound to that session; undefined when nobody answered or the session is over. */
  askUser(questions: UserQuestion[]): Promise<UserAnswers | undefined>;
}

/**
 * The state could not be written. The engine stops then, as `stop()` would:
 * without its state it cannot keep its promises. Opening the file again
 * recovers it as after a crash.
 */
export class StateFailure extends Error {
  constructor(cause: unknown) {
    super(`the engine's state could not be saved: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'StateFailure';
  }
}

/**
 * One session of an agent: one `adapter.open()`. What it calls back on is
 * bound to it, never looked up by the agent's name, and is refused once it is
 * not the agent's live session anymore.
 */
interface SessionContext {
  /** The agent object that opened it: one removed and added again under the same name is another. */
  agent: AgentState;
  /** Conversation the session is in; undefined until the CLI says. */
  sessionId?: string;
  /**
   * What the host accepted "for the session", by key (see `allowedKey`): in this
   * process and this conversation only. Never stored; the next session starts empty.
   */
  allowed: Set<string>;
  /** Goes up at every change of conversation: a request remembers the one it was asked in. */
  epoch: number;
  /** What the session's agent gives the bridge; revoked when the session closes. */
  secret: string;
  /** The session `adapter.open()` gave; unset while it opens. */
  session?: AgentSession;
}

/** Something an agent is waiting for the host to answer. */
type PendingRequest = {
  record: RequestRecord;
  /** The session that asked. */
  context: SessionContext;
  /** `context.epoch` when it was asked. */
  epoch: number;
} & (
  | { kind: 'approval'; key: string; settle: (decision: ApprovalDecision) => void }
  | { kind: 'question'; settle: (answers: UserAnswers | undefined) => void }
);

interface Message {
  record: MessageRecord;
  resolve?: (text: string) => void;
  reject?: (error: Error) => void;
  /** Its attachments as they were handed to the running turn with it, while it steers. */
  handing?: MessageAttachment[];
  /** Takes its attachments out of the pending ones: goes in the write that first stores the message. */
  claims?: InternalChange[];
  /**
   * Being handed to the running turn: it keeps its place in the queue, but
   * cannot be edited, cancelled, moved or started until the adapter says.
   */
  steering?: boolean;
}

/** Controls and state of the turn in progress. */
interface CurrentTurn {
  turn: number;
  /** Set once the process is open; a stop asked before then means the turn never runs. */
  session?: AgentSession;
  /** The turn runs a command of the agent's CLI. */
  command: boolean;
  /** Asked to stop. */
  interrupting: boolean;
  /** The adapter gave its result; what comes now only closes the turn. */
  ending: boolean;
  /** Messages that went into this turn while it ran; the turn's result answers them too. */
  steered: Message[];
  /**
   * Messages being handed to it, by the id given to `steer`: the outcome of
   * each, and what takes it into the turn if the turn ends before the adapter
   * says (it was abandoned, so delivery is uncertain and counts as done).
   */
  steers: Map<string, { message: Message; outcome: Promise<Delivery>; fallBack(): void }>;
  /** Messages whose item is stored. */
  noted: Set<Message>;
  /** The session the turn runs in, once open. */
  context?: SessionContext;
  /** Stores an item of the turn; false once the turn is over. */
  note(event: ItemEvent): boolean;
  /** What stores an item of the turn, for a write of its own or one with other records. */
  item(event: ItemEvent): RecordChange[];
  interrupt(): void;
  abandon(reason: string): void;
}

/** What `dispatch` tells of a message of the user. */
export interface Dispatched {
  /** The message as it is once handed over. */
  message: MessageRecord;
  delivery: Delivery;
}

interface AgentState {
  spec: AgentSpec;
  record: AgentRecord;
  inbox: Message[];
  busy: boolean;
  session?: AgentSession;
  /** Instructions the session was opened with; a change means reopening. */
  sessionInstructions?: string;
  idleTimer?: NodeJS.Timeout;
  /** The command list last stored, as JSON, to store it again only when it changes. */
  commands?: string;
  /** The live session's context; unset while no session is open. */
  context?: SessionContext;
  current?: CurrentTurn;
}

/** The process of a session, until it is seen gone. */
interface ProcessEntry {
  session: AgentSession;
  gone: boolean;
  /**
   * Waits told when it is seen gone. The entry watches `exited` once, as the
   * session opens; a wait joins here and leaves when it ends, however it ends.
   */
  exitListeners: Set<() => void>;
  /** It outlived a kill and `EXIT_CAP_MS`: messages fail instead of waiting for it. */
  stuck?: boolean;
  /** The wait under way, shared by whoever waits. */
  waiting?: Promise<boolean>;
}

/** How long a process may take to go once it was killed. */
const EXIT_CAP_MS = 5_000;

type Listener = (event: EngineEvent) => void;
type DeltaListener = (delta: TextDelta) => void;

const deliveryOf = (message: Message): Delivery =>
  message.record.steered ? 'steered' : message.record.status === 'started' ? 'started' : 'queued';

/** Name of the engine's own MCP server, as the agents see it. Its tools need no approval. */
const RELAY = 'relay';

/**
 * JSON with the keys of every object in order: the same input sent with its keys
 * in another order is the same request.
 */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : inner,
  );
}

const allowedKey = (tool: string, input: unknown) => `${tool}\n${canonical(input) ?? ''}`;

function checkModes(changes: { mode?: unknown; interaction?: unknown }): void {
  if (changes.mode != null && !RUN_MODES.includes(changes.mode as RunMode)) {
    throw new Error(`unknown mode ${shown(changes.mode)}; expected one of ${RUN_MODES.join(', ')}`);
  }
  if (changes.interaction != null && !INTERACTION_MODES.includes(changes.interaction as InteractionMode)) {
    throw new Error(
      `unknown interaction "${String(changes.interaction)}"; expected one of ${INTERACTION_MODES.join(', ')}`,
    );
  }
}

/**
 * Conversations an agent's history keeps; past that, the one used least recently
 * is forgotten (as by `forgetSession`) when a new one comes in.
 */
export const MAX_CONVERSATIONS = 100;
/** Length of a title made from a message, and the most a given title keeps. */
const AUTO_TITLE_LENGTH = 80;
const TITLE_LENGTH = 200;

/** `text` on one line, cut to `max` characters (an ellipsis marks the cut); undefined if blank. */
function titleOf(text: string, max: number): string | undefined {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (!flat) return undefined;
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

/** The title a conversation gets from a message: only one of the user, and not a command of the CLI. */
const autoTitle = (message: MessageRecord): string | undefined =>
  message.from === USER && !/^\/\S/.test(message.text) ? titleOf(message.text, AUTO_TITLE_LENGTH) : undefined;

/** The record without `forkFrom`: the agent has a conversation of its own now, or none to fork. */
function unforked(record: AgentRecord): AgentRecord {
  const { forkFrom: _forkFrom, ...rest } = record;
  return rest;
}

function checkText(value: unknown, what: string): string {
  if (typeof value !== 'string' || !value) throw new Error(`${what} must be a non-empty string`);
  return value;
}

/** What the engine makes an attachment's id: the only name its file has. */
const ATTACHMENT_ID = /^[0-9a-f]{32}$/;
/** An attachment no message used is deleted after this long. */
const UNUSED_ATTACHMENT_MS = 60 * 60_000;
/**
 * Extensions the files of attachments get on disk, from their type only (the
 * client's name never goes into a path): an agent's tools read a file by its extension.
 */
const EXTENSIONS: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'text/csv': '.csv',
  'application/json': '.json',
};

const startsWith = (data: Uint8Array, at: number, text: string) =>
  data.length >= at + text.length && [...text].every((char, i) => data[at + i] === char.charCodeAt(0));

/**
 * Whether the content is of the type it is said to be, for the types an agent
 * gets in the message itself: handed something else, the CLI would not show it
 * to the model (Claude says it could not read it; Codex drops it without a word).
 */
function contentMatches(mimeType: string, data: Uint8Array): boolean {
  switch (mimeType) {
    case 'image/png':
      return startsWith(data, 0, '\x89PNG\r\n\x1a\n');
    case 'image/jpeg':
      return data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
    case 'image/gif':
      return startsWith(data, 0, 'GIF87a') || startsWith(data, 0, 'GIF89a');
    case 'image/webp':
      return startsWith(data, 0, 'RIFF') && startsWith(data, 8, 'WEBP');
    case 'application/pdf':
      return startsWith(data, 0, '%PDF-');
    default:
      return true;
  }
}

/** The name a client gave an attachment, as a label on one line of at most 255 characters. */
function labelOf(name: unknown): string {
  if (typeof name !== 'string') throw new Error('the name of an attachment must be a string');
  // Control and format characters (line breaks, direction overrides) would let a name pass for something else.
  const flat = name.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  const label = chars.length > 255 ? chars.slice(0, 255).join('').trimEnd() : flat;
  if (!label) throw new Error('the name of an attachment must not be blank');
  return label;
}

/** A MIME type as the engine keeps it: lower case, without parameters. */
function mimeOf(value: unknown): string {
  if (typeof value !== 'string') throw new Error('the type of an attachment must be a string');
  const type = value.split(';')[0]!.trim().toLowerCase();
  if (!/^[a-z0-9][\w!#$&^.+-]{0,126}\/[a-z0-9][\w!#$&^.+-]{0,126}$/.test(type)) {
    throw new Error(`${shown(value)} is not a MIME type`);
  }
  return type;
}

/** The attachment without how a message delivered it. */
function plain(attachment: MessageAttachment): Attachment {
  const { delivery: _delivery, ...rest } = attachment;
  return rest;
}

/**
 * Deletes the file of an attachment, and nothing else: the engine only made a
 * regular file there. Something else in its place (a folder, a link) is left as
 * it is. `failed` when the file is there and could not go (held open, say).
 */
function removeAttachmentFile(path: string): 'removed' | 'absent' | 'other' | 'failed' {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'failed';
  }
  if (!info.isFile()) return 'other';
  try {
    unlinkSync(path);
    return 'removed';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'failed';
  }
}

/** A value of a client in a message: quoted, on one line, cut short. */
export function shown(value: unknown): string {
  if (typeof value === 'number') return String(value);
  const text = String(value);
  return JSON.stringify(text.length > 80 ? `${text.slice(0, 80)}…` : text);
}

/** An attachment added and not used yet, as the state keeps it until a message takes it or its hour is over. */
interface PendingAttachment {
  attachment: Attachment;
  addedAt: number;
}

/**
 * An attachment the engine has. `expired`: its hour is over and its file could
 * not be deleted yet; no message may use it, and the clean-up tries again.
 */
interface AttachmentEntry {
  attachment: Attachment;
  used: boolean;
  expired?: boolean;
  timer?: NodeJS.Timeout;
}

/** How long a clean-up that could not delete a file waits before it tries again. */
const RETRY_REMOVAL_MS = 10 * 60_000;

/** Takes an attachment out of the pending ones in the state. */
const unpend = (id: string): InternalChange => ({ type: 'pending_attachment', id });

const isCommand = (text: string) => /^\/\S/.test(text);

/** Pieces of text are gathered and handed on at most this often. */
const DELTA_INTERVAL_MS = 50;

/**
 * Actor-style core: every agent has an inbox and runs one turn at a time.
 * Agents reach each other only through `ask` (wait for the reply) and `send`
 * (fire and forget), which the bridge exposes to them as MCP tools.
 */
export class Engine {
  private readonly agents = new Map<string, AgentState>();
  private readonly listeners = new Set<Listener>();
  private readonly deltaListeners = new Set<DeltaListener>();
  /** asker -> agents it is currently blocked on. */
  private readonly waiting = new Map<string, Map<string, number>>();
  private readonly options: Required<
    Omit<EngineOptions, 'onUserAsk' | 'dbPath' | 'migrations' | 'onFailure' | 'exitCapMs' | 'attachments'>
  > &
    Pick<EngineOptions, 'onUserAsk' | 'onFailure'>;
  /** What the engine takes as attachments. */
  readonly attachmentLimits: Readonly<Required<AttachmentLimits>>;
  /** Folder of this state's attachments: no other state's files are in it. */
  private readonly attachmentDir: string;
  /** The state is in memory: its attachments go with it when the engine stops. */
  private readonly ephemeral: boolean;
  /**
   * The attachments that can go with a message, by id: those of the messages
   * stored (used) and those added and not used yet, which expire.
   */
  private readonly attachmentFiles = new Map<string, AttachmentEntry>();
  private readonly store: Store;
  private readonly exitCapMs: number;
  /** Events written but not yet handed to the listeners. */
  /**
   * Events written and pieces of text handed on, not yet given to the listeners.
   * What is here goes out in order, also when a stop begins meanwhile.
   */
  private readonly outbox: Array<{ event: EngineEvent } | { delta: TextDelta }> = [];
  /** A hand-on of the outbox is scheduled or running. */
  private delivering = false;
  /** Stopped and the outbox handed on: nothing more goes to the listeners. */
  private silent = false;
  private stopped = false;
  /** The stop under way, so that a second call waits for the same one. */
  private stopping?: Promise<void>;
  private failed?: StateFailure;

  /** Why the engine shut itself down, if its state could not be saved. */
  get failure(): StateFailure | undefined {
    return this.failed;
  }

  /** What a refusal says once the engine stopped. */
  private stoppedReason(): string {
    return this.failed ? `the engine stopped: ${this.failed.message}` : 'the engine is stopped';
  }
  private bridge?: Bridge;
  /** Turns since the user's last message, against `maxTurns`. */
  private turns = 0;
  private running = 0;
  private nextMessageId: number;
  private nextTurnId: number;
  private nextItemId: number;
  /**
   * What opening the state of a previous run changed: turns that were running
   * (now interrupted), requests left unanswered (now expired) and messages
   * still queued (now dropped).
   */
  readonly recovered: { turns: TurnRecord[]; requests: RequestRecord[]; messages: MessageRecord[] };
  private idleWaiters: Array<() => void> = [];
  private readonly requests = new Map<number, PendingRequest>();
  /** Every conversation record, by id: the histories of the agents. */
  private readonly conversations = new Map<number, ConversationRecord>();
  private nextConversationId = 1;
  /** Next value of `ConversationRecord.used`: grows with every use, whatever the clock says. */
  private nextUse = 1;
  /** Live sessions by the secret of their bridge URL. */
  private readonly secrets = new Map<string, SessionContext>();
  /**
   * The last session opened under each agent name, while its process has not been
   * seen gone (`AgentSession.exited`): see `pendingExit`.
   */
  private readonly processes = new Map<string, ProcessEntry>();
  /** Agents whose queue waits for one of those. */
  private readonly waitingExit = new Set<AgentState>();
  /** Every timer the engine has pending: `stop()` leaves none behind. */
  private readonly timers = new Set<NodeJS.Timeout>();
  /** The same for the `setImmediate` callbacks pending. */
  private readonly immediates = new Set<NodeJS.Immediate>();
  /**
   * Waits for an earlier process under way, told when `stop()` begins: each gives
   * up then. A wait takes itself out when it ends, so nothing of it stays behind.
   */
  private readonly haltListeners = new Set<() => void>();
  /** Every process the engine opened that has not been seen gone, of whatever agent or session. */
  private readonly unexited = new Set<ProcessEntry>();
  /** Sessions `close()` was called on by the engine: it kills once. */
  private readonly closed = new WeakSet<AgentSession>();
  private nextRequestId: number;
  /** The catalog of each kind of adapter, as stored. */
  private readonly catalogs = new Map<string, ModelsRecord>();
  /** `refreshModels` under way, by kind of adapter: a second call shares it. */
  private readonly probes = new Map<string, Promise<AgentModel[]>>();
  /** What stops each of them; `stop()` aborts them all. */
  private readonly probeStops = new Set<AbortController>();

  constructor(options: EngineOptions = {}) {
    this.options = {
      approvals: options.approvals ?? false,
      maxTurns: options.maxTurns ?? 40,
      turnTimeoutMs: options.turnTimeoutMs ?? 30 * 60_000,
      interruptGraceMs: options.interruptGraceMs ?? 10_000,
      idleCloseMs: options.idleCloseMs ?? 10 * 60_000,
      workDir: resolve(options.workDir ?? '.relay'),
      onUserAsk: options.onUserAsk,
      onFailure: options.onFailure,
    };
    this.exitCapMs = options.exitCapMs ?? EXIT_CAP_MS;
    const limits = options.attachments ?? {};
    this.attachmentLimits = Object.freeze({
      maxImageBytes: limits.maxImageBytes ?? 10 * 1024 * 1024,
      maxFileBytes: limits.maxFileBytes ?? 20 * 1024 * 1024,
      maxPerMessage: limits.maxPerMessage ?? 10,
      maxPending: limits.maxPending ?? 64,
      maxPendingBytes: limits.maxPendingBytes ?? 256 * 1024 * 1024,
    });
    this.store = new Store(options.dbPath, { migrations: options.migrations });
    this.ephemeral = options.dbPath === undefined || options.dbPath === ':memory:';
    this.attachmentDir = join(this.options.workDir, 'attachments', this.store.stateId);
    this.nextMessageId = this.store.maxId('message') + 1;
    this.nextTurnId = this.store.maxId('turn') + 1;
    this.nextItemId = this.store.maxId('item') + 1;
    this.nextRequestId = this.store.maxId('request') + 1;
    for (const record of this.store.all<ConversationRecord>('conversation')) {
      this.conversations.set(record.id, record);
      this.nextConversationId = Math.max(this.nextConversationId, record.id + 1);
      this.nextUse = Math.max(this.nextUse, (record.used ?? 0) + 1);
    }
    for (const record of this.store.all<ModelsRecord>('models')) this.catalogs.set(record.adapter, record);
    this.recovered = this.recover();
    this.loadAttachments();
  }

  /**
   * The attachments of the stored messages, and those added and not used yet,
   * which the state keeps as pending: the ones whose hour is over go now, file
   * and record. Nothing else in the folder is touched: a file this state has no
   * record of may be another's (a copy of the state file shares the folder).
   */
  private loadAttachments(): void {
    for (const message of this.store.all<MessageRecord>('message')) {
      for (const attachment of message.attachments ?? []) {
        if (!ATTACHMENT_ID.test(attachment.id) || this.attachmentFiles.has(attachment.id)) continue;
        this.attachmentFiles.set(attachment.id, { attachment: plain(attachment), used: true });
      }
    }
    const now = Date.now();
    const done: InternalChange[] = [];
    for (const { attachment, addedAt } of this.store.all<PendingAttachment>('pending_attachment')) {
      if (!ATTACHMENT_ID.test(attachment?.id ?? '')) continue;
      const left = addedAt + UNUSED_ATTACHMENT_MS - now;
      // A message uses it (it stopped being pending in the same write, so only a file edited by hand
      // gets here): nothing to clean up.
      if (this.attachmentFiles.has(attachment.id)) done.push(unpend(attachment.id));
      else if (left <= 0) {
        // A file that could not go keeps its record: the clean-up tries again, here or at the next start.
        if (removeAttachmentFile(this.attachmentPath(attachment)) === 'failed') {
          this.attachmentFiles.set(attachment.id, { attachment, used: false, expired: true, timer: this.expiry(attachment.id, RETRY_REMOVAL_MS) });
        } else done.push(unpend(attachment.id));
      } else this.attachmentFiles.set(attachment.id, { attachment, used: false, timer: this.expiry(attachment.id, left) });
    }
    this.write([], done);
  }

  /** The clean-up of an attachment nobody used, `ms` from now. */
  private expiry(id: string, ms: number): NodeJS.Timeout {
    const timer = this.setTimer(() => this.expireAttachment(id), ms);
    // Nothing waits on it: it must not keep the process alive.
    timer.unref();
    return timer;
  }

  /** Where the content of an attachment is: its id, and an extension that comes from its type only. */
  private attachmentPath(attachment: Attachment): string {
    return join(this.attachmentDir, attachment.id + (EXTENSIONS[attachment.mimeType] ?? ''));
  }

  /** The most an attachment of this MIME type may have, in bytes. Throws if it is not a MIME type. */
  attachmentLimitFor(mimeType: string): number {
    return IMAGE_TYPES.includes(mimeOf(mimeType)) ? this.attachmentLimits.maxImageBytes : this.attachmentLimits.maxFileBytes;
  }

  /**
   * Keeps a file to attach to messages of the user (`submit`, `dispatch`, `ask`).
   * `name` is only a label; the engine makes the id, which is the name of the
   * file on disk, in a folder of its own. Throws if it is not taken: too large,
   * not a MIME type, content that does not match an image type or PDF. One that
   * no message uses within an hour is deleted, also across a restart.
   */
  addAttachment(input: { name: string; mimeType: string; data: Uint8Array }): Attachment {
    if (this.stopped) throw new Error(this.stoppedReason());
    const name = labelOf(input?.name);
    const mimeType = mimeOf(input?.mimeType);
    const data = input?.data;
    if (!(data instanceof Uint8Array)) throw new Error('the content of an attachment must be bytes (a Uint8Array)');
    const kind = IMAGE_TYPES.includes(mimeType) ? 'image' : 'file';
    const limit = this.attachmentLimitFor(mimeType);
    if (data.byteLength > limit) {
      throw new Error(`${kind === 'image' ? 'an image' : 'a file'} may have at most ${limit} bytes; this one has ${data.byteLength}`);
    }
    if (!contentMatches(mimeType, data)) throw new Error(`the content is not of the type it is said to be (${mimeType})`);
    // Those nobody used yet take space until their hour is over: a ceiling on them, by count and by bytes.
    let count = 0;
    let bytes = 0;
    for (const entry of this.attachmentFiles.values()) {
      if (entry.used) continue;
      count++;
      bytes += entry.attachment.size;
    }
    const { maxPending, maxPendingBytes } = this.attachmentLimits;
    if (count + 1 > maxPending) {
      throw new Error(`there are already ${count} attachments no message used (at most ${maxPending}); send them, or wait for them to expire`);
    }
    if (bytes + data.byteLength > maxPendingBytes) {
      throw new Error(
        `the attachments no message used would have ${bytes + data.byteLength} bytes (at most ${maxPendingBytes}); send them, or wait for them to expire`,
      );
    }
    const attachment: Attachment = { id: randomBytes(16).toString('hex'), kind, name, mimeType, size: data.byteLength };
    const path = this.attachmentPath(attachment);
    // Recorded before the file is written: a crash in between leaves a record whose clean-up finds no file,
    // never a file no record knows (that one would stay for good).
    const pending: PendingAttachment = { attachment, addedAt: Date.now() };
    this.write([], [{ type: 'pending_attachment', id: attachment.id, record: pending }]);
    if (this.failed) throw this.failed;
    // Written at once, not awaited: nothing in the engine changes meanwhile, and the file is whole or
    // absent when this returns.
    let fd: number;
    try {
      mkdirSync(this.attachmentDir, { recursive: true });
      // Made here, or not at all: whatever was already at the path is not the engine's to delete.
      fd = openSync(path, 'wx');
    } catch (error) {
      this.write([], [unpend(attachment.id)]);
      throw error;
    }
    try {
      try {
        writeFileSync(fd, data);
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      // Cut short: its file goes, and its record with it, unless the file stays (then the clean-up tries again).
      if (removeAttachmentFile(path) !== 'failed') this.write([], [unpend(attachment.id)]);
      throw error;
    }
    this.attachmentFiles.set(attachment.id, { attachment, used: false, timer: this.expiry(attachment.id, UNUSED_ATTACHMENT_MS) });
    return { ...attachment };
  }

  /** An attachment no message took in time goes, file and record. */
  private expireAttachment(id: string): void {
    const entry = this.attachmentFiles.get(id);
    if (!entry || entry.used || this.stopped) return;
    // The file first: the record goes only once the file did (or was not the engine's), so that a
    // clean-up that failed is tried again, later or at the next start.
    if (removeAttachmentFile(this.attachmentPath(entry.attachment)) === 'failed') {
      entry.expired = true;
      entry.timer = this.expiry(id, RETRY_REMOVAL_MS);
      return;
    }
    this.attachmentFiles.delete(id);
    this.write([], [unpend(id)]);
  }

  /**
   * What is wrong with the file of `attachment`, if anything: it must be a regular
   * file of the size the engine stored. A file changed from outside is not what
   * the message says it carries.
   */
  private attachmentProblem(attachment: Attachment): string | undefined {
    let info;
    try {
      info = statSync(this.attachmentPath(attachment));
    } catch {
      return 'is gone';
    }
    if (!info.isFile()) return 'is not a file';
    if (info.size !== attachment.size) return `changed: it has ${info.size} bytes, not ${attachment.size}`;
    return undefined;
  }

  /** The first of these whose file cannot be handed on, and why. */
  private brokenAttachment(attachments: Attachment[] | undefined): { attachment: Attachment; problem: string } | undefined {
    for (const attachment of attachments ?? []) {
      const problem = this.attachmentProblem(attachment);
      if (problem) return { attachment, problem };
    }
    return undefined;
  }

  /**
   * An attachment and its content, for a client to show one of a message.
   * Throws if the id is not one of this engine's attachments, or its file is not
   * what was stored (gone, not a file, another size). Never reads more than the size stored.
   */
  readAttachment(id: string): { attachment: Attachment; data: Uint8Array } {
    if (this.stopped) throw new Error(this.stoppedReason());
    if (typeof id !== 'string' || !ATTACHMENT_ID.test(id)) throw new Error('invalid attachment id');
    const entry = this.attachmentFiles.get(id);
    if (!entry || entry.expired) throw new Error(`unknown attachment ${id}`);
    const { attachment } = entry;
    const refuse = (problem: string) => new Error(`the content of attachment ${JSON.stringify(attachment.name)} (${id}) ${problem}`);
    const problem = this.attachmentProblem(attachment);
    if (problem) throw refuse(problem);
    let fd: number;
    try {
      fd = openSync(this.attachmentPath(attachment), 'r');
    } catch {
      throw refuse('is gone');
    }
    try {
      // Checked again on what was opened: the file may have changed since.
      const info = fstatSync(fd);
      if (!info.isFile() || info.size !== attachment.size) throw refuse(`changed: it has ${info.size} bytes, not ${attachment.size}`);
      const data = new Uint8Array(attachment.size);
      let read = 0;
      while (read < data.length) {
        const got = readSync(fd, data, read, data.length - read, read);
        if (got === 0) break;
        read += got;
      }
      if (read !== data.length) throw refuse(`changed: it has ${read} bytes, not ${attachment.size}`);
      return { attachment: { ...attachment }, data };
    } finally {
      closeSync(fd);
    }
  }

  /** The attachments a message lists, by id. Throws, saying why, when one cannot go with it. */
  private attachmentsFor(ids: unknown): Attachment[] {
    if (ids === undefined) return [];
    if (!Array.isArray(ids)) throw new Error('attachments must be a list of attachment ids');
    const max = this.attachmentLimits.maxPerMessage;
    if (ids.length > max) throw new Error(`a message may have at most ${max} attachments; this one has ${ids.length}`);
    const found: Attachment[] = [];
    for (const id of ids) {
      if (typeof id !== 'string' || !ATTACHMENT_ID.test(id)) throw new Error(`invalid attachment id ${JSON.stringify(String(id).slice(0, 40))}`);
      if (found.some((attachment) => attachment.id === id)) throw new Error(`attachment ${id} is listed twice`);
      const entry = this.attachmentFiles.get(id);
      if (!entry || entry.expired) throw new Error(`unknown attachment ${id}: it was not added to this engine, or it was deleted`);
      const problem = this.attachmentProblem(entry.attachment);
      if (problem) throw new Error(`the content of attachment ${JSON.stringify(entry.attachment.name)} (${id}) ${problem}`);
      found.push(entry.attachment);
    }
    return found;
  }

  /**
   * A message uses them: they stay as long as it does. Returns what takes the
   * pending ones out of the state, for the write that stores the message.
   */
  private claim(attachments: Attachment[]): InternalChange[] {
    const claimed: InternalChange[] = [];
    for (const attachment of attachments) {
      const entry = this.attachmentFiles.get(attachment.id);
      if (!entry || entry.used) continue;
      entry.used = true;
      this.clearTimer(entry.timer);
      entry.timer = undefined;
      claimed.push(unpend(attachment.id));
    }
    return claimed;
  }

  /**
   * How each attachment goes to the agent: in the message itself when its adapter
   * declares it takes that kind, else as its path in the text.
   */
  private handOver(agent: AgentState, attachments: MessageAttachment[]): MessageAttachment[] {
    const takes = agent.record.capabilities?.attachments;
    return attachments.map((attachment) => {
      const inline = attachment.kind === 'image' ? takes?.images === true : takes?.files?.includes(attachment.mimeType) === true;
      return { ...plain(attachment), delivery: inline ? 'inline' : 'path' };
    });
  }

  /** The attachments an adapter puts in the message itself. */
  private inline(attachments: MessageAttachment[] | undefined): TurnAttachment[] {
    return (attachments ?? [])
      .filter((attachment) => attachment.delivery === 'inline')
      .map((attachment) => ({ ...plain(attachment), path: this.attachmentPath(attachment) }));
  }

  /** Closes what a previous run left open; nothing of it is running anymore. */
  private recover(): Engine['recovered'] {
    const now = Date.now();
    const turns = this.store
      .all<TurnRecord>('turn')
      .filter((turn) => turn.status === 'running')
      .map((turn): TurnRecord => ({
        ...turn,
        status: 'interrupted',
        endedAt: now,
        text: 'interrupted by a restart',
        failure: { kind: 'interrupted', sessionReusable: true },
      }));
    const requests = this.store
      .all<RequestRecord>('request')
      .filter((request) => request.status === 'pending')
      .map((request): RequestRecord => ({ ...request, status: 'expired' }));
    const allMessages = this.store.all<MessageRecord>('message');
    const messages = allMessages
      .filter((message) => message.status === 'queued')
      .map((message): MessageRecord => ({ ...message, status: 'dropped', reason: 'lost in a restart' }));
    // A held queue was dropped with the rest: nothing is left to hold.
    const allAgents = this.store.all<AgentRecord>('agent');
    const agents = allAgents
      .filter((agent) => agent.busy || agent.held)
      .map((agent): AgentRecord => ({ ...agent, busy: false, held: undefined }));
    this.commit(
      ...turns.map((record) => ({ type: 'turn' as const, record })),
      ...requests.map((record) => ({ type: 'request' as const, record })),
      ...messages.map((record) => ({ type: 'message' as const, record })),
      ...agents.map((record) => ({ type: 'agent' as const, record })),
      ...this.backfill(allAgents, allMessages),
    );
    return { turns, requests, messages };
  }

  /**
   * The conversation of each agent that has one and no record of it: a file of
   * an engine before histories (0.6.0 and earlier). Rebuilt from the turns that
   * ran in it, as far as they tell; does nothing on a file that has them all.
   */
  private backfill(agents: AgentRecord[], messages: MessageRecord[]): RecordChange[] {
    const missing = agents.filter(
      (agent) => agent.sessionId && !this.conversationOf(agent.name, agent.adapter, agent.sessionId),
    );
    if (missing.length === 0) return [];
    const turns = this.store.all<TurnRecord>('turn');
    const byId = new Map(messages.map((message) => [message.id, message]));
    const now = Date.now();
    const made = missing.map((agent): ConversationRecord => {
      const ran = turns.filter((turn) => turn.agent === agent.name && turn.sessionId === agent.sessionId);
      const title = ran
        .map((turn) => byId.get(turn.messageId))
        .map((message) => message && autoTitle(message))
        .find((text) => text !== undefined);
      return {
        id: this.nextConversationId++,
        agent: agent.name,
        adapter: agent.adapter,
        sessionId: agent.sessionId!,
        ...(title ? { title } : {}),
        createdAt: ran[0]?.startedAt ?? now,
        lastUsedAt: ran.length ? Math.max(...ran.map((turn) => turn.endedAt ?? turn.startedAt)) : now,
        used: 0,
      };
    });
    // Their order of use, as far as the turns tell, after any conversation already known.
    made.sort((x, y) => x.lastUsedAt - y.lastUsedAt || x.id - y.id);
    for (const record of made) record.used = this.nextUse++;
    return this.putConversations(made.sort((x, y) => x.id - y.id));
  }

  /** The conversation `sessionId` of agent `name` in a CLI of kind `adapter`, a forgotten one included. */
  private conversationOf(name: string, adapter: string, sessionId: string): ConversationRecord | undefined {
    for (const record of this.conversations.values()) {
      if (record.agent === name && record.adapter === adapter && record.sessionId === sessionId) return record;
    }
    return undefined;
  }

  /** Conversations of `name` in its history (not forgotten), least recently used first. */
  private historyOf(name: string): ConversationRecord[] {
    return [...this.conversations.values()]
      .filter((record) => record.agent === name && !record.forgotten)
      .sort((a, b) => a.used - b.used || a.id - b.id);
  }

  /** Takes the records as they are now, for a `commit`. */
  private putConversations(records: ConversationRecord[]): RecordChange[] {
    for (const record of records) this.conversations.set(record.id, record);
    return records.map((record) => ({ type: 'conversation' as const, record }));
  }

  /**
   * What puts conversation `sessionId` in the history of the agent of `record`
   * (its current one, as `record` says, in a CLI of the kind `record` says):
   * made, or brought back if forgotten. With `use` (the CLI worked in it in this
   * turn), marked as used now. `title` fills one that lacks it; the caller gives
   * it only for a message the CLI got. A new one past `MAX_CONVERSATIONS` forgets
   * the one used least recently, never the agent's current one. A conversation
   * made without a use has `used` 0: it ranks below every one that was used.
   */
  private conversationChanges(
    record: AgentRecord,
    sessionId: string,
    how: { use?: boolean; title?: string; forkedFrom?: ConversationRef },
  ): RecordChange[] {
    const now = Date.now();
    const use = how.use ? { lastUsedAt: now, used: this.nextUse++ } : {};
    const titled = (known: ConversationRecord) => (known.title === undefined && how.title ? { title: how.title } : {});
    const known = this.conversationOf(record.name, record.adapter, sessionId);
    if (known && !known.forgotten) {
      const next: ConversationRecord = { ...known, ...use, ...titled(known) };
      return JSON.stringify(next) === JSON.stringify(known) ? [] : this.putConversations([next]);
    }
    let next: ConversationRecord;
    if (known) {
      const { forgotten: _forgotten, ...rest } = known;
      next = { ...rest, ...use, ...titled(known) };
    } else {
      next = {
        id: this.nextConversationId++,
        agent: record.name,
        adapter: record.adapter,
        sessionId,
        ...(how.title ? { title: how.title } : {}),
        createdAt: now,
        lastUsedAt: now,
        used: 0,
        ...use,
        ...(how.forkedFrom ? { forkedFrom: how.forkedFrom } : {}),
      };
    }
    const others = this.historyOf(record.name).filter((other) => other.id !== next.id);
    const over = others.length + 1 - MAX_CONVERSATIONS;
    const dropped = others
      .filter((other) => other.sessionId !== record.sessionId || other.adapter !== record.adapter)
      .slice(0, Math.max(0, over))
      .map((other): ConversationRecord => ({ ...other, forgotten: true }));
    return this.putConversations([next, ...dropped]);
  }

  /** Everything the engine knows, as of event `seq`. */
  snapshot(): Snapshot {
    return {
      seq: this.store.lastSeq(),
      agents: this.store.all('agent'),
      messages: this.store.all('message'),
      turns: this.store.all('turn'),
      requests: this.store.all('request'),
      items: this.store.all('item'),
      commands: this.store.all('commands'),
      conversations: this.store.all('conversation'),
      models: this.store.all('models'),
    };
  }

  /**
   * Events after `seq`, in order, for a client that saw everything up to it.
   * Undefined if some were already pruned: the client then needs a snapshot.
   */
  eventsAfter(seq: number): EngineEvent[] | undefined {
    return this.store.eventsAfter(seq);
  }

  /** Drops all but the latest `keep` events of the log. The state is untouched. */
  pruneEvents(keep: number): void {
    this.store.prune(keep);
  }

  /** Starts the local MCP bridge. Required before real agents can talk. */
  async start(): Promise<void> {
    mkdirSync(this.options.workDir, { recursive: true });
    this.bridge ??= await startBridge((secret) => this.callerFor(secret));
  }

  /** Ends running turns, closes every agent process, the bridge and the state file. */
  stop(): Promise<void> {
    // Kept before the shutdown runs a line: a call from inside it (an adapter's `open()` or `close()`) gets this one.
    if (!this.stopping) {
      let run!: () => void;
      this.stopping = new Promise<void>((resolve, reject) => (run = () => void this.shutDown().then(resolve, reject)));
      run();
    }
    return this.stopping;
  }

  private async shutDown(): Promise<void> {
    this.stopped = true;
    // One cap for the whole stop, from now: no grace, no wait already under way, adds to it.
    const deadline = Date.now() + this.exitCapMs;
    for (const giveUp of [...this.haltListeners]) giveUp();
    for (const probe of this.probeStops) probe.abort();
    const reason = this.failed ?? new Error('engine stopped');
    for (const agent of this.agents.values()) {
      for (const message of this.drain(agent)) {
        message.record = { ...message.record, status: 'dropped', reason: reason.message };
        this.commit({ type: 'message', record: message.record });
        message.reject?.(reason);
      }
      agent.current?.abandon(reason.message);
      this.closeSession(agent);
    }
    await this.idle(); // Let the abandoned turns record their end.
    // Every process the engine opened and that has not gone, those opened or closed during the stop
    // included, as the record says now that everything is closed: the ones not closed yet are killed,
    // and all are waited for at once, up to the one cap.
    const running = [...this.unexited];
    for (const entry of running) this.closeOnce(entry.session);
    await Promise.all([
      ...running.map((entry) => this.exitWithin(entry, Math.max(0, deadline - Date.now()), false)),
      this.probesGone(Math.max(0, deadline - Date.now())),
    ]);
    try {
      await this.bridge?.close();
    } catch {
      // Closing anyway.
    }
    this.bridge = undefined;
    // What happened before the stop reaches the listeners; nothing after it does.
    if (!this.delivering) this.handOut();
    this.silent = true;
    this.outbox.length = 0;
    try {
      this.store.close();
    } catch {
      // A file that failed may fail to close too; the next open recovers it.
    }
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    for (const immediate of this.immediates) clearImmediate(immediate);
    this.immediates.clear();
    // Nothing of a state in memory outlives it: the files the engine made go, and the folder if that
    // left it empty. A stored state keeps its attachments for the next run.
    if (this.ephemeral) {
      for (const { attachment } of this.attachmentFiles.values()) removeAttachmentFile(this.attachmentPath(attachment));
      try {
        rmdirSync(this.attachmentDir);
      } catch {
        // Not empty (something the engine did not make), or never made.
      }
    }
  }

  /** Waits for the model probes under way to settle (their process gone), up to `ms`. */
  private async probesGone(ms: number): Promise<void> {
    const probing = [...this.probes.values()];
    if (probing.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.allSettled(probing),
      new Promise<void>((done) => (timer = setTimeout(done, ms))),
    ]);
    clearTimeout(timer);
  }

  /** `setTimeout`, kept where `stop()` can clear it. */
  private setTimer(run: () => void, ms: number): NodeJS.Timeout {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      run();
    }, ms);
    this.timers.add(timer);
    return timer;
  }

  private clearTimer(timer: NodeJS.Timeout | undefined): void {
    if (timer === undefined) return;
    clearTimeout(timer);
    this.timers.delete(timer);
  }

  /**
   * The state could not be written: the engine shuts down, once the operation
   * under way is over. Writes from then on are skipped; the next open recovers
   * the file as after a crash.
   */
  private fail(cause: unknown): void {
    if (this.failed) return;
    this.failed = new StateFailure(cause);
    // Nothing new starts meanwhile; the shutdown itself runs outside the operation that failed.
    this.stopped = true;
    queueMicrotask(() => {
      void this.stop().then(() => this.options.onFailure?.(this.failed!));
    });
  }

  /**
   * Takes the queue out, but for the messages on their way into the running
   * turn: they may have reached it, so they end with it.
   */
  private drain(agent: AgentState): Message[] {
    const out = agent.inbox.filter((message) => !message.steering);
    agent.inbox.splice(0, agent.inbox.length, ...agent.inbox.filter((message) => message.steering));
    return out;
  }

  on(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Receives the pieces of text the agents are still writing: gathered per
   * block, handed on at most every 50 ms, and always before the item that ends
   * the block. Pieces are not state: they have no `seq` and are not stored.
   */
  onDelta(listener: DeltaListener): () => void {
    this.deltaListeners.add(listener);
    return () => this.deltaListeners.delete(listener);
  }

  /**
   * Adds an agent. One the state knows by this name (removed, or of an earlier
   * run) is that agent again: with the same adapter kind it continues its
   * conversation (or the fork it was waiting to make) and keeps its history.
   */
  addAgent(spec: AgentSpec): void {
    this.add(spec);
  }

  private checkName(name: unknown): void {
    if (this.stopped) throw new Error(this.stoppedReason());
    if (name === USER) throw new Error(`"${USER}" is reserved`);
    if (typeof name !== 'string' || !/^[\w-]+$/.test(name)) throw new Error(`invalid agent name ${shown(name)}`);
    if (this.agents.has(name)) throw new Error(`agent "${name}" already exists`);
  }

  private add(spec: AgentSpec, forkFrom?: ConversationRef): void {
    this.checkName(spec.name);
    checkModes(spec);
    if (spec.sessionId !== undefined) checkText(spec.sessionId, 'sessionId');
    spec.adapter.checkSpec?.({ mode: spec.mode, interaction: spec.interaction, options: spec.options ?? {}, mcpName: RELAY });
    // An agent known from a previous run continues its conversation.
    const stored = this.store.all<AgentRecord>('agent').find((agent) => agent.name === spec.name);
    // Only a CLI of the same kind can continue it; another one starts anew.
    const known = stored?.adapter === spec.adapter.kind ? stored : undefined;
    // What it said of its modes no longer holds if it now asks for others.
    const modesChanged = known && (known.mode !== spec.mode || known.interaction !== spec.interaction);
    const sessionId = spec.sessionId ?? known?.sessionId;
    const fork = forkFrom ?? (sessionId === undefined ? known?.forkFrom : undefined);
    const record: AgentRecord = {
      name: spec.name,
      adapter: spec.adapter.kind,
      capabilities: spec.adapter.capabilities && { ...spec.adapter.capabilities },
      role: spec.role,
      model: spec.model,
      cwd: spec.cwd,
      options: spec.options,
      ...(spec.mode ? { mode: spec.mode } : {}),
      ...(spec.interaction ? { interaction: spec.interaction } : {}),
      peers: spec.peers,
      sessionId,
      ...(fork ? { forkFrom: fork } : {}),
      busy: false,
      status:
        known?.status && modesChanged
          ? { ...known.status, mode: undefined, interaction: undefined, permissionMode: undefined }
          : known?.status,
    };
    const checked = this.withKnown(record);
    const lists = this.store.all<CommandsRecord>('commands');
    // Those of an agent of another kind that had the name are not this one's.
    const commands = stored && !known ? undefined : lists.find((list) => list.agent === spec.name);
    // Until a new agent lists its commands, assume those of another agent of the same CLI.
    const borrowed = commands
      ? undefined
      : lists.find((list) => [...this.agents.values()].some((a) => a.spec.name === list.agent && a.record.adapter === record.adapter));
    this.agents.set(spec.name, {
      spec,
      record: checked,
      inbox: [],
      busy: false,
      commands: commands && JSON.stringify(commands.commands),
    });
    this.commit(
      { type: 'agent', record: checked },
      ...(sessionId ? this.conversationChanges(checked, sessionId, {}) : []),
      ...(borrowed ? [{ type: 'commands' as const, record: { agent: spec.name, commands: borrowed.commands } }] : []),
    );
  }

  /**
   * The agent `name` as the state knows it: in the engine, removed, or of an
   * earlier run. Undefined if it never was.
   */
  agentRecord(name: string): AgentRecord | undefined {
    return this.agents.get(name)?.record ?? this.store.all<AgentRecord>('agent').find((agent) => agent.name === name);
  }

  /**
   * Brings back an agent the state knows and the engine does not have (removed,
   * or of an earlier run) as it was: its role, directory, model, modes, options,
   * peers, conversation and history. `adapter` must be of the kind it had.
   * Throws when it cannot.
   */
  restoreAgent(name: string, adapter: AgentAdapter): void {
    if (this.stopped) throw new Error(this.stoppedReason());
    if (this.agents.has(name)) throw new Error(`agent "${name}" already exists`);
    const known = this.agentRecord(name);
    if (!known) throw new Error(`unknown agent ${shown(name)}`);
    if (adapter.kind !== known.adapter) {
      throw new Error(`${name} ran on a "${known.adapter}" adapter; it cannot be restored on "${adapter.kind}"`);
    }
    const { role, cwd, model, peers, mode, interaction, options } = known;
    this.add({ name, adapter, role, cwd, model, peers, mode, interaction, options });
  }

  /**
   * Adds the agent `spec` describes with a conversation that starts as a copy of
   * the current one of `from`, which stays as it was. What `spec` leaves out
   * comes from `from`, its adapter included. The copy is made when the new
   * agent's first session opens (its first turn); until then its record has
   * `forkFrom`. Throws when it cannot be done: `from` has no conversation or is
   * in the middle of a turn, its CLI does not fork, the adapter is of another
   * kind, or the name is in use or belongs to an agent the state knows.
   */
  forkAgent(
    from: string,
    spec: Partial<Omit<AgentSpec, 'sessionId'>> & { name: string },
  ): void {
    if (this.stopped) throw new Error(this.stoppedReason());
    const source = this.agents.get(from);
    if (!source) throw new Error(`unknown agent ${shown(from)}`);
    this.checkName(spec.name);
    if (this.agentRecord(spec.name)) {
      throw new Error(`"${spec.name}" is the name of an agent the engine knows (removed or of an earlier run); restore it, or choose another name`);
    }
    const adapter = spec.adapter ?? source.spec.adapter;
    if (adapter.kind !== source.record.adapter) {
      throw new Error(`${from} runs on "${source.record.adapter}"; its conversation cannot be forked into "${adapter.kind}"`);
    }
    if (!source.record.capabilities?.fork) throw new Error(`the CLI of ${from} cannot fork a conversation`);
    if (source.record.busy) throw new Error(`${from} is in the middle of a turn`);
    const sessionId = source.record.sessionId;
    if (!sessionId) throw new Error(`${from} has no conversation to fork`);
    const given = <K extends 'role' | 'cwd' | 'model' | 'peers' | 'mode' | 'interaction' | 'options'>(key: K) =>
      spec[key] !== undefined ? spec[key] : source.spec[key];
    this.add(
      {
        name: spec.name,
        adapter,
        role: given('role'),
        cwd: given('cwd'),
        model: given('model'),
        peers: given('peers'),
        mode: given('mode'),
        interaction: given('interaction'),
        options: given('options'),
      },
      { agent: from, sessionId },
    );
  }

  /**
   * Takes an agent out: its running turn is abandoned, its queue dropped and its
   * process closed. Its conversation id stays in the state, so adding an agent
   * with the same name later continues it. False if there is no such agent.
   */
  removeAgent(name: string): boolean {
    const agent = this.agents.get(name);
    if (!agent) return false;
    this.agents.delete(name);
    // Its turn, if any, ends abandoned and no longer writes this record.
    agent.record = { ...agent.record, removed: true, busy: false };
    for (const message of this.drain(agent)) {
      message.record = { ...message.record, status: 'dropped', reason: 'agent removed' };
      this.commit({ type: 'message', record: message.record });
      message.reject?.(new Error(`${name} was removed`));
    }
    // Now, not when the turn ends: an agent added under the same name meanwhile must not answer them.
    this.expireRequests(agent);
    // Recorded now, for good: the end of its turn writes only the turn.
    this.commit({ type: 'agent', record: agent.record });
    agent.current?.abandon('agent removed');
    this.closeSession(agent);
    return true;
  }

  /**
   * Marks an agent the state knows from an earlier run, and that is not in the
   * engine, as removed (its conversation stays, as with `removeAgent`): for one
   * that could not be added again. False if there is no such agent.
   */
  retireAgent(name: string): boolean {
    if (this.stopped || this.agents.has(name)) return false;
    const known = this.store.all<AgentRecord>('agent').find((agent) => agent.name === name);
    if (!known || known.removed) return false;
    this.commit({ type: 'agent', record: { ...known, busy: false, removed: true } });
    return true;
  }

  /** Changes who `name` may contact; undefined means everyone. Takes effect on its next turn. */
  setPeers(name: string, peers: string[] | undefined): boolean {
    const agent = this.agents.get(name);
    if (!agent) return false;
    agent.spec = { ...agent.spec, peers };
    agent.record = { ...agent.record, peers };
    this.commit({ type: 'agent', record: agent.record });
    return true;
  }

  /**
   * Changes how `name` runs from its next turn on, keeping its conversation:
   * only the fields given change, `null` clearing one; `options` is merged key
   * by key, a `null` value removing the key. False if there is no such agent or
   * it is in the middle of a turn; throws on a mode that does not exist.
   */
  updateAgent(
    name: string,
    changes: {
      model?: string | null;
      role?: string | null;
      options?: Record<string, unknown> | null;
      mode?: RunMode | null;
      interaction?: InteractionMode | null;
    },
  ): boolean {
    checkModes(changes);
    const agent = this.agents.get(name);
    if (!agent || agent.record.busy) return false;
    const spec = { ...agent.spec };
    if (changes.model !== undefined) spec.model = changes.model ?? undefined;
    if (changes.role !== undefined) spec.role = changes.role ?? undefined;
    if (changes.mode !== undefined) spec.mode = changes.mode ?? undefined;
    if (changes.interaction !== undefined) spec.interaction = changes.interaction ?? undefined;
    const modes = changes.mode !== undefined || changes.interaction !== undefined;
    if (changes.options !== undefined) {
      const merged = { ...(changes.options === null ? {} : spec.options), ...changes.options };
      for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key];
      spec.options = Object.keys(merged).length ? merged : undefined;
    }
    spec.adapter.checkSpec?.({ mode: spec.mode, interaction: spec.interaction, options: spec.options ?? {}, mcpName: RELAY });
    agent.spec = spec;
    // The process was started with the old settings; the next turn starts one with the new.
    this.closeSession(agent);
    agent.record = {
      ...agent.record,
      model: spec.model,
      role: spec.role,
      options: spec.options,
      mode: spec.mode,
      interaction: spec.interaction,
      // What the agent said of itself about a setting that changed no longer holds.
      status: agent.record.status && {
        ...agent.record.status,
        ...(changes.model !== undefined ? { model: undefined } : {}),
        ...(changes.options !== undefined ? { effort: undefined, permissionMode: undefined } : {}),
        ...(modes ? { mode: undefined, interaction: undefined, permissionMode: undefined } : {}),
      },
    };
    agent.record = this.withKnown(agent.record);
    this.commit({ type: 'agent', record: agent.record });
    return true;
  }

  /** What an agent said about itself; only the fields given change. */
  private setStatus(agent: AgentState, status: Partial<AgentStatus>): void {
    if (this.stopped || this.agents.get(agent.spec.name) !== agent) return;
    const next = { ...agent.record.status, ...status };
    if (JSON.stringify(next) === JSON.stringify(agent.record.status ?? {})) return;
    agent.record = { ...agent.record, status: next };
    this.commit({ type: 'agent', record: agent.record });
  }

  /**
   * The modes the session runs with: those asked for, as far as the adapter
   * offers them. A run mode it does not offer runs as `approval-required`, the
   * floor, even when it offers none (an empty list); only an adapter that
   * declares no `modes` at all gets none and goes by its options. One without a
   * plan mode gets no interaction mode either: it has nothing to switch.
   */
  private modesFor(agent: AgentState): { mode?: RunMode; interaction?: InteractionMode } {
    const { mode, interaction, capabilities } = agent.record;
    const offered = capabilities?.modes;
    return {
      mode: mode === undefined || offered === undefined ? undefined : offered.includes(mode) ? mode : 'approval-required',
      interaction: capabilities?.planMode ? interaction : undefined,
    };
  }

  /** The CLI changed the interaction mode by itself (a plan was approved): the record follows. */
  private followInteraction(agent: AgentState, interaction: InteractionMode): void {
    if (this.gone(agent)) return;
    const next: AgentRecord = {
      ...agent.record,
      ...(agent.record.interaction !== undefined ? { interaction } : {}),
      status: { ...agent.record.status, interaction },
    };
    if (JSON.stringify(next) === JSON.stringify(agent.record)) return;
    agent.spec = { ...agent.spec, interaction: next.interaction };
    agent.record = next;
    this.commit({ type: 'agent', record: agent.record });
  }

  /** Whether `context` is still the live session of an agent that is still here. */
  private live(context: SessionContext): boolean {
    const { agent } = context;
    return !this.stopped && this.agents.get(agent.spec.name) === agent && agent.context === context;
  }

  /**
   * The session says it is in conversation `sessionId`: another conversation
   * than the one it was in starts with nothing accepted.
   */
  private sessionMoved(context: SessionContext | undefined, sessionId: string | undefined): void {
    if (!context || sessionId === undefined || sessionId === context.sessionId) return;
    const previous = context.sessionId;
    context.sessionId = sessionId;
    if (previous === undefined) return;
    context.epoch++;
    context.allowed.clear();
  }

  /** What the bridge serves the session with this secret: nothing once it is over. */
  private callerFor(secret: string): BridgeCaller | undefined {
    const context = this.secrets.get(secret);
    // Live for the engine and alive by its process: a session whose process is gone calls nothing.
    const serving = () => context !== undefined && this.live(context) && context.session?.alive === true;
    if (!serving()) return undefined;
    const name = context!.agent.spec.name;
    const gone = () => new Error('this session of the agent is over');
    // Checked again when each tool acts: a call let in just before the session closed does not act for its successor.
    return {
      peers: () => {
        if (!serving()) throw gone();
        return this.peersOf(name);
      },
      ask: (to, text) => (serving() ? this.askAs(name, to, text, 'queue', context) : Promise.reject(gone())),
      send: (to, text) => {
        if (!serving()) throw gone();
        this.send(name, to, text);
      },
      models: () => {
        if (!serving()) throw gone();
        const kind = context!.agent.record.adapter;
        return { adapter: kind, models: this.modelsOf(kind) };
      },
    };
  }

  /** What the session found its CLI does, over what the adapter declared. */
  private setCapabilities(agent: AgentState, capabilities: Partial<AdapterCapabilities>): void {
    if (this.stopped || this.agents.get(agent.spec.name) !== agent) return;
    const known = agent.record.capabilities?.modes;
    // A session only finds modes missing: corrections take modes away, never add one back.
    const modes = capabilities.modes && known ? known.filter((mode) => capabilities.modes!.includes(mode)) : known;
    // The same for attachments: a session only finds the CLI takes less than declared.
    const declared = agent.record.capabilities?.attachments;
    const found = capabilities.attachments;
    const attachments =
      found && declared
        ? {
            ...(declared.images !== undefined ? { images: declared.images && found.images !== false } : {}),
            ...(declared.files ? { files: declared.files.filter((type) => !found.files || found.files.includes(type)) } : {}),
            ...(declared.steer !== undefined ? { steer: declared.steer && found.steer !== false } : {}),
          }
        : declared;
    const next = { ...agent.record.capabilities, ...capabilities, ...(modes ? { modes } : {}), ...(attachments ? { attachments } : {}) };
    if (!known) delete next.modes;
    if (!declared) delete next.attachments;
    if (JSON.stringify(next) === JSON.stringify(agent.record.capabilities ?? {})) return;
    agent.record = { ...agent.record, capabilities: next };
    this.commit({ type: 'agent', record: agent.record });
  }

  /**
   * `record` with what the catalog of its adapter says of its model and effort
   * (`AgentStatus.modelKnown`, `effortKnown`); the same object when that is what it says already.
   */
  private withKnown(record: AgentRecord): AgentRecord {
    const flags = knownFlags(this.catalogs.get(record.adapter)?.models, record.model, record.options?.effort);
    const { modelKnown, effortKnown, ...rest } = record.status ?? {};
    if (modelKnown === flags.modelKnown && effortKnown === flags.effortKnown) return record;
    const status = { ...rest, ...flags };
    return { ...record, status: Object.keys(status).length ? status : undefined };
  }

  /**
   * Stores the catalog of `kind` when it changed, and what it now says of the
   * model and effort of each agent of that kind, in one write.
   */
  private setModels(kind: string, models: AgentModel[]): void {
    if (this.stopped) return;
    const previous = this.catalogs.get(kind);
    if (previous && JSON.stringify(previous.models) === JSON.stringify(models)) return;
    // A copy: what the adapter (or a caller) holds can change without the engine knowing.
    const record: ModelsRecord = { adapter: kind, models: structuredClone(models), updatedAt: Date.now() };
    this.catalogs.set(kind, record);
    const agents: RecordChange[] = [];
    // Every agent of the kind the state knows, those not in the engine (removed, or of an earlier run) included.
    for (const stored of this.store.all<AgentRecord>('agent')) {
      if (stored.adapter !== kind) continue;
      const live = this.agents.get(stored.name);
      const record = live ? live.record : stored;
      if (live && record.adapter !== kind) continue;
      const checked = this.withKnown(record);
      if (checked === record) continue;
      if (live) live.record = checked;
      agents.push({ type: 'agent', record: checked });
    }
    this.commit({ type: 'models', record }, ...agents);
  }

  /** The catalog of a kind of adapter, as stored (a copy); undefined when there is none. */
  modelsOf(kind: string): AgentModel[] | undefined {
    const models = this.catalogs.get(kind)?.models;
    return models && structuredClone(models);
  }

  /** What a call refused, or left waiting, by a stop gets: the `StateFailure` when that is why. */
  private stoppedError(): Error {
    return this.failed ?? new Error(this.stoppedReason());
  }

  /**
   * Starts the CLI of `adapter` only to read the models it offers
   * (`AgentAdapter.listModels`), stores them as the catalog of its kind, and
   * returns them. Never runs by itself: only when called. A second call for the
   * same kind while one is under way shares it. Rejects when the adapter cannot
   * list its models, the CLI fails, or the engine stops meanwhile.
   */
  refreshModels(adapter: AgentAdapter): Promise<AgentModel[]> {
    if (this.stopped) return Promise.reject(this.stoppedError());
    const kind = adapter.kind;
    const listModels = adapter.listModels?.bind(adapter);
    if (!listModels) return Promise.reject(new Error(`the "${kind}" adapter cannot list the models of its CLI`));
    // Each caller gets a copy of its own: none can change what another, or the engine, holds.
    const running = this.probes.get(kind);
    if (running) return running.then((models) => structuredClone(models));
    const stop = new AbortController();
    this.probeStops.add(stop);
    const run = async (): Promise<AgentModel[]> => {
      let listed: AgentModel[];
      try {
        mkdirSync(this.options.workDir, { recursive: true });
        listed = await listModels({ cwd: this.options.workDir, signal: stop.signal });
      } catch (error) {
        if (this.stopped) throw this.stoppedError();
        throw error;
      }
      if (this.stopped) throw this.stoppedError();
      const models = cleanModels(listed);
      this.setModels(kind, models);
      // Not stored: no outcome to give.
      if (this.failed) throw this.failed;
      return models;
    };
    const probe: Promise<AgentModel[]> = run().finally(() => {
      this.probeStops.delete(stop);
      if (this.probes.get(kind) === probe) this.probes.delete(kind);
    });
    this.probes.set(kind, probe);
    return probe.then((models) => structuredClone(models));
  }

  private setCommands(agent: AgentState, commands: AgentCommand[]): void {
    if (this.stopped || this.agents.get(agent.spec.name) !== agent) return;
    const json = JSON.stringify(commands);
    if (json === agent.commands) return;
    agent.commands = json;
    this.commit({ type: 'commands', record: { agent: agent.spec.name, commands } });
  }

  hasAgent(name: string): boolean {
    return this.agents.has(name);
  }

  /** Session ids per agent, to resume the same conversations in a later run. */
  sessions(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [name, agent] of this.agents) if (agent.record.sessionId) out[name] = agent.record.sessionId;
    return out;
  }

  /** Who `name` may contact, with roles. */
  peersOf(name: string): Array<{ name: string; role: string; busy: boolean }> {
    const allowed = this.agents.get(name)?.spec.peers;
    const peers = [...this.agents.values()]
      .filter((a) => a.spec.name !== name && (!allowed || allowed.includes(a.spec.name)))
      .map((a) => ({ name: a.spec.name, role: a.spec.role ?? '', busy: a.busy }));
    if (name !== USER && (!allowed || allowed.includes(USER))) {
      peers.push({ name: USER, role: 'the human running this session', busy: false });
    }
    return peers;
  }

  /** Delivers `text` to `to` and resolves with the final answer of its turn. */
  /**
   * Delivers `text` to `to` and resolves with the final answer of its turn.
   * `mode` applies to a message of the user only (see `DeliveryMode`); one
   * that goes into a running turn gets that turn's answer.
   */
  ask(
    from: string,
    to: string,
    text: string,
    mode: DeliveryMode = 'queue',
    options: { attachments?: string[] } = {},
  ): Promise<string> {
    if (options.attachments !== undefined && from !== USER) {
      return Promise.reject(new Error('only messages of the user carry attachments'));
    }
    return this.askAs(from, to, text, mode, undefined, options.attachments);
  }

  /** `ask`; from the bridge, `context` is the session that asked. */
  private askAs(
    from: string,
    to: string,
    text: string,
    mode: DeliveryMode,
    context?: SessionContext,
    attachments?: string[],
  ): Promise<string> {
    if (from === USER && to !== USER) {
      return new Promise<string>((resolve, reject) => {
        try {
          this.deliver(to, text, 'ask', mode, { resolve, reject }, attachments);
        } catch (error) {
          reject(error);
        }
      });
    }
    const refusal = this.refusal(from, to, 'ask');
    if (refusal) return Promise.reject(this.reject(from, to, 'ask', refusal));

    if (to === USER) {
      this.commit({ type: 'message', record: this.message(from, to, 'ask', text, 'delivered') });
      // Questions go to the user for the session that asked (or, from the host, the agent's live one),
      // within the turn the ask came in: once that turn is over, they are refused, never put in another.
      const session = context ?? this.agents.get(from)?.context;
      const asking = session?.agent.current ?? null;
      return this.options.onUserAsk!(from, text, {
        askUser: (questions) => (session ? this.askUser(session, questions, {}, asking) : Promise.resolve(undefined)),
      });
    }

    this.block(from, to);
    return new Promise<string>((res, rej) => {
      this.enqueue({ record: this.message(from, to, 'ask', text, 'queued'), resolve: res, reject: rej });
    }).finally(() => this.unblock(from, to));
  }

  /**
   * A message from the user that nobody awaits here: the answer is the text of
   * the turn it starts (or of the running turn it went into), seen in the
   * events. Returns the message as it is now; with `steer` or `auto` it may
   * still be on its way into the running turn: `dispatch` waits for that.
   * Throws if it cannot be delivered. `attachments` are ids that `addAttachment` gave.
   */
  submit(
    to: string,
    text: string,
    kind: MessageKind = 'ask',
    mode: DeliveryMode = 'queue',
    attachments?: string[],
  ): MessageRecord {
    return this.deliver(to, text, kind, mode, {}, attachments).record;
  }

  /** `submit`, resolving once it is known how the message was handed over. Rejects if it cannot be delivered. */
  async dispatch(
    to: string,
    text: string,
    options: { kind?: MessageKind; mode?: DeliveryMode; attachments?: string[] } = {},
  ): Promise<Dispatched> {
    const { message, delivery } = this.deliver(to, text, options.kind ?? 'ask', options.mode ?? 'queue', {}, options.attachments);
    return { delivery: await delivery, message: message.record };
  }

  private deliver(
    to: string,
    text: string,
    kind: MessageKind,
    mode: DeliveryMode,
    waiter: Pick<Message, 'resolve' | 'reject'> = {},
    attachmentIds?: unknown,
  ): { record: MessageRecord; message: Message; delivery: Promise<Delivery> } {
    this.turns = 0;
    const refusal = to === USER ? 'the user cannot message themselves' : this.refusal(USER, to, kind);
    if (refusal) throw this.reject(USER, to, kind, refusal);
    let attachments: Attachment[];
    try {
      attachments = this.attachmentsFor(attachmentIds);
      // A command runs in the CLI as it is: nothing would take the files to the agent.
      if (attachments.length > 0 && isCommand(text)) {
        throw new Error('a command of the agent (a text that starts with "/") takes no attachments');
      }
    } catch (error) {
      throw this.reject(USER, to, kind, error instanceof Error ? error.message : String(error));
    }
    const agent = this.agents.get(to)!;
    this.release(agent);
    const fresh = this.message(USER, to, kind, text, 'queued');
    const message: Message = {
      record: attachments.length ? { ...fresh, attachments: attachments.map((attachment) => ({ ...attachment })) } : fresh,
      ...waiter,
    };
    // Used from now on, in this same step: the hourly clean-up cannot take them before the message is stored,
    // and the state stops counting them as pending in the write that stores it.
    message.claims = this.claim(attachments);
    const current = agent.current;
    if ((mode === 'steer' || mode === 'auto') && current && this.canSteer(agent, message.record)) {
      const delivery = this.steer(agent, current, message);
      return { record: message.record, message, delivery };
    }
    const interrupting = mode === 'interrupt' && agent.current !== undefined;
    // Stopping before anyone hears of the message: nothing may steer into the turn meanwhile.
    if (interrupting) agent.current!.interrupting = true;
    this.enqueue(message, interrupting);
    // Taken before the interrupt: a listener may already have changed it.
    const record = message.record;
    if (interrupting && agent.current) this.interrupt(to);
    return { record, message, delivery: Promise.resolve(record.status === 'started' ? 'started' : 'queued') };
  }

  /** Why `agent` can take no message anymore, if it cannot. */
  private gone(agent: AgentState): string | undefined {
    if (this.stopped) return this.stoppedReason();
    if (this.agents.get(agent.spec.name) !== agent) return `${agent.spec.name} was removed`;
    return undefined;
  }

  /** Whether this message of the user may go into the turn `agent` is running. */
  private canSteer(agent: AgentState, message: MessageRecord): boolean {
    const current = agent.current;
    if (!current || current.command || current.interrupting || current.ending) return false;
    if (!agent.record.capabilities?.steer || !current.session?.steer) return false;
    // A command of the agent's CLI needs a turn of its own.
    if (isCommand(message.text)) return false;
    // Attachments the adapter cannot take into a running turn wait for a turn of their own,
    // as do those whose files are gone: that turn says so.
    if (message.attachments?.length) {
      if (!agent.record.capabilities.attachments?.steer || this.brokenAttachment(message.attachments)) return false;
    }
    // The agent is stopped on a question to the user: the answer is what it waits for.
    for (const pending of this.requests.values()) if (pending.record.agent === agent.spec.name) return false;
    return true;
  }

  /**
   * Hands `message` to the running turn. It waits in the queue, in its place,
   * until the adapter answers: taken, it joins the turn; refused, it stays queued.
   */
  private steer(agent: AgentState, current: CurrentTurn, message: Message): Promise<Delivery> {
    message.steering = true;
    agent.inbox.push(message);
    message.record = { ...message.record, order: this.orderAtEnd(agent) };
    this.commitMessage(message);
    // Not saved: the engine is shutting down and drops it with the queue; the adapter never hears of it.
    if (this.failed) {
      message.steering = false;
      return Promise.resolve<Delivery>('queued');
    }
    const id = String(message.record.id);
    let fallBack!: () => void;
    const fellBack = new Promise<Delivery>((resolve) => {
      fallBack = () => {
        this.takeIn(agent, current, message);
        resolve(deliveryOf(message));
      };
    });
    // Known before the adapter has it: it may say where the agent took it in right away.
    const entry = { message, outcome: fellBack, fallBack };
    current.steers.set(id, entry);
    let accepted: Promise<boolean>;
    try {
      // Decided now, as it goes; stored with the message once it is in the turn.
      const handing = message.record.attachments && this.handOver(agent, message.record.attachments);
      message.handing = handing;
      const inline = this.inline(handing);
      accepted = current.session!.steer!(this.frame(message, handing), id, ...(inline.length ? [inline] : [])).catch(
        () => false,
      );
    } catch {
      accepted = Promise.resolve(false);
    }
    const answered = accepted.then((ok): Delivery => {
      // Already decided: taken in where the adapter said, or when the turn ended.
      if (!message.steering) return deliveryOf(message);
      if (!ok) return this.unsteer(agent, message);
      this.takeIn(agent, current, message);
      return 'steered';
    });
    entry.outcome = Promise.race([answered, fellBack]);
    return entry.outcome;
  }

  /** `message` went into `current`: the turn's result answers it. */
  private takeIn(agent: AgentState, current: CurrentTurn, message: Message, also: RecordChange[] = []): void {
    if (!message.steering) return;
    message.steering = false;
    const index = agent.inbox.indexOf(message);
    if (index >= 0) agent.inbox.splice(index, 1);
    message.record = {
      ...message.record,
      status: 'started',
      turn: current.turn,
      steered: true,
      ...(message.handing ? { attachments: message.handing } : {}),
    };
    message.handing = undefined;
    current.steered.push(message);
    this.commit({ type: 'message', record: message.record }, ...also);
  }

  /**
   * A message that did not go into the running turn waits in the queue like any
   * other; if the engine stopped or the agent left meanwhile, it is dropped.
   */
  private unsteer(agent: AgentState, message: Message): Delivery {
    message.steering = false;
    // Back in the queue: how its attachments go is decided again when it starts.
    message.handing = undefined;
    const index = agent.inbox.indexOf(message);
    if (index < 0) return deliveryOf(message);
    const gone = this.gone(agent);
    if (!gone) {
      this.pump(agent);
      return deliveryOf(message);
    }
    agent.inbox.splice(index, 1);
    message.record = { ...message.record, status: 'dropped', reason: this.stopped ? 'engine stopped' : 'agent removed' };
    if (!this.silent) this.commit({ type: 'message', record: message.record });
    message.reject?.(this.failed ?? new Error(gone));
    return deliveryOf(message);
  }

  /** Queues `text` for `to` without waiting. Throws if it cannot be delivered. */
  send(from: string, to: string, text: string): void {
    if (from === USER) this.turns = 0;
    const refusal = this.refusal(from, to, 'send');
    if (refusal) throw this.reject(from, to, 'send', refusal);

    if (to === USER) {
      this.commit({ type: 'message', record: this.message(from, to, 'send', text, 'delivered') });
      return;
    }
    if (from === USER) this.release(this.agents.get(to)!);
    this.enqueue({ record: this.message(from, to, 'send', text, 'queued') });
  }

  /**
   * Stops the turn `name` is running (every running turn when omitted). The
   * turn ends as interrupted and whoever was waiting on it is told so. With
   * `hold`, the agent does not start the next message of its queue until
   * `resume` or a new message of the user. Returns how many turns were asked to stop.
   */
  interrupt(name?: string, options: { hold?: boolean } = {}): number {
    let count = 0;
    for (const agent of [...this.agents.values()]) {
      const current = agent.current;
      if ((name === undefined || agent.spec.name === name) && current) {
        count++;
        // Stopping before anyone hears of it: no message may steer into it meanwhile.
        current.interrupting = true;
        if (options.hold && !agent.record.held) {
          agent.record = { ...agent.record, held: true };
          this.commit({ type: 'agent', record: agent.record });
        }
        current.interrupt();
      }
    }
    return count;
  }

  /** Lets a held agent go on with its queue. False if there is no such agent. */
  resume(name: string): boolean {
    const agent = this.agents.get(name);
    if (!agent) return false;
    this.release(agent);
    this.pump(agent);
    return true;
  }

  private release(agent: AgentState): void {
    if (!agent.record.held) return;
    agent.record = { ...agent.record, held: undefined };
    this.commit({ type: 'agent', record: agent.record });
  }

  /** The queued message `id` and its receiver, unless it is on its way into a turn. */
  private queuedMessage(id: number): { agent: AgentState; message: Message } | undefined {
    for (const agent of this.agents.values()) {
      const message = agent.inbox.find((queued) => queued.record.id === id);
      if (message) return message.steering ? undefined : { agent, message };
    }
    return undefined;
  }

  /**
   * Changes the text of a queued message of the user. False if it is not
   * queued (anymore); throws if it is not the user's.
   */
  editMessage(id: number, text: string): boolean {
    const found = this.queuedMessage(id);
    if (!found) return false;
    const { message } = found;
    if (message.record.from !== USER) throw new Error(`message ${id} is not the user's`);
    if (message.record.attachments?.length && isCommand(text)) {
      throw new Error('a command of the agent (a text that starts with "/") takes no attachments');
    }
    message.record = { ...message.record, text };
    this.commit({ type: 'message', record: message.record });
    return true;
  }

  /**
   * Takes a queued message out of its receiver's queue. An agent that asked it
   * is told the user cancelled it. False if it is not queued (anymore).
   */
  cancelMessage(id: number): boolean {
    const found = this.queuedMessage(id);
    if (!found) return false;
    const { agent, message } = found;
    agent.inbox.splice(agent.inbox.indexOf(message), 1);
    message.record = { ...message.record, status: 'cancelled', reason: 'cancelled by the user' };
    this.commit({ type: 'message', record: message.record });
    message.reject?.(
      new AgentFailure(
        agent.spec.name,
        `the user cancelled the message to ${agent.spec.name} before it started; ${agent.spec.name} gave no answer`,
        { kind: 'interrupted' },
      ),
    );
    return true;
  }

  /**
   * Moves a queued message just ahead of `before`, another message in the same
   * queue, or to the end with `null`. False if the message is not queued
   * (anymore); throws if `before` is not in its queue.
   */
  moveMessage(id: number, before: number | null): boolean {
    const found = this.queuedMessage(id);
    if (!found) return false;
    const { agent, message } = found;
    const { inbox } = agent;
    if (before !== null && (before === id || !inbox.some((queued) => queued.record.id === before))) {
      throw new Error(`message ${before} is not queued for ${agent.spec.name} with message ${id}`);
    }
    inbox.splice(inbox.indexOf(message), 1);
    const at = before === null ? inbox.length : inbox.findIndex((queued) => queued.record.id === before);
    inbox.splice(at, 0, message);
    const prev = inbox[at - 1]?.record.order;
    const next = inbox[at + 1]?.record.order;
    let order =
      prev === undefined ? (next === undefined ? 1 : next - 1) : next === undefined ? prev + 1 : (prev + next) / 2;
    const changes: RecordChange[] = [];
    if ((prev !== undefined && order <= prev) || (next !== undefined && order >= next)) {
      // No room left between the two: number the whole queue again.
      inbox.forEach((queued, index) => {
        if (queued === message) order = index + 1;
        else if (queued.record.order !== index + 1) {
          queued.record = { ...queued.record, order: index + 1 };
          changes.push({ type: 'message', record: queued.record });
        }
      });
    }
    message.record = { ...message.record, order };
    this.commit({ type: 'message', record: message.record }, ...changes);
    return true;
  }

  /** What a session asks: refused once it is not the agent's live session. */
  private askApproval(
    context: SessionContext,
    tool: string,
    input: unknown,
    options: RequestOptions = {},
  ): Promise<ApprovalDecision> {
    if (!this.live(context)) return Promise.resolve({ type: 'decline', message: 'the session is closed' });
    const state = context.agent;
    // Outside a turn nothing would ever expire the request.
    if (!state.current) return Promise.resolve({ type: 'decline', message: 'no turn is running' });
    if (options.signal?.aborted) return Promise.resolve({ type: 'decline', message: 'withdrawn' });
    const key = allowedKey(tool, input);
    if (!options.once && context.allowed.has(key)) return Promise.resolve({ type: 'accept' });
    const record: RequestRecord = {
      id: this.nextRequestId++,
      ts: Date.now(),
      agent: state.spec.name,
      turn: state.current.turn,
      status: 'pending',
      kind: 'approval',
      tool,
      input,
    };
    return new Promise((settle) => {
      this.requests.set(record.id, { record, context, epoch: options.once ? -1 : context.epoch, kind: 'approval', key, settle });
      this.commit({ type: 'request', record });
      options.signal?.addEventListener('abort', () => this.expireRequest(record.id), { once: true });
    });
  }

  /** The host's answer to a pending approval request. False if it was already settled. */
  resolveApproval(id: number, decision: ApprovalDecision): boolean {
    const pending = this.requests.get(id);
    if (pending?.kind !== 'approval' || pending.record.kind !== 'approval') return false;
    const { agent } = pending.record;
    const { context } = pending;
    // Asked by an agent that is gone: it expired with it.
    if (this.agents.get(agent) !== context.agent) {
      this.expireRequests(context.agent);
      return false;
    }
    this.requests.delete(id);
    if (decision.type === 'acceptForSession') {
      // Remembered only for the session and the conversation it was asked in (no change of
      // conversation since, even one that came back); else it holds this once.
      if (!this.live(context) || context.epoch !== pending.epoch) decision = { type: 'accept' };
    }
    if (decision.type === 'acceptForSession') context.allowed.add(pending.key);
    this.commit({ type: 'request', record: { ...pending.record, status: 'resolved', decision } });
    pending.settle(decision);
    // After the adapter has passed the refusal on: some runtimes stop the turn
    // on it by themselves, and the interrupt is then only a fallback. Kept where
    // `stop()` can clear it, as the timers are. Only for the turn the request was
    // in, while it runs: a turn that began meanwhile is not the one refused.
    if (decision.type === 'cancel') {
      const state = context.agent;
      const turn = pending.record.turn;
      const immediate = setImmediate(() => {
        this.immediates.delete(immediate);
        const current = state.current;
        if (this.agents.get(agent) !== state || current?.turn !== turn || current.ending) return;
        this.interrupt(agent);
      });
      this.immediates.add(immediate);
    }
    return true;
  }

  private askUser(
    context: SessionContext,
    questions: UserQuestion[],
    options: RequestOptions = {},
    /** The turn the questions belong to (null: none); by default, the one running. */
    within: CurrentTurn | null = context.agent.current ?? null,
  ): Promise<UserAnswers | undefined> {
    const current = context.agent.current;
    if (!this.live(context) || !current || current !== within || options.signal?.aborted) return Promise.resolve(undefined);
    const record: RequestRecord = {
      id: this.nextRequestId++,
      ts: Date.now(),
      agent: context.agent.spec.name,
      turn: current.turn,
      status: 'pending',
      kind: 'question',
      questions,
    };
    return new Promise((settle) => {
      this.requests.set(record.id, { record, context, epoch: context.epoch, kind: 'question', settle });
      this.commit({ type: 'request', record });
      options.signal?.addEventListener('abort', () => this.expireRequest(record.id), { once: true });
    });
  }

  /**
   * The user's answers to a pending question request; undefined when they will
   * not answer. False if it was already settled.
   */
  answerQuestion(id: number, answers: UserAnswers | undefined): boolean {
    const pending = this.requests.get(id);
    if (pending?.kind !== 'question' || pending.record.kind !== 'question') return false;
    if (this.agents.get(pending.record.agent) !== pending.context.agent) {
      this.expireRequests(pending.context.agent);
      return false;
    }
    this.requests.delete(id);
    this.commit({ type: 'request', record: { ...pending.record, status: 'resolved', answers } });
    pending.settle(answers);
    return true;
  }

  /** Closes the requests a turn of `agent` left unanswered. */
  private expireRequests(agent: AgentState): void {
    for (const [id, pending] of this.requests) if (pending.context.agent === agent) this.expireRequest(id);
  }

  /** Closes a pending request without an answer: the turn ended, or the adapter withdrew it. */
  private expireRequest(id: number): void {
    const pending = this.requests.get(id);
    if (!pending) return;
    this.requests.delete(id);
    this.commit({ type: 'request', record: { ...pending.record, status: 'expired' } });
    if (pending.kind === 'approval') pending.settle({ type: 'decline', message: 'the turn ended' });
    else pending.settle(undefined);
  }

  /**
   * Resolves once no turn is running and no queued message can start: the
   * queues of held agents wait for them, not for this.
   */
  idle(): Promise<void> {
    if (this.running === 0) return Promise.resolve();
    return new Promise((res) => this.idleWaiters.push(res));
  }

  private refusal(from: string, to: string, kind: MessageKind): string | undefined {
    if (this.stopped) return this.stoppedReason();
    if (from === to) return 'you cannot message yourself';
    if (to !== USER && !this.agents.has(to)) {
      const known = this.peersOf(from).map((p) => p.name).join(', ');
      return `unknown agent ${shown(to)}. Available: ${known}`;
    }
    if (from !== USER && !this.peersOf(from).some((p) => p.name === to)) {
      return `you are not connected to "${to}"`;
    }
    if (to === USER) {
      return kind === 'ask' && !this.options.onUserAsk
        ? 'the user cannot answer questions in this session; use send to leave them a message'
        : undefined;
    }
    if (this.turns + this.queued() >= this.options.maxTurns) {
      return `turn budget of this session (${this.options.maxTurns}) is exhausted; finish your work with what you have`;
    }
    if (kind === 'ask' && this.blockedOn(to, from)) {
      return `"${to}" is waiting for an answer from you (directly or through other agents), so it cannot take a question now. Put what you need to tell it in your final message, or use send`;
    }
    return undefined;
  }

  private reject(from: string, to: string, kind: MessageKind, reason: string): Error {
    this.commit({ type: 'message', record: { ...this.message(from, to, kind, '', 'rejected'), reason } });
    return new Error(reason);
  }

  private message(
    from: string,
    to: string,
    kind: MessageKind,
    text: string,
    status: MessageRecord['status'],
  ): MessageRecord {
    return { id: this.nextMessageId++, ts: Date.now(), from, to, kind, text, status };
  }

  private queued(): number {
    let n = 0;
    for (const agent of this.agents.values()) n += agent.inbox.length;
    return n;
  }

  /** True if `agent` is (transitively) blocked on an ask to `target`. */
  private blockedOn(agent: string, target: string, seen = new Set<string>()): boolean {
    if (seen.has(agent)) return false;
    seen.add(agent);
    for (const next of this.waiting.get(agent)?.keys() ?? []) {
      if (next === target || this.blockedOn(next, target, seen)) return true;
    }
    return false;
  }

  private block(from: string, to: string): void {
    if (from === USER) return;
    const targets = this.waiting.get(from) ?? new Map<string, number>();
    targets.set(to, (targets.get(to) ?? 0) + 1);
    this.waiting.set(from, targets);
  }

  private unblock(from: string, to: string): void {
    const targets = this.waiting.get(from);
    if (!targets) return;
    const left = (targets.get(to) ?? 1) - 1;
    if (left > 0) targets.set(to, left);
    else targets.delete(to);
  }

  private orderAtEnd(agent: AgentState): number {
    let last = 0;
    for (const queued of agent.inbox) last = Math.max(last, queued.record.order ?? 0);
    return last + 1;
  }

  /** Stores a message, with what its attachments change in the state the first time. */
  private commitMessage(message: Message): void {
    const claims = message.claims ?? [];
    message.claims = undefined;
    this.write([{ type: 'message', record: message.record }], claims);
  }

  /** Puts a message in its receiver's queue, at the end or, with `first`, ahead of the others. */
  private enqueue(message: Message, first = false): void {
    const agent = this.agents.get(message.record.to)!;
    const order = first ? (agent.inbox[0]?.record.order ?? 1) - 1 : this.orderAtEnd(agent);
    message.record = { ...message.record, order };
    // In the queue before anyone hears of it, so that a listener can already edit or cancel it.
    if (first) agent.inbox.unshift(message);
    else agent.inbox.push(message);
    this.commitMessage(message);
    this.pump(agent);
  }

  /**
   * `gaveUp`: the earlier process the queue just waited for, in vain, on behalf
   * of the message that starts now: its turn fails at once instead of waiting again.
   */
  private pump(agent: AgentState, gaveUp?: ProcessEntry): void {
    if (agent.busy || this.stopped || agent.record.held || this.agents.get(agent.spec.name) !== agent) return;
    // Its turn to start comes once the running turn has said whether it took it.
    if (agent.inbox[0]?.steering) return;
    if (agent.inbox.length === 0) return;
    // An earlier session of this name still has a process: the queue waits (and counts as work for `idle`).
    // One that outlived the wait does not hold the queue: the turn starts, and fails saying why.
    const earlier = this.pendingExit(agent);
    if (earlier && !earlier.stuck) {
      if (this.waitingExit.has(agent)) return;
      this.waitingExit.add(agent);
      this.running++;
      void this.awaitGone(earlier).then((gone) => {
        this.waitingExit.delete(agent);
        this.running--;
        this.pump(agent, gone ? undefined : earlier);
        this.wakeIfIdle();
      });
      return;
    }
    const message = agent.inbox.shift()!;
    agent.busy = true;
    this.running++;
    void this.runTurn(agent, message, gaveUp).finally(() => {
      agent.busy = false;
      this.running--;
      this.pump(agent);
      this.wakeIfIdle();
    });
  }

  private async runTurn(agent: AgentState, message: Message, gaveUp?: ProcessEntry): Promise<void> {
    const { spec } = agent;
    this.turns++;
    const turn = this.nextTurnId++;
    const record: TurnRecord = {
      id: turn,
      agent: spec.name,
      messageId: message.record.id,
      // The conversation it resumes; a new one is stored as soon as the CLI says it.
      ...(agent.record.sessionId ? { sessionId: agent.record.sessionId } : {}),
      status: 'running',
      startedAt: Date.now(),
    };
    message.record = {
      ...message.record,
      status: 'started',
      turn,
    };
    agent.record = { ...agent.record, busy: true };
    this.clearTimer(agent.idleTimer);

    let grace: NodeJS.Timeout | undefined;
    let over = false;

    // Pieces of open blocks, gathered by id in arrival order until the next hand-on.
    const gathered = new Map<string, Omit<TextDelta, 'agent' | 'turn' | 'id'>>();
    // Blocks already stored whole: a piece that comes after them is late and dropped.
    const ended = new Set<string>();
    let deltaTimer: NodeJS.Timeout | undefined;
    /**
     * Hands a block's pieces to each listener, checking before each call that they
     * still count: a listener may end the turn, stop the engine, or make the
     * adapter finish the block, whose item is then already out. `ending` is for
     * the pieces the block's own item takes out just before it.
     */
    /**
     * Puts a block's pieces in the outbox. From there they go out in order, so
     * always before the item of their block, which can only be posted after them.
     */
    const handOn = (id: string, kind: TextDelta['kind'], text: string) => {
      this.post({ delta: { agent: spec.name, turn, kind, id, text } });
    };
    const flushDeltas = () => {
      deltaTimer = undefined;
      for (const [id, open] of gathered) handOn(id, open.kind, open.text);
      gathered.clear();
    };
    /** From here on nothing the adapter emits for this turn counts. */
    const end = () => {
      over = true;
      // A block the turn did not finish never gets its item; its last pieces are dropped too.
      this.clearTimer(deltaTimer);
      deltaTimer = undefined;
      gathered.clear();
    };

    // Settles the turn from our side when the agent process cannot be trusted to.
    let abandon!: (result: TurnResult) => void;
    /** Once set, the turn ends with it, whatever `runTurn` resolves with afterwards. */
    let abandonedWith: TurnResult | undefined;
    const abandoned = new Promise<TurnResult>((res) => {
      abandon = (result) => {
        if (abandonedWith) return;
        abandonedWith = result;
        // Before closing: an adapter may still emit while it shuts down, or settle the turn.
        end();
        this.closeSession(agent);
        res(result);
      };
    });
    const timer = this.setTimer(
      () =>
        abandon({
          text: `turn timed out after ${this.options.turnTimeoutMs} ms`,
          isError: true,
          failure: { kind: 'transport' },
        }),
      this.options.turnTimeoutMs,
    );

    let result: TurnResult;
    // Only the user runs the agent's own commands; from another agent the same text is a message.
    const runsCommand = message.record.from === USER && isCommand(message.record.text);
    /** What `runTurn` resolved with, also when the turn was abandoned first: its cost still counts. */
    let settledWith: TurnResult | undefined;
    /**
     * The messages the CLI got in this turn, in the order it took them in (the one
     * that started the turn, then each `steered` event as it came in the turn's
     * stream), with the conversation that was current then; undefined until the
     * turn's first conversation is known.
     */
    const delivered: Array<{ message: MessageRecord; sessionId?: string }> = [
      { message: message.record, sessionId: record.sessionId },
    ];
    /**
     * The conversation the CLI showed it worked in: an item emitted while it was
     * the current one, or the turn's answer (for the one it ended in). Not before
     * that is a conversation used or titled: a turn refused, or whose conversation
     * could not be resumed, leaves it as it was.
     */
    let workedIn: string | undefined;
    /** An item came before the turn knew its first conversation: it is that one's. */
    let workedEarly = false;
    /** The conversation whose use this turn stored, and how many of its messages its title was looked for in. */
    let usedIn: string | undefined;
    let lookedAt = 0;
    /** Marks the agent's conversation as used and titled by this turn, once the CLI worked in it. */
    const workChanges = (): RecordChange[] => {
      const sessionId = agent.record.sessionId;
      if (!sessionId || workedIn !== sessionId || this.agents.get(spec.name) !== agent) return [];
      const mine = delivered.filter((entry) => entry.sessionId === sessionId);
      const fresh = usedIn !== sessionId;
      if (!fresh && mine.length === lookedAt) return [];
      usedIn = sessionId;
      lookedAt = mine.length;
      const title = mine.map((entry) => autoTitle(entry.message)).find((text) => text !== undefined);
      return this.conversationChanges(agent.record, sessionId, { use: fresh, title });
    };
    const conversationId = (sessionId: string | undefined) =>
      sessionId === undefined ? undefined : this.conversationOf(spec.name, agent.record.adapter, sessionId)?.id;
    if (record.sessionId) record.conversation = conversationId(record.sessionId);
    const current: CurrentTurn = (agent.current = {
      turn,
      command: false,
      interrupting: false,
      ending: false,
      steered: [],
      steers: new Map(),
      noted: new Set(),
      note: (event) => {
        if (over) return false;
        this.commit(...current.item(event));
        return true;
      },
      item: (event) => {
        if (agent.record.sessionId) workedIn = agent.record.sessionId;
        else workedEarly = true;
        return [
          { type: 'item', record: { id: this.nextItemId++, ts: Date.now(), agent: spec.name, turn, event } },
          ...workChanges(),
        ];
      },
      interrupt: () => {
        current.interrupting = true;
        // Asked before the process is open, the turn just does not run.
        if (!current.session || grace) return;
        grace = this.setTimer(
          () => abandon({ text: 'interrupted', isError: true, interrupted: true }),
          this.options.interruptGraceMs,
        );
        try {
          current.session.interrupt();
        } catch {
          // The grace timer covers an adapter that could not ask.
        }
      },
      abandon: (reason) => abandon({ text: reason, isError: true }),
    });
    // Only now that it can be stopped do the listeners hear of the turn.
    this.commit(
      { type: 'turn', record },
      { type: 'message', record: message.record },
      { type: 'agent', record: agent.record },
    );
    try {
      if (current.interrupting || abandonedWith) throw new Error('interrupted');
      // Its start could not be saved: the engine is shutting down, so do not open the agent's process.
      if (this.stopped) throw new Error(this.stoppedReason());
      if (agent.record.forkFrom && !agent.record.sessionId && !agent.record.capabilities?.fork) {
        // Starting anew instead would pass for the copy: a reset starts a new conversation openly.
        throw new TurnRefusal({
          text: `${spec.name} is to begin as a copy of a conversation of ${agent.record.forkFrom.agent}, and its CLI cannot fork one; reset its session to start a new conversation`,
          isError: true,
          failure: { kind: 'unknown', sessionReusable: false },
        });
      }
      // Asked to plan, with no plan mode to plan in: it runs nothing, rather than carry the message out.
      if (agent.record.interaction === 'plan' && !agent.record.capabilities?.planMode) {
        throw new TurnRefusal({ text: PLANLESS, isError: true, failure: { kind: 'permission', sessionReusable: true } });
      }
      // A session that cannot serve this turn is closed first, and the next opens only once its process is gone.
      if (agent.session && (!agent.session.alive || agent.sessionInstructions !== this.instructions(spec))) {
        this.closeSession(agent);
      }
      const earlier = this.pendingExit(agent);
      if (earlier) {
        // One wait per attempt to open: the one the queue made for this message counts.
        const gone =
          earlier === gaveUp && earlier.stuck
            ? false
            : await Promise.race([this.awaitGone(earlier), abandoned.then(() => true)]);
        if (abandonedWith || this.gone(agent)) throw new Error(this.gone(agent) ?? 'abandoned');
        if (current.interrupting) throw new Error('interrupted');
        // Two processes of the CLI on one conversation could corrupt it: no session rather than a second one.
        if (!gone) {
          throw new TurnRefusal({
            text: `the previous process of ${spec.name} did not end, even killed; no new one was started`,
            isError: true,
            failure: { kind: 'transport', sessionReusable: true },
          });
        }
      }
      const session = this.sessionFor(agent);
      // Opening may have taken a while, or ended in a stop: the turn runs only if it still may.
      if (abandonedWith || this.gone(agent)) {
        this.closeSession(agent);
        throw new Error(this.gone(agent) ?? 'abandoned');
      }
      if (current.interrupting) throw new Error('interrupted');
      current.session = session;
      current.context = agent.context;
      const onEvent = (event: AdapterEvent) => {
        if (over) return;
        if (event.type === 'steered') {
          const steer = current.steers.get(event.id);
          if (!steer) return;
          if (steer.message.steering) {
            // Taken in here: the message and its item in one write, never one without the other.
            current.noted.add(steer.message);
            delivered.push({ message: steer.message.record, sessionId: agent.record.sessionId });
            const item = current.item({ type: 'message', messageId: steer.message.record.id, text: steer.message.record.text });
            this.takeIn(agent, current, steer.message, item);
            return;
          }
          // Taken in when the adapter accepted it: its item goes among the turn's items at this point, once.
          if (!steer.message.record.steered || current.noted.has(steer.message)) return;
          current.noted.add(steer.message);
          // Where the CLI took it in, which may not be the order the adapter confirmed them in.
          delivered.push({ message: steer.message.record, sessionId: agent.record.sessionId });
          current.note({ type: 'message', messageId: steer.message.record.id, text: steer.message.record.text });
        } else if (event.type === 'interaction') {
          this.followInteraction(agent, event.interaction);
        } else if (event.type === 'session') {
          // Stored at once: a crash in the middle of the turn must not lose the conversation.
          const fork = agent.record.forkFrom;
          // A copy never takes the conversation it copies for its own: that one stays as it was.
          if (event.sessionId === agent.record.sessionId || event.sessionId === fork?.sessionId) return;
          agent.record = { ...unforked(agent.record), sessionId: event.sessionId };
          const made = this.conversationChanges(agent.record, event.sessionId, { forkedFrom: fork });
          // What came before the turn's first conversation was known was in it.
          for (const entry of delivered) entry.sessionId ??= event.sessionId;
          if (workedEarly && workedIn === undefined) workedIn = event.sessionId;
          record.sessionId = event.sessionId;
          record.conversation = conversationId(event.sessionId);
          // The turn says where it runs in the same write: a crash must not part them.
          this.commit({ type: 'agent', record: agent.record }, { type: 'turn', record }, ...made, ...workChanges());
          // Another conversation (`/clear`): what was accepted for the old one does not carry over.
          this.sessionMoved(current.context, event.sessionId);
        } else if (event.type === 'delta') {
          if (!event.text || ended.has(event.id) || this.deltaListeners.size === 0) return;
          const open = gathered.get(event.id);
          if (open) open.text += event.text;
          else gathered.set(event.id, { kind: event.kind, text: event.text });
          deltaTimer ??= this.setTimer(flushDeltas, DELTA_INTERVAL_MS);
        } else {
          if ((event.type === 'text' || event.type === 'reasoning' || event.type === 'plan') && event.id !== undefined) {
            ended.add(event.id);
            // The pieces of this block go out before its item; those of other blocks keep their pace.
            const open = gathered.get(event.id);
            if (open) {
              gathered.delete(event.id);
              if (gathered.size === 0) {
                this.clearTimer(deltaTimer);
                deltaTimer = undefined;
              }
              handOn(event.id, open.kind, open.text);
            }
          }
          current.note(event);
        }
      };
      const attachments = message.record.attachments;
      if (attachments?.length) {
        // Last, after every wait: a file changed from outside never reaches the agent. And how each goes is
        // decided by what holds now, with what the session found as it opened.
        const broken = this.brokenAttachment(attachments);
        if (broken) {
          const { attachment, problem } = broken;
          throw new TurnRefusal({
            text: `the content of attachment ${JSON.stringify(attachment.name)} (${attachment.id}) ${problem}; add it again and send the message again`,
            isError: true,
            failure: { kind: 'unknown', sessionReusable: true },
          });
        }
        message.record = { ...message.record, attachments: this.handOver(agent, attachments) };
        this.commit({ type: 'message', record: message.record });
        if (this.stopped) throw new Error(this.stoppedReason());
      }
      const command = runsCommand ? session.runCommand?.(message.record.text.trim(), onEvent) : undefined;
      current.command = command !== undefined;
      const inline = this.inline(message.record.attachments);
      const running = command ?? session.runTurn(this.frame(message), onEvent, ...(inline.length ? [inline] : []));
      running.then((settled) => (settledWith = settled), () => {});
      result = await Promise.race([running, abandoned]);
      current.ending = true;
      // The adapter answers every text it was handed; take the answers in before closing the turn.
      if (current.steers.size > 0) {
        await Promise.race([Promise.all([...current.steers.values()].map((steer) => steer.outcome)), abandoned]);
      }
    } catch (error) {
      result =
        error instanceof TurnRefusal
          ? error.result
          : { text: error instanceof Error ? error.message : String(error), isError: true };
    } finally {
      // Abandoned: that is how the turn ends, but what the agent reported spending still counts.
      if (abandonedWith) result = { ...abandonedWith, costUsd: settledWith?.costUsd, usage: settledWith?.usage };
      // Stopped before the process was even asked.
      else if (!current.session && current.interrupting) result = { text: 'interrupted', isError: true, interrupted: true };
      end();
      this.clearTimer(timer);
      this.clearTimer(grace);
      agent.current = undefined;
      // The adapter had them and did not say (the turn was abandoned): they may have
      // reached the agent, so they end with the turn instead of running again.
      for (const { message: steering, fallBack } of current.steers.values()) if (steering.steering) fallBack();
      // The turn is over (ended, interrupted, or its process died): nothing is left to answer.
      this.expireRequests(agent);
    }

    // However the turn stopped after an interrupt was requested (the agent may
    // have died of the same Ctrl+C), short of finishing, it was interrupted.
    if (grace && result.isError) result = { ...result, text: 'interrupted', interrupted: true };
    const failure = !result.isError
      ? undefined
      : result.interrupted
        ? { kind: 'interrupted' as const, sessionReusable: true }
        : {
            kind: result.failure?.kind ?? 'unknown',
            retryAt: result.failure?.retryAt,
            sessionReusable: result.failure?.sessionReusable ?? true,
          };
    if (agent.session && !agent.session.alive) this.closeSession(agent);
    if (agent.session && agent.inbox.length === 0) {
      agent.idleTimer = this.setTimer(() => this.closeSession(agent), this.options.idleCloseMs);
      agent.idleTimer.unref();
    }

    const fork = agent.record.forkFrom;
    // As from a `session` event: never the conversation a copy is made of.
    const reported = result.sessionId !== fork?.sessionId ? result.sessionId : undefined;
    const moved = reported !== undefined && reported !== agent.record.sessionId;
    agent.record = { ...(moved ? unforked(agent.record) : agent.record), busy: false, sessionId: reported ?? agent.record.sessionId };
    // Removed meanwhile (and maybe added again, and removed again): the record and the history
    // are no longer this object's to write; `removeAgent` stored what it had.
    const superseded = this.agents.get(spec.name) !== agent;
    const sessionId = agent.record.sessionId;
    if (sessionId) {
      for (const entry of delivered) entry.sessionId ??= sessionId;
      if (workedEarly && workedIn === undefined) workedIn = sessionId;
      // Taken in with no `steered` event (the turn ended first): after the others, in the conversation it ended in.
      for (const steered of current.steered) {
        if (!delivered.some((entry) => entry.message.id === steered.record.id)) {
          delivered.push({ message: steered.record, sessionId });
        }
      }
      // An answer is work in the conversation the turn ended in, even with no item before it.
      if (!result.isError) workedIn = sessionId;
    }
    const made =
      superseded || !sessionId
        ? []
        : [...this.conversationChanges(agent.record, sessionId, { forkedFrom: moved ? fork : undefined }), ...workChanges()];
    if (!superseded) {
      record.sessionId = sessionId;
      record.conversation = conversationId(sessionId);
    }
    this.commit(
      {
        type: 'turn',
        record: {
          ...record,
          status: !failure ? 'completed' : failure.kind === 'interrupted' ? 'interrupted' : 'failed',
          endedAt: Date.now(),
          text: result.text,
          failure,
          costUsd: result.costUsd,
          usage: result.usage,
        },
      },
      ...(superseded ? [] : [{ type: 'agent' as const, record: agent.record }, ...made]),
    );
    this.sessionMoved(current.context, reported);

    // Messages that went into the turn get its answer, as the one that started it does.
    for (const answered of [message, ...current.steered]) {
      // Whatever the turn gave, it could not be saved: the cause is what the asker should hear.
      if (this.failed) answered.reject?.(this.failed);
      else if (failure) {
        answered.reject?.(new AgentFailure(spec.name, this.explain(spec.name, result.text, failure), failure));
      } else {
        answered.resolve?.(result.text);
      }
    }
  }

  /** The failure as the asker should read it: what happened and whether asking again helps. */
  private explain(agent: string, text: string, failure: TurnFailure): string {
    switch (failure.kind) {
      case 'interrupted':
        return `${agent} was interrupted before answering; it gave no answer`;
      case 'usage_limit': {
        const when = failure.retryAt ? ` until ${new Date(failure.retryAt).toISOString()}` : ' for now';
        return `${agent} failed: it reached its usage limit and cannot work${when} (${text}). Do not ask it again before that; go on without it or report this.`;
      }
      case 'provider':
        return `${agent} failed: its model provider returned an error (${text}). Asking again later may work.`;
      case 'permission':
        return `${agent} failed: it is not allowed to proceed (${text}). Asking again will not help until the user fixes its access.`;
      case 'transport':
        return failure.sessionReusable === false
          ? `${agent} failed: its conversation could not be continued (${text}). It cannot answer until the user resets its session.`
          : `${agent} failed: its process stopped working (${text}). You may ask again; it keeps the conversation.`;
      default:
        return `${agent} failed: ${text}`;
    }
  }

  /**
   * Forgets the conversation of `name`, so its next turn starts a new one. For
   * failures with `sessionReusable: false`. False if it is in the middle of a turn.
   */
  resetSession(name: string): boolean {
    const agent = this.agents.get(name);
    if (!agent || agent.record.busy) return false;
    this.closeSession(agent);
    // The conversation stays in the history; a fork not made yet is not made.
    agent.record = {
      ...unforked(agent.record),
      sessionId: undefined,
      status: agent.record.status && { ...agent.record.status, context: undefined },
    };
    this.commit({ type: 'agent', record: agent.record });
    return true;
  }

  /**
   * A conversation of the history of agent `record`: of the CLI kind `adapter`,
   * by default the agent's own. Throws when it is not in the history.
   */
  private historyEntry(record: AgentRecord, sessionId: string, adapter: unknown): ConversationRecord {
    checkText(sessionId, 'sessionId');
    const kind = adapter === undefined ? record.adapter : checkText(adapter, 'adapter');
    const target = this.conversationOf(record.name, kind, sessionId);
    if (target && !target.forgotten) return target;
    const elsewhere = [...this.conversations.values()].find(
      (other) => other.agent === record.name && other.sessionId === sessionId && !other.forgotten,
    );
    throw new Error(
      elsewhere && adapter === undefined
        ? `conversation ${shown(sessionId)} of ${record.name} is of a "${elsewhere.adapter}" CLI; ${record.name} runs on "${record.adapter}"`
        : `conversation ${shown(sessionId)} is not in the history of ${record.name}`,
    );
  }

  /** Whether `conversation` is the one the agent of `record` is in. */
  private static current(record: AgentRecord, conversation: ConversationRecord): boolean {
    return record.sessionId === conversation.sessionId && record.adapter === conversation.adapter;
  }

  /**
   * Makes `sessionId`, a conversation of the history of `name` in its kind of
   * CLI, the one its next turn continues. Its process is closed, and with it
   * what was accepted for the session. Throws if it cannot: the agent is not in
   * the engine or in the middle of a turn, or the conversation is not in its
   * history (one of another kind of CLI cannot be continued).
   */
  switchSession(name: string, sessionId: string): void {
    if (this.stopped) throw new Error(this.stoppedReason());
    const agent = this.agents.get(name);
    if (!agent) throw new Error(`unknown agent ${shown(name)}`);
    if (agent.record.busy) throw new Error(`${name} is in the middle of a turn`);
    this.historyEntry(agent.record, sessionId, undefined);
    if (agent.record.sessionId === sessionId) return;
    this.closeSession(agent);
    agent.record = {
      ...unforked(agent.record),
      sessionId,
      // How full the old conversation was says nothing of this one.
      status: agent.record.status && { ...agent.record.status, context: undefined },
    };
    this.commit({ type: 'agent', record: agent.record });
  }

  /**
   * Takes a conversation out of the history of `name` (an agent in the engine or
   * one the state still knows); `adapter` names the kind of CLI it is of, by
   * default the agent's. Nothing of it is deleted from the CLI. Throws if it is
   * not in the history, or is the agent's current one.
   */
  forgetSession(name: string, sessionId: string, adapter?: string): void {
    if (this.stopped) throw new Error(this.stoppedReason());
    const record = this.agentRecord(name);
    if (!record) throw new Error(`unknown agent ${shown(name)}`);
    const target = this.historyEntry(record, sessionId, adapter);
    if (Engine.current(record, target)) throw new Error(`conversation "${sessionId}" is the current one of ${name}`);
    this.commit(...this.putConversations([{ ...target, forgotten: true }]));
  }

  /**
   * Gives a conversation of the history of `name` a title: on one line, cut at
   * 200 characters. `adapter` as in `forgetSession`. Throws if the conversation
   * is not in the history or the title is blank.
   */
  renameSession(name: string, sessionId: string, title: string, adapter?: string): void {
    if (this.stopped) throw new Error(this.stoppedReason());
    const text = titleOf(checkText(title, 'title'), TITLE_LENGTH);
    if (!text) throw new Error('title must not be blank');
    const record = this.agentRecord(name);
    if (!record) throw new Error(`unknown agent ${shown(name)}`);
    const target = this.historyEntry(record, sessionId, adapter);
    if (target.title === text) return;
    this.commit(...this.putConversations([{ ...target, title: text }]));
  }

  /** The agent's live session, opened (or reopened after a death) on demand. */
  private sessionFor(agent: AgentState): AgentSession {
    const { spec } = agent;
    const instructions = this.instructions(spec);
    if (agent.session && (!agent.session.alive || agent.sessionInstructions !== instructions)) {
      this.closeSession(agent);
    }
    agent.sessionInstructions = instructions;
    if (agent.session) return agent.session;
    const modes = this.modesFor(agent);
    // What an earlier session said of its modes does not hold for this one; the adapter may say better.
    this.setStatus(agent, {
      mode: modes.mode,
      interaction: modes.interaction ?? (agent.record.interaction === undefined ? undefined : 'default'),
    });
    // Every session starts with nothing accepted, also one that resumes the same conversation.
    const context: SessionContext = {
      agent,
      sessionId: agent.record.sessionId,
      allowed: new Set(),
      epoch: 0,
      secret: randomBytes(24).toString('hex'),
    };
    agent.context = context;
    this.secrets.set(context.secret, context);
    const live = () => this.live(context);
    let opened: AgentSession;
    try {
      opened = spec.adapter.open({
        agent: spec.name,
        sessionId: agent.record.sessionId,
        ...(!agent.record.sessionId && agent.record.forkFrom ? { forkFrom: agent.record.forkFrom.sessionId } : {}),
        cwd: resolve(spec.cwd ?? '.'),
        model: spec.model,
        ...modes,
        instructions,
        mcp: { name: RELAY, url: this.bridge?.urlFor(context.secret) ?? '' },
        requestApproval: this.options.approvals
          ? (tool, input, options) => this.askApproval(context, tool, input, options)
          : undefined,
        requestUserInput: this.options.approvals ? (questions, options) => this.askUser(context, questions, options) : undefined,
        onStatus: (status) => live() && this.setStatus(agent, status),
        onCommands: (commands) => live() && this.setCommands(agent, commands),
        onModels: (models) => live() && this.setModels(agent.record.adapter, cleanModels(models)),
        onCapabilities: (capabilities) => live() && this.setCapabilities(agent, capabilities),
        workDir: this.options.workDir,
        options: spec.options ?? {},
      });
    } catch (error) {
      // It could not open: nothing of this session may stay usable.
      this.secrets.delete(context.secret);
      agent.context = undefined;
      throw error;
    }
    agent.session = opened;
    this.track(spec.name, opened);
    context.session = agent.session;
    return agent.session;
  }

  private closeSession(agent: AgentState): void {
    this.clearTimer(agent.idleTimer);
    const session = agent.session;
    agent.session = undefined;
    // What the closed session calls back on from now on is refused, the bridge included.
    if (agent.context) this.secrets.delete(agent.context.secret);
    agent.context = undefined;
    if (session) this.closeOnce(session);
  }

  /** Calls `close()` on a session, unless the engine already did. */
  private closeOnce(session: AgentSession): void {
    if (this.closed.has(session)) return;
    this.closed.add(session);
    try {
      session.close();
    } catch {
      // Already gone.
    }
  }

  /**
   * Keeps the process of a session just opened under `name`, until it is seen
   * gone. By name, not by agent object: an agent removed and added again, or
   * restored, works on the same conversation. A session without `exited` has
   * nothing to wait for.
   */
  private track(name: string, session: AgentSession): void {
    if (!session.exited) {
      this.processes.delete(name);
      return;
    }
    const entry: ProcessEntry = { session, gone: false, exitListeners: new Set() };
    this.processes.set(name, entry);
    this.unexited.add(entry);
    const seen = () => {
      entry.gone = true;
      this.unexited.delete(entry);
      if (this.processes.get(name) === entry) this.processes.delete(name);
      for (const told of [...entry.exitListeners]) told();
      entry.exitListeners.clear();
    };
    session.exited.then(seen, seen);
  }

  /**
   * The process of an earlier session of `agent`'s name that may still be
   * running, whoever ended the session (the engine, the adapter, or the process
   * itself); not that of the session the agent is using.
   */
  private pendingExit(agent: AgentState): ProcessEntry | undefined {
    const entry = this.processes.get(agent.spec.name);
    if (!entry || entry.gone) return undefined;
    if (this.agents.get(agent.spec.name) === agent && agent.session === entry.session && entry.session.alive) {
      return undefined;
    }
    return entry;
  }

  /**
   * True if the process is gone within `ms`; false past it, or as a stop begins
   * (`untilStop`). The timer holds the event loop: someone waits on it.
   */
  private exitWithin(entry: ProcessEntry, ms: number, untilStop = true): Promise<'gone' | 'late' | 'stopped'> {
    if (entry.gone) return Promise.resolve('gone');
    // A stop gives up the waits of turns and queues: it waits for the processes itself.
    if (untilStop && this.stopped) return Promise.resolve('stopped');
    let timer: NodeJS.Timeout | undefined;
    let giveUp: (() => void) | undefined;
    let gone: (() => void) | undefined;
    return Promise.race([
      // Through the entry's one watch of `exited`: a wait that ends leaves nothing hanging on it.
      new Promise<'gone'>((done) => {
        gone = () => done('gone');
        entry.exitListeners.add(gone);
      }),
      new Promise<'late'>((done) => (timer = this.setTimer(() => done('late'), ms))),
      ...(untilStop
        ? [
            new Promise<'stopped'>((done) => {
              giveUp = () => done('stopped');
              this.haltListeners.add(giveUp);
            }),
          ]
        : []),
    ]).finally(() => {
      this.clearTimer(timer);
      if (giveUp) this.haltListeners.delete(giveUp);
      if (gone) entry.exitListeners.delete(gone);
    });
  }

  /**
   * Waits for an earlier process to go: the grace an interrupt gets, then a kill
   * of its whole tree (as `close()` does) and up to `EXIT_CAP_MS` more. Never
   * lets anything through on time alone: false if the process outlived it all.
   */
  private awaitGone(entry: ProcessEntry): Promise<boolean> {
    entry.waiting ??= (async () => {
      if (!entry.stuck) {
        const graced = await this.exitWithin(entry, this.options.interruptGraceMs);
        if (graced !== 'late') return graced === 'gone';
      }
      // Told of a stop, it gives up and does nothing more: the stop closes and waits itself.
      if (this.stopped) return false;
      // Killed again even if the engine closed it: the first close may not have taken the tree down.
      try {
        entry.session.close();
      } catch {
        // Gone already, or nothing more to do.
      }
      const capped = await this.exitWithin(entry, this.exitCapMs);
      if (capped === 'stopped') return false;
      entry.stuck = capped !== 'gone';
      return capped === 'gone';
    })().finally(() => (entry.waiting = undefined));
    return entry.waiting;
  }

  /** Wakes whoever waits for the engine to be idle, if it is. */
  private wakeIfIdle(): void {
    if (this.running === 0) for (const wake of this.idleWaiters.splice(0)) wake();
  }

  /**
   * What the agent gets: the header, the attachments that go as paths (right
   * after it, so that the text stays last and no line of the list can open the
   * message as a command would), then the text.
   */
  private frame(message: Message, attachments = message.record.attachments): string {
    const { from, kind, text } = message.record;
    const paths = (attachments ?? []).filter((attachment) => attachment.delivery === 'path');
    const listed = paths.length
      ? [
          '[relay attachments] Files the user attached, to read from disk:',
          // The name quoted as JSON: whatever it holds stays on its line.
          ...paths.map((a) => `- ${JSON.stringify(a.name)} (${a.mimeType}, ${a.size} bytes): ${this.attachmentPath(a)}`),
          '',
        ]
      : [];
    return [`[relay from=${from} kind=${kind}]`, ...listed, text].join('\n');
  }

  private instructions(spec: AgentSpec): string {
    const peers = this.peersOf(spec.name)
      .map((p) => `- ${p.name}${p.role ? `: ${p.role}` : ''}`)
      .join('\n');
    return [
      `You are "${spec.name}", one agent in a multi-agent session orchestrated by staticRelay.`,
      spec.role ? `Your role: ${spec.role}` : '',
      `Agents you can reach:\n${peers || '(none)'}`,
      'To reach them use the MCP tools of the "relay" server:',
      '- ask(agent, message): delivers the message and blocks until that agent finishes its turn; the tool result is its answer.',
      '- send(agent, message): delivers the message and returns immediately; no answer comes back through the tool.',
      '- list_agents(): who is reachable right now.',
      'Every turn you receive starts with a header line "[relay from=<sender> kind=<ask|send>]".',
      'A line "[relay attachments]" right after it lists files the user attached, with their paths on disk.',
      'kind=ask: the sender is blocked waiting. Your final message of the turn is returned to it verbatim, so make it the complete answer and do not call ask/send just to reply.',
      'kind=send: nobody is waiting. If the sender needs to hear back, use send.',
      'A turn without that header is a command the user ran on you directly; your final message goes to the user.',
      'The other agents do not see your conversation: put all the context they need in the message itself.',
    ]
      .filter(Boolean)
      .join('\n');
  }

  /**
   * Stores the records and their events in one transaction, then tells the
   * listeners. A listener that causes more changes gets them after the ones
   * already on their way, so everyone sees the events in `seq` order.
   */
  /** A write that fails is fatal: see `fail`. After that, writes are skipped. */
  private commit(...changes: RecordChange[]): void {
    this.write(changes, []);
  }

  /** `commit`, with records the engine keeps for itself in the same transaction. */
  private write(changes: RecordChange[], internal: InternalChange[]): void {
    if (this.failed) return;
    let events: EngineEvent[];
    try {
      events = this.store.put(changes, undefined, internal);
    } catch (error) {
      this.fail(error);
      return;
    }
    for (const event of events) this.post({ event });
  }

  /**
   * Queues something for the listeners. They get it once the synchronous work
   * under way is over, never from inside an operation of the engine or a
   * callback of an adapter: what they call back finds the engine whole.
   */
  private post(entry: Engine['outbox'][number]): void {
    if (this.silent) return;
    this.outbox.push(entry);
    if (this.delivering) return;
    this.delivering = true;
    queueMicrotask(() => this.handOut());
  }

  /** Hands the outbox to the listeners, in order; what they cause goes out after it. */
  private handOut(): void {
    this.delivering = true;
    try {
      for (let entry = this.outbox.shift(); entry; entry = this.outbox.shift()) {
        if ('event' in entry) {
          for (const listener of [...this.listeners]) {
            // One taken off meanwhile gets nothing more.
            if (!this.listeners.has(listener)) continue;
            try {
              listener(entry.event);
            } catch {
              // A broken listener must not take a turn down with it.
            }
          }
        } else {
          for (const listener of [...this.deltaListeners]) {
            if (!this.deltaListeners.has(listener)) continue;
            try {
              listener(entry.delta);
            } catch {
              // A broken listener must not take a turn down with it.
            }
          }
        }
      }
    } finally {
      this.delivering = false;
    }
  }
}
