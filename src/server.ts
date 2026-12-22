import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  checkLabel,
  checkPermissions,
  CLIENT_TTL_MS,
  credentialId,
  digestMatches,
  digestOf,
  MAX_PAIRED_CLIENTS,
  newCode,
  newCredential,
  normalizeCode,
  publicClient,
} from './clients.ts';
import { checkAnswers, checkDecision, isCommand, shown, type Engine } from './engine.ts';
import {
  PROTOCOL_VERSION,
  type AuthParams,
  type Command,
  type CommandResult,
  type ErrorCode,
  type Methods,
  type Request,
  type ServerFrame,
  type StreamItem,
} from './protocol.ts';
import type {
  AdapterCapabilities,
  AgentAdapter,
  AgentWorkspace,
  ClientPermission,
  EngineEvent,
  StoredPairedClient,
} from './types.ts';
import { VERSION } from './version.ts';

/**
 * A second listener, for devices paired by the owner. It listens on 127.0.0.1
 * only, on a port of its own: a tunnel or reverse proxy the person already runs
 * takes it to the network and protects the way (TLS); the relay never listens
 * elsewhere.
 */
export interface RemoteListenOptions {
  /** The only one in this version: loopback behind a proxy or tunnel. */
  transport: 'proxy';
  /** Port on 127.0.0.1; 0 (default) picks a free one. */
  port?: number;
  /**
   * Full origins (`https://host:port`) a browser page may connect from. By
   * default none: only clients that send no `Origin` (CLIs, native apps).
   */
  origins?: string[];
}

/** The limits of the remote listener; none is kept across a restart. */
export interface RemoteLimits {
  /** Wrong codes of a valid form an invite takes before it is blocked. */
  inviteFailures: number;
  /** Authentication attempts per minute from one address (behind a proxy, all share 127.0.0.1). */
  authPerAddress: number;
  /** Authentication attempts per minute on the whole listener. */
  authPerListener: number;
  /** Connections open that have not authenticated. */
  unauthenticatedSockets: number;
  /** Connections open on the listener. */
  remoteSockets: number;
  /** Connections open per device. */
  socketsPerClient: number;
  /** Largest frame before authenticating, in bytes, measured before it is parsed. */
  preAuthFrameBytes: number;
  /** Requests per minute per device, `command` included, after a burst of `requestBurst`. */
  requestsPerMinute: number;
  requestBurst: number;
  /** `subscribe`s per minute per device. */
  subscribesPerMinute: number;
  /** `attachment.add`s per minute per device. */
  attachmentsPerMinute: number;
  /** Commands of one device still running at once. */
  concurrentCommands: number;
}

const REMOTE_LIMITS: RemoteLimits = {
  inviteFailures: 5,
  authPerAddress: 10,
  authPerListener: 60,
  unauthenticatedSockets: 16,
  remoteSockets: 64,
  socketsPerClient: 4,
  preAuthFrameBytes: 4096,
  requestsPerMinute: 60,
  requestBurst: 20,
  subscribesPerMinute: 6,
  attachmentsPerMinute: 4,
  concurrentCommands: 8,
};

export interface ServerOptions {
  /** Secret every client of the local listener must present in its first request. */
  token: string;
  /** Port to listen on; 0 (default) picks a free one. */
  port?: number;
  /** Adapters a client may create agents with, by name. */
  adapters: Record<string, () => AgentAdapter>;
  /** Directory that relative `cwd`s of new agents are taken from. Default: the process cwd. */
  baseDir?: string;
  /** How long a connection may stay open without authenticating. Default 10 s. */
  authTimeoutMs?: number;
  /**
   * Bytes waiting to go out on a connection above which the pieces of text
   * (`deltas`) for it are dropped; events still go. Default 8 MiB.
   */
  deltaBufferLimit?: number;
  /**
   * Bytes waiting to go out above which the connection is closed with
   * `CLOSE_TOO_SLOW`; the client resumes from its cursor. Default 32 MiB.
   */
  bufferLimit?: number;
  /**
   * Largest frame a client may send, in bytes; a larger one closes the
   * connection (1009). Default: enough for the largest attachment the engine
   * takes, in base64, and never less than 16 MiB.
   */
  maxFrameBytes?: number;
  /** A second listener for paired devices. Absent (default): only the local one. */
  remote?: RemoteListenOptions;
  /** @internal The clock of credentials, invites and limits. */
  now?: () => number;
  /** @internal Where the pairing codes' randomness comes from. */
  random?: (size: number) => Buffer;
  /** @internal How long a device credential lasts. */
  clientTtlMs?: number;
  /** @internal How long a TCP connection may stay without upgrading to WebSocket. Default 10 s. */
  upgradeTimeoutMs?: number;
  /** @internal Other limits for the remote listener. */
  remoteLimits?: Partial<RemoteLimits>;
}

/** What a command needs on the remote listener; `owner`: only on the local one. */
export type Requirement = ClientPermission | 'owner';

/**
 * The permission each command needs from a paired device. One table for every
 * command of the protocol (the type makes a new one fail to compile until it
 * has its line); `message.send` is further narrowed by `remoteNarrowing`.
 * What runs a program on the machine, gives a secret or administers agents
 * stays with the owner.
 */
export const COMMAND_PERMISSIONS: { readonly [K in Command['type']]: Requirement } = {
  'message.send': 'send',
  'attachment.add': 'send',
  'attachment.read': 'read',
  'message.edit': 'owner',
  'message.cancel': 'owner',
  'message.move': 'owner',
  'message.hold': 'owner',
  'message.release': 'owner',
  'request.resolve': 'respond',
  'request.answer': 'respond',
  'request.secret': 'owner',
  'turn.interrupt': 'owner',
  'background.stop': 'owner',
  'task.start': 'owner',
  'task.cancel': 'owner',
  'agent.resume': 'owner',
  'agent.add': 'owner',
  'agent.remove': 'owner',
  'agent.setPeers': 'owner',
  'agent.update': 'owner',
  'agent.restore': 'owner',
  'agent.fork': 'owner',
  'session.reset': 'owner',
  'session.switch': 'owner',
  'session.forget': 'owner',
  'session.rename': 'owner',
  'models.refresh': 'owner',
  // A schedule sends messages later, with no one there: as administration, the owner's.
  'schedule.add': 'owner',
  'schedule.update': 'owner',
  'schedule.remove': 'owner',
  'schedule.run': 'owner',
  // Each reaches past one message: another agent's pending context (what its next prompt carries, a
  // scheduled turn's included), or turns cut short (a task the owner started among them).
  'turn.continue': 'owner',
  'context.send': 'owner',
  'context.clear': 'owner',
  // They make folders, and run Git and a project's setup command on this machine.
  'project.add': 'owner',
  'project.update': 'owner',
  'project.remove': 'owner',
  'agent.moveWorkspace': 'owner',
  'worktree.create': 'owner',
  'worktree.remove': 'owner',
  'checkpoint.restore': 'owner',
  'checkpoint.recover': 'owner',
  // What a turn changed, as the events already tell of it: a read.
  'checkpoint.diff': 'read',
};

/** The same for the methods; `none`: before authenticating. `command` also needs its command's. */
export const METHOD_PERMISSIONS: { readonly [K in keyof Methods]: Requirement | 'none' } = {
  auth: 'none',
  subscribe: 'read',
  command: 'read',
  'client.invite': 'owner',
  'client.inviteCancel': 'owner',
  'client.list': 'owner',
  'client.revoke': 'owner',
  'client.setPermissions': 'owner',
};

