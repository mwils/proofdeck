import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fold, pullRequestChangeId, subjectOf, type EventInput, type State } from '@proofdeck/shared';
import { EventStore } from '../../eventStore';
import { FakeGitHub } from './fakeGitHub';
import { GitHubConnector, type GitHubConnectorOptions } from './githubConnector';

const REPO = 'acme/app';
const ME = 'me';
const TOKEN = 'ghp_fakeTokenForConnectorTests';
const T0 = Date.UTC(2026, 0, 1);
const pr = (number: number) => pullRequestChangeId(REPO, number);

let clock: number;
let github: FakeGitHub;
let store: EventStore;
let logs: string[];

beforeEach(() => {
  clock = T0;
  github = new FakeGitHub({ now: () => clock }).requireToken(TOKEN).addRepo(REPO);
  store = new EventStore(':memory:');
  logs = [];
});

afterEach(() => {
  store.close();
});

function connect(over: Partial<GitHubConnectorOptions> = {}): GitHubConnector {
  return new GitHubConnector({
    repos: [REPO],
    login: ME,
    token: () => Promise.resolve(TOKEN),
    fetch: github.fetch,
    now: () => clock,
    log: (line) => logs.push(line),
    ...over,
  });
}

const known = (): State => fold(store.read());

/** Poll against the folded log and append the result, as the Poller would. */
async function step(connector: GitHubConnector): Promise<EventInput[]> {
  const events = await connector.poll(known());
  for (const event of events) store.append(event);
  return events;
}

const types = (events: EventInput[]) => events.map((event) => event.type);

