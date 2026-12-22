import { randomBytes } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { AgentRecord, CheckpointRecord, EngineEvent, ItemRecord, MessageRecord, RecordChange, TurnRecord } from './types.ts';

/** The record types of the contract; the snapshot and the catch-up hand out these only. */
const RECORD_TYPES = ['agent', 'message', 'turn', 'request', 'item', 'commands', 'conversation', 'task', 'models', 'schedule', 'project', 'worktree', 'checkpoint'] as const satisfies readonly RecordChange['type'][];
// A type of record the contract gains and this list lacks would never reach a client: caught here.
const everyType: [Exclude<RecordChange['type'], (typeof RECORD_TYPES)[number]>] extends [never] ? true : never = true;
void everyType;

/** A checkpoint with a point still to be captured: only those a crash cut short, once the engine is open. */
const PENDING_CHECKPOINT =
  "type = 'checkpoint' AND (json_extract(data, '$.before.status') = 'pending' OR json_extract(data, '$.after.status') = 'pending')";

/** What the indexes of turns hold: the conversation, the id as a number, and what counting reached turns needs. */
const TURN_INDEX = (field: string) =>
  `json_extract(data, '$.${field}'), CAST(id AS INTEGER), json_extract(data, '$.delivered'), json_extract(data, '$.status')`;
/** Items a transcript shows; the others (reasoning, tool output, notices, text) are never read for it. */
const KEPT_ITEM = "type = 'item' AND json_extract(data, '$.event.type') IN ('tool_use', 'plan', 'message')";
const MESSAGE_ITEM = "type = 'item' AND json_extract(data, '$.event.type') = 'message'";
const STEERED = "type = 'message' AND json_extract(data, '$.steered') = 1";
/**
 * A turn a transcript shows: over, not a command of the CLI, and whose message reached the CLI. Every turn
 * since this version says so (`delivered`); of an older one, what the state
 * shows: an answer, or an item a transcript shows (a failed one with none did
 * not reach it). The same for what is read and what is counted as left out.
 */
const SHOWN_TURN = `json_extract(data, '$.status') <> 'running' AND json_extract(data, '$.command') IS NULL AND (json_extract(data, '$.delivered') = 1 OR (json_extract(data, '$.delivered') IS NULL AND (json_extract(data, '$.status') <> 'failed' OR EXISTS (SELECT 1 FROM records AS i WHERE i.type = 'item' AND json_extract(i.data, '$.event.type') IN ('tool_use', 'plan', 'message') AND json_extract(i.data, '$.turn') = CAST(records.id AS INTEGER)))))`;

/**
 * A record the engine keeps for itself: stored with the others, in the same
 * transaction, but with no event, and never in a snapshot or a catch-up (the
 * lists of types above leave it out). Without `record` it is deleted.
 */
export type InternalChange = { type: 'pending_attachment' | 'paired_client'; id: string; record?: unknown };

const key = (change: RecordChange): string =>
  change.type === 'agent'
    ? change.record.name
    : change.type === 'commands'
      ? change.record.agent
      : change.type === 'models'
        ? change.record.adapter
      : change.type === 'conversation'
        ? // What makes it one conversation: the same id in another kind of CLI is another.
          JSON.stringify([change.record.agent, change.record.adapter, change.record.sessionId])
        : String(change.record.id);

/**
 * Brings a state file one schema version up, inside the transaction that opens
 * it. Returns `{ recordsReshaped: true }` when it changed the shape of stored
 * records: the event log, which holds the old shape, is then cleared.
 */
export type Migration = (db: DatabaseSync) => void | { recordsReshaped?: boolean };

/**
 * Migrations of the state file, in order: the first takes version 1 to 2, and
 * so on. Version 1 is the format of 0.2.0, which had no `meta` table.
 */
export const MIGRATIONS: readonly Migration[] = [];

/** Schema version this code writes. */
export const SCHEMA_VERSION = MIGRATIONS.length + 1;

