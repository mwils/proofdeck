import { z } from 'zod';
import { pullRequestChangeId, type EventInput, type PullRequestState, type ReviewState, type State } from '@proofdeck/shared';
import type { Connector } from '../connector';

export interface GitHubConnectorOptions {
  /** "owner/name" repositories to watch. */
  repos: string[];
  /** The local user's GitHub login: whose review requests and authored PRs matter. */
  login: string;
  /** Supplies the token on demand. Never stored anywhere but memory. */
  token: () => Promise<string>;
  fetch?: typeof fetch;
  apiUrl?: string;
  now?: () => number;
  /** Default console.warn. Never given the token. */
  log?: (line: string) => void;
}

// Response shapes: only the fields we read. Zod strips the rest, which also keeps the ETag cache small.
const LoginSchema = z.object({ login: z.string().min(1) });
const PullSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  html_url: z.string().min(1),
  state: z.string(),
  draft: z.boolean().nullish(),
  user: LoginSchema.nullable(),
  base: z.object({ ref: z.string().min(1), sha: z.string().min(1) }),
  head: z.object({ sha: z.string().min(1) }),
  requested_reviewers: z.array(LoginSchema).nullish(),
  merged: z.boolean().nullish(),
  merged_at: z.string().nullish(),
  merge_commit_sha: z.string().nullish(),
});
type Pull = z.infer<typeof PullSchema>;
const ReviewSchema = z.object({
  id: z.number().int(),
  user: LoginSchema.nullable(),
  state: z.string(),
  commit_id: z.string().nullish(),
});
const CheckRunsSchema = z.object({
  check_runs: z.array(z.object({ status: z.string(), conclusion: z.string().nullish() })),
});
const CombinedStatusSchema = z.object({ statuses: z.array(z.object({ state: z.string() })) });

const REVIEW_STATES: Record<string, ReviewState> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes_requested',
  COMMENTED: 'commented',
  DISMISSED: 'dismissed',
};
const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);
/** A deleted GitHub account is shown as "ghost"; reuse that rather than drop the event. */
const GHOST = 'ghost';
const MAX_PAGES = 50;
const MAX_CACHE_ENTRIES = 2000;
/** GitHub's advice when a limit response says nothing about when to retry. */
const DEFAULT_RETRY_MS = 60_000;

/** Stop all requests until `until` (epoch ms). Never escapes poll(). */
class RateLimited extends Error {
  constructor(readonly until: number) {
    super('rate limited');
  }
}

/** A failed request. The message names method, path and status only: never headers or bodies. */
class GitHubRequestError extends Error {}

interface CacheEntry {
  etag: string;
  data: unknown;
  next: string | null;
}

type Checks = NonNullable<PullRequestState['checks']>;

/**
 * Watches GitHub pull requests through the REST API, read-only (GET only),
 * and turns what it sees into pull request events relative to the folded state.
 * Holds no memory that matters for correctness: the only in-process state is
 * an ETag cache and a rate-limit pause, both safe to lose on restart.
 */
export class GitHubConnector implements Connector {
  readonly name = 'github';
  private readonly repos: string[];
  private readonly login: string;
  private readonly token: () => Promise<string>;
  private readonly fetchImpl: typeof fetch;
  private readonly apiUrl: string;
  private readonly apiOrigin: string;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly cache = new Map<string, CacheEntry>();
  private blockedUntil = 0;

