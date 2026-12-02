import Database from 'better-sqlite3';
import { EventInputSchema, EventSchema, subjectOf, type Event, type EventInput } from '@proofdeck/shared';

interface Row {
  seq: number;
  ts: string;
  payload: string;
}

export type EventListener = (event: Event) => void;

/**
 * Append-only event log in SQLite. seq is the total order across all tasks.
 * Triggers reject UPDATE and DELETE, so the log cannot be rewritten even by
 * code that gets hold of the database handle.
 */
export class EventStore {
  private readonly db: Database.Database;
  private readonly listeners = new Set<EventListener>();
  private readonly insert: Database.Statement<[string, string, string, string]>;

  constructor(
    path: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        seq     INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        type    TEXT NOT NULL,
        ts      TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS events_by_task ON events (task_id, seq);
      CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
        BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
      CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
        BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
    `);
    this.insert = this.db.prepare(
      'INSERT INTO events (task_id, type, ts, payload) VALUES (?, ?, ?, ?)',
    );
  }

  /** Validate, persist, then notify subscribers. Returns the stored event. */
  append(input: EventInput): Event {
    const body = EventInputSchema.parse(input);
    const ts = this.now().toISOString();
    const { lastInsertRowid } = this.insert.run(subjectOf(body), body.type, ts, JSON.stringify(body));
    const event: Event = { ...body, seq: Number(lastInsertRowid), ts };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        // The event is already durable; one bad subscriber must not fail the write.
        console.error('event listener failed', error);
      }
    }
    return event;
  }

  /**
   * Events in seq order, optionally for one subject (a task id or a change id:
   * the `task_id` column holds either) and/or with seq > afterSeq.
   */
  read(taskId?: string, afterSeq = 0): Event[] {
    const rows = (
      taskId === undefined
        ? this.db
            .prepare('SELECT seq, ts, payload FROM events WHERE seq > ? ORDER BY seq')
            .all(afterSeq)
        : this.db
            .prepare(
              'SELECT seq, ts, payload FROM events WHERE task_id = ? AND seq > ? ORDER BY seq',
            )
            .all(taskId, afterSeq)
    ) as Row[];
    return rows.map((row) =>
      EventSchema.parse({ ...(JSON.parse(row.payload) as object), seq: row.seq, ts: row.ts }),
    );
  }

  /** Called synchronously after each append. Returns an unsubscribe function. */
  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  close(): void {
    this.listeners.clear();
    this.db.close();
  }
}