/** Bytes of what `data`, base64, decodes to; undefined if it is not base64. */
function base64Size(data: string): number | undefined {
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return undefined;
  return (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
}

/** Close code of a connection that fell too far behind on what it was sent. */
const CLOSE_TOO_SLOW = 4413;
/** Close code of a connection whose authentication failed or no longer holds. */
const CLOSE_UNAUTHORIZED = 4401;
/** Close code of a connection that made too many attempts. */
const CLOSE_RATE_LIMITED = 4429;

/** How long a pairing code lasts. */
const INVITE_TTL_MS = 5 * 60_000;
/** Longest a `setTimeout` waits; a later expiry is checked again when it fires. */
const LONGEST_TIMER = 2 ** 31 - 1;
/** Addresses whose authentication attempts are counted at once. */
const TRACKED_ADDRESSES = 1024;

export interface EngineServer {
  readonly port: number;
  /** Port of the remote listener, when there is one. */
  readonly remotePort?: number;
  /** Closes both listeners and every connection; the same promise on every call. */
  close(): Promise<void>;
}

/**
 * Most characters of the text of a refusal. What the engine says may repeat
 * what a client sent; a refusal also stays in the memory of commands.
 */
const REFUSAL_LENGTH = 1000;

class Refusal extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode, message: string) {
    super(message.length > REFUSAL_LENGTH ? `${message.slice(0, REFUSAL_LENGTH)}…` : message);
    this.code = code;
  }
}

type Outcome = { result: CommandResult } | { error: Refusal };

/** A command run, by its key: what it gave, and on the remote listener what it was. */
interface Remembered {
  /** Absent for a read of a device: only its id and what it was are kept. */
  outcome?: Outcome | Promise<Outcome>;
  /** SHA-256 of the command, for a key of a paired device: the same id with another command is refused. */
  fingerprint?: string;
}

/** Outcomes of the owner's commands already run, so that a repeated id does not run again. */
const REMEMBERED_COMMANDS = 2000;
/** The same, for each paired device. */
const REMEMBERED_PER_DEVICE = 200;
/** Longest `commandId`: a UUID (what the staticCore sends) has 36. */
const COMMAND_ID_LENGTH = 128;

/** JSON with the keys of every object in order: the same command written in another order is the same. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => (item === undefined ? 'null' : canonical(item))).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const entries = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** Whether every number in a value, at any depth, is finite. */
function finite(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'object' && value !== null) return Object.values(value).every(finite);
  return true;
}

/** Counts per key in windows of a minute; a bounded number of keys, refusing when full. */
class Windows {
  private readonly counts = new Map<string, { start: number; count: number }>();
  private readonly limit: number;
  private readonly now: () => number;
  private readonly keys: number;
  constructor(limit: number, now: () => number, keys = TRACKED_ADDRESSES) {
    this.limit = limit;
    this.now = now;
    this.keys = keys;
  }

  /** Counts one; false when the key is over its limit (or there is no room to count it). */
  take(key: string): boolean {
    const now = this.now();
    let entry = this.counts.get(key);
    if (!entry || now - entry.start >= 60_000) {
      if (!entry && this.counts.size >= this.keys) {
        for (const [known, counted] of this.counts) if (now - counted.start >= 60_000) this.counts.delete(known);
        if (this.counts.size >= this.keys) return false;
      }
      entry = { start: now, count: 0 };
      this.counts.set(key, entry);
    }
    if (entry.count >= this.limit) return false;
    entry.count++;
    return true;
  }

  forget(key: string): void {
    this.counts.delete(key);
  }
}

/** The pending pairing invite. The code itself is not kept: only its HMAC under a key of this process. */
interface Invite {
  mac: Buffer;
  expiresAt: number;
  permissions: ClientPermission[];
  label?: string;
  failures: number;
}

/** One connection, on either listener. */
interface Connection {
  socket: WebSocket;
  remote: boolean;
  /** The peer as the socket sees it; behind a proxy, the proxy. */
  address: string;
  authed: boolean;
  /** On the remote listener, once authenticated: the device and its record as it was then. */
  clientId?: string;
  record?: StoredPairedClient;
  /** Closed by the server: nothing more goes out. */
  cut: boolean;
  /** Ends its subscription, if any. */
  stopStreams: () => void;
  authTimer?: NodeJS.Timeout;
}

function checkRemote(remote: RemoteListenOptions): Required<RemoteListenOptions> {
  if (remote.transport !== 'proxy') {
    throw new Error('remote.transport must be "proxy": the remote listener stays on 127.0.0.1, behind a tunnel or proxy that does TLS');
  }
  const port = remote.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('remote.port must be a port number');
  const origins = remote.origins ?? [];
  if (!Array.isArray(origins)) throw new Error('remote.origins must be a list of origins');
  for (const origin of origins) {
    let parsed: URL | undefined;
    try {
      parsed = new URL(origin);
    } catch {}
    if (typeof origin !== 'string' || origin === 'null' || origin.includes('*') || parsed?.origin !== origin) {
      throw new Error(`remote.origins takes full origins such as "https://host:8443", not ${JSON.stringify(origin)}`);
    }
  }
  return { transport: 'proxy', port, origins: [...origins] };
}

/**
 * Exposes an engine over WebSocket: clients subscribe to its events and send
 * commands. Every client sees the same events. The local listener (127.0.0.1)
 * takes the owner's token; with `remote`, a second one (also 127.0.0.1, for a
 * tunnel or proxy) takes the devices the owner paired, with their permissions.
 */
