import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import type { AppFiles } from '@proofdeck/shared';

/**
 * The files of every app version, content-addressed, in the same SQLite file
 * as the event log. Events refer to a bundle by its hash. Like the log, a
 * bundle is never changed or removed once stored: triggers refuse it.
 */
export class BundleStore {
  private readonly db: Database.Database;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS app_bundle_files (
        hash    TEXT NOT NULL,
        path    TEXT NOT NULL,
        content BLOB NOT NULL,
        PRIMARY KEY (hash, path)
      );
      CREATE TRIGGER IF NOT EXISTS app_bundle_files_no_update BEFORE UPDATE ON app_bundle_files
        BEGIN SELECT RAISE(ABORT, 'app bundles are immutable'); END;
      CREATE TRIGGER IF NOT EXISTS app_bundle_files_no_delete BEFORE DELETE ON app_bundle_files
        BEGIN SELECT RAISE(ABORT, 'app bundles are immutable'); END;
    `);
  }

  /** Store a bundle (once: storing the same files again is a no-op) and return its hash. */
  put(files: AppFiles): string {
    const hash = bundleHash(files);
    const insert = this.db.prepare('INSERT OR IGNORE INTO app_bundle_files (hash, path, content) VALUES (?, ?, ?)');
    this.db.transaction(() => {
      for (const [path, content] of Object.entries(files)) insert.run(hash, path, Buffer.from(content, 'utf8'));
    })();
    return hash;
  }

  /** One file of a stored bundle, or null when there is no such bundle or file. */
  file(hash: string, path: string): Buffer | null {
    const row = this.db.prepare('SELECT content FROM app_bundle_files WHERE hash = ? AND path = ?').get(hash, path) as
      | { content: Buffer }
      | undefined;
    return row?.content ?? null;
  }

  /** Every file of a bundle, as text. Empty when the bundle is unknown. */
  files(hash: string): AppFiles {
    const rows = this.db.prepare('SELECT path, content FROM app_bundle_files WHERE hash = ? ORDER BY path').all(hash) as {
      path: string;
      content: Buffer;
    }[];
    return Object.fromEntries(rows.map((row) => [row.path, row.content.toString('utf8')]));
  }

  close(): void {
    this.db.close();
  }
}

/**
 * sha256 over the sorted (path, sha256 of content) pairs. The same files give
 * the same hash whatever order they were listed in.
 */
export function bundleHash(files: AppFiles): string {
  const entries = Object.entries(files)
    .map(([path, content]) => [path, createHash('sha256').update(content, 'utf8').digest('hex')] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}
