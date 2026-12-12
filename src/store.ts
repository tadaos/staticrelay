import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { EngineEvent, RecordChange } from './types.ts';

const key = (change: RecordChange): string =>
  change.type === 'agent'
    ? change.record.name
    : change.type === 'commands'
      ? change.record.agent
      : String(change.record.id);

/**
 * Durable state of an engine: the latest version of every record, plus a log
 * of the changes in the order they happened. The records are the truth; the
 * log exists for clients to catch up and may be pruned.
 */
export class Store {
  private readonly db: DatabaseSync;
  private readonly upsert: StatementSync;
  private readonly append: StatementSync;
  private open = true;

  /** Without a path the state lives in memory and ends with the process. */
  constructor(path = ':memory:') {
    this.db = new DatabaseSync(path);
    if (path !== ':memory:') this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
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
    `);
    // Updating in place keeps the row where it was, so records read back in creation order.
    this.upsert = this.db.prepare(
      'INSERT INTO records (type, id, data) VALUES (?, ?, ?) ON CONFLICT (type, id) DO UPDATE SET data = excluded.data',
    );
    this.append = this.db.prepare('INSERT INTO events (ts, type, data) VALUES (?, ?, ?)');
  }

  /**
   * Writes the records and their events in one transaction: either all of it
   * is stored or none. Returns the events, numbered in order.
   */
  put(changes: RecordChange[], ts = Date.now()): EngineEvent[] {
    if (!this.open || changes.length === 0) return [];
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
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return events;
  }

  /** Every record of a type, oldest first. */
  all<T>(type: RecordChange['type']): T[] {
    if (!this.open) return [];
    return this.db
      .prepare('SELECT data FROM records WHERE type = ? ORDER BY rowid')
      .all(type)
      .map((row) => JSON.parse(row.data as string) as T);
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
    if (seq < kept - 1) return undefined;
    return this.db
      .prepare('SELECT seq, ts, type, data FROM events WHERE seq > ? ORDER BY seq')
      .all(seq)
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
