import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppStarterSchema, type AppFiles, type AppStarter } from '@proofdeck/shared';
import { readBundle } from './installApp';

/** The manifest that makes a folder a starter. A dotfile, so it is never part of the bundle. */
export const STARTER_MANIFEST = '.starter.json';

/** The repository's examples/apps, next to this package. */
export const DEFAULT_STARTERS_DIR = fileURLToPath(new URL('../../../examples/apps/', import.meta.url));

/**
 * The ready-made apps proofdeck ships with: each folder under `dir` that
 * holds a .starter.json and an index.html. Read from disk on every call, so
 * editing an example shows up without a restart; installing one copies its
 * files into the bundle store like any other version.
 */
export class AppStarters {
  constructor(private readonly dir: string = DEFAULT_STARTERS_DIR) {}

  list(): AppStarter[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => {
        const starter = this.read(entry.name);
        return starter ? [starter] : [];
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The starter and its files, or null if there is no such starter. */
  get(id: string): { starter: AppStarter; files: AppFiles } | null {
    const starter = this.list().find((candidate) => candidate.id === id);
    return starter ? { starter, files: readBundle(join(this.dir, id)) } : null;
  }

  private read(id: string): AppStarter | null {
    const folder = join(this.dir, id);
    const manifest = join(folder, STARTER_MANIFEST);
    if (!existsSync(manifest) || !existsSync(join(folder, 'index.html'))) return null;
    try {
      const parsed = AppStarterSchema.safeParse({ id, ...(JSON.parse(readFileSync(manifest, 'utf8')) as object) });
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }
}
