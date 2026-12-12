import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { startBridge, type Bridge } from './bridge.ts';
import { Store, type Migration } from './store.ts';
import {
  AgentFailure,
  USER,
  type AgentCommand,
  type AgentRecord,
  type AgentSession,
  type AgentStatus,
  type CommandsRecord,
  type AgentSpec,
  type ApprovalDecision,
  type EngineEvent,
  type MessageKind,
  type MessageRecord,
  type RecordChange,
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
  /** Scratch directory for adapters. Default `.relay` in the cwd. */
  workDir?: string;
  /**
   * SQLite file that keeps the state across runs. Opening one that a previous
   * run left behind recovers it: see `Engine.recovered`. Default: in memory.
   */
  dbPath?: string;
  /** @internal Replaces the state file's migrations (`MIGRATIONS`); for tests, kept out of the published types. */
  migrations?: readonly Migration[];
  /** Answers `ask` calls addressed to the user. Without it they are refused. */
  onUserAsk?: (from: string, text: string) => Promise<string>;
  /**
   * True when the host answers the agents' requests: each permission prompt
   * becomes an `approval.request` event to settle with `resolveApproval`, each
   * question to the user a `question.request` to settle with `answerQuestion`.
   * False (default): whatever an agent has not been pre-approved for is denied.
   */
  approvals?: boolean;
}

/** Something an agent is waiting for the host to answer. */
type PendingRequest = { record: RequestRecord } & (
  | { kind: 'approval'; key: string; settle: (decision: ApprovalDecision) => void }
  | { kind: 'question'; settle: (answers: UserAnswers | undefined) => void }
);

interface Message {
  record: MessageRecord;
  resolve?: (text: string) => void;
  reject?: (error: Error) => void;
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
  /** What the host accepted for the session: asked once, not again. */
  sessionAllowed: Set<string>;
  /** Controls of the turn in progress. */
  current?: { turn: number; interrupt(): void; abandon(reason: string): void };
}

