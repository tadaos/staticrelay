import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { shown, type Engine } from './engine.ts';
import {
  PROTOCOL_VERSION,
  type Command,
  type CommandResult,
  type ErrorCode,
  type Methods,
  type Request,
  type ServerFrame,
  type StreamItem,
} from './protocol.ts';
import type { AdapterCapabilities, AgentAdapter, AgentWorkspace, EngineEvent } from './types.ts';
import { VERSION } from './version.ts';

export interface ServerOptions {
  /** Secret every client must present in its first request. */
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
}

/** Bytes of what `data`, base64, decodes to; undefined if it is not base64. */
function base64Size(data: string): number | undefined {
  if (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return undefined;
  return (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
}

/** Close code of a connection that fell too far behind on what it was sent. */
const CLOSE_TOO_SLOW = 4413;

export interface EngineServer {
  readonly port: number;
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

/** Outcomes of commands already run, so that a repeated id does not run again. */
const REMEMBERED_COMMANDS = 2000;

/**
 * Exposes an engine to local clients over WebSocket (127.0.0.1 only): they
 * subscribe to its events and send commands. Every client sees the same events.
 */
export async function startServer(engine: Engine, options: ServerOptions): Promise<EngineServer> {
  const expected = Buffer.from(options.token);
  const outcomes = new Map<string, Outcome | Promise<Outcome>>();
  const clients = new Set<WebSocket>();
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

  const notQueued = (id: number) =>
    new Refusal('already_settled', `message ${shown(id)} is not queued: it started, ended, or is going into a running turn`);

  const run = (command: Command): CommandResult | Promise<CommandResult> => {
    switch (command.type) {
      case 'message.send': {
        const { to, text, kind, mode, attachments, outputSchema } = command;
        return engine
          // Absent fields take their defaults in the engine; null is refused there.
          .dispatch(to, text, {
            kind,
            mode,
            ...(attachments !== undefined ? { attachments } : {}),
            ...(outputSchema !== undefined ? { outputSchema } : {}),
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
      case 'agent.resume':
        if (!engine.resume(command.name)) throw new Refusal('rejected', `unknown agent ${shown(command.name)}`);
        return { type: command.type };
      case 'request.resolve':
        if (!engine.resolveApproval(command.requestId, command.decision)) {
          throw new Refusal('already_settled', `request ${shown(command.requestId)} was already answered or has expired`);
        }
        return { type: command.type };
      case 'request.answer':
        if (!engine.answerQuestion(command.requestId, command.answers ?? undefined)) {
          throw new Refusal('already_settled', `request ${shown(command.requestId)} was already answered or has expired`);
        }
        return { type: command.type };
      case 'request.secret': {
        // The value goes to the engine and nowhere else: not into a message, an error or the remembered outcome.
        if (typeof command.value !== 'string' || !command.value) throw new Refusal('bad_request', 'value must be a non-empty string');
        if (!engine.provideSecret(command.requestId, command.value)) {
          throw new Refusal('already_settled', `request ${command.requestId} was already answered or has expired`);
        }
        return { type: command.type };
      }
      case 'turn.interrupt':
        return {
          type: command.type,
          interrupted: engine.interrupt(command.agent, { hold: command.hold === true, tasks: command.tasks === true }),
        };
      case 'task.start': {
        if ('attachments' in command) throw new Refusal('bad_request', 'a task carries no attachments');
        const task = engine.delegate(
          text(command.to, 'to'),
          text(command.text, 'text'),
          command.outputSchema !== undefined ? { outputSchema: command.outputSchema } : {},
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
          throw new Refusal('rejected', `${shown(name)} is unknown or in the middle of a turn`);
        }
        return { type };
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

  /** Over the limit, forgets the oldest finished command; one still running is never forgotten. */
  const forgetOldest = () => {
    if (outcomes.size <= REMEMBERED_COMMANDS) return;
    for (const [id, known] of outcomes) {
      if (known instanceof Promise) continue;
      outcomes.delete(id);
      return;
    }
  };

  /** Runs a command once per id; one that settles later (`message.send`, `task.cancel`) is remembered as it runs. */
  const runOnce = (commandId: string, command: Command): CommandResult | Promise<CommandResult> => {
    // A read changes nothing, and its outcome holds the whole content: not kept.
    if (command.type === 'attachment.read' || command.type === 'checkpoint.diff') {
      try {
        const result = run(command);
        return result instanceof Promise ? result.catch((error: unknown) => Promise.reject(refusalOf(error))) : result;
      } catch (error) {
        throw refusalOf(error);
      }
    }
    const known = outcomes.get(commandId);
    if (known) return unwrap(known);
    let outcome: Outcome | Promise<Outcome>;
    try {
      const result = run(command);
      outcome =
        result instanceof Promise
          ? result
              .then(
                (settled): Outcome => ({ result: settled }),
                (error: unknown): Outcome => ({ error: refusalOf(error) }),
              )
              .then((settled) => {
                // Same place in the order; from now on it may be forgotten like any other.
                if (outcomes.get(commandId) === outcome) outcomes.set(commandId, settled);
                return settled;
              })
          : { result };
    } catch (error) {
      outcome = { error: refusalOf(error) };
    }
    outcomes.set(commandId, outcome);
    forgetOldest();
    return unwrap(outcome);
  };

  const http = createServer((_req, res) => res.writeHead(426).end());
  // A frame of `attachment.add` holds the content in base64 (4 bytes for every 3), and the rest of the command.
  const largestAttachment = Math.max(engine.attachmentLimits.maxImageBytes, engine.attachmentLimits.maxFileBytes);
  const maxPayload = options.maxFrameBytes ?? Math.max(16 * 1024 * 1024, Math.ceil(largestAttachment / 3) * 4 + 64 * 1024);
  const wss = new WebSocketServer({ server: http, maxPayload });

  const deltaBufferLimit = options.deltaBufferLimit ?? 8 * 1024 * 1024;
  const bufferLimit = options.bufferLimit ?? 32 * 1024 * 1024;

  wss.on('connection', (socket) => {
    clients.add(socket);
    let authed = false;
    let unsubscribe: (() => void) | undefined;
    let unsubscribeDeltas: (() => void) | undefined;
    const stopStreams = () => {
      unsubscribe?.();
      unsubscribeDeltas?.();
      unsubscribe = unsubscribeDeltas = undefined;
    };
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
    const tooSlow = () => {
      dropped = true;
      stopStreams();
      socket.close(CLOSE_TOO_SLOW, 'too far behind: subscribe again from your cursor');
    };
    const send = (frame: ServerFrame) => {
      if (dropped || socket.readyState !== socket.OPEN) return;
      // Checked before sending, so that one large frame alone does not close the connection.
      const waiting = socket.bufferedAmount;
      if (waiting <= bufferLimit) allowance = bufferLimit;
      if (!catchingUp && waiting > allowance) return tooSlow();
      socket.send(JSON.stringify(frame));
    };
    const push = (item: StreamItem) => send({ stream: 'events', item });

    const authTimer = setTimeout(() => socket.close(4401, 'authentication timed out'), options.authTimeoutMs ?? 10_000);
    socket.on('close', () => {
      clearTimeout(authTimer);
      stopStreams();
      clients.delete(socket);
    });
    // A frame past `maxPayload` (or a broken one) comes as an error and then the close (1009):
    // without a listener the error would take the whole server down.
    socket.on('error', () => {});

    const handle = (request: Request): unknown => {
      if (request.method === 'auth') {
        const given = Buffer.from(String(request.params?.token ?? ''));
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
        authed = true;
        clearTimeout(authTimer);
        return welcome;
      }
      if (!authed) throw new Refusal('unauthorized', 'the first request must be auth');

      if (request.method === 'subscribe') {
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
        return runOnce(commandId, command);
      }
      throw new Refusal('bad_request', `unknown method ${shown((request as { method?: unknown }).method)}`);
    };

    socket.on('message', (data) => {
      let request: Request;
      try {
        request = JSON.parse(String(data)) as Request;
        if (typeof request !== 'object' || request === null || request.id === undefined) throw new Error('no id');
      } catch {
        send({ id: null, error: { code: 'bad_request', message: 'frames must be JSON objects with an id' } });
        return;
      }
      const fail = (error: unknown) => {
        const refusal =
          error instanceof Refusal ? error : new Refusal('bad_request', error instanceof Error ? error.message : String(error));
        send({ id: request.id, error: { code: refusal.code, message: refusal.message } });
        if (refusal.code === 'unauthorized') socket.close(4401, 'unauthorized');
        if (refusal.code === 'incompatible') socket.close(4426, 'incompatible protocol');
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
  });

  await new Promise<void>((res, rej) => {
    http.once('error', rej);
    http.listen(options.port ?? 0, '127.0.0.1', res);
  });
  const { port } = http.address() as AddressInfo;

  return {
    port,
    close: () =>
      new Promise((res) => {
        for (const socket of clients) socket.terminate();
        wss.close(() => http.close(() => res()));
      }),
  };
}
