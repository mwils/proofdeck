import { createHash } from 'node:crypto';

/** One request FakeGitHub received. Header names are lower-case. */
export interface FakeRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** The status FakeGitHub answered with; 0 for a simulated network error. */
  status: number;
}

export interface FakePullRequestInit {
  number: number;
  author: string;
  headSha: string;
  title?: string;
  baseRef?: string;
  baseSha?: string;
  requestedReviewers?: string[];
  draft?: boolean;
}

export type FakeReviewState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING';

export interface FakeReviewInit {
  id: number;
  reviewer: string;
  state: FakeReviewState;
  /** Defaults to the PR's current head. */
  commitId?: string | null;
}

export interface FakeCheckRun {
  name: string;
  status: 'queued' | 'in_progress' | 'completed';
  conclusion?: 'success' | 'failure' | 'neutral' | 'cancelled' | 'skipped' | 'timed_out' | 'action_required' | null;
}

export interface FakeStatus {
  context: string;
  state: 'pending' | 'success' | 'failure' | 'error';
}

/** A canned failure for the next request(s). */
export type FakeFailure =
  | { kind: 'network'; message?: string }
  | { kind: 'status'; status: number }
  | { kind: 'malformed' };

export interface FakeGitHubOptions {
  /** Base URL the fake answers on. Default https://api.github.com */
  apiUrl?: string;
  /** Clock for rate-limit reset times. Default Date.now. */
  now?: () => number;
  /** Largest page served, whatever per_page asks for. Lower it to exercise pagination. Default 100. */
  maxPerPage?: number;
}

interface PullRecord {
  number: number;
  title: string;
  author: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
  draft: boolean;
  requestedReviewers: string[];
  state: 'open' | 'closed';
  mergeSha: string | null;
  mergedAt: string | null;
  reviews: { id: number; reviewer: string; state: FakeReviewState; commitId: string | null }[];
}

interface RepoRecord {
  pulls: Map<number, PullRecord>;
  checkRuns: Map<string, FakeCheckRun[]>;
  statuses: Map<string, FakeStatus[]>;
}

/** A route's answer: a plain body, or a list to paginate (wrapped in an object for some endpoints). */
type Routed = { body: unknown } | { items: unknown[]; wrap: (page: unknown[]) => unknown };
const list = (items: unknown[], wrap: (page: unknown[]) => unknown = (page) => page): Routed => ({ items, wrap });

type Limit = { kind: 'primary'; resetAt: number } | { kind: 'secondary'; retryAfterSeconds: number };

/**
 * An in-memory GitHub for tests: holds repos and pull requests, and serves them
 * through a `fetch` that behaves like the REST API (ETags and 304s, Link
 * pagination, rate-limit responses, auth check). Pass `github.fetch` as the
 * connector's `fetch`; inspect `github.requests` afterwards.
 *
 *   const github = new FakeGitHub().requireToken('t0k3n');
 *   github.addPullRequest('acme/app', { number: 1, author: 'alice', headSha: 'h1', requestedReviewers: ['me'] });
 *   github.setCheckRuns('acme/app', 'h1', [{ name: 'ci', status: 'completed', conclusion: 'success' }]);
 *   const connector = new GitHubConnector({ repos: ['acme/app'], login: 'me', token: async () => 't0k3n', fetch: github.fetch });
 *
 * Every mutator returns `this`, and repos are created on first use.
 */
export class FakeGitHub {
  /** Every request received, in order. */
  readonly requests: FakeRequest[] = [];
  private readonly repos = new Map<string, RepoRecord>();
  private readonly apiUrl: string;
  private readonly now: () => number;
  private readonly maxPerPage: number;
  private token: string | null = null;
  /** Canned answers for the next requests, in order; `pass` answers normally. */
  private readonly queued: ({ limit: Limit } | { failure: FakeFailure } | { pass: true })[] = [];

  constructor(options: FakeGitHubOptions = {}) {
    this.apiUrl = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    this.now = options.now ?? Date.now;
    this.maxPerPage = options.maxPerPage ?? 100;
  }

  /** Answer 401 unless the request carries `Authorization: Bearer <token>` (or `token <token>`). */
  requireToken(token: string): this {
    this.token = token;
    return this;
  }

  addRepo(repo: string): this {
    this.repo(repo);
    return this;
  }

  addPullRequest(repo: string, init: FakePullRequestInit): this {
    this.repo(repo).pulls.set(init.number, {
      number: init.number,
      title: init.title ?? `Pull request ${init.number}`,
      author: init.author,
      baseRef: init.baseRef ?? 'main',
      baseSha: init.baseSha ?? 'base0',
      headSha: init.headSha,
      draft: init.draft ?? false,
      requestedReviewers: [...(init.requestedReviewers ?? [])],
      state: 'open',
      mergeSha: null,
      mergedAt: null,
      reviews: [],
    });
    return this;
  }

