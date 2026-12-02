import { execFile } from 'node:child_process';

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Run git and report the exit code rather than throwing. */
export function gitTry(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      { cwd, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env } },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        resolve({ code, stdout, stderr: stderr || (error && code === 1 ? error.message : '') });
      },
    );
  });
}

/** Run git, returning trimmed stdout, and throw with git's own message on failure. */
export async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  const result = await gitTry(cwd, args, env);
  if (result.code !== 0) {
    throw new Error(`git ${args[0]} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
  }
  return result.stdout.trim();
}

/** `-c` flags that give git an identity when the user has not configured one. */
export async function identityArgs(cwd: string): Promise<string[]> {
  const [name, email] = await Promise.all([
    gitTry(cwd, ['config', 'user.name']),
    gitTry(cwd, ['config', 'user.email']),
  ]);
  return [
    ...(name.stdout.trim() ? [] : ['-c', 'user.name=proofdeck']),
    ...(email.stdout.trim() ? [] : ['-c', 'user.email=proofdeck@localhost']),
  ];
}

/** Path of the worktree that has `branch` checked out, if any. */
export async function checkedOutAt(repo: string, branch: string): Promise<string | null> {
  const listing = await git(repo, ['worktree', 'list', '--porcelain']);
  let current: string | null = null;
  for (const line of listing.split('\n')) {
    if (line.startsWith('worktree ')) current = line.slice('worktree '.length);
    else if (line === `branch refs/heads/${branch}`) return current;
  }
  return null;
}