/** Test hooks; kept out of the published types (`stripInternal`). */
export interface StoreOptions {
  /** @internal Replaces `MIGRATIONS`, and so the current version. */
  migrations?: readonly Migration[];
  /** @internal Runs after the connection opens, before the write lock. */
  beforeLock?: () => void;
  /** @internal Runs between the commit that opens the file and the switch to WAL. */
  afterCommit?: () => void;
}

const tooNew = (path: string, found: number, current: number) =>
  new Error(
    `the state in ${path} was written by a newer version of the engine (schema ${found}; this one reads up to ${current})`,
  );

const setMeta = (db: DatabaseSync, key: string, value: string) =>
  db
    .prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
    .run(key, value);

/**
 * Schema version of the file as found: undefined for a new one, 1 for one of
 * 0.2.0 (records but no `meta`).
 */
function storedVersion(db: DatabaseSync): number | undefined {
  const tables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name as string),
  );
  if (tables.has('meta')) {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'schema'").get();
    if (row) return Number(row.value);
  }
  return tables.has('records') ? 1 : undefined;
}

/**
 * Durable state of an engine: the latest version of every record, plus a log
 * of the changes in the order they happened. The records are the truth; the
 * log exists for clients to catch up and may be pruned.
 */
export class Store {
  private readonly db: DatabaseSync;
  private readonly upsert: StatementSync;
  private readonly append: StatementSync;
  private readonly remove: StatementSync;
  private open = true;
  /** Schema version of the open file. */
  readonly schemaVersion: number;
  /**
   * Made once for the file (random, kept in `meta`): names what belongs to this
   * state outside it, such as its folder of attachments. A new one for a state in memory.
   */
  readonly stateId: string;
  /**
   * Last seq of a log that a migration cleared because the records changed
   * shape: a client that saw no later event needs a snapshot. Undefined when
   * no migration did; 0 is a real value (cleared before any event).
   */
  private readonly clearedThrough: number | undefined;

