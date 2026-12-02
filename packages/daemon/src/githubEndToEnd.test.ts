import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyEvent,
  debtByArea,
  initialState,
  pullRequestChangeId,
  waitingOnMe,
  type Event,
  type State,
} from '@proofdeck/shared';
import { GitHubConnector, Poller } from './connectors';
import { FakeGitHub } from './connectors/github/fakeGitHub';
import { GitHubMirror } from './connectors/github/mirror';
import { EventStore } from './eventStore';
import { PullRequestSync } from './pullRequestSync';
import { buildReview } from './review';
import { makeRepo, type TempRepo } from './testing';

/*
 * The whole path with nothing stubbed but GitHub itself: the connector polls
 * a fake GitHub API, the mirror fetches real commits from a local repository
 * standing in for the remote, and the result is read back through the same
 * derivations the UI uses.
 */

const REPO = 'acme/shop';
const ID = pullRequestChangeId(REPO, 12);
const ME = { id: 'user:me', displayName: 'Me' };
const LOGIN = 'matt';
const TOKEN = 'ghp_end_to_end_token_that_must_not_leak';

let remote: TempRepo;
let github: FakeGitHub;
let store: EventStore;
let state: State;
let poller: Poller;
let sync: PullRequestSync;
let logged: string[];
let base: string;
let head1: string;

function push(files: Record<string, string>, message: string): string {
  remote.git('checkout', '-q', 'feature');
  for (const [path, content] of Object.entries(files)) remote.write(path, content);
  const sha = remote.commit(message);
  remote.git('update-ref', 'refs/pull/12/head', sha);
  remote.git('checkout', '-q', 'main');
  return sha;
}

/** One polling round, then let the sync finish reacting to it. Returns how many events the round added in total. */
async function round(): Promise<number> {
  const before = store.read().length;
  await poller.pollOnce();
  await sync.idle();
  return store.read().length - before;
}

const types = () => store.read().map((event) => event.type);
const all = <T extends Event['type']>(type: T) =>
  store.read().filter((event): event is Extract<Event, { type: T }> => event.type === type);
const me = { actorId: ME.id, githubLogin: LOGIN };
const view = (target: string) =>
  store.append({ type: 'ReviewExposure', changeId: ID, kind: 'file_diff', target, headSha: state.changes[ID]!.headSha, durationMs: 2000, actor: ME });

beforeEach(() => {
  remote = makeRepo({
    'README.md': '# shop\n',
    '.proofdeck/config.json': JSON.stringify({ areas: { auth: ['src/auth/**'], checkout: ['src/cart*'] } }),
    'src/auth/session.ts': 'export const ttl = 60;\n',
    'src/cart.ts': 'export const total = 1;\n',
  });
  base = remote.git('rev-parse', 'HEAD');
  remote.git('checkout', '-q', '-b', 'feature');
  remote.git('checkout', '-q', 'main');
  head1 = push({ 'src/auth/session.ts': 'export const ttl = 30;\nexport const idle = true;\n', 'src/cart.ts': 'export const total = 2;\n' }, 'expire sessions');

  github = new FakeGitHub().requireToken(TOKEN).addRepo(REPO);
  github.addPullRequest(REPO, { number: 12, author: 'ana', title: 'Expire idle sessions', headSha: head1, baseSha: base, requestedReviewers: [LOGIN] });
  // Someone else's pull request that is nothing to do with the user.
  github.addPullRequest(REPO, { number: 13, author: 'lee', title: 'Unrelated', headSha: 'f'.repeat(40), baseSha: base, requestedReviewers: ['ana'] });

  store = new EventStore(':memory:');
  state = initialState;
  store.subscribe((event) => {
    state = applyEvent(state, event);
  });
  logged = [];
  const log = (line: string) => logged.push(line);
  const token = () => Promise.resolve(TOKEN);
  const mirror = new GitHubMirror({ root: join(remote.worktreeRoot, 'mirrors'), remoteUrl: () => remote.path, token });
  sync = new PullRequestSync({
    store,
    state: () => state,
    fetchPullRequest: (...args) => mirror.fetchPullRequest(...args),
    me: () => ({ actor: ME, githubLogin: LOGIN }),
    log,
  });
  poller = new Poller({
    connectors: [new GitHubConnector({ repos: [REPO], login: LOGIN, token, fetch: github.fetch, log })],
    state: () => state,
    append: (event) => {
      store.append(event);
    },
    log,
  });
  sync.start();
});

afterEach(async () => {
  await poller.stop();
  await sync.stop();
  store.close();
  remote.cleanup();
});

