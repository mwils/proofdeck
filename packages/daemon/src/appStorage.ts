import Database from 'better-sqlite3';
import { MAX_APP_STORAGE_BYTES, MAX_APP_STORAGE_VALUE_BYTES, type AppStorageOp } from '@proofdeck/shared';
import { TaskError } from './taskManager';

/**
 * Each app's own key-value store, in the same SQLite file as the event log.
 *
 * This is the one place proofdeck keeps state that is not an event: it is the
 * app's private data, not proofdeck's, and an app may write it on every
 * keystroke, which would bury the audit trail. An app can only reach its own
 * keys: the app id comes from the page hosting it, never from the app.
 */
export class AppStorage {
  private readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS app_kv (
        app_id TEXT NOT NULL,
        key    TEXT NOT NULL,
        value  TEXT NOT NULL,
        PRIMARY KEY (app_id, key)
      );
    `);
  }

  run(appId: string, op: AppStorageOp): unknown {
    switch (op.op) {
      case 'get': {
        const row = this.db.prepare('SELECT value FROM app_kv WHERE app_id = ? AND key = ?').get(appId, op.key) as
          | { value: string }
          | undefined;
        return row ? (JSON.parse(row.value) as unknown) : null;
      }
      case 'set': {
        const value = JSON.stringify(op.value);
        const bytes = Buffer.byteLength(value);
        if (bytes > MAX_APP_STORAGE_VALUE_BYTES) {
          throw new TaskError(400, `The value is ${bytes} bytes; at most ${MAX_APP_STORAGE_VALUE_BYTES} are allowed`);
        }
        const others = this.db
          .prepare('SELECT COALESCE(SUM(LENGTH(CAST(value AS BLOB))), 0) AS total FROM app_kv WHERE app_id = ? AND key != ?')
          .get(appId, op.key) as { total: number };
        if (others.total + bytes > MAX_APP_STORAGE_BYTES) {
          throw new TaskError(400, `The app's storage would exceed ${MAX_APP_STORAGE_BYTES} bytes`);
        }
        this.db
          .prepare('INSERT INTO app_kv (app_id, key, value) VALUES (?, ?, ?) ON CONFLICT (app_id, key) DO UPDATE SET value = excluded.value')
          .run(appId, op.key, value);
        return null;
      }
      case 'delete':
        this.db.prepare('DELETE FROM app_kv WHERE app_id = ? AND key = ?').run(appId, op.key);
        return null;
      case 'keys': {
        const rows = this.db.prepare('SELECT key FROM app_kv WHERE app_id = ? ORDER BY key').all(appId) as { key: string }[];
        const prefix = op.prefix ?? '';
        return rows.map((row) => row.key).filter((key) => key.startsWith(prefix));
      }
    }
  }

  close(): void {
    this.db.close();
  }
}