describe('GitHubConnector: what it observes', () => {
  it('observes PRs awaiting my review and PRs I authored, with requests, reviews and checks', async () => {
    github
      .addPullRequest(REPO, { number: 1, author: 'alice', headSha: 'h1', title: 'Fix cart', requestedReviewers: [ME, 'bob'] })
      .addPullRequest(REPO, { number: 2, author: ME, headSha: 'h2', draft: true })
      .addPullRequest(REPO, { number: 3, author: 'carol', headSha: 'h3', requestedReviewers: ['bob'] })
      .addReview(REPO, 1, { id: 10, reviewer: 'dave', state: 'COMMENTED' })
      .addReview(REPO, 1, { id: 11, reviewer: 'erin', state: 'PENDING' })
      .setCheckRuns(REPO, 'h1', [
        { name: 'build', status: 'completed', conclusion: 'success' },
        { name: 'lint', status: 'in_progress' },
      ]);

    const events = await step(connect());

    const one = events.filter((event) => subjectOf(event) === pr(1));
    expect(one).toEqual([
      {
        type: 'PullRequestObserved',
        changeId: pr(1),
        repo: REPO,
        number: 1,
        title: 'Fix cart',
        url: 'https://github.com/acme/app/pull/1',
        author: 'alice',
        baseRef: 'main',
        baseSha: 'base0',
        headSha: 'h1',
        draft: false,
      },
      { type: 'ReviewSubmitted', changeId: pr(1), reviewId: '10', reviewer: 'dave', state: 'commented', headSha: 'h1' },
      { type: 'ReviewRequested', changeId: pr(1), reviewer: ME },
      { type: 'ReviewRequested', changeId: pr(1), reviewer: 'bob' },
      { type: 'CheckStatusChanged', changeId: pr(1), headSha: 'h1', status: 'pending', total: 2, failed: 0 },
    ]);
    // Authored draft with no checks: observed, nothing else.
    expect(events.filter((event) => subjectOf(event) === pr(2))).toEqual([
      expect.objectContaining({ type: 'PullRequestObserved', author: ME, draft: true }),
    ]);
    // Neither mine nor asking me: ignored.
    expect(events.some((event) => subjectOf(event) === pr(3))).toBe(false);

    const state = known().pullRequests[pr(1)];
    expect(state?.reviewRequested).toEqual([ME, 'bob']);
    expect(state?.checks).toEqual({ headSha: 'h1', status: 'pending', total: 2, failed: 0 });
  });

  it('follows a PR through head changes, new requests, reviews, checks and merge, even after my request is gone', async () => {
    github.addPullRequest(REPO, { number: 1, author: 'alice', headSha: 'h1', requestedReviewers: [ME] });
    const connector = connect();
    await step(connector);

    // I review: GitHub drops my request, so the PR no longer matches the search criteria.
    github.addReview(REPO, 1, { id: 20, reviewer: ME, state: 'CHANGES_REQUESTED' });
    expect(await step(connector)).toEqual([
      { type: 'ReviewSubmitted', changeId: pr(1), reviewId: '20', reviewer: ME, state: 'changes_requested', headSha: 'h1' },
    ]);
    expect(known().pullRequests[pr(1)]?.reviewRequested).toEqual([]);

    github.setHead(REPO, 1, 'h2', 'base1').requestReviewers(REPO, 1, 'bob');
    github.setCheckRuns(REPO, 'h2', [
      { name: 'build', status: 'completed', conclusion: 'failure' },
      { name: 'test', status: 'completed', conclusion: 'success' },
    ]);
    github.setStatuses(REPO, 'h2', [{ context: 'legacy-ci', state: 'error' }]);
    expect(await step(connector)).toEqual([
      { type: 'PullRequestHeadChanged', changeId: pr(1), baseSha: 'base1', headSha: 'h2' },
      { type: 'ReviewRequested', changeId: pr(1), reviewer: 'bob' },
      { type: 'CheckStatusChanged', changeId: pr(1), headSha: 'h2', status: 'failing', total: 3, failed: 2 },
    ]);

    github.addReview(REPO, 1, { id: 21, reviewer: 'bob', state: 'APPROVED' });
    github.addReview(REPO, 1, { id: 22, reviewer: 'carol', state: 'DISMISSED', commitId: 'h1' });
    github.setCheckRuns(REPO, 'h2', [{ name: 'build', status: 'completed', conclusion: 'success' }]);
    github.setStatuses(REPO, 'h2', [{ context: 'legacy-ci', state: 'success' }]);
    expect(await step(connector)).toEqual([
      { type: 'ReviewSubmitted', changeId: pr(1), reviewId: '21', reviewer: 'bob', state: 'approved', headSha: 'h2' },
      { type: 'ReviewSubmitted', changeId: pr(1), reviewId: '22', reviewer: 'carol', state: 'dismissed', headSha: 'h1' },
      { type: 'CheckStatusChanged', changeId: pr(1), headSha: 'h2', status: 'passing', total: 2, failed: 0 },
    ]);

    github.merge(REPO, 1, 'm1');
    expect(await step(connector)).toEqual([{ type: 'PullRequestMerged', changeId: pr(1), mergeSha: 'm1' }]);
    expect(known().pullRequests[pr(1)]?.status).toBe('merged');
    expect(await step(connector)).toEqual([]);
  });

  it('reports a PR closed without merging', async () => {
    github.addPullRequest(REPO, { number: 4, author: ME, headSha: 'h4' });
    const connector = connect();
    await step(connector);
    github.close(REPO, 4);
    expect(await step(connector)).toEqual([{ type: 'PullRequestClosed', changeId: pr(4) }]);
    expect(await step(connector)).toEqual([]);
  });

  it('leaves a reviewer requested when they reviewed and were asked again', async () => {
    github
      .addPullRequest(REPO, { number: 1, author: ME, headSha: 'h1' })
      .addReview(REPO, 1, { id: 30, reviewer: 'bob', state: 'COMMENTED' })
      .requestReviewers(REPO, 1, 'bob');
    const connector = connect();
    expect(types(await step(connector))).toEqual(['PullRequestObserved', 'ReviewSubmitted', 'ReviewRequested']);
    expect(known().pullRequests[pr(1)]?.reviewRequested).toEqual(['bob']);
    expect(await step(connector)).toEqual([]);

    // The same thing between two polls of a PR already known.
    github.addReview(REPO, 1, { id: 31, reviewer: 'bob', state: 'APPROVED' }).requestReviewers(REPO, 1, 'bob');
    expect(types(await step(connector))).toEqual(['ReviewSubmitted', 'ReviewRequested']);
    expect(known().pullRequests[pr(1)]?.reviewRequested).toEqual(['bob']);
    expect(await step(connector)).toEqual([]);
  });

  it('ignores PRs in repos it does not watch, and known PRs that are already closed', async () => {
    github.addPullRequest('other/repo', { number: 1, author: ME, headSha: 'x' });
    github.addPullRequest(REPO, { number: 1, author: ME, headSha: 'h1' });
    const connector = connect();
    await step(connector);
    github.close(REPO, 1);
    await step(connector);
    // Reopened on GitHub: the schema cannot say so, so nothing is emitted.
    github.addPullRequest(REPO, { number: 1, author: ME, headSha: 'h1' });
    expect(await step(connector)).toEqual([]);
    expect(github.requests.some((request) => request.url.includes('other/repo'))).toBe(false);
  });

  it('follows pagination on list endpoints', async () => {
    github = new FakeGitHub({ now: () => clock, maxPerPage: 2 }).requireToken(TOKEN);
    for (let n = 1; n <= 5; n += 1) github.addPullRequest(REPO, { number: n, author: ME, headSha: `h${n}` });
    for (let id = 1; id <= 3; id += 1) github.addReview(REPO, 5, { id, reviewer: `r${id}`, state: 'COMMENTED' });
    github.setCheckRuns(REPO, 'h5', [1, 2, 3].map((i) => ({ name: `c${i}`, status: 'completed' as const, conclusion: 'success' as const })));

    const events = await step(connect());
    expect(events.filter((event) => event.type === 'PullRequestObserved')).toHaveLength(5);
    expect(events.filter((event) => event.type === 'ReviewSubmitted')).toHaveLength(3);
    expect(events).toContainEqual(expect.objectContaining({ type: 'CheckStatusChanged', changeId: pr(5), total: 3 }));
    expect(github.requests.filter((request) => request.url.includes('/pulls?'))).toHaveLength(3);
  });
});