export async function startServer(engine: Engine, options: ServerOptions): Promise<EngineServer> {
  const remoteOptions = options.remote ? checkRemote(options.remote) : undefined;
  const limits: RemoteLimits = { ...REMOTE_LIMITS, ...options.remoteLimits };
  const now = options.now ?? Date.now;
  const clientTtl = options.clientTtlMs ?? CLIENT_TTL_MS;
  const expected = Buffer.from(options.token);
  /** The owner's memory of commands, shared by the connections of the local listener. */
  const outcomes = new Map<string, Remembered>();
  /** Each device's, by its id; across its reconnections. */
  const deviceOutcomes = new Map<string, Map<string, Remembered>>();
  const connections = new Set<Connection>();
  // A factory that throws (its CLI is not installed, say) only keeps its adapter
  // out of the list: `agent.add` with it fails as it always did.
  const capabilities = Object.fromEntries(
    Object.entries(options.adapters).flatMap(([name, make]): Array<[string, AdapterCapabilities]> => {
      try {
        return [[name, { ...make().capabilities }]];
      } catch {
        return [];
      }
    }),
  );
  const welcome: Methods['auth']['result'] = {
    ok: true,
    protocol: PROTOCOL_VERSION,
    version: VERSION,
    adapters: capabilities,
    secretRequests: engine.secretRequests,
  };

  /** A field a client must give as a non-empty string. */
  const text = (value: unknown, field: string): string => {
    if (typeof value !== 'string' || !value) throw new Refusal('bad_request', `${field} must be a non-empty string`);
    return value;
  };

  /** A command with no field but these. */
  const only = (command: object, fields: string[]): void => {
    const extra = Object.keys(command).find((key) => !fields.includes(key));
    if (extra !== undefined) throw new Refusal('bad_request', `unknown field ${shown(extra)}`);
  };

  /** A registered place as a client gives it: its form only (the engine checks the rest). */
  const checkWorkspace = (value: unknown, field: string): AgentWorkspace => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Refusal('bad_request', `${field} must be { projectId, worktreeId? } or { cwd }`);
    }
    only(value, ['projectId', 'worktreeId']);
    const { projectId, worktreeId } = value as { projectId?: unknown; worktreeId?: unknown };
    return {
      projectId: text(projectId, `${field}.projectId`),
      ...(worktreeId !== undefined ? { worktreeId: text(worktreeId, `${field}.worktreeId`) } : {}),
    };
  };

  /** A setup command as a client gives it: its form only. */
  const checkSetupShape = (value: unknown): void => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Refusal('bad_request', 'setup must be { command, args? }');
    only(value, ['command', 'args']);
    const { command, args } = value as { command?: unknown; args?: unknown };
    text(command, 'setup.command');
    if (args !== undefined && (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string'))) {
      throw new Refusal('bad_request', 'setup.args must be a list of strings');
    }
  };

  /** An optional kind of adapter a client names. */
  const kindOf = (value: unknown): string | undefined => (value === undefined ? undefined : text(value, 'adapter'));

  const requestIdOf = (value: unknown): number => {
    if (!Number.isSafeInteger(value)) throw new Refusal('bad_request', 'requestId must be a whole number');
    return value as number;
  };
  const decisionOf = (value: unknown) => {
    try {
      return checkDecision(value);
    } catch (error) {
      throw new Refusal('bad_request', error instanceof Error ? error.message : String(error));
    }
  };
  /** `null` (or absent) is no answer; anything else must be answers. */
  const answersOf = (value: unknown) => {
    if (value === null || value === undefined) return undefined;
    try {
      return checkAnswers(value);
    } catch (error) {
      throw new Refusal('bad_request', error instanceof Error ? error.message : String(error));
    }
  };

  const notQueued = (id: number) =>
    new Refusal('already_settled', `message ${shown(id)} is not queued: it started, ended, or is going into a running turn`);

  const run = (command: Command): CommandResult | Promise<CommandResult> => {
    switch (command.type) {
      case 'message.send': {
        const { to, text: body, kind, mode, attachments, outputSchema, origin } = command;
        // Every field of its type before the engine classifies the text or stores anything.
        text(to, 'to');
        if (typeof body !== 'string') throw new Refusal('bad_request', 'text must be a string');
        // `kind` and `mode` the engine checks first, before anything else (refused as `rejected`, as always).
        if (attachments !== undefined && (!Array.isArray(attachments) || !attachments.every((id) => typeof id === 'string'))) {
          throw new Refusal('bad_request', 'attachments must be a list of ids');
        }
        if (outputSchema !== undefined && (typeof outputSchema !== 'object' || outputSchema === null || Array.isArray(outputSchema))) {
          throw new Refusal('bad_request', 'outputSchema must be a JSON Schema object');
        }
        return engine
          // Absent fields take their defaults in the engine; null is refused there.
          .dispatch(to, body, {
            kind,
            mode,
            ...(attachments !== undefined ? { attachments } : {}),
            ...(outputSchema !== undefined ? { outputSchema } : {}),
            ...(origin !== undefined ? { origin: text(origin, 'origin') } : {}),
          })
          .then(({ message, delivery }) => ({ type: command.type, messageId: message.id, delivery }));
      }
      case 'attachment.add': {
        // Their length first, before anything else reads them.
        if (typeof command.name !== 'string' || command.name.length > 255) {
          throw new Refusal('bad_request', 'name must be a string of at most 255 characters');
        }
        if (typeof command.mimeType !== 'string' || command.mimeType.length > 127) {
          throw new Refusal('bad_request', 'mimeType must be a string of at most 127 characters');
        }
        if (typeof command.data !== 'string') throw new Refusal('bad_request', 'data must be the content in base64');
        // Measured before it is decoded, against the limit of the type it says it is: nothing larger than
        // the engine takes is ever allocated.
        const size = base64Size(command.data);
        if (size === undefined) throw new Refusal('bad_request', 'data must be the content in base64');
        const limit = engine.attachmentLimitFor(command.mimeType);
        if (size > limit) {
          throw new Refusal('rejected', `an attachment of type ${shown(command.mimeType)} may have at most ${limit} bytes; this one has ${size}`);
        }
        const attachment = engine.addAttachment({
          name: command.name,
          mimeType: command.mimeType,
          data: new Uint8Array(Buffer.from(command.data, 'base64')),
        });
        return { type: command.type, attachment };
      }
      case 'attachment.read': {
        const { attachment, data } = engine.readAttachment(text(command.id, 'id'));
        return { type: command.type, attachment, data: Buffer.from(data).toString('base64') };
      }
      case 'message.edit':
        if (!engine.editMessage(command.messageId, command.text)) throw notQueued(command.messageId);
        return { type: command.type };
      case 'message.cancel':
        if (!engine.cancelMessage(command.messageId)) throw notQueued(command.messageId);
        return { type: command.type };
      case 'message.move':
        if (!engine.moveMessage(command.messageId, command.before ?? null)) throw notQueued(command.messageId);
        return { type: command.type };
      case 'message.hold':
        if (!engine.holdMessage(command.messageId)) throw notQueued(command.messageId);
        return { type: command.type };
      case 'message.release':
        if (!engine.releaseMessage(command.messageId)) throw notQueued(command.messageId);
        return { type: command.type };
      case 'agent.resume':
        if (!engine.resume(command.name)) throw new Refusal('rejected', `unknown agent ${shown(command.name)}`);
        return { type: command.type };
      case 'request.resolve':
        if (!engine.resolveApproval(requestIdOf(command.requestId), decisionOf(command.decision))) {
          throw new Refusal('already_settled', `request ${shown(command.requestId)} was already answered or has expired`);
        }
        return { type: command.type };
      case 'request.answer':
        if (!engine.answerQuestion(requestIdOf(command.requestId), answersOf(command.answers))) {
          throw new Refusal('already_settled', `request ${shown(command.requestId)} was already answered or has expired`);
        }
        return { type: command.type };
      case 'request.secret': {
        // The value goes to the engine and nowhere else: not into a message, an error or the remembered outcome.
        if (typeof command.value !== 'string' || !command.value) throw new Refusal('bad_request', 'value must be a non-empty string');
        if (!engine.provideSecret(requestIdOf(command.requestId), command.value)) {
          throw new Refusal('already_settled', `request ${command.requestId} was already answered or has expired`);
        }
        return { type: command.type };
      }
      case 'turn.interrupt':
        return {
          type: command.type,
          interrupted: engine.interrupt(command.agent, { hold: command.hold === true, tasks: command.tasks === true }),
        };
      case 'background.stop': {
        if (typeof command.agent !== 'string' || typeof command.id !== 'string') throw new Refusal('bad_request', 'agent and id must be strings');
        const { agent, type } = command;
        return engine.stopBackground(agent, command.id).then((taken) => {
          if (!taken) throw new Refusal('already_settled', `${shown(agent)} has no such work in the background to stop`);
          return { type };
        });
      }
      case 'task.start': {
        if ('attachments' in command) throw new Refusal('bad_request', 'a task carries no attachments');
        const task = engine.delegate(
          text(command.to, 'to'),
          text(command.text, 'text'),
          {
            ...(command.outputSchema !== undefined ? { outputSchema: command.outputSchema } : {}),
            ...(command.from !== undefined ? { from: text(command.from, 'from') } : {}),
            ...(command.origin !== undefined ? { origin: text(command.origin, 'origin') } : {}),
          },
        );
        return { type: command.type, taskId: task.id, messageId: task.messageId };
      }
      case 'task.cancel':
        if (typeof command.taskId !== 'number') throw new Refusal('bad_request', 'taskId must be a number');
        return engine.cancelTask(command.taskId).then((task) => ({ type: command.type, task }));
      case 'agent.add': {
        if (typeof command.agent !== 'object' || command.agent === null) throw new Refusal('bad_request', 'agent.add needs an agent');
        const { adapter, cwd, workspace, ...spec } = command.agent;
        const make = Object.hasOwn(options.adapters, adapter) ? options.adapters[adapter] : undefined;
        if (!make) throw new Refusal('rejected', `unknown adapter ${shown(adapter)}`);
        if (cwd !== undefined) text(cwd, 'agent.cwd');
        if (workspace !== undefined) checkWorkspace(workspace, 'agent.workspace');
        // The base directory is the default of an agent of a folder of its own only: one of a registered place
        // (given, or the one the engine knows it by) works in that place's folder.
        const placed = workspace !== undefined || (cwd === undefined && engine.agentRecord(spec.name)?.workspace !== undefined);
        engine.addAgent({
          ...spec,
          adapter: make(),
          ...(workspace !== undefined ? { workspace } : {}),
          ...(cwd !== undefined ? { cwd: resolve(options.baseDir ?? '.', cwd) } : placed ? {} : { cwd: resolve(options.baseDir ?? '.') }),
        });
        return { type: command.type };
      }
      case 'project.add': {
        only(command, ['type', 'root', 'title', 'setup']);
        const root = resolve(options.baseDir ?? '.', text(command.root, 'root'));
        if (command.title !== undefined) text(command.title, 'title');
        if (command.setup !== undefined) checkSetupShape(command.setup);
        const project = engine.addProject({
          root,
          ...(command.title !== undefined ? { title: command.title } : {}),
          ...(command.setup !== undefined ? { setup: command.setup } : {}),
        });
        return { type: command.type, project };
      }
      case 'project.update': {
        only(command, ['type', 'id', 'title', 'setup']);
        const id = text(command.id, 'id');
        if (command.title !== undefined) text(command.title, 'title');
        if (command.setup !== undefined && command.setup !== null) checkSetupShape(command.setup);
        const project = engine.updateProject(id, {
          ...(command.title !== undefined ? { title: command.title } : {}),
          ...(command.setup !== undefined ? { setup: command.setup } : {}),
        });
        return { type: command.type, project };
      }
      case 'project.remove':
        only(command, ['type', 'id']);
        return { type: command.type, project: engine.removeProject(text(command.id, 'id')) };
      case 'agent.moveWorkspace': {
        only(command, ['type', 'name', 'expected', 'target']);
        const name = text(command.name, 'name');
        const place = (value: unknown, field: string): AgentWorkspace | { cwd: string } => {
          if (typeof value === 'object' && value !== null && 'cwd' in value) {
            only(value, ['cwd']);
            return { cwd: resolve(options.baseDir ?? '.', text((value as { cwd: unknown }).cwd, `${field}.cwd`)) };
          }
          return checkWorkspace(value, field);
        };
        const expected = place(command.expected, 'expected');
        const target = place(command.target, 'target');
        return engine.moveAgentWorkspace(name, expected, target).then((agent) => ({ type: command.type, agent }));
      }
      case 'worktree.create': {
        only(command, ['type', 'id', 'projectId', 'baseRef', 'branch', 'runSetup']);
        const id = text(command.id, 'id');
        const projectId = text(command.projectId, 'projectId');
        if (command.baseRef !== undefined) text(command.baseRef, 'baseRef');
        if (command.branch !== undefined) text(command.branch, 'branch');
        if (command.runSetup !== undefined && typeof command.runSetup !== 'boolean') throw new Refusal('bad_request', 'runSetup must be true or false');
        return engine
          .createWorktree({
            id,
            projectId,
            ...(command.baseRef !== undefined ? { baseRef: command.baseRef } : {}),
            ...(command.branch !== undefined ? { branch: command.branch } : {}),
            ...(command.runSetup !== undefined ? { runSetup: command.runSetup } : {}),
          })
          .then((worktree) => ({ type: command.type, worktree }));
      }
      case 'worktree.remove':
        only(command, ['type', 'id']);
        return engine.removeWorktree(text(command.id, 'id')).then((worktree) => ({ type: command.type, worktree }));
      case 'checkpoint.diff':
        only(command, ['type', 'turnId']);
        if (!Number.isInteger(command.turnId)) throw new Refusal('bad_request', 'turnId must be the id of a turn');
        return engine.diffCheckpoint(command.turnId).then((diff) => ({ type: command.type, diff }));
      case 'checkpoint.restore': {
        only(command, ['type', 'turnId', 'point', 'id', 'expectedRestoreId']);
        if (!Number.isInteger(command.turnId)) throw new Refusal('bad_request', 'turnId must be the id of a turn');
        if (command.point !== 'before' && command.point !== 'after') throw new Refusal('bad_request', 'point must be "before" or "after"');
        const id = text(command.id, 'id');
        // Required, null included: it is what makes a request made before another restore fail.
        if (!('expectedRestoreId' in command) || (command.expectedRestoreId !== null && typeof command.expectedRestoreId !== 'string')) {
          throw new Refusal('bad_request', 'expectedRestoreId must be the id of the last restore seen on the worktree, or null');
        }
        return engine
          .restoreCheckpoint({ turnId: command.turnId, point: command.point, id, expectedRestoreId: command.expectedRestoreId })
          .then((worktree) => ({ type: command.type, worktree }));
      }
      case 'checkpoint.recover': {
        only(command, ['type', 'worktreeId', 'restoreId', 'action']);
        const worktreeId = text(command.worktreeId, 'worktreeId');
        const restoreId = text(command.restoreId, 'restoreId');
        if (command.action !== 'restoreBackup' && command.action !== 'acceptCurrent') {
          throw new Refusal('bad_request', 'action must be "restoreBackup" or "acceptCurrent"');
        }
        return engine.recoverCheckpointRestore({ worktreeId, restoreId, action: command.action }).then((worktree) => ({ type: command.type, worktree }));
      }
      case 'agent.remove':
        if (!engine.removeAgent(command.name)) throw new Refusal('rejected', `unknown agent ${shown(command.name)}`);
        return { type: command.type };
      case 'agent.setPeers':
        if (!engine.setPeers(command.name, command.peers ?? undefined)) {
          throw new Refusal('rejected', `unknown agent ${shown(command.name)}`);
        }
        return { type: command.type };
      case 'agent.update': {
        const { name, type, adapter, ...changes } = command;
        let made: AgentAdapter | undefined;
        if (adapter !== undefined) {
          const kind = text(adapter, 'adapter');
          const make = Object.hasOwn(options.adapters, kind) ? options.adapters[kind] : undefined;
          if (!make) throw new Refusal('rejected', `unknown adapter ${shown(kind)}`);
          made = make();
        }
        if (!engine.updateAgent(name, { ...changes, ...(made ? { adapter: made } : {}) })) {
          throw new Refusal('rejected', `${shown(name)} is unknown, or in the middle of a turn (its adapter changes only between turns)`);
        }
        // Kept for the end of the turn it is running, not in effect yet.
        return engine.agentRecord(name)?.pendingUpdate !== undefined ? { type, deferred: true } : { type };
      }
      case 'session.reset':
        if (!engine.resetSession(command.agent)) {
          throw new Refusal('rejected', `${shown(command.agent)} is unknown or in the middle of a turn`);
        }
        return { type: command.type };
      case 'session.switch':
        engine.switchSession(text(command.agent, 'agent'), text(command.sessionId, 'sessionId'));
        return { type: command.type };
      case 'session.forget':
        engine.forgetSession(text(command.agent, 'agent'), text(command.sessionId, 'sessionId'), kindOf(command.adapter));
        return { type: command.type };
      case 'session.rename':
        engine.renameSession(
          text(command.agent, 'agent'),
          text(command.sessionId, 'sessionId'),
          text(command.title, 'title'),
          kindOf(command.adapter),
        );
        return { type: command.type };
      case 'models.refresh': {
        const name = text(command.adapter, 'adapter');
        const make = Object.hasOwn(options.adapters, name) ? options.adapters[name] : undefined;
        if (!make) throw new Refusal('rejected', `unknown adapter "${name}"`);
        return engine.refreshModels(make()).then((models) => ({ type: command.type, models }));
      }
      case 'context.send': {
        only(command, ['type', 'from', 'to']);
        engine.sendContext(text(command.from, 'from'), text(command.to, 'to'));
        return { type: command.type };
      }
      case 'context.clear':
        only(command, ['type', 'agent']);
        engine.clearContext(text(command.agent, 'agent'));
        return { type: command.type };
      case 'agent.restore': {
        const name = text(command.name, 'name');
        const known = engine.agentRecord(name);
        if (!known) throw new Refusal('rejected', `unknown agent ${shown(name)}`);
        const make = Object.hasOwn(options.adapters, known.adapter) ? options.adapters[known.adapter] : undefined;
        if (!make) throw new Refusal('rejected', `${name} ran on the adapter "${known.adapter}", which this server does not have`);
        engine.restoreAgent(name, make());
        return { type: command.type };
      }
      case 'agent.fork': {
        const from = text(command.from, 'from');
        if (typeof command.agent !== 'object' || command.agent === null) {
          throw new Refusal('bad_request', 'agent.fork needs an agent with at least a name');
        }
        const { adapter, cwd, workspace, ...spec } = command.agent;
        if (workspace !== undefined) checkWorkspace(workspace, 'agent.workspace');
        // Without one, the origin's adapter: what it knows of the conversation (Codex's token totals) carries over.
        const make =
          adapter === undefined ? undefined : Object.hasOwn(options.adapters, adapter) ? options.adapters[adapter] : undefined;
        if (adapter !== undefined && !make) throw new Refusal('rejected', `unknown adapter ${shown(adapter)}`);
        engine.forkAgent(from, {
          ...spec,
          name: text(spec.name, 'agent.name'),
          ...(make ? { adapter: make() } : {}),
          ...(cwd !== undefined ? { cwd: resolve(options.baseDir ?? '.', text(cwd, 'agent.cwd')) } : {}),
          ...(workspace !== undefined ? { workspace } : {}),
        });
        return { type: command.type };
      }
      case 'turn.continue': {
        const agent = command.agent === undefined ? undefined : text(command.agent, 'agent');
        return { type: command.type, messageIds: engine.continueInterrupted(agent).map((message) => message.id) };
      }
      case 'schedule.add': {
        const { agent, text: body, when, fresh, enabled } = command;
        return { type: command.type, schedule: engine.addSchedule({ agent, text: body, when, fresh, enabled }) };
      }
      case 'schedule.update': {
        const { scheduleId, text: body, when, fresh, enabled } = command;
        if (typeof scheduleId !== 'number') throw new Refusal('bad_request', 'scheduleId must be a number');
        return { type: command.type, schedule: engine.updateSchedule(scheduleId, { text: body, when, fresh, enabled }) };
      }
      case 'schedule.remove':
        if (typeof command.scheduleId !== 'number') throw new Refusal('bad_request', 'scheduleId must be a number');
        return { type: command.type, schedule: engine.removeSchedule(command.scheduleId) };
      case 'schedule.run':
        if (typeof command.scheduleId !== 'number') throw new Refusal('bad_request', 'scheduleId must be a number');
        return { type: command.type, schedule: engine.runSchedule(command.scheduleId) };
      default:
        throw new Refusal('bad_request', `unknown command ${shown((command as { type?: unknown }).type)}`);
    }
  };


  // What the engine refuses comes as a plain error with the reason.
  const refusalOf = (error: unknown) =>
    error instanceof Refusal ? error : new Refusal('rejected', error instanceof Error ? error.message : String(error));
  const unwrap = (outcome: Outcome | Promise<Outcome>): CommandResult | Promise<CommandResult> => {
    if (outcome instanceof Promise) return outcome.then((settled) => unwrap(settled));
    if ('error' in outcome) throw outcome.error;
    return outcome.result;
  };

  /** Over its limit, a memory forgets its oldest finished command; one still running is never forgotten. */
  const forgetOldest = (memory: Map<string, Remembered>, limit: number) => {
    if (memory.size <= limit) return;
    for (const [key, known] of memory) {
      if (known.outcome instanceof Promise) continue;
      memory.delete(key);
      return;
    }
  };

  /**
   * What a key already gave in a memory, if anything: undefined when it is new,
   * or a device's read (which runs again). With a `fingerprint` (a device's),
   * the same key with another command is refused.
   */
  const recall = (
    memory: Map<string, Remembered>,
    key: string,
    fingerprint?: string,
  ): CommandResult | Promise<CommandResult> | undefined => {
    const known = memory.get(key);
    if (!known) return undefined;
    if (known.fingerprint !== fingerprint) throw new Refusal('bad_request', 'this commandId was already used for another command');
    return known.outcome === undefined ? undefined : unwrap(known.outcome);
  };

  /**
   * Runs a command once per key of a memory; one that settles later
   * (`message.send`, `task.cancel`) is remembered as it runs. With a
   * `fingerprint` (a device's), the same key with another command is refused.
   */
  const runOnce = (
    memory: Map<string, Remembered>,
    limit: number,
    key: string,
    command: Command,
    fingerprint?: string,
  ): CommandResult | Promise<CommandResult> => {
    const read = () => {
      try {
        const result = run(command);
        return result instanceof Promise ? result.catch((error: unknown) => Promise.reject(refusalOf(error))) : result;
      } catch (error) {
        throw refusalOf(error);
      }
    };
    // A read changes nothing, and its outcome holds the whole content: not kept. The owner's runs
    // before anything is recalled, as it always did. The diff of a turn is a read too.
    const reading = command.type === 'attachment.read' || command.type === 'checkpoint.diff';
    if (reading && fingerprint === undefined) return read();
    const known = recall(memory, key, fingerprint);
    if (known !== undefined) return known;
    if (reading) {
      // A device's read still takes its id (what it was, not what it gave): it cannot name another command later.
      if (!memory.has(key)) {
        memory.set(key, { fingerprint });
        forgetOldest(memory, limit);
      }
      return read();
    }
    const entry: Remembered = { outcome: { error: new Refusal('rejected', 'not run') }, fingerprint };
    try {
      const result = run(command);
      entry.outcome =
        result instanceof Promise
          ? result
              .then(
                (settled): Outcome => ({ result: settled }),
                (error: unknown): Outcome => ({ error: refusalOf(error) }),
              )
              .then((settled) => {
                // Same place in the order; from now on it may be forgotten like any other.
                if (memory.get(key) === entry) entry.outcome = settled;
                return settled;
              })
          : { result };
    } catch (error) {
      entry.outcome = { error: refusalOf(error) };
    }
    memory.set(key, entry);
    forgetOldest(memory, limit);
    return unwrap(entry.outcome!);
  };

  /** A device's memory of commands: its own, so that no one else's fills it or empties it. */
  const memoryOf = (id: string) => {
    let memory = deviceOutcomes.get(id);
    if (!memory) deviceOutcomes.set(id, (memory = new Map()));
    return memory;
  };

  // The pairing invite: its code is known only as an HMAC under a key that dies with the process.
  const inviteKey = randomBytes(32);
  const macOf = (code: string) => createHmac('sha256', inviteKey).update(code).digest();
  let invite: Invite | undefined;
  const authByAddress = new Windows(limits.authPerAddress, now);
  const authOnListener = new Windows(limits.authPerListener, now, 1);
  const subscribes = new Windows(limits.subscribesPerMinute, now, MAX_PAIRED_CLIENTS * 2);
  const attachmentsAdded = new Windows(limits.attachmentsPerMinute, now, MAX_PAIRED_CLIENTS * 2);
  /** Requests each device may still make: a bucket that fills at `requestsPerMinute`, up to the burst. */
  const buckets = new Map<string, { tokens: number; at: number }>();
  /** Commands of each device that have not settled. */
  const running = new Map<string, number>();
  let closed = false;
  let expiryTimer: NodeJS.Timeout | undefined;

  /** Whether a connection may still be sent to and heard: on the remote listener, its credential as it was admitted, unexpired. */
  const standing = (conn: Connection): boolean => {
    if (!conn.remote || !conn.authed) return true;
    const record = engine.pairedClientRecord(conn.clientId!);
    return record !== undefined && record === conn.record && record.expiresAt > now();
  };

  const cut = (conn: Connection, reason: string) => {
    if (conn.cut) return;
    conn.cut = true;
    conn.stopStreams();
    conn.socket.close(CLOSE_UNAUTHORIZED, reason);
  };

  /** What the server keeps of a device that is gone: its commands, buckets and counts. */
  const forgetClient = (id: string) => {
    deviceOutcomes.delete(id);
    buckets.delete(id);
    running.delete(id);
    subscribes.forget(id);
    attachmentsAdded.forget(id);
  };

  /** Closes the connections (of a device, or all) whose credential no longer holds. */
  const recheck = (id?: string) => {
    for (const conn of connections) {
      if (!conn.remote || !conn.authed || conn.cut || (id !== undefined && conn.clientId !== id)) continue;
      if (!standing(conn)) cut(conn, 'the credential is no longer valid');
    }
    if (id !== undefined && !engine.pairedClientRecord(id)) forgetClient(id);
  };

  /** One timer for the server: the next expiry among the open connections of devices. */
  const scheduleExpiry = () => {
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
    if (closed) return;
    let next = Number.POSITIVE_INFINITY;
    for (const conn of connections) {
      if (conn.remote && conn.authed && !conn.cut && conn.record) next = Math.min(next, conn.record.expiresAt);
    }
    if (next === Number.POSITIVE_INFINITY) return;
    expiryTimer = setTimeout(
      () => {
        expiryTimer = undefined;
        recheck();
        scheduleExpiry();
      },
      Math.min(Math.max(0, next - now()), LONGEST_TIMER),
    );
    expiryTimer.unref();
  };

  const takeRequest = (id: string): boolean => {
    const at = now();
    const bucket = buckets.get(id) ?? { tokens: limits.requestBurst, at };
    bucket.tokens = Math.min(limits.requestBurst, bucket.tokens + (Math.max(0, at - bucket.at) * limits.requestsPerMinute) / 60_000);
    bucket.at = at;
    buckets.set(id, bucket);
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  };

  const forbidden = (what: string) => new Refusal('forbidden', `${what} is not allowed for this device`);

  /** Refuses what a paired device may not do: by the tables, then what `message.send` and `request.answer` narrow. */
  const authorize = (conn: Connection, request: Request) => {
    const { permissions } = conn.record!;
    const allowed = (requirement: Requirement | 'none') =>
      requirement === 'none' || (requirement !== 'owner' && permissions.includes(requirement));
    const method = request.method;
    if (typeof method !== 'string' || !Object.hasOwn(METHOD_PERMISSIONS, method)) {
      throw new Refusal('bad_request', `unknown method ${shown(method)}`);
    }
    if (!allowed(METHOD_PERMISSIONS[method])) throw forbidden(method);
    if (request.method !== 'command') return;
    const command = request.params?.command as Partial<Command> | undefined;
    const type = command?.type;
    if (typeof type !== 'string' || !Object.hasOwn(COMMAND_PERMISSIONS, type)) {
      throw new Refusal('bad_request', `unknown command ${shown(type)}`);
    }
    if (!allowed(COMMAND_PERMISSIONS[type])) throw forbidden(type);
    if (command!.type === 'message.send') {
      // The engine's own test of a command of the agent: such a text runs in the CLI, not as a message.
      if (typeof command!.text === 'string' && isCommand(command!.text)) throw forbidden('a command of the agent');
      if (command!.mode === 'interrupt') throw forbidden('interrupting a turn');
    }
    if (command!.type === 'request.answer' && engine.pendingRequestKind(command!.requestId as number) === 'secret') {
      throw forbidden('answering a secret request');
    }
  };

  const denied = () => new Refusal('unauthorized', 'authentication failed');

  const admit = (conn: Connection, record: StoredPairedClient) => {
    conn.authed = true;
    conn.clientId = record.id;
    conn.record = record;
    clearTimeout(conn.authTimer);
    scheduleExpiry();
  };

  /** Spends the pending invite's code: one synchronous step from the check to the stored device. */
  const redeem = (conn: Connection, pairingCode: unknown, label: unknown): Methods['auth']['result'] => {
    let suggested: string | undefined;
    if (label !== undefined) {
      try {
        suggested = checkLabel(label);
      } catch (error) {
        throw new Refusal('bad_request', error instanceof Error ? error.message : String(error));
      }
    }
    const pending = invite;
    if (!pending) throw denied();
    if (now() >= pending.expiresAt) {
      invite = undefined;
      throw denied();
    }
    const code = normalizeCode(pairingCode);
    if (code === undefined) throw denied();
    if (!timingSafeEqual(macOf(code), pending.mac)) {
      pending.failures++;
      if (pending.failures >= limits.inviteFailures) invite = undefined;
      throw denied();
    }
    invite = undefined;
    const { id, token } = newCredential();
    const createdAt = now();
    const ownLabel = pending.label ?? suggested;
    let client;
    try {
      client = engine.addPairedClient({
        id,
        ...(ownLabel !== undefined ? { label: ownLabel } : {}),
        permissions: pending.permissions,
        createdAt,
        expiresAt: createdAt + clientTtl,
        tokenDigest: digestOf(token),
      });
    } catch {
      // Not stored (a failed write stops the engine, and the server with it): no credential leaves.
      throw denied();
    }
    admit(conn, engine.pairedClientRecord(id)!);
    return { ...welcome, client, issuedToken: token };
  };

  /** Stands in for a digest when the id is unknown, so that the work done does not tell which ids exist. */
  const NO_DIGEST = createHash('sha256').update('').digest('hex');

  const verify = (conn: Connection, token: unknown): Methods['auth']['result'] => {
    const id = credentialId(token);
    const record = id === undefined ? undefined : engine.pairedClientRecord(id);
    const matches = digestMatches(record?.tokenDigest ?? NO_DIGEST, typeof token === 'string' ? token : '');
    if (!record || !matches || record.expiresAt <= now()) throw denied();
    let open = 0;
    for (const other of connections) if (other.clientId === record.id && !other.cut) open++;
    if (open >= limits.socketsPerClient) throw new Refusal('rate_limited', 'too many connections for this device');
    admit(conn, record);
    return { ...welcome, client: publicClient(record) };
  };

  /** `auth` on the remote listener. Every way it fails says the same, but for the version and the rate. */
  const authenticate = (conn: Connection, params: unknown): Methods['auth']['result'] => {
    // Counted before anything of it is read.
    if (!authByAddress.take(conn.address) || !authOnListener.take('listener')) {
      throw new Refusal('rate_limited', 'too many authentication attempts: wait a minute');
    }
    const given = (typeof params === 'object' && params !== null ? params : {}) as Partial<AuthParams>;
    // Before a code is spent.
    if (given.protocol !== undefined && given.protocol !== PROTOCOL_VERSION) {
      throw new Refusal(
        'incompatible',
        `the client speaks protocol ${JSON.stringify(given.protocol)}; this server speaks ${PROTOCOL_VERSION}`,
      );
    }
    const hasToken = given.token !== undefined;
    const hasCode = given.pairingCode !== undefined;
    if (hasToken === hasCode) throw denied();
    return hasCode ? redeem(conn, given.pairingCode, given.label) : verify(conn, given.token);
  };

  /** The owner's methods, on the local listener only. */
  const ownerMethod = (request: Request): unknown => {
    const params = (typeof request.params === 'object' && request.params !== null ? request.params : {}) as Record<string, unknown>;
    const permissionsOf = (value: unknown) => {
      try {
        return checkPermissions(value);
      } catch (error) {
        throw new Refusal('bad_request', error instanceof Error ? error.message : String(error));
      }
    };
    switch (request.method) {
      case 'client.invite': {
        if (!remoteOptions) throw new Refusal('rejected', 'this server has no remote listener: start it with remote');
        // The default only for a field left out: null, like any other value, is checked.
        const permissions = permissionsOf(params.permissions === undefined ? ['read'] : params.permissions);
        let label: string | undefined;
        if (params.label !== undefined) {
          try {
            label = checkLabel(params.label);
          } catch (error) {
            throw new Refusal('bad_request', error instanceof Error ? error.message : String(error));
          }
        }
        const valid = engine.pairedClients().filter((client) => client.expiresAt > now()).length;
        if (valid >= MAX_PAIRED_CLIENTS) {
          throw new Refusal('rejected', `there are already ${MAX_PAIRED_CLIENTS} paired devices; revoke one first`);
        }
        const code = newCode(options.random);
        // Replaces the earlier one, whose code stops working now.
        invite = { mac: macOf(code), expiresAt: now() + INVITE_TTL_MS, permissions, ...(label !== undefined ? { label } : {}), failures: 0 };
        return { code, expiresAt: invite.expiresAt } satisfies Methods['client.invite']['result'];
      }
      case 'client.inviteCancel': {
        const cancelled = invite !== undefined;
        invite = undefined;
        return { cancelled } satisfies Methods['client.inviteCancel']['result'];
      }
      case 'client.list':
        return { clients: engine.pairedClients() } satisfies Methods['client.list']['result'];
      case 'client.revoke': {
        const id = text(params.clientId, 'clientId');
        const revoked = engine.revokePairedClient(id);
        // At once, not only when the engine's notice comes.
        recheck(id);
        return { revoked } satisfies Methods['client.revoke']['result'];
      }
      case 'client.setPermissions': {
        const id = text(params.clientId, 'clientId');
        const client = engine.setPairedClientPermissions(id, permissionsOf(params.permissions));
        if (!client) throw new Refusal('rejected', `unknown device ${shown(id)}`);
        recheck(id);
        return { client } satisfies Methods['client.setPermissions']['result'];
      }
      default:
        throw new Refusal('bad_request', `unknown method ${shown(request.method)}`);
    }
  };

  // A frame of `attachment.add` holds the content in base64 (4 bytes for every 3), and the rest of the command.
  const largestAttachment = Math.max(engine.attachmentLimits.maxImageBytes, engine.attachmentLimits.maxFileBytes);
  const maxPayload = options.maxFrameBytes ?? Math.max(16 * 1024 * 1024, Math.ceil(largestAttachment / 3) * 4 + 64 * 1024);

  const deltaBufferLimit = options.deltaBufferLimit ?? 8 * 1024 * 1024;
  const bufferLimit = options.bufferLimit ?? 32 * 1024 * 1024;

  const accept = (socket: WebSocket, req: IncomingMessage, remote: boolean) => {
    if (closed) {
      socket.terminate();
      return;
    }
    let unsubscribe: (() => void) | undefined;
    let unsubscribeDeltas: (() => void) | undefined;
    const stopStreams = () => {
      unsubscribe?.();
      unsubscribeDeltas?.();
      unsubscribe = unsubscribeDeltas = undefined;
    };
    const conn: Connection = {
      socket,
      remote,
      address: req.socket.remoteAddress ?? '',
      authed: false,
      cut: false,
      stopStreams,
    };
    connections.add(conn);
    /** Set once the connection is being closed for falling behind: nothing more goes out. */
    let dropped = false;
    /**
     * Bytes that may wait before the connection is closed. The frames of the
     * snapshot or catch-up a `subscribe` sends do not count: the limit applies
     * on top of them, until the connection drains below the limit once.
     * Otherwise a client that missed more than the limit could never catch up.
     * Only a connection within the limit earns that: see `subscribe`.
     */
    let allowance = bufferLimit;
    let catchingUp = false;
    /**
     * Every close the server starts goes through here: the connection is cut at
     * once, so that frames still in the receiver are not handled while it closes.
     */
    const shut = (code: number, reason: string) => {
      conn.cut = true;
      stopStreams();
      socket.close(code, reason);
    };
    const tooSlow = () => {
      dropped = true;
      shut(CLOSE_TOO_SLOW, 'too far behind: subscribe again from your cursor');
    };
    const send = (frame: ServerFrame) => {
      if (dropped || conn.cut || socket.readyState !== socket.OPEN) return;
      // A device revoked, changed or expired gets nothing more, a late answer included.
      if (!standing(conn)) return cut(conn, 'the credential is no longer valid');
      // Checked before sending, so that one large frame alone does not close the connection.
      const waiting = socket.bufferedAmount;
      if (waiting <= bufferLimit) allowance = bufferLimit;
      if (!catchingUp && waiting > allowance) return tooSlow();
      socket.send(JSON.stringify(frame));
    };
    const push = (item: StreamItem) => send({ stream: 'events', item });

    conn.authTimer = setTimeout(() => shut(CLOSE_UNAUTHORIZED, 'authentication timed out'), options.authTimeoutMs ?? 10_000);
    socket.on('close', () => {
      clearTimeout(conn.authTimer);
      stopStreams();
      connections.delete(conn);
    });
    // A frame past `maxPayload` (or a broken one) comes as an error and then the close (1009):
    // without a listener the error would take the whole server down.
    socket.on('error', () => {});

    const handle = (request: Request): unknown => {
      // Nothing is dispatched once the server (or the engine under it) is closing.
      if (closed) throw new Refusal('rejected', 'the server is closing');
      if (request.method === 'auth') {
        if (remote) {
          if (conn.authed) throw new Refusal('bad_request', 'already authenticated');
          return authenticate(conn, request.params);
        }
        const given = Buffer.from(String((request.params as { token?: unknown } | undefined)?.token ?? ''));
        if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
          throw new Refusal('unauthorized', 'wrong token');
        }
        const spoken = request.params?.protocol;
        if (spoken !== undefined && spoken !== PROTOCOL_VERSION) {
          throw new Refusal(
            'incompatible',
            `the client speaks protocol ${JSON.stringify(spoken)}; this server speaks ${PROTOCOL_VERSION}`,
          );
        }
        conn.authed = true;
        clearTimeout(conn.authTimer);
        return welcome;
      }
      if (!conn.authed) throw new Refusal('unauthorized', 'the first request must be auth');
      if (remote) {
        if (!standing(conn)) {
          cut(conn, 'the credential is no longer valid');
          return undefined;
        }
        if (!takeRequest(conn.clientId!)) throw new Refusal('rate_limited', 'too many requests: slow down');
        authorize(conn, request);
      } else if (typeof request.method === 'string' && request.method.startsWith('client.')) {
        try {
          return ownerMethod(request);
        } catch (error) {
          throw refusalOf(error);
        }
      }

      if (request.method === 'subscribe') {
        if (remote && !subscribes.take(conn.clientId!)) throw new Refusal('rate_limited', 'too many subscriptions: wait a minute');
        stopStreams();
        // What still waits from before (an earlier catch-up included) counts as
        // anything else: a client over the limit cannot earn a new exception.
        const before = socket.bufferedAmount;
        if (before > bufferLimit) {
          tooSlow();
          return undefined;
        }
        // Listen first, then read what is stored: nothing can fall in between.
        // Whatever the live stream repeats is dropped by its sequence number.
        let sent = Number.POSITIVE_INFINITY;
        const early: EngineEvent[] = [];
        unsubscribe = engine.on((event) => {
          if (sent === Number.POSITIVE_INFINITY) early.push(event);
          else if (event.seq > sent) push({ kind: 'event', event });
        });
        const after = request.params?.afterSequence;
        const missed = typeof after === 'number' ? engine.eventsAfter(after) : undefined;
        let mode: 'snapshot' | 'events';
        let seq: number;
        catchingUp = true;
        try {
          if (missed) {
            mode = 'events';
            seq = missed.at(-1)?.seq ?? (after as number);
            // The answer goes first, so that the client knows what the frames after it are.
            send({ id: request.id, result: { mode, seq } });
            for (const event of missed) push({ kind: 'event', event });
          } else {
            const snapshot = engine.snapshot();
            mode = 'snapshot';
            seq = snapshot.seq;
            send({ id: request.id, result: { mode, seq } });
            push({ kind: 'snapshot', snapshot });
          }
          sent = seq;
          for (const event of early) if (event.seq > sent) push({ kind: 'event', event });
        } finally {
          catchingUp = false;
        }
        allowance = bufferLimit + Math.max(0, socket.bufferedAmount - before);
        if (request.params?.deltas === true) {
          unsubscribeDeltas = engine.onDelta((delta) => {
            // Pieces are a nicety: a connection that is behind skips them and gets the items.
            if (socket.bufferedAmount <= deltaBufferLimit) send({ stream: 'deltas', item: delta });
          });
        }
        return undefined; // Already answered.
      }

      if (request.method === 'command') {
        const { commandId, command } = request.params ?? {};
        if (typeof commandId !== 'string' || !commandId || typeof command?.type !== 'string') {
          throw new Refusal('bad_request', 'a command needs a commandId and a command with a type');
        }
        if (commandId.length > COMMAND_ID_LENGTH) {
          throw new Refusal('bad_request', `a commandId has at most ${COMMAND_ID_LENGTH} characters`);
        }
        if (!remote) return runOnce(outcomes, REMEMBERED_COMMANDS, commandId, command);
        const id = conn.clientId!;
        // JSON reads 1e999 as Infinity, which the fingerprint would take for null: refused before it is used.
        if (!finite(command)) throw new Refusal('bad_request', 'numbers must be finite');
        const memory = memoryOf(id);
        const key = commandId;
        const fingerprint = createHash('sha256').update(canonical(command)).digest('hex');
        // A repeat gets what the first gave, and costs nothing of the limits on running below.
        const known = recall(memory, key, fingerprint);
        if (known !== undefined) return known;
        if (command.type === 'attachment.add' && !attachmentsAdded.take(id)) {
          throw new Refusal('rate_limited', 'too many attachments: wait a minute');
        }
        if ((running.get(id) ?? 0) >= limits.concurrentCommands) {
          throw new Refusal('rate_limited', 'too many commands still running for this device');
        }
        const result = runOnce(memory, REMEMBERED_PER_DEVICE, key, command, fingerprint);
        if (!(result instanceof Promise)) return result;
        running.set(id, (running.get(id) ?? 0) + 1);
        const settle = () => {
          const left = (running.get(id) ?? 1) - 1;
          if (left > 0) running.set(id, left);
          else running.delete(id);
        };
        result.then(settle, settle);
        return result;
      }
      throw new Refusal('bad_request', `unknown method ${shown((request as { method?: unknown }).method)}`);
    };

    socket.on('message', (data) => {
      if (conn.cut) return;
      if (remote && !conn.authed) {
        // Measured before it is parsed: a stranger gets no large frame read.
        const size = Buffer.isBuffer(data)
          ? data.length
          : Array.isArray(data)
            ? data.reduce((sum, part) => sum + part.length, 0)
            : data.byteLength;
        if (size > limits.preAuthFrameBytes) {
          shut(1009, 'frame too large before authentication');
          return;
        }
      }
      let request: Request;
      try {
        request = JSON.parse(String(data)) as Request;
        if (typeof request !== 'object' || request === null || request.id === undefined) throw new Error('no id');
      } catch {
        send({ id: null, error: { code: 'bad_request', message: 'frames must be JSON objects with an id' } });
        if (remote && !conn.authed) shut(CLOSE_UNAUTHORIZED, 'unauthorized');
        return;
      }
      const fail = (error: unknown) => {
        const refusal =
          error instanceof Refusal ? error : new Refusal('bad_request', error instanceof Error ? error.message : String(error));
        send({ id: request.id, error: { code: refusal.code, message: refusal.message } });
        if (refusal.code === 'incompatible') shut(4426, 'incompatible protocol');
        else if (refusal.code === 'unauthorized') shut(CLOSE_UNAUTHORIZED, 'unauthorized');
        // A stranger gets one try per connection.
        else if (remote && !conn.authed) {
          shut(refusal.code === 'rate_limited' ? CLOSE_RATE_LIMITED : CLOSE_UNAUTHORIZED, refusal.code);
        }
      };
      try {
        const result = handle(request);
        if (result instanceof Promise) {
          result.then((settled) => send({ id: request.id, result: settled } as ServerFrame), fail);
        } else if (result !== undefined) send({ id: request.id, result } as ServerFrame);
      } catch (error) {
        fail(error);
      }
    });
  };

  /** Every TCP connection either listener took, upgraded or not: a close ends them all. */
  const raw = new Set<Socket>();
  const upgradeTimeout = options.upgradeTimeoutMs ?? 10_000;
  const httpServer = () => {
    const server = createServer((_req, res) => res.writeHead(426).end());
    server.on('connection', (socket: Socket) => {
      if (closed) return void socket.destroy();
      raw.add(socket);
      socket.once('close', () => raw.delete(socket));
      // A connection that never upgrades must not stay: `ws` takes this timeout off once it does.
      socket.setTimeout(upgradeTimeout);
      socket.once('timeout', () => socket.destroy());
    });
    return server;
  };
  const http = httpServer();
  const wss = new WebSocketServer({ server: http, maxPayload });
  wss.on('connection', (socket, req) => accept(socket, req, false));
  // An error of the HTTP server (a port in use) comes here too; `listen` below handles it.
  wss.on('error', () => {});

  let remoteHttp: Server | undefined;
  let remoteWss: WebSocketServer | undefined;
  if (remoteOptions) {
    remoteHttp = httpServer();
    remoteWss = new WebSocketServer({
      server: remoteHttp,
      maxPayload,
      perMessageDeflate: false,
      verifyClient: (info: { req: IncomingMessage }, done: (ok: boolean, code?: number) => void) => {
        if (closed) return done(false, 503);
        const { headers } = info.req;
        const origin = headers.origin ?? headers['sec-websocket-origin'];
        // A page in a browser always says where it is from; only the origins given may connect.
        if (origin !== undefined && !remoteOptions.origins.includes(String(origin))) return done(false, 403);
        let open = 0;
        let waiting = 0;
        for (const conn of connections) {
          if (!conn.remote) continue;
          open++;
          if (!conn.authed) waiting++;
        }
        if (open >= limits.remoteSockets || waiting >= limits.unauthenticatedSockets) return done(false, 503);
        done(true);
      },
    });
    remoteWss.on('connection', (socket, req) => accept(socket, req, true));
    remoteWss.on('error', () => {});
  }

  /** Rejects a start still under way when the server closes before both listeners are up. */
  let abortStart!: (error: Error) => void;
  const aborted = new Promise<never>((_resolve, reject) => (abortStart = reject));
  aborted.catch(() => {});
  let closing: Promise<void> | undefined;
  const close = (why = 'the server was closed while it was starting'): Promise<void> =>
    (closing ??= (async () => {
      closed = true;
      abortStart(new Error(why));
      invite = undefined;
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
      unsubscribeChanges();
      for (const conn of connections) {
        conn.cut = true;
        clearTimeout(conn.authTimer);
        conn.stopStreams();
        conn.socket.terminate();
      }
      const shut = (sockets: WebSocketServer, server: Server) =>
        Promise.all([
          new Promise<void>((res) => server.close(() => res())),
          new Promise<void>((res) => sockets.close(() => res())),
        ]);
      const closing = Promise.all([shut(wss, http), ...(remoteWss && remoteHttp ? [shut(remoteWss, remoteHttp)] : [])]);
      // Not accepting any more (above); what is still open, upgraded or not, ends now.
      for (const socket of raw) socket.destroy();
      await closing;
      // Only now: an engine stop that begins while this close runs waits for it too.
      unsubscribeStop();
    })());

  const unsubscribeChanges = engine.onPairedClientChange((id) => {
    recheck(id);
    scheduleExpiry();
  });
  // The engine stopping (a failed write included) closes the server: nothing is admitted after it refuses.
  // The engine's stop waits for this close; the close waits on nothing of the engine.
  const unsubscribeStop = engine.onStop(() => close('the engine stopped while the server was starting'));

  const listen = (server: Server, port: number) =>
    new Promise<number>((res, rej) => {
      server.once('error', rej);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', rej);
        res((server.address() as AddressInfo).port);
      });
    });
  let port: number;
  let remotePort: number | undefined;
  try {
    port = await Promise.race([listen(http, options.port ?? 0), aborted]);
    if (remoteHttp) remotePort = await Promise.race([listen(remoteHttp, remoteOptions!.port), aborted]);
    // Closed between the last listen and here: refused all the same.
    if (closed) await aborted;
  } catch (error) {
    // Nothing half up: what already listens closes.
    await close();
    throw error;
  }

  return { port, ...(remotePort !== undefined ? { remotePort } : {}), close: () => close() };
}