  /** A push to the PR branch (and optionally a new base). */
  setHead(repo: string, number: number, headSha: string, baseSha?: string): this {
    const pr = this.pull(repo, number);
    pr.headSha = headSha;
    if (baseSha !== undefined) pr.baseSha = baseSha;
    return this;
  }

  requestReviewers(repo: string, number: number, ...logins: string[]): this {
    const pr = this.pull(repo, number);
    for (const login of logins) if (!pr.requestedReviewers.includes(login)) pr.requestedReviewers.push(login);
    return this;
  }

  removeReviewers(repo: string, number: number, ...logins: string[]): this {
    const pr = this.pull(repo, number);
    pr.requestedReviewers = pr.requestedReviewers.filter((login) => !logins.includes(login));
    return this;
  }

  /** Like GitHub, a submitted (non-pending) review clears the reviewer's request. */
  addReview(repo: string, number: number, review: FakeReviewInit): this {
    const pr = this.pull(repo, number);
    pr.reviews.push({
      id: review.id,
      reviewer: review.reviewer,
      state: review.state,
      commitId: review.commitId === undefined ? pr.headSha : review.commitId,
    });
    if (review.state !== 'PENDING') pr.requestedReviewers = pr.requestedReviewers.filter((l) => l !== review.reviewer);
    return this;
  }

  /** Replace the check runs reported for a commit. */
  setCheckRuns(repo: string, sha: string, runs: FakeCheckRun[]): this {
    this.repo(repo).checkRuns.set(sha, runs.map((run) => ({ ...run })));
    return this;
  }

  /** Replace the legacy commit statuses reported for a commit. */
  setStatuses(repo: string, sha: string, statuses: FakeStatus[]): this {
    this.repo(repo).statuses.set(sha, statuses.map((status) => ({ ...status })));
    return this;
  }

  merge(repo: string, number: number, mergeSha = `merge-${number}`): this {
    const pr = this.pull(repo, number);
    pr.state = 'closed';
    pr.mergeSha = mergeSha;
    pr.mergedAt = new Date(this.now()).toISOString();
    return this;
  }

  close(repo: string, number: number): this {
    this.pull(repo, number).state = 'closed';
    return this;
  }

  /**
   * The next `count` requests get a rate-limit response. Primary: 403 with
   * x-ratelimit-remaining 0 and x-ratelimit-reset (epoch seconds, default a
   * minute from now). Secondary: 403 with retry-after.
   */
  rateLimitNext(
    count = 1,
    limit: { kind?: 'primary'; resetAt?: number } | { kind: 'secondary'; retryAfterSeconds?: number } = {},
  ): this {
    const resolved: Limit =
      limit.kind === 'secondary'
        ? { kind: 'secondary', retryAfterSeconds: limit.retryAfterSeconds ?? 60 }
        : { kind: 'primary', resetAt: limit.resetAt ?? Math.ceil(this.now() / 1000) + 60 };
    for (let i = 0; i < count; i += 1) this.queued.push({ limit: resolved });
    return this;
  }

  /** The next `count` requests fail as described. Queued after any earlier rate limits or failures. */
  failNext(failure: FakeFailure, count = 1): this {
    for (let i = 0; i < count; i += 1) this.queued.push({ failure });
    return this;
  }

  /** Answer the next `count` requests normally before any rate limit or failure queued after this. */
  passNext(count: number): this {
    for (let i = 0; i < count; i += 1) this.queued.push({ pass: true });
    return this;
  }

  clearRequests(): this {
    this.requests.length = 0;
    return this;
  }

