import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AgentReport } from '@proofdeck/shared';
import { formatReport } from './report';

/** Test support: throwaway git repositories and small helpers. Not used by the daemon itself. */

export interface TempRepo {
  /** The "user's working copy". */
  path: string;
  /** A sibling directory to hold task worktrees. */
  worktreeRoot: string;
  git(...args: string[]): string;
  write(file: string, content: string): void;
  commit(message: string): string;
  cleanup(): void;
}

export function makeRepo(files: Record<string, string> = { 'README.md': '# demo\n' }): TempRepo {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'proofdeck-repo-')));
  const path = join(root, 'repo');
  mkdirSync(path);
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file: string, content: string) => {
    mkdirSync(dirname(join(path, file)), { recursive: true });
    writeFileSync(join(path, file), content);
  };
  const commit = (message: string) => {
    git('add', '-A');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };

  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  for (const [file, content] of Object.entries(files)) write(file, content);
  commit('initial');

  return {
    path,
    worktreeRoot: join(root, 'worktrees'),
    git,
    write,
    commit,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export const report = (over: Partial<AgentReport> = {}): string =>
  formatReport({ summary: 'Did the thing.', assumptions: [], uncertainties: [], ...over });

export async function waitFor(condition: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A promise with its resolver, for holding a fake agent mid-turn. */
export function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}