  /** Without a path the state lives in memory and ends with the process. */
  constructor(path?: string);
  /** @internal With test hooks. */
  constructor(path: string | undefined, options: StoreOptions);
  constructor(path = ':memory:', options: StoreOptions = {}) {
    const migrations = options.migrations ?? MIGRATIONS;
    const current = migrations.length + 1;
    this.db = new DatabaseSync(path);
    try {
      options.beforeLock?.();
      // Decided on the version read under the write lock, so that another
      // engine cannot migrate the file in between. A refusal rolls back: the
      // content stays as it was, though closing may fold a pending WAL in.
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const found = storedVersion(this.db);
        if (found !== undefined && found > current) throw tooNew(path, found, current);
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS records (
            type TEXT NOT NULL,
            id TEXT NOT NULL,
            data TEXT NOT NULL,
            PRIMARY KEY (type, id)
          );
          CREATE TABLE IF NOT EXISTS events (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            ts INTEGER NOT NULL,
            type TEXT NOT NULL,
            data TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        `);
        // Not a change of format: what is stored stays as it was, and an engine that does not know them
        // ignores them. They let a transcript be read from its end, and only what goes in it (`turnsIn`,
        // `keptItems`, `steeredOf`). The ones before them were made by builds of the branch of task 17 only.
        this.db.exec(`
          DROP INDEX IF EXISTS turn_by_conversation;
          DROP INDEX IF EXISTS item_by_turn;
          DROP INDEX IF EXISTS message_by_turn;
          CREATE INDEX IF NOT EXISTS turn_in_conversation ON records (${TURN_INDEX('conversation')}) WHERE type = 'turn';
          CREATE INDEX IF NOT EXISTS turn_started_in ON records (${TURN_INDEX('startedIn')}) WHERE type = 'turn';
          CREATE INDEX IF NOT EXISTS item_kept ON records (json_extract(data, '$.turn')) WHERE ${KEPT_ITEM};
          CREATE INDEX IF NOT EXISTS item_message ON records (json_extract(data, '$.event.messageId')) WHERE ${MESSAGE_ITEM};
          CREATE INDEX IF NOT EXISTS message_steered ON records (json_extract(data, '$.turn')) WHERE ${STEERED};
          CREATE INDEX IF NOT EXISTS checkpoint_pending ON records (CAST(id AS INTEGER)) WHERE ${PENDING_CHECKPOINT};
          CREATE INDEX IF NOT EXISTS agent_in_project ON records (json_extract(data, '$.workspace.projectId')) WHERE type = 'agent';
          CREATE INDEX IF NOT EXISTS agent_in_worktree ON records (json_extract(data, '$.workspace.worktreeId')) WHERE type = 'agent';
        `);
        let reshaped = false;
        for (let version = found ?? current; version < current; version++) {
          reshaped = migrations[version - 1](this.db)?.recordsReshaped === true || reshaped;
        }
        if (reshaped) {
          // Not a reset of the numbering: sqlite_sequence keeps the last seq.
          this.db.exec('DELETE FROM events');
          setMeta(this.db, 'log_cleared_through', String(this.lastSeq()));
        }
        setMeta(this.db, 'schema', String(current));
        // Not a change of format: an older engine ignores the key. It goes into paths: only what this code makes.
        const known = this.db.prepare("SELECT value FROM meta WHERE key = 'state_id'").get()?.value;
        const valid = typeof known === 'string' && /^[0-9a-f]{16}$/.test(known);
        this.stateId = valid ? known : randomBytes(8).toString('hex');
        if (!valid) setMeta(this.db, 'state_id', this.stateId);
        // Everything the store needs is read here, under the lock: after the
        // commit another connection may hold the file.
        const cleared = this.db.prepare("SELECT value FROM meta WHERE key = 'log_cleared_through'").get();
        this.clearedThrough = cleared ? Number(cleared.value) : undefined;
        // Updating in place keeps the row where it was, so records read back in creation order.
        this.upsert = this.db.prepare(
          'INSERT INTO records (type, id, data) VALUES (?, ?, ?) ON CONFLICT (type, id) DO UPDATE SET data = excluded.data',
        );
        this.append = this.db.prepare('INSERT INTO events (ts, type, data) VALUES (?, ?, ?)');
        this.remove = this.db.prepare('DELETE FROM records WHERE type = ? AND id = ?');
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      options.afterCommit?.();
      if (path !== ':memory:') {
        // Only once the file is known to be ours: a refused or failed open keeps its journal mode.
        // Settings, not state: if another connection holds the file, go on with the mode it has.
        try {
          this.db.exec('PRAGMA journal_mode = WAL');
        } catch {}
        this.db.exec('PRAGMA synchronous = NORMAL');
      }
    } catch (error) {
      this.open = false;
      this.db.close();
      throw error;
    }
    this.schemaVersion = current;
  }

  /**
   * Writes the records and their events in one transaction, with the internal
   * records: either all of it is stored or none. Returns the events, numbered in order.
   */
  put(changes: RecordChange[], ts = Date.now(), internal: InternalChange[] = []): EngineEvent[] {
    if (!this.open || changes.length + internal.length === 0) return [];
    const events: EngineEvent[] = [];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const change of changes) {
        const data = JSON.stringify(change.record);
        this.upsert.run(change.type, key(change), data);
        const { lastInsertRowid } = this.append.run(ts, change.type, data);
        // Read back through JSON so that a listener cannot alter what later ones see.
        events.push({ seq: Number(lastInsertRowid), ts, type: change.type, record: JSON.parse(data) } as EngineEvent);
      }
      for (const change of internal) {
        if (change.record === undefined) this.remove.run(change.type, change.id);
        else this.upsert.run(change.type, change.id, JSON.stringify(change.record));
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return events;
  }

  /** Every record of a type, oldest first. */
  all<T>(type: RecordChange['type'] | InternalChange['type']): T[] {
    if (!this.open) return [];
    return this.db
      .prepare('SELECT data FROM records WHERE type = ? ORDER BY rowid')
      .all(type)
      .map((row) => JSON.parse(row.data as string) as T);
  }

  /** The checkpoints with a point still pending, by an index that holds only those. */
  pendingCheckpoints(): CheckpointRecord[] {
    if (!this.open) return [];
    return this.db
      // Named: the planner would otherwise walk every checkpoint by the type, and a state has one per turn.
      .prepare(`SELECT data FROM records INDEXED BY checkpoint_pending WHERE ${PENDING_CHECKPOINT} ORDER BY CAST(id AS INTEGER)`)
      .all()
      .map((row) => JSON.parse(row.data as string) as CheckpointRecord);
  }

  /** The agents (removed ones too) whose registered place has this project or this worktree, by an index. */
  agentsIn(field: 'projectId' | 'worktreeId', value: string): AgentRecord[] {
    if (!this.open) return [];
    return this.db
      .prepare(`SELECT data FROM records WHERE type = 'agent' AND json_extract(data, '$.workspace.${field}') = ? ORDER BY rowid`)
      .all(value)
      .map((row) => JSON.parse(row.data as string) as AgentRecord);
  }

  /** The keys of every record of a type, in the order of `all`, without reading the records. */
  keys(type: RecordChange['type']): string[] {
    if (!this.open) return [];
    return this.db
      .prepare('SELECT id FROM records WHERE type = ? ORDER BY rowid')
      .all(type)
      .map((row) => row.id as string);
  }

  /** The record of a type with this key (the id, as text, for numbered ones). */
  get<T>(type: RecordChange['type'], id: string): T | undefined {
    if (!this.open) return undefined;
    const row = this.db.prepare('SELECT data FROM records WHERE type = ? AND id = ?').get(type, id);
    return row ? (JSON.parse(row.data as string) as T) : undefined;
  }

  /** @internal Rows the transcript's reads gave back; for tests. */
  rowsRead = 0;

  /** Records as the transcript's reads give them back, one by one, counted. */
  private *rows<T>(sql: string, ...params: Array<string | number | null>): Generator<T> {
    if (!this.open) return;
    for (const row of this.db.prepare(sql).iterate(...params)) {
      this.rowsRead++;
      yield JSON.parse(row.data as string) as T;
    }
  }

  /** Turns up to `upTo` whose `field` is `conversation`, the latest first. */
  private turnsBy(field: 'conversation' | 'startedIn', conversation: number, upTo: number): Generator<TurnRecord> {
    // Written as the index is: the index gives the range, and the order, by itself.
    return this.rows<TurnRecord>(
      `SELECT data FROM records WHERE type = 'turn' AND json_extract(data, '$.${field}') = ? AND CAST(id AS INTEGER) <= ? AND ${SHOWN_TURN} ORDER BY CAST(id AS INTEGER) DESC`,
      conversation,
      upTo,
    );
  }

  /**
   * The turns of conversation `conversation` (a `ConversationRecord` id) up to
   * turn `upTo`, the latest first, read one by one as they are taken: those
   * that ended in it and those that began in it and moved to another.
   */
  *turnsIn(conversation: number, upTo: number): Generator<TurnRecord> {
    const ended = this.turnsBy('conversation', conversation, upTo);
    const began = this.turnsBy('startedIn', conversation, upTo);
    try {
      let a = ended.next();
      let b = began.next();
      while (!a.done || !b.done) {
        if (b.done || (!a.done && a.value.id > b.value.id)) {
          yield a.value!;
          a = ended.next();
        } else {
          yield b.value;
          b = began.next();
        }
      }
    } finally {
      // Taken by hand, not by a loop: a reader that stops early must still let the statements go, or they hold
      // the file (a checkpoint of another connection stays busy).
      ended.return(undefined);
      began.return(undefined);
    }
  }

  /** How many turns `turnsIn` gives up to turn `upTo`: the same turns, counted in SQLite (one row comes back). */
  countTurnsIn(conversation: number, upTo: number): number {
    if (!this.open) return 0;
    let total = 0;
    for (const field of ['conversation', 'startedIn']) {
      const row = this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM records WHERE type = 'turn' AND json_extract(data, '$.${field}') = ? AND CAST(id AS INTEGER) <= ? AND ${SHOWN_TURN}`,
        )
        .get(conversation, upTo);
      total += Number(row?.n ?? 0);
    }
    return total;
  }