describe('a pull request awaiting my review, end to end', () => {
  it('is observed, becomes a Change, and shows up under the areas it touches', async () => {
    await round();

    expect(types()).toEqual(['PullRequestObserved', 'ReviewRequested', 'ChangeOpened']);
    expect(Object.keys(state.pullRequests)).toEqual([ID]); // #13 is not mine to review and not mine
    expect(state.changes[ID]).toMatchObject({ origin: { kind: 'pull_request', ref: 'acme/shop#12' }, headSha: head1, baseSha: base });

    expect(waitingOnMe(state, me).map((area) => [area.area, area.unviewedLines, area.items.map((i) => [i.kind, i.title])])).toEqual([
      ['auth', 3, [['review_requested', 'Expire idle sessions']]], // riskier, so first
      ['checkout', 2, [['review_requested', 'Expire idle sessions']]],
    ]);

    // The existing review surface reads it with no separate path.
    const review = await buildReview(state, store, ID);
    expect(review.files.map((f) => [f.path, f.area, f.level])).toEqual([
      ['src/auth/session.ts', 'auth', 'high'],
      ['src/cart.ts', 'checkout', 'low'],
    ]);
  });

  it('polling unchanged state adds nothing, however many times', async () => {
    await round();
    expect(await round()).toBe(0);
    expect(await round()).toBe(0);
    sync.reconcileAll();
    await sync.idle();
    expect(types()).toEqual(['PullRequestObserved', 'ReviewRequested', 'ChangeOpened']);
  });

  it('a new head moves the Change and un-views the files the new commits touched', async () => {
    await round();
    view('src/auth/session.ts');
    view('src/cart.ts');
    expect(waitingOnMe(state, me).map((area) => area.unviewedLines)).toEqual([0, 0]);

    const head2 = push({ 'src/auth/session.ts': 'export const ttl = 15;\n' }, 'shorter ttl');
    github.setHead(REPO, 12, head2);
    await round();

    expect(all('PullRequestHeadChanged')).toMatchObject([{ changeId: ID, headSha: head2 }]);
    expect(all('ChangeHeadMoved')).toMatchObject([{ changeId: ID, headSha: head2 }]);
    const [auth, checkout] = waitingOnMe(state, me);
    expect(auth).toMatchObject({ area: 'auth', unviewedLines: 2, changedSinceViewed: 1 });
    expect(auth!.items[0]!.changedSinceViewed).toEqual(['src/auth/session.ts']);
    expect(checkout).toMatchObject({ area: 'checkout', unviewedLines: 0, changedSinceViewed: 0 });
  });

  it('my approval on GitHub records approval depth, and the merge lands in the ledger with the two states apart', async () => {
    await round();
    view('src/cart.ts');

    github.addReview(REPO, 12, { id: 501, reviewer: LOGIN, state: 'APPROVED' });
    github.setCheckRuns(REPO, head1, [{ name: 'test', status: 'completed', conclusion: 'success' }]);
    await round();

    expect(all('ReviewSubmitted')).toMatchObject([{ reviewer: LOGIN, state: 'approved', headSha: head1 }]);
    expect(all('CheckStatusChanged')).toMatchObject([{ status: 'passing', total: 1, failed: 0 }]);
    expect(all('ChangeApproved')).toMatchObject([
      {
        changeId: ID,
        actor: ME,
        depth: {
          files: [
            { path: 'src/auth/session.ts', state: 'viewed_elsewhere_or_not_at_all' },
            { path: 'src/cart.ts', state: 'viewed' },
          ],
        },
      },
    ]);
    // My review answered the request, so it is no longer waiting on me.
    expect(waitingOnMe(state, me)).toEqual([]);

    github.merge(REPO, 12, 'c'.repeat(40));
    await round();

    expect(all('PullRequestMerged')).toHaveLength(1);
    expect(all('ChangeMerged')).toMatchObject([{ changeId: ID, mergeSha: 'c'.repeat(40) }]);
    expect(debtByArea(state)).toEqual({
      auth: { mergedLines: 3, unviewedLines: 0, viewedElsewhereOrNotAtAllLines: 3 },
      checkout: { mergedLines: 2, unviewedLines: 0, viewedElsewhereOrNotAtAllLines: 0 },
    });
    expect(await round()).toBe(0);
  });

  it('my own open pull request is listed as mine', async () => {
    github.addPullRequest(REPO, { number: 14, author: LOGIN, title: 'My change', headSha: head1, baseSha: base });
    remote.git('update-ref', 'refs/pull/14/head', head1);
    await round();

    const kinds = waitingOnMe(state, me).flatMap((area) => area.items.map((item) => `${item.title}: ${item.kind}`));
    expect(new Set(kinds)).toEqual(new Set(['Expire idle sessions: review_requested', 'My change: my_pull_request']));
  });

  it('never writes to GitHub and never lets the token out', async () => {
    await round();
    github.addReview(REPO, 12, { id: 501, reviewer: LOGIN, state: 'APPROVED' });
    await round();
    github.merge(REPO, 12);
    await round();

    expect(github.requests.length).toBeGreaterThan(0);
    expect(new Set(github.requests.map((request) => request.method))).toEqual(new Set(['GET']));
    expect(JSON.stringify(store.read())).not.toContain(TOKEN);
    expect(logged.join('\n')).not.toContain(TOKEN);
  });
});