describe('GitHubConnector: idempotency and conditional requests', () => {
  function busyRepo() {
    github
      .addPullRequest(REPO, { number: 1, author: 'alice', headSha: 'h1', requestedReviewers: [ME, 'bob'] })
      .addPullRequest(REPO, { number: 2, author: ME, headSha: 'h2' })
      .addReview(REPO, 1, { id: 1, reviewer: 'carol', state: 'APPROVED' })
      .setCheckRuns(REPO, 'h1', [{ name: 'ci', status: 'completed', conclusion: 'failure' }])
      .setStatuses(REPO, 'h2', [{ context: 'ci', state: 'pending' }]);
  }

  it('returns nothing on a second poll of unchanged GitHub, in the same process and after a restart', async () => {
    busyRepo();
    const first = await step(connect());
    expect(first.length).toBeGreaterThan(0);
    expect(await step(connect())).toEqual([]);

    const connector = connect();
    expect(await step(connector)).toEqual([]);
    expect(await step(connector)).toEqual([]);
  });

  it('sends If-None-Match on the second poll, and 304s produce no events and no errors', async () => {
    busyRepo();
    const connector = connect();
    await step(connector);
    const firstCount = github.requests.length;
    github.clearRequests();

    expect(await step(connector)).toEqual([]);
    expect(github.requests).toHaveLength(firstCount);
    for (const request of github.requests) {
      expect(request.headers['if-none-match']).toMatch(/^W\/"/);
      expect(request.status).toBe(304);
    }
    expect(logs).toEqual([]);

    // A change behind one URL is picked up even though the others stay 304.
    github.clearRequests().setHead(REPO, 2, 'h2b');
    expect(types(await step(connector))).toEqual(['PullRequestHeadChanged']);
    expect(github.requests.filter((request) => request.status === 200).length).toBeGreaterThan(0);
  });

  it('a fresh instance sends no conditional requests (ETags are in-process only)', async () => {
    busyRepo();
    await step(connect());
    github.clearRequests();
    await step(connect());
    expect(github.requests.every((request) => request.headers['if-none-match'] === undefined)).toBe(true);
  });
});

describe('GitHubConnector: rate limits', () => {
  it('stops at a primary limit, returns only whole PRs, waits for the reset, then resumes', async () => {
    github
      .addPullRequest(REPO, { number: 1, author: ME, headSha: 'h1' })
      .addPullRequest(REPO, { number: 2, author: ME, headSha: 'h2' })
      .setCheckRuns(REPO, 'h1', [{ name: 'ci', status: 'completed', conclusion: 'success' }]);
    const resetAt = Math.floor(T0 / 1000) + 600;
    // List, then PR 2 (listed first) takes reviews + check-runs + status; PR 1's reviews hit the limit.
    github.passNext(4).rateLimitNext(1, { resetAt });
    const connector = connect();

    const events = await step(connector);
    expect(events.map((event) => subjectOf(event))).toEqual([pr(2)]);
    expect(github.requests).toHaveLength(5);
    expect(logs.join('\n')).toMatch(/rate limited/);

    clock = resetAt * 1000 - 1;
    expect(await step(connector)).toEqual([]);
    expect(github.requests).toHaveLength(5);

    clock = resetAt * 1000;
    expect(types(await step(connector))).toEqual(['PullRequestObserved', 'CheckStatusChanged']);
    expect(known().pullRequests[pr(1)]?.checks?.status).toBe('passing');
    expect(await step(connector)).toEqual([]);
  });

  it('honours retry-after on a secondary limit', async () => {
    github.addPullRequest(REPO, { number: 1, author: ME, headSha: 'h1' }).rateLimitNext(1, { kind: 'secondary', retryAfterSeconds: 30 });
    const connector = connect();
    expect(await step(connector)).toEqual([]);
    clock += 29_000;
    expect(await step(connector)).toEqual([]);
    expect(github.requests).toHaveLength(1);
    clock += 1_000;
    expect(types(await step(connector))).toEqual(['PullRequestObserved']);
  });

  it('treats a 429 without headers as a one-minute pause', async () => {
    github.addPullRequest(REPO, { number: 1, author: ME, headSha: 'h1' }).failNext({ kind: 'status', status: 429 });
    const connector = connect();
    expect(await step(connector)).toEqual([]);
    clock += 59_000;
    expect(await step(connector)).toEqual([]);
    clock += 1_000;
    expect(types(await step(connector))).toEqual(['PullRequestObserved']);
  });
});

describe('GitHubConnector: failures', () => {
  it('throws a token-free error when nothing could be done, and recovers', async () => {
    github.addPullRequest(REPO, { number: 1, author: ME, headSha: 'h1' }).failNext({ kind: 'status', status: 500 });
    const connector = connect();
    await expect(connector.poll(known())).rejects.toThrow(/request\(s\) failed/);
    expect(logs.join('\n')).toContain('GET /repos/acme/app/pulls: HTTP 500');
    expect(types(await step(connector))).toEqual(['PullRequestObserved']);
  });

  it('keeps the PRs that worked when one PR fails, and retries the failed one next time', async () => {
    github
      .addPullRequest(REPO, { number: 1, author: ME, headSha: 'h1' })
      .addPullRequest(REPO, { number: 2, author: ME, headSha: 'h2' })
      .passNext(1)
      .failNext({ kind: 'malformed' });
    const connector = connect();
    expect((await step(connector)).map((event) => subjectOf(event))).toEqual([pr(1)]);
    expect(logs.join('\n')).toContain('not valid JSON');
    expect((await step(connector)).map((event) => subjectOf(event))).toEqual([pr(2)]);
  });

  it('rejects an unexpected response shape and a bad token without echoing either', async () => {
    const connector = connect({ token: () => Promise.resolve('wrong-token') });
    github.addPullRequest(REPO, { number: 1, author: ME, headSha: 'h1' });
    await expect(connector.poll(known())).rejects.toThrow();
    expect(logs.join('\n')).toContain('HTTP 401');

    const shapeless = connect({ fetch: () => Promise.resolve(new Response(JSON.stringify({ nope: true }), { status: 200 })) });
    await expect(shapeless.poll(known())).rejects.toThrow();
    expect(logs.join('\n')).toContain('unexpected response shape');
  });

  it('says only that the token was unavailable when the supplier throws', async () => {
    const connector = connect({ token: () => Promise.reject(new Error(`leaky ${TOKEN}`)) });
    await expect(connector.poll(known())).rejects.toThrow('github: could not obtain a token');
  });

  it('does not follow a pagination link to another host', async () => {
    const seen: string[] = [];
    const connector = connect({
      fetch: (input) => {
        seen.push(input instanceof Request ? input.url : input.toString());
        return Promise.resolve(
          new Response('[]', { status: 200, headers: { link: '<https://evil.example/repos/acme/app/pulls?page=2>; rel="next"' } }),
        );
      },
    });
    expect(await connector.poll(known())).toEqual([]);
    expect(seen).toEqual(['https://api.github.com/repos/acme/app/pulls?state=open&per_page=100']);
  });
});

describe('GitHubConnector: read-only, and the token stays in the Authorization header', () => {
  it('only ever issues GET requests across every code path', async () => {
    github = new FakeGitHub({ now: () => clock, maxPerPage: 1 }).requireToken(TOKEN);
    github
      .addPullRequest(REPO, { number: 1, author: 'alice', headSha: 'h1', requestedReviewers: [ME] })
      .addPullRequest(REPO, { number: 2, author: ME, headSha: 'h2' })
      .addPullRequest(REPO, { number: 3, author: ME, headSha: 'h3' })
      .addReview(REPO, 1, { id: 1, reviewer: 'bob', state: 'COMMENTED' })
      .addReview(REPO, 1, { id: 2, reviewer: 'bob', state: 'APPROVED' })
      .setCheckRuns(REPO, 'h1', [{ name: 'a', status: 'queued' }, { name: 'b', status: 'completed', conclusion: 'failure' }])
      .setStatuses(REPO, 'h1', [{ context: 'x', state: 'success' }, { context: 'y', state: 'pending' }]);
    const connector = connect();
    await step(connector); // observe, paginate
    await step(connector); // all 304
    github.setHead(REPO, 1, 'h1b').addReview(REPO, 1, { id: 3, reviewer: ME, state: 'APPROVED' }).requestReviewers(REPO, 1, 'carol');
    github.merge(REPO, 2).close(REPO, 3);
    await step(connector); // changes, merge, close
    github.failNext({ kind: 'network' }).failNext({ kind: 'malformed' }).failNext({ kind: 'status', status: 500 });
    for (let i = 0; i < 3; i += 1) await connector.poll(known()).catch(() => undefined); // failures
    github.passNext(1).rateLimitNext(1);
    await step(connector); // rate limit mid-round
    clock += 3_600_000;
    await step(connector);

    expect(known().pullRequests[pr(2)]?.status).toBe('merged');
    expect(known().pullRequests[pr(3)]?.status).toBe('closed');
    expect(github.requests.length).toBeGreaterThan(20);
    expect(github.requests.filter((request) => request.method !== 'GET')).toEqual([]);
    for (const request of github.requests) {
      expect(request.url).not.toContain(TOKEN);
      for (const [name, value] of Object.entries(request.headers)) {
        if (name === 'authorization') expect(value).toBe(`Bearer ${TOKEN}`);
        else expect(value).not.toContain(TOKEN);
      }
    }
  });

  it('validates repo names', () => {
    expect(() => connect({ repos: ['not-a-repo'] })).toThrow(/owner\/name/);
  });
});
