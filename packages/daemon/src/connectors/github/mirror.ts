import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { git, gitTry } from '../../git';

export interface MirrorOptions {
  /** Directory that holds one bare repository per watched repo. Managed by the daemon; never a user's checkout. */
  root: string;
  /** Where to fetch "owner/name" from. Default: GitHub over HTTPS. Tests point this at a local repository. */
  remoteUrl?: (repo: string) => string;
  /** Supplies the token for private repositories. Used for the fetch only; never written to the mirror's config. */
  token?: () => Promise<string | null>;
}

export interface FetchedPullRequest {
  /** The bare mirror: a directory existing diff, area and risk code can read like any repository. */
  dir: string;
  headSha: string;
  /** Where the pull request diverged from its base branch: what its diff is measured against. */
  baseSha: string;
}

/**
 * Daemon-managed bare mirrors of watched repositories. Pull request commits
 * are fetched here so that a PR can be diffed, area-mapped and risk-scored
 * by exactly the code that handles a task. Nothing here touches a working
 * copy, and nothing is ever pushed.
 */
export class GitHubMirror {
  private readonly queue = new Map<string, Promise<unknown>>();

  constructor(private readonly options: MirrorOptions) {}

  dir(repo: string): string {
    // The name becomes a path under the mirror root, so it must not be able to climb out of it.
    const valid = /^[\w.-]+\/[\w.-]+$/.test(repo) && !repo.split('/').some((part) => /^\.+$/.test(part));
    if (!valid) throw new Error(`not an "owner/name" repository: ${repo}`);
    return join(this.options.root, `${repo}.git`);
  }

  /** Fetch a pull request's head and its base branch. `expectedHead` is the head the forge reported. */
  fetchPullRequest(repo: string, number: number, baseRef: string, expectedHead: string): Promise<FetchedPullRequest> {
    // One fetch at a time per mirror: concurrent fetches into one repository contend on its locks.
    const previous = this.queue.get(repo) ?? Promise.resolve();
    const next = previous.then(
      () => this.fetch(repo, number, baseRef, expectedHead),
      () => this.fetch(repo, number, baseRef, expectedHead),
    );
    this.queue.set(
      repo,
      next.catch(() => {}),
    );
    return next;
  }

  private async fetch(repo: string, number: number, baseRef: string, expectedHead: string): Promise<FetchedPullRequest> {
    const dir = this.dir(repo);
    const exists = await stat(dir).then(
      () => true,
      () => false,
    );
    if (!exists) {
      await mkdir(dir, { recursive: true });
      await git(dir, ['init', '--bare', '--quiet']);
    }

    const url = this.options.remoteUrl?.(repo) ?? `https://github.com/${repo}.git`;
    const headRef = `refs/proofdeck/pull/${number}/head`;
    const baseBranch = `refs/proofdeck/base/${baseRef}`;
    const fetched = await gitTry(
      dir,
      ['fetch', '--quiet', '--no-tags', '--force', url, `+refs/pull/${number}/head:${headRef}`, `+refs/heads/${baseRef}:${baseBranch}`],
      await this.authEnv(),
    );
    if (fetched.code !== 0) {
      // git's message names the remote but never the credentials, which travel in the environment.
      throw new Error(`could not fetch ${repo}#${number}: ${fetched.stderr.trim() || `exit ${fetched.code}`}`);
    }

    // The head may have moved between the poll and this fetch. Prefer the head
    // the forge reported if its commit is here; otherwise use what was fetched.
    const reported = await gitTry(dir, ['cat-file', '-e', `${expectedHead}^{commit}`]);
    const headSha = reported.code === 0 ? expectedHead : await git(dir, ['rev-parse', headRef]);
    const mergeBase = await gitTry(dir, ['merge-base', headSha, baseBranch]);
    const baseSha = mergeBase.code === 0 ? mergeBase.stdout.trim() : await git(dir, ['rev-parse', baseBranch]);
    return { dir, headSha, baseSha };
  }

  /**
   * Credentials for one git invocation, passed as configuration in the
   * environment: not on the command line (visible to other processes) and
   * not in the mirror's config file (which would persist them on disk).
   */
  private async authEnv(): Promise<NodeJS.ProcessEnv> {
    const token = await this.options.token?.();
    if (!token) return {};
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    return {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    };
  }
}