  /** Behaves like the global fetch against the GitHub API. */
  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key] = value;
    });
    const record: FakeRequest = { method: request.method, url: request.url, headers, status: 0 };
    this.requests.push(record);
    const response = this.respond(request, headers);
    if (response instanceof Error) throw response;
    record.status = response.status;
    return Promise.resolve(response);
  };

  private respond(request: Request, headers: Record<string, string>): Response | Error {
    const quota = { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999', 'x-ratelimit-reset': String(Math.ceil(this.now() / 1000) + 3600) };
    const next = this.queued.shift();
    if (next && 'limit' in next) {
      return next.limit.kind === 'primary'
        ? json(403, { message: 'API rate limit exceeded' }, { ...quota, 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(next.limit.resetAt) })
        : json(403, { message: 'You have exceeded a secondary rate limit.' }, { 'retry-after': String(next.limit.retryAfterSeconds) });
    }
    if (next && 'failure' in next) {
      const failure = next.failure;
      if (failure.kind === 'network') return new TypeError(failure.message ?? 'fetch failed');
      if (failure.kind === 'malformed') return new Response('{"oops": not json', { status: 200, headers: { 'content-type': 'application/json' } });
      return json(failure.status, { message: 'Simulated failure' }, quota);
    }

    if (this.token !== null) {
      const auth = headers.authorization ?? '';
      if (auth !== `Bearer ${this.token}` && auth !== `token ${this.token}`) return json(401, { message: 'Bad credentials' });
    }
    if (request.method !== 'GET') return json(404, { message: 'Not Found' }, quota);

    const url = new URL(request.url);
    if (url.origin !== new URL(this.apiUrl).origin) return json(404, { message: 'Not Found' });
    const routed = this.route(url);
    if (!routed) return json(404, { message: 'Not Found' }, quota);

    let body: unknown;
    let link: string | null = null;
    if ('items' in routed) {
      const perPage = Math.min(Number(url.searchParams.get('per_page') ?? 30) || 30, this.maxPerPage);
      const page = Math.max(1, Number(url.searchParams.get('page') ?? 1) || 1);
      body = routed.wrap(routed.items.slice((page - 1) * perPage, page * perPage));
      if (page * perPage < routed.items.length) {
        const nextUrl = new URL(url);
        nextUrl.searchParams.set('page', String(page + 1));
        link = `<${nextUrl.toString()}>; rel="next"`;
      }
    } else {
      body = routed.body;
    }

    const text = JSON.stringify(body);
    const etag = `W/"${createHash('sha1').update(text).update(link ?? '').digest('hex')}"`;
    const extra: Record<string, string> = { ...quota, etag };
    if (link) extra.link = link;
    if (headers['if-none-match'] === etag) return new Response(null, { status: 304, headers: extra });
    return new Response(text, { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', ...extra } });
  }

  private route(url: URL): Routed | null {
    const parts = url.pathname.slice(new URL(this.apiUrl).pathname.replace(/\/$/, '').length).split('/').filter(Boolean).map(decodeURIComponent);
    if (parts[0] !== 'repos' || parts.length < 4) return null;
    const repoName = `${parts[1]}/${parts[2]}`;
    const repo = this.repos.get(repoName);
    if (!repo) return null;
    const [, , , section, id, sub] = parts;

    if (section === 'pulls' && id === undefined) {
      const state = url.searchParams.get('state') ?? 'open';
      const pulls = [...repo.pulls.values()].filter((pr) => state === 'all' || pr.state === state);
      // GitHub's default order: newest first.
      return list(pulls.sort((a, b) => b.number - a.number).map((pr) => this.pullJson(repoName, pr)));
    }
    if (section === 'pulls' && id !== undefined) {
      const pr = repo.pulls.get(Number(id));
      if (!pr) return null;
      if (sub === undefined && parts.length === 5) return { body: { ...this.pullJson(repoName, pr), merged: pr.mergeSha !== null } };
      if (sub === 'reviews' && parts.length === 6) {
        return list(
          pr.reviews.map((review) => ({
            id: review.id,
            user: { login: review.reviewer },
            state: review.state,
            commit_id: review.commitId,
          })),
        );
      }
      return null;
    }
    if (section === 'commits' && id !== undefined && parts.length === 6) {
      if (sub === 'check-runs') {
        const runs = (repo.checkRuns.get(id) ?? []).map((run, index) => ({
          id: index + 1,
          name: run.name,
          head_sha: id,
          status: run.status,
          conclusion: run.conclusion ?? null,
        }));
        return list(runs, (page) => ({ total_count: runs.length, check_runs: page }));
      }
      if (sub === 'status') {
        const statuses = repo.statuses.get(id) ?? [];
        const states = statuses.map((status) => status.state);
        const state = states.some((s) => s === 'failure' || s === 'error')
          ? 'failure'
          : states.length === 0 || states.includes('pending')
            ? 'pending'
            : 'success';
        return list(statuses, (page) => ({ state, sha: id, total_count: statuses.length, statuses: page }));
      }
    }
    return null;
  }

  private pullJson(repo: string, pr: PullRecord): Record<string, unknown> {
    return {
      number: pr.number,
      title: pr.title,
      html_url: `https://github.com/${repo}/pull/${pr.number}`,
      state: pr.state,
      draft: pr.draft,
      user: { login: pr.author },
      base: { ref: pr.baseRef, sha: pr.baseSha },
      head: { ref: `branch-${pr.number}`, sha: pr.headSha },
      requested_reviewers: pr.requestedReviewers.map((login) => ({ login })),
      requested_teams: [],
      merged_at: pr.mergedAt,
      merge_commit_sha: pr.mergeSha,
    };
  }

  private repo(name: string): RepoRecord {
    let repo = this.repos.get(name);
    if (!repo) {
      repo = { pulls: new Map(), checkRuns: new Map(), statuses: new Map() };
      this.repos.set(name, repo);
    }
    return repo;
  }

  private pull(repo: string, number: number): PullRecord {
    const pr = this.repos.get(repo)?.pulls.get(number);
    if (!pr) throw new Error(`FakeGitHub: no pull request ${repo}#${number}`);
    return pr;
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
}