  /**
   * The items of turn `turn` a transcript shows (tools, plans, messages) in
   * conversation `conversation`, the latest first; no other is read. An item
   * written before the turn knew a conversation is of `fallback`, the turn's.
   */
  keptItems(turn: number, conversation: number, fallback: number | undefined): Generator<ItemRecord> {
    return this.rows<ItemRecord>(
      `SELECT data FROM records WHERE ${KEPT_ITEM} AND json_extract(data, '$.turn') = ? AND coalesce(json_extract(data, '$.conversation'), ?) = ? ORDER BY rowid DESC`,
      turn,
      fallback ?? null,
      conversation,
    );
  }

  /**
   * What turn `turn` had said and done up to item `upTo` (its texts, tools,
   * plans and the messages that went into it), the latest first: for a turn
   * that had not ended when a copy of its conversation was asked. No index
   * serves it: the items are read through, once per copy.
   */
  itemsUpTo(turn: number, upTo: number): Generator<ItemRecord> {
    return this.rows<ItemRecord>(
      `SELECT data FROM records WHERE type = 'item' AND json_extract(data, '$.turn') = ? AND CAST(id AS INTEGER) <= ? AND json_extract(data, '$.event.type') IN ('text', 'tool_use', 'plan', 'message') ORDER BY rowid DESC`,
      turn,
      upTo,
    );
  }