type Listener = (event: EngineEvent) => void;
type DeltaListener = (delta: TextDelta) => void;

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
  private readonly options: Required<Omit<EngineOptions, 'onUserAsk' | 'dbPath' | 'migrations'>> &
    Pick<EngineOptions, 'onUserAsk'>;
  private readonly store: Store;
  /** Events written but not yet handed to the listeners. */
  private readonly outbox: EngineEvent[] = [];
  private delivering = false;
  private stopped = false;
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
  private nextRequestId: number;

  constructor(options: EngineOptions = {}) {
    this.options = {
      approvals: options.approvals ?? false,
      maxTurns: options.maxTurns ?? 40,
      turnTimeoutMs: options.turnTimeoutMs ?? 30 * 60_000,
      interruptGraceMs: options.interruptGraceMs ?? 10_000,
      idleCloseMs: options.idleCloseMs ?? 10 * 60_000,
      workDir: resolve(options.workDir ?? '.relay'),
      onUserAsk: options.onUserAsk,
    };
    this.store = new Store(options.dbPath, { migrations: options.migrations });
    this.nextMessageId = this.store.maxId('message') + 1;
    this.nextTurnId = this.store.maxId('turn') + 1;
    this.nextItemId = this.store.maxId('item') + 1;
    this.nextRequestId = this.store.maxId('request') + 1;
    this.recovered = this.recover();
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
    const messages = this.store
      .all<MessageRecord>('message')
      .filter((message) => message.status === 'queued')
      .map((message): MessageRecord => ({ ...message, status: 'dropped', reason: 'lost in a restart' }));
    const agents = this.store
      .all<AgentRecord>('agent')
      .filter((agent) => agent.busy)
      .map((agent): AgentRecord => ({ ...agent, busy: false }));
    this.commit(
      ...turns.map((record) => ({ type: 'turn' as const, record })),
      ...requests.map((record) => ({ type: 'request' as const, record })),
      ...messages.map((record) => ({ type: 'message' as const, record })),
      ...agents.map((record) => ({ type: 'agent' as const, record })),
    );
    return { turns, requests, messages };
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
    this.bridge ??= await startBridge(this);
  }

  /** Ends running turns, closes every agent process, the bridge and the state file. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const agent of this.agents.values()) {
      for (const message of agent.inbox.splice(0)) {
        message.record = { ...message.record, status: 'dropped', reason: 'engine stopped' };
        this.commit({ type: 'message', record: message.record });
        message.reject?.(new Error('engine stopped'));
      }
      agent.current?.abandon('engine stopped');
      this.closeSession(agent);
    }
    await this.idle(); // Let the abandoned turns record their end.
    await this.bridge?.close();
    this.bridge = undefined;
    this.store.close();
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

  addAgent(spec: AgentSpec): void {
    if (spec.name === USER) throw new Error(`"${USER}" is reserved`);
    if (!/^[\w-]+$/.test(spec.name)) throw new Error(`invalid agent name "${spec.name}"`);
    if (this.agents.has(spec.name)) throw new Error(`agent "${spec.name}" already exists`);
    // An agent known from a previous run continues its conversation.
    const known = this.store.all<AgentRecord>('agent').find((agent) => agent.name === spec.name);
    const record: AgentRecord = {
      name: spec.name,
      adapter: spec.adapter.kind,
      capabilities: spec.adapter.capabilities && { ...spec.adapter.capabilities },
      role: spec.role,
      model: spec.model,
      cwd: spec.cwd,
      options: spec.options,
      peers: spec.peers,
      sessionId: spec.sessionId ?? known?.sessionId,
      busy: false,
      status: known?.status,
    };
    const lists = this.store.all<CommandsRecord>('commands');
    const commands = lists.find((list) => list.agent === spec.name);
    // Until a new agent lists its commands, assume those of another agent of the same CLI.
    const borrowed = commands
      ? undefined
      : lists.find((list) => [...this.agents.values()].some((a) => a.spec.name === list.agent && a.record.adapter === record.adapter));
    this.agents.set(spec.name, {
      spec,
      record,
      inbox: [],
      busy: false,
      sessionAllowed: new Set(),
      commands: commands && JSON.stringify(commands.commands),
    });
    this.commit({ type: 'agent', record });
    if (borrowed) this.commit({ type: 'commands', record: { agent: spec.name, commands: borrowed.commands } });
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
    agent.record = { ...agent.record, removed: true };
    for (const message of agent.inbox.splice(0)) {
      message.record = { ...message.record, status: 'dropped', reason: 'agent removed' };
      this.commit({ type: 'message', record: message.record });
      message.reject?.(new Error(`${name} was removed`));
    }
    if (agent.current) agent.current.abandon('agent removed'); // The turn's end records the agent too.
    else this.commit({ type: 'agent', record: agent.record });
    this.closeSession(agent);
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
   * it is in the middle of a turn.
   */
  updateAgent(
    name: string,
    changes: { model?: string | null; role?: string | null; options?: Record<string, unknown> | null },
  ): boolean {
    const agent = this.agents.get(name);
    if (!agent || agent.busy) return false;
    const spec = { ...agent.spec };
    if (changes.model !== undefined) spec.model = changes.model ?? undefined;
    if (changes.role !== undefined) spec.role = changes.role ?? undefined;
    if (changes.options !== undefined) {
      const merged = { ...(changes.options === null ? {} : spec.options), ...changes.options };
      for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key];
      spec.options = Object.keys(merged).length ? merged : undefined;
    }
    agent.spec = spec;
    // The process was started with the old settings; the next turn starts one with the new.
    this.closeSession(agent);
    agent.record = {
      ...agent.record,
      model: spec.model,
      role: spec.role,
      options: spec.options,
      // What the agent said of itself about a setting that changed no longer holds.
      status: agent.record.status && {
        ...agent.record.status,
        ...(changes.model !== undefined ? { model: undefined } : {}),
        ...(changes.options !== undefined ? { effort: undefined, permissionMode: undefined } : {}),
      },
    };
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
  ask(from: string, to: string, text: string): Promise<string> {
    if (from === USER) this.turns = 0;
    const refusal = this.refusal(from, to, 'ask');
    if (refusal) return Promise.reject(this.reject(from, to, 'ask', refusal));

    if (to === USER) {
      this.commit({ type: 'message', record: this.message(from, to, 'ask', text, 'delivered') });
      return this.options.onUserAsk!(from, text);
    }

    this.block(from, to);
    return new Promise<string>((res, rej) => {
      this.enqueue({ record: this.message(from, to, 'ask', text, 'queued'), resolve: res, reject: rej });
    }).finally(() => this.unblock(from, to));
  }

  /**
   * A message from the user that nobody awaits here: the answer is the text of
   * the turn it starts, seen in the events. Throws if it cannot be delivered.
   */
  submit(to: string, text: string, kind: MessageKind = 'ask'): MessageRecord {
    this.turns = 0;
    const refusal = to === USER ? 'the user cannot message themselves' : this.refusal(USER, to, kind);
    if (refusal) throw this.reject(USER, to, kind, refusal);
    const record = this.message(USER, to, kind, text, 'queued');
    this.enqueue({ record });
    return record;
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
    this.enqueue({ record: this.message(from, to, 'send', text, 'queued') });
  }

  /**
   * Stops the turn `name` is running (every running turn when omitted). The
   * turn ends as interrupted and whoever was waiting on it is told so. Returns
   * how many turns were asked to stop.
   */
  interrupt(name?: string): number {
    let count = 0;
    for (const agent of this.agents.values()) {
      if ((name === undefined || agent.spec.name === name) && agent.current) {
        agent.current.interrupt();
        count++;
      }
    }
    return count;
  }

  /** Called by an adapter when `agent` wants to use a tool it is not pre-approved for. */
  requestApproval(agent: string, tool: string, input: unknown): Promise<ApprovalDecision> {
    const state = this.agents.get(agent);
    // Outside a turn nothing would ever expire the request.
    if (!state?.current) return Promise.resolve({ type: 'decline', message: 'no turn is running' });
    const key = `${tool}\n${JSON.stringify(input)}`;
    if (state.sessionAllowed.has(key)) return Promise.resolve({ type: 'accept' });
    const record: RequestRecord = {
      id: this.nextRequestId++,
      ts: Date.now(),
      agent,
      turn: state.current.turn,
      status: 'pending',
      kind: 'approval',
      tool,
      input,
    };
    return new Promise((settle) => {
      this.requests.set(record.id, { record, kind: 'approval', key, settle });
      this.commit({ type: 'request', record });
    });
  }

  /** The host's answer to a pending approval request. False if it was already settled. */
  resolveApproval(id: number, decision: ApprovalDecision): boolean {
    const pending = this.requests.get(id);
    if (pending?.kind !== 'approval' || pending.record.kind !== 'approval') return false;
    const { agent } = pending.record;
    this.requests.delete(id);
    if (decision.type === 'acceptForSession') this.agents.get(agent)?.sessionAllowed.add(pending.key);
    this.commit({ type: 'request', record: { ...pending.record, status: 'resolved', decision } });
    pending.settle(decision);
    // After the adapter has passed the refusal on: some runtimes stop the turn
    // on it by themselves, and the interrupt is then only a fallback.
    if (decision.type === 'cancel') setImmediate(() => this.interrupt(agent));
    return true;
  }

  /** Called by an adapter when `agent` has questions for the user. */
  requestUserInput(agent: string, questions: UserQuestion[]): Promise<UserAnswers | undefined> {
    const current = this.agents.get(agent)?.current;
    if (!current) return Promise.resolve(undefined);
    const record: RequestRecord = {
      id: this.nextRequestId++,
      ts: Date.now(),
      agent,
      turn: current.turn,
      status: 'pending',
      kind: 'question',
      questions,
    };
    return new Promise((settle) => {
      this.requests.set(record.id, { record, kind: 'question', settle });
      this.commit({ type: 'request', record });
    });
  }

  /**
   * The user's answers to a pending question request; undefined when they will
   * not answer. False if it was already settled.
   */
  answerQuestion(id: number, answers: UserAnswers | undefined): boolean {
    const pending = this.requests.get(id);
    if (pending?.kind !== 'question' || pending.record.kind !== 'question') return false;
    this.requests.delete(id);
    this.commit({ type: 'request', record: { ...pending.record, status: 'resolved', answers } });
    pending.settle(answers);
    return true;
  }

  /** Closes the requests a turn left unanswered. */
  private expireRequests(agent: string): void {
    for (const [id, pending] of this.requests) {
      if (pending.record.agent !== agent) continue;
      this.requests.delete(id);
      this.commit({ type: 'request', record: { ...pending.record, status: 'expired' } });
      if (pending.kind === 'approval') pending.settle({ type: 'decline', message: 'the turn ended' });
      else pending.settle(undefined);
    }
  }

  /** Resolves once no turn is running and every inbox is empty. */
  idle(): Promise<void> {
    if (this.running === 0) return Promise.resolve();
    return new Promise((res) => this.idleWaiters.push(res));
  }

  private refusal(from: string, to: string, kind: MessageKind): string | undefined {
    if (this.stopped) return 'the engine is stopped';
    if (from === to) return 'you cannot message yourself';
    if (to !== USER && !this.agents.has(to)) {
      const known = this.peersOf(from).map((p) => p.name).join(', ');
      return `unknown agent "${to}". Available: ${known}`;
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

  private enqueue(message: Message): void {
    this.commit({ type: 'message', record: message.record });
    const agent = this.agents.get(message.record.to)!;
    agent.inbox.push(message);
    this.pump(agent);
  }

  private pump(agent: AgentState): void {
    if (agent.busy || this.stopped) return;
    const message = agent.inbox.shift();
    if (!message) return;
    agent.busy = true;
    this.running++;
    void this.runTurn(agent, message).finally(() => {
      agent.busy = false;
      this.running--;
      this.pump(agent);
      if (this.running === 0) {
        for (const wake of this.idleWaiters.splice(0)) wake();
      }
    });
  }

  private async runTurn(agent: AgentState, message: Message): Promise<void> {
    const { spec } = agent;
    this.turns++;
    const turn = this.nextTurnId++;
    const record: TurnRecord = {
      id: turn,
      agent: spec.name,
      messageId: message.record.id,
      status: 'running',
      startedAt: Date.now(),
    };
    message.record = { ...message.record, status: 'started', turn };
    agent.record = { ...agent.record, busy: true };
    this.commit(
      { type: 'turn', record },
      { type: 'message', record: message.record },
      { type: 'agent', record: agent.record },
    );
    clearTimeout(agent.idleTimer);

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
    const handOn = (id: string, kind: TextDelta['kind'], text: string, ending = false) => {
      const delta: TextDelta = { agent: spec.name, turn, kind, id, text };
      for (const listener of this.deltaListeners) {
        if (over || this.stopped || (!ending && ended.has(id))) return;
        try {
          listener(delta);
        } catch {
          // A broken listener must not take a turn down with it.
        }
      }
    };
    const flushDeltas = () => {
      deltaTimer = undefined;
      // One block at a time: an item that comes in the middle (a listener made the
      // adapter finish its block) takes its own pieces out before it is stored.
      for (const id of [...gathered.keys()]) {
        const open = gathered.get(id);
        if (!open) continue;
        gathered.delete(id);
        handOn(id, open.kind, open.text);
      }
    };
    /** From here on nothing the adapter emits for this turn counts. */
    const end = () => {
      over = true;
      // A block the turn did not finish never gets its item; its last pieces are dropped too.
      clearTimeout(deltaTimer);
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
    const timer = setTimeout(
      () =>
        abandon({
          text: `turn timed out after ${this.options.turnTimeoutMs} ms`,
          isError: true,
          failure: { kind: 'transport' },
        }),
      this.options.turnTimeoutMs,
    );

    let result: TurnResult;
    try {
      const session = this.sessionFor(agent);
      agent.current = {
        turn,
        interrupt: () => {
          if (grace) return;
          grace = setTimeout(
            () => abandon({ text: 'interrupted', isError: true, interrupted: true }),
            this.options.interruptGraceMs,
          );
          try {
            session.interrupt();
          } catch {
            // The grace timer covers an adapter that could not ask.
          }
        },
        abandon: (reason) => abandon({ text: reason, isError: true }),
      };
      const onEvent = (event: AdapterEvent) => {
        if (over) return;
        if (event.type === 'session') {
          // Stored at once: a crash in the middle of the turn must not lose the conversation.
          if (event.sessionId === agent.record.sessionId) return;
          agent.record = { ...agent.record, sessionId: event.sessionId };
          this.commit({ type: 'agent', record: agent.record });
        } else if (event.type === 'delta') {
          if (!event.text || ended.has(event.id) || this.deltaListeners.size === 0) return;
          const open = gathered.get(event.id);
          if (open) open.text += event.text;
          else gathered.set(event.id, { kind: event.kind, text: event.text });
          deltaTimer ??= setTimeout(flushDeltas, DELTA_INTERVAL_MS);
        } else {
          if ((event.type === 'text' || event.type === 'reasoning') && event.id !== undefined) {
            ended.add(event.id);
            // The pieces of this block go out before its item; those of other blocks keep their pace.
            const open = gathered.get(event.id);
            if (open) {
              gathered.delete(event.id);
              if (gathered.size === 0) {
                clearTimeout(deltaTimer);
                deltaTimer = undefined;
              }
              handOn(event.id, open.kind, open.text, true);
            }
            // A listener that stopped the engine or the turn ends it here.
            if (over) return;
          }
          this.commit({ type: 'item', record: { id: this.nextItemId++, ts: Date.now(), agent: spec.name, turn, event } });
        }
      };
      // Only the user runs the agent's own commands; from another agent the same text is a message.
      const { from, text } = message.record;
      const command = from === USER && /^\/\S/.test(text) ? session.runCommand?.(text.trim(), onEvent) : undefined;
      result = await Promise.race([command ?? session.runTurn(this.frame(message), onEvent), abandoned]);
    } catch (error) {
      result = { text: error instanceof Error ? error.message : String(error), isError: true };
    } finally {
      if (abandonedWith) result = abandonedWith;
      end();
      clearTimeout(timer);
      clearTimeout(grace);
      agent.current = undefined;
      // The turn is over (ended, interrupted, or its process died): nothing is left to answer.
      this.expireRequests(spec.name);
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
      agent.idleTimer = setTimeout(() => this.closeSession(agent), this.options.idleCloseMs);
      agent.idleTimer.unref();
    }

    agent.record = { ...agent.record, busy: false, sessionId: result.sessionId ?? agent.record.sessionId };
    this.commit(
      {
        type: 'turn',
        record: {
          ...record,
          status: !failure ? 'completed' : failure.kind === 'interrupted' ? 'interrupted' : 'failed',
          endedAt: Date.now(),
          sessionId: agent.record.sessionId,
          text: result.text,
          failure,
          costUsd: result.costUsd,
          usage: result.usage,
        },
      },
      { type: 'agent', record: agent.record },
    );

    if (failure) {
      message.reject?.(new AgentFailure(spec.name, this.explain(spec.name, result.text, failure), failure));
    } else {
      message.resolve?.(result.text);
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
    if (!agent || agent.busy) return false;
    this.closeSession(agent);
    agent.record = {
      ...agent.record,
      sessionId: undefined,
      status: agent.record.status && { ...agent.record.status, context: undefined },
    };
    this.commit({ type: 'agent', record: agent.record });
    agent.sessionAllowed.clear();
    return true;
  }

  /** The agent's live session, opened (or reopened after a death) on demand. */
  private sessionFor(agent: AgentState): AgentSession {
    const { spec } = agent;
    const instructions = this.instructions(spec);
    if (agent.session && (!agent.session.alive || agent.sessionInstructions !== instructions)) {
      this.closeSession(agent);
    }
    agent.sessionInstructions = instructions;
    agent.session ??= spec.adapter.open({
      agent: spec.name,
      sessionId: agent.record.sessionId,
      cwd: resolve(spec.cwd ?? '.'),
      model: spec.model,
      instructions,
      mcp: { name: 'relay', url: this.bridge?.urlFor(spec.name) ?? '' },
      requestApproval: this.options.approvals
        ? (tool, input) => this.requestApproval(spec.name, tool, input)
        : undefined,
      requestUserInput: this.options.approvals
        ? (questions) => this.requestUserInput(spec.name, questions)
        : undefined,
      onStatus: (status) => this.setStatus(agent, status),
      onCommands: (commands) => this.setCommands(agent, commands),
      workDir: this.options.workDir,
      options: spec.options ?? {},
    });
    return agent.session;
  }

  private closeSession(agent: AgentState): void {
    clearTimeout(agent.idleTimer);
    const session = agent.session;
    agent.session = undefined;
    try {
      session?.close();
    } catch {
      // Already gone.
    }
  }

  private frame(message: Message): string {
    const { from, kind, text } = message.record;
    return `[relay from=${from} kind=${kind}]\n${text}`;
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
  private commit(...changes: RecordChange[]): void {
    this.outbox.push(...this.store.put(changes));
    if (this.delivering) return;
    this.delivering = true;
    try {
      for (let event = this.outbox.shift(); event; event = this.outbox.shift()) {
        for (const listener of this.listeners) {
          try {
            listener(event);
          } catch {
            // A broken listener must not take a turn down with it.
          }
        }
      }
    } finally {
      this.delivering = false;
    }
  }
}
