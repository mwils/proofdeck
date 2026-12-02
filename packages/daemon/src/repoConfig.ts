import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

export const REPO_CONFIG_PATH = '.proofdeck/config.json';

/**
 * Per-repo settings, committed in the repo at .proofdeck/config.json:
 *
 *   {
 *     "setup":  ["pnpm install --frozen-lockfile"],
 *     "checks": ["pnpm test", "pnpm lint"]
 *   }
 *
 * setup runs once in a new worktree (which starts without installed
 * dependencies). checks run before the agent starts and after it finishes.
 */
export const RepoConfigSchema = z.object({
  setup: z.array(z.string().min(1)).default([]),
  checks: z.array(z.string().min(1)).default([]),
});
export type RepoConfig = z.infer<typeof RepoConfigSchema>;

export interface LoadedConfig extends RepoConfig {
  /** Set when the file exists but could not be used. */
  error: string | null;
}

export async function loadRepoConfig(worktreePath: string): Promise<LoadedConfig> {
  let raw: string;
  try {
    raw = await readFile(join(worktreePath, REPO_CONFIG_PATH), 'utf8');
  } catch {
    return { setup: [], checks: [], error: null };
  }
  try {
    return { ...RepoConfigSchema.parse(JSON.parse(raw)), error: null };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { setup: [], checks: [], error: `${REPO_CONFIG_PATH} is invalid: ${detail}` };
  }
}