  constructor(options: GitHubConnectorOptions) {
    for (const repo of options.repos) {
      if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new Error(`github: repo must be "owner/name", got "${repo}"`);
    }
    this.repos = [...options.repos];
    this.login = options.login;
    this.token = options.token;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.apiUrl = (options.apiUrl ?? 'https://api.github.com').replace(/\/+$/, '');
    this.apiOrigin = new URL(this.apiUrl).origin;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line) => console.warn(line));
  }

  async poll(known: State): Promise<EventInput[]> {
    if (this.now() < this.blockedUntil) return [];
    let token: string;
    try {
      token = await this.token();
    } catch {
      // The supplier's error could say anything; do not pass it on.
      throw new Error('github: could not obtain a token');
    }
    const scrub = (text: string) => (token ? text.split(token).join('[redacted]') : text);
    try {
      return await this.round(known, token, scrub);
    } catch (error) {
      // No `cause`: the original error could carry the token in its message or properties.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(scrub(`github: ${messageOf(error)}`));
    }
  }

  private async round(known: State, token: string, scrub: (text: string) => string): Promise<EventInput[]> {
    const events: EventInput[] = [];
    let failures = 0;
    const failed = (error: unknown) => {
      if (error instanceof RateLimited) throw error;
      failures += 1;
      this.log(scrub(`github: ${messageOf(error)}`));
    };

    try {
      for (const repo of this.repos) {
        let open: Pull[];
        try {
          open = await this.listOpen(token, scrub, repo);
        } catch (error) {
          failed(error);
          continue;
        }

        // Each unit yields every event for one pull request, or nothing: a PR is never half-observed.
        const units: (() => Promise<EventInput[]>)[] = [];
        const openNumbers = new Set<number>();
        for (const pr of open) {
          openNumbers.add(pr.number);
          const prior = known.pullRequests[pullRequestChangeId(repo, pr.number)];
          // A known PR that is merged or closed stays so; the schema has no reopen event.
          if (prior ? prior.status !== 'open' : !this.wants(pr)) continue;
          units.push(() => this.pullRequestEvents(token, scrub, repo, pr, prior));
        }
        for (const prior of Object.values(known.pullRequests)) {
          if (prior.repo !== repo || prior.status !== 'open' || openNumbers.has(prior.number)) continue;
          units.push(() => this.endEvents(token, scrub, repo, prior));
        }

        for (const unit of units) {
          try {
            events.push(...(await unit()));
          } catch (error) {
            failed(error);
          }
        }
      }
    } catch (error) {
      if (!(error instanceof RateLimited)) throw error;
      this.blockedUntil = Math.max(this.blockedUntil, error.until);
      this.log(`github: rate limited; no requests until ${new Date(error.until).toISOString()}`);
    }

    // Nothing to show and something broke: surface it so the poller backs off.
    if (failures > 0 && events.length === 0) throw new Error(`${failures} request(s) failed this poll`);
    return events;
  }

  /** Open PRs authored by the user or with the user's review requested. */
  private wants(pr: Pull): boolean {
    const me = this.login.toLowerCase();
    return (
      pr.user?.login.toLowerCase() === me ||
      (pr.requested_reviewers ?? []).some((reviewer) => reviewer.login.toLowerCase() === me)
    );
  }

  private async listOpen(token: string, scrub: (text: string) => string, repo: string): Promise<Pull[]> {
    const pages = await this.getAll(token, scrub, `${repoPath(repo)}/pulls?state=open&per_page=100`, z.array(PullSchema));
    return pages.flat();
  }

  private async pullRequestEvents(
    token: string,
    scrub: (text: string) => string,
    repo: string,
    pr: Pull,
    prior: PullRequestState | undefined,
  ): Promise<EventInput[]> {
    const changeId = pullRequestChangeId(repo, pr.number);
    const headSha = pr.head.sha;
    const baseSha = pr.base.sha;
    const events: EventInput[] = [];

    if (!prior) {
      events.push({
        type: 'PullRequestObserved',
        changeId,
        repo,
        number: pr.number,
        title: pr.title,
        url: pr.html_url,
        author: pr.user?.login ?? GHOST,
        baseRef: pr.base.ref,
        baseSha,
        headSha,
        draft: pr.draft ?? false,
      });
    } else if (prior.headSha !== headSha || prior.baseSha !== baseSha) {
      events.push({ type: 'PullRequestHeadChanged', changeId, baseSha, headSha });
    }

    // Reviews before requests: a submitted review clears that reviewer's request when
    // folded, so a reviewer who reviewed and was then re-requested must end up requested.
    const reviews = (
      await this.getAll(token, scrub, `${repoPath(repo)}/pulls/${pr.number}/reviews?per_page=100`, z.array(ReviewSchema))
    ).flat();
    const seen = new Set(prior?.reviews.map((review) => review.reviewId));
    const requested = new Set(prior?.reviewRequested);
    for (const review of reviews) {
      const state = REVIEW_STATES[review.state];
      const reviewId = String(review.id);
      if (!state || seen.has(reviewId)) continue;
      seen.add(reviewId);
      const reviewer = review.user?.login ?? GHOST;
      // commit_id is null when the reviewed commit is gone (force push); the current head is the best stand-in.
      events.push({ type: 'ReviewSubmitted', changeId, reviewId, reviewer, state, headSha: review.commit_id || headSha });
      requested.delete(reviewer);
    }
    for (const { login } of pr.requested_reviewers ?? []) {
      if (requested.has(login)) continue;
      requested.add(login);
      events.push({ type: 'ReviewRequested', changeId, reviewer: login });
    }

    const checks = await this.checks(token, scrub, repo, headSha);
    const before = prior?.checks;
    if (
      checks &&
      (!before ||
        before.headSha !== headSha ||
        before.status !== checks.status ||
        before.total !== checks.total ||
        before.failed !== checks.failed)
    ) {
      events.push({ type: 'CheckStatusChanged', changeId, headSha, ...checks });
    }
    return events;
  }

  /** A followed PR has left the open list: find out whether it was merged or closed. */
  private async endEvents(
    token: string,
    scrub: (text: string) => string,
    repo: string,
    prior: PullRequestState,
  ): Promise<EventInput[]> {
    const { data: pr } = await this.get(token, scrub, this.url(`${repoPath(repo)}/pulls/${prior.number}`), PullSchema);
    // Still open means the list and this read raced; the next poll settles it.
    if (pr.state === 'open') return [];
    if (pr.merged || pr.merged_at) {
      return [{ type: 'PullRequestMerged', changeId: prior.changeId, mergeSha: pr.merge_commit_sha ?? null }];
    }
    return [{ type: 'PullRequestClosed', changeId: prior.changeId }];
  }

  /** Check runs and legacy commit statuses on `sha`, combined. null when there are none. */
  private async checks(
    token: string,
    scrub: (text: string) => string,
    repo: string,
    sha: string,
  ): Promise<Omit<Checks, 'headSha'> | null> {
    const commit = `${repoPath(repo)}/commits/${encodeURIComponent(sha)}`;
    const runs = (await this.getAll(token, scrub, `${commit}/check-runs?per_page=100`, CheckRunsSchema)).flatMap(
      (page) => page.check_runs,
    );
    // Many repos still report CI through the older statuses API, so count those too.
    const statuses = (await this.getAll(token, scrub, `${commit}/status?per_page=100`, CombinedStatusSchema)).flatMap(
      (page) => page.statuses,
    );

    let total = 0;
    let failed = 0;
    let pending = 0;
    for (const run of runs) {
      total += 1;
      if (run.status !== 'completed' || !run.conclusion) pending += 1;
      else if (!PASSING_CONCLUSIONS.has(run.conclusion)) failed += 1;
    }
    for (const status of statuses) {
      total += 1;
      if (status.state === 'pending') pending += 1;
      else if (status.state !== 'success') failed += 1;
    }
    if (total === 0) return null;
    // One known failure already decides the outcome, so failing wins over pending.
    return { status: failed > 0 ? 'failing' : pending > 0 ? 'pending' : 'passing', total, failed };
  }

  private url(path: string): string {
    return `${this.apiUrl}${path}`;
  }

  /** Every page of a list endpoint, following Link rel="next". */
  private async getAll<T>(
    token: string,
    scrub: (text: string) => string,
    path: string,
    schema: z.ZodType<T>,
  ): Promise<T[]> {
    const pages: T[] = [];
    let url: string | null = this.url(path);
    while (url !== null && pages.length < MAX_PAGES) {
      const page: { data: T; next: string | null } = await this.get(token, scrub, url, schema);
      pages.push(page.data);
      url = page.next;
    }
    return pages;
  }

  /** One conditional GET, validated. A 304 returns what was cached for the same URL. */
  private async get<T>(
    token: string,
    scrub: (text: string) => string,
    url: string,
    schema: z.ZodType<T>,
  ): Promise<{ data: T; next: string | null }> {
    if (this.now() < this.blockedUntil) throw new RateLimited(this.blockedUntil);
    const where = `GET ${new URL(url).pathname}`;
    const cached = this.cache.get(url);
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'proofdeck',
      Authorization: `Bearer ${token}`,
    };
    if (cached) headers['If-None-Match'] = cached.etag;

    let response: Response;
    try {
      response = await this.fetchImpl(url, { method: 'GET', headers });
    } catch (error) {
      throw new GitHubRequestError(scrub(`${where}: network error: ${messageOf(error)}`));
    }

    const limitedUntil = await this.limitedUntil(response);
    if (limitedUntil !== null) throw new RateLimited(limitedUntil);
    // Out of quota but this response is good: use it, then pause before the next request.
    if (response.headers.get('x-ratelimit-remaining') === '0') {
      const reset = Number(response.headers.get('x-ratelimit-reset'));
      if (Number.isFinite(reset)) this.blockedUntil = Math.max(this.blockedUntil, reset * 1000);
    }

    if (response.status === 304 && cached) {
      const reused = schema.safeParse(cached.data);
      if (reused.success) return { data: reused.data, next: cached.next };
    }
    if (!response.ok) throw new GitHubRequestError(`${where}: HTTP ${response.status}`);

    let body: unknown;
    try {
      body = JSON.parse(await response.text());
    } catch {
      // The parser's message quotes the body; say only that it was bad.
      throw new GitHubRequestError(`${where}: response was not valid JSON`);
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
      const at = parsed.error.issues[0]?.path.join('.') || '(root)';
      throw new GitHubRequestError(`${where}: unexpected response shape at ${at}`);
    }

    const next = this.nextLink(response.headers.get('link'));
    const etag = response.headers.get('etag');
    this.cache.delete(url);
    if (etag) {
      this.cache.set(url, { etag, data: parsed.data, next });
      // Check URLs are per head sha, so old ones pile up; drop the oldest.
      if (this.cache.size > MAX_CACHE_ENTRIES) {
        const oldest = this.cache.keys().next();
        if (!oldest.done) this.cache.delete(oldest.value);
      }
    }
    return { data: parsed.data, next };
  }

  /** When a primary or secondary rate limit says to retry, or null if this is not one. */
  private async limitedUntil(response: Response): Promise<number | null> {
    if (response.status !== 403 && response.status !== 429) return null;
    const retryAfter = Number(response.headers.get('retry-after') ?? NaN);
    if (Number.isFinite(retryAfter)) return this.now() + retryAfter * 1000;
    if (response.headers.get('x-ratelimit-remaining') === '0') {
      const reset = Number(response.headers.get('x-ratelimit-reset') ?? NaN);
      return Number.isFinite(reset) ? reset * 1000 : this.now() + DEFAULT_RETRY_MS;
    }
    if (response.status === 429) return this.now() + DEFAULT_RETRY_MS;
    // A 403 is either a secondary limit without headers or a real permission error.
    const text = await response.clone().text().catch(() => '');
    return /rate limit/i.test(text) ? this.now() + DEFAULT_RETRY_MS : null;
  }

  /** The next page, only if it is on the API host: the token must never go anywhere else. */
  private nextLink(link: string | null): string | null {
    const match = link?.match(/<([^>]+)>\s*;\s*rel="next"/);
    if (!match?.[1]) return null;
    try {
      const next = new URL(match[1]);
      if (next.origin === this.apiOrigin) return next.toString();
    } catch {
      // Unparseable link: treat as the last page.
    }
    this.log('github: ignoring a pagination link to another host');
    return null;
  }
}

function repoPath(repo: string): string {
  const [owner = '', name = ''] = repo.split('/');
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error';
}