  /** The messages that went into turn `turn` while it ran and that have no item (no point where the agent took them in), the latest first. */
  unplacedOf(turn: number): Generator<MessageRecord> {
    return this.rows<MessageRecord>(
      `SELECT data FROM records WHERE ${STEERED} AND json_extract(data, '$.turn') = ? AND NOT EXISTS (SELECT 1 FROM records AS i WHERE i.type = 'item' AND json_extract(i.data, '$.event.type') = 'message' AND json_extract(i.data, '$.event.messageId') = CAST(records.id AS INTEGER)) ORDER BY rowid DESC`,
      turn,
    );
  }

  /** Message `id`, counted as the transcript's other reads are. */
  message(id: number): MessageRecord | undefined {
    const found = this.get<MessageRecord>('message', String(id));
    if (found) this.rowsRead++;
    return found;
  }

  /** Highest numeric id in use for a type; 0 when there is none. */
  maxId(type: RecordChange['type']): number {
    const row = this.db.prepare('SELECT MAX(CAST(id AS INTEGER)) AS max FROM records WHERE type = ?').get(type);
    return Number(row?.max ?? 0);
  }

  /** Sequence number of the latest event; 0 when nothing ever happened. */
  lastSeq(): number {
    if (!this.open) return 0;
    // Not MAX(seq): pruning must not make the numbers start over.
    const row = this.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'events'").get();
    return Number(row?.seq ?? 0);
  }

  /** Events after `seq`, in order. Undefined if some of them were already pruned. */
  eventsAfter(seq: number): EngineEvent[] | undefined {
    if (!this.open) return [];
    const oldest = this.db.prepare('SELECT MIN(seq) AS min FROM events').get()?.min;
    const kept = oldest === null || oldest === undefined ? this.lastSeq() + 1 : Number(oldest);
    if (seq < kept - 1 || (this.clearedThrough !== undefined && seq <= this.clearedThrough)) return undefined;
    return this.db
      // Only the types the contract knows: a file may hold others, left by an earlier build.
      .prepare(`SELECT seq, ts, type, data FROM events WHERE seq > ? AND type IN (${RECORD_TYPES.map(() => '?').join(', ')}) ORDER BY seq`)
      .all(seq, ...RECORD_TYPES)
      .map(
        (row) =>
          ({
            seq: Number(row.seq),
            ts: Number(row.ts),
            type: row.type,
            record: JSON.parse(row.data as string),
          }) as EngineEvent,
      );
  }

  /** Drops all but the latest `keep` events. The records are untouched. */
  prune(keep: number): void {
    if (!this.open) return;
    this.db.prepare('DELETE FROM events WHERE seq <= ?').run(this.lastSeq() - keep);
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    this.db.close();
  }
}
