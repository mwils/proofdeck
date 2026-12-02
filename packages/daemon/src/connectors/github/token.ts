import { execFile } from 'node:child_process';

/** Runs `gh auth token`. Its output is the token, so it is returned and never logged. */
function ghAuthToken(): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('gh', ['auth', 'token'], { timeout: 10_000, encoding: 'utf8' }, (error, stdout) => {
      // The error carries no stdout, only the exit status and stderr.
      if (error) reject(new Error('gh auth token failed'));
      else resolve(stdout);
    });
  });
}

/** PROOFDECK_GITHUB_TOKEN, else GITHUB_TOKEN, else `gh auth token`. null when none is available. */
export async function resolveGitHubToken(
  env: NodeJS.ProcessEnv = process.env,
  gh: () => Promise<string> = ghAuthToken,
): Promise<string | null> {
  const fromEnv = env.PROOFDECK_GITHUB_TOKEN?.trim() || env.GITHUB_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  try {
    return (await gh()).trim() || null;
  } catch {
    // gh missing, not logged in, or timed out: all mean "no token".
    return null;
  }
}
