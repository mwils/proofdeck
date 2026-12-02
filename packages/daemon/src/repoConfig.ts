import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { AreaMapSchema } from '@proofdeck/shared';
import { gitTry } from './git';

export const REPO_CONFIG_PATH = '.proofdeck/config.json';

/**
 * Per-repo settings, committed in the repo at .proofdeck/config.json:
 *
 *   {
 *     "setup":  ["pnpm install --frozen-lockfile"],
 *     "checks": ["pnpm test", "pnpm lint"],
 *     "areas":  { "auth": ["src/auth/**"], "ci": [".github/**"] }
 *   }
 *
 * setup runs once in a new worktree (which starts without installed
 * dependencies). checks run before the agent starts and after it finishes.
 * areas names the system areas that paths belong to (see areas.ts in shared).
 */
export const RepoConfigSchema = z.object({
  setup: z.array(z.string().min(1)).default([]),
  checks: z.array(z.string().min(1)).default([]),
  areas: AreaMapSchema.default({}),
});
export type RepoConfig = z.infer<typeof RepoConfigSchema>;

export interface LoadedConfig extends RepoConfig {
  /** Set when the file exists but could not be used. */
  error: string | null;
}

const EMPTY: LoadedConfig = { setup: [], checks: [], areas: {}, error: null };

function parse(raw: string): LoadedConfig {
  try {
    return { ...RepoConfigSchema.parse(JSON.parse(raw)), error: null };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ...EMPTY, error: `${REPO_CONFIG_PATH} is invalid: ${detail}` };
  }
}

/** The config as it is on disk in a worktree. */
export async function loadRepoConfig(worktreePath: string): Promise<LoadedConfig> {
  try {
    return parse(await readFile(join(worktreePath, REPO_CONFIG_PATH), 'utf8'));
  } catch {
    return EMPTY;
  }
}

/** The config as committed at `commit`, which an agent working in a worktree cannot alter. */
export async function loadRepoConfigAt(repoPath: string, commit: string): Promise<LoadedConfig> {
  const file = await gitTry(repoPath, ['show', `${commit}:${REPO_CONFIG_PATH}`]);
  return file.code === 0 ? parse(file.stdout) : EMPTY;
}
