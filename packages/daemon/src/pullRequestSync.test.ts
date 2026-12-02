import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  applyEvent,
  debtByArea,
  initialState,
  pullRequestChangeId,
  type Event,
  type EventInput,
  type State,
} from '@proofdeck/shared';
import { GitHubMirror } from './connectors/github/mirror';
import { EventStore } from './eventStore';
import { PullRequestSync } from './pullRequestSync';
import { buildReview, readDiff } from './review';
import { makeRepo, type TempRepo } from './testing';

const REPO = 'acme/shop';
const ID = pullRequestChangeId(REPO, 12);
const ME = { id: 'user:me', displayName: 'Me' };
const TOKEN = 'ghp_proofdeck_test_token_do_not_leak';

/** A repository standing in for the one on GitHub, with the pull request refs GitHub would serve. */
let remote: TempRepo;
let store: EventStore;
let state: State;
let sync: PullRequestSync;
let mirror: GitHubMirror;
let logged: string[];
let failFetch: boolean;

/** Commit `files` on the pull request's branch and point refs/pull/12/head at it, as a push to the PR would. */
function push(files: Record<string, string>, message: string): string {
  remote.git('checkout', '-q', 'feature');
  for (const [path, content] of Object.entries(files)) remote.write(path, content);
  const sha = remote.commit(message);
  remote.git('update-ref', 'refs/pull/12/head', sha);
  remote.git('checkout', '-q', 'main');
  return sha;
}

const pr = (body: Record<string, unknown>) => store.append({ changeId: ID, ...body } as EventInput);
const observe = (headSha: string) =>
  pr({
    type: 'PullRequestObserved',
    repo: REPO,
    number: 12,
    title: 'Expire idle sessions',
    url: 'https://github.com/acme/shop/pull/12',
    author: 'ana',
    baseRef: 'main',
    baseSha: remote.git('rev-parse', 'main'),
    headSha,
  });
const all = <T extends Event['type']>(type: T) =>
  store.read().filter((event): event is Extract<Event, { type: T }> => event.type === type);
const change = () => state.changes[ID]!;
const view = (target: string) =>
  store.append({ type: 'ReviewExposure', changeId: ID, kind: 'file_diff', target, headSha: change().headSha, durationMs: 3000, actor: ME });

let base: string;
let head1: string;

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

  store = new EventStore(':memory:');
  state = initialState;
  store.subscribe((event) => {
    state = applyEvent(state, event);
  });
  logged = [];
  failFetch = false;
  mirror = new GitHubMirror({ root: join(remote.worktreeRoot, 'mirrors'), remoteUrl: () => remote.path, token: () => Promise.resolve(TOKEN) });
  sync = new PullRequestSync({
    store,
    state: () => state,
    fetchPullRequest: (...args) => (failFetch ? Promise.reject(new Error('network down')) : mirror.fetchPullRequest(...args)),
    me: () => ({ actor: ME, githubLogin: 'matt' }),
    log: (line) => logged.push(line),
  });
  sync.start();
});

afterEach(async () => {
  await sync.stop();
  store.close();
  remote.cleanup();
});

describe('a pull request becomes a Change', () => {
  it('opens a Change with origin pull_request once its commits are fetched', async () => {
    observe(head1);
    await sync.idle();

    expect(all('ChangeOpened')).toHaveLength(1);
    expect(change()).toMatchObject({
      id: ID,
      origin: { kind: 'pull_request', ref: 'acme/shop#12' },
      repo: mirror.dir(REPO),
      baseSha: base,
      headSha: head1,
      status: 'open',
    });
    expect(state.tasks).toEqual({});
  });

  it('describes its files exactly as a task\'s are: area, size, content version and risk', async () => {
    observe(head1);
    await sync.idle();

    expect(change().files.map((f) => [f.path, f.area, f.status, f.additions, f.deletions, f.risk])).toEqual([
      ['src/auth/session.ts', 'auth', 'modified', 2, 1, 65], // 45 auth + 20 no test
      ['src/cart.ts', 'checkout', 'modified', 1, 1, 20], // 20 no test
    ]);
    expect(change().files[0]!.blob).toBe(remote.git('rev-parse', `${head1}:src/auth/session.ts`));
  });

  it('is reviewable through the same review and diff code as a task', async () => {
    observe(head1);
    pr({ type: 'CheckStatusChanged', headSha: head1, status: 'failing', total: 7, failed: 2 });
    await sync.idle();

    const review = await buildReview(state, store, ID);
    expect(review).toMatchObject({ changeId: ID, headSha: head1, report: null, filesError: null, decisionGaps: [] });
    expect(review.files.map((f) => [f.path, f.area, f.level])).toEqual([
      ['src/auth/session.ts', 'auth', 'high'],
      ['src/cart.ts', 'checkout', 'low'],
    ]);
    expect(review.evidence.notes).toEqual([
      { level: 'warn', text: `Checks on the forge are failing at ${head1.slice(0, 8)}: 2 of 7 failed. Proofdeck did not run them.` },
    ]);
    expect(await readDiff(state, ID, 'src/cart.ts')).toEqual({
      path: 'src/cart.ts',
      original: 'export const total = 1;\n',
      modified: 'export const total = 2;\n',
      unreadable: false,
    });
  });

  it('measures the diff from where the pull request diverged, even after its base branch moves on', async () => {
    remote.write('unrelated.txt', 'main moved\n');
    remote.commit('unrelated work on main');
    observe(head1);
    await sync.idle();
    expect(change().baseSha).toBe(base);
    expect(change().files.map((f) => f.path)).toEqual(['src/auth/session.ts', 'src/cart.ts']);
  });

  it('keeps its commits in a daemon-managed bare mirror and leaves the source repository alone', async () => {
    const refsBefore = remote.git('for-each-ref');
    observe(head1);
    await sync.idle();

    const dir = mirror.dir(REPO);
    expect(dir.startsWith(join(remote.worktreeRoot, 'mirrors'))).toBe(true);
    expect(existsSync(join(dir, 'HEAD'))).toBe(true); // bare: no working tree
    expect(existsSync(join(dir, '.git'))).toBe(false);
    expect(remote.git('for-each-ref')).toBe(refsBefore);
    expect(remote.git('status', '--porcelain')).toBe('');
  });

  it('does not write the token into the mirror', async () => {
    observe(head1);
    await sync.idle();
    const dir = mirror.dir(REPO);
    expect(readFileSync(join(dir, 'config'), 'utf8')).not.toContain(TOKEN);
    expect(readFileSync(join(dir, 'config'), 'utf8')).not.toContain(Buffer.from(`x-access-token:${TOKEN}`).toString('base64'));
    expect(JSON.stringify(store.read())).not.toContain(TOKEN);
    expect(logged.join('\n')).not.toContain(TOKEN);
  });
});

describe('a new head', () => {
  it('moves the Change, and views of files the new commits touched stop counting', async () => {
    observe(head1);
    await sync.idle();
    view('src/auth/session.ts');
    view('src/cart.ts');

    const head2 = push({ 'src/auth/session.ts': 'export const ttl = 15;\n' }, 'shorter ttl');
    pr({ type: 'PullRequestHeadChanged', baseSha: base, headSha: head2 });
    await sync.idle();

    expect(all('ChangeHeadMoved')).toMatchObject([{ changeId: ID, headSha: head2, baseSha: base }]);
    expect(change().headSha).toBe(head2);
    const viewedNow = (path: string) => {
      const file = change().files.find((f) => f.path === path)!;
      return change().exposures.some((e) => e.target === path && e.version === file.blob);
    };
    expect(viewedNow('src/auth/session.ts')).toBe(false); // touched by the new commit
    expect(viewedNow('src/cart.ts')).toBe(true); // untouched: the earlier view still stands
  });
});

describe('approval depth for an approval given on the forge', () => {
  it('records what Proofdeck saw, and calls the rest "viewed elsewhere or not at all"', async () => {
    observe(head1);
    await sync.idle();
    view('src/cart.ts');

    pr({ type: 'ReviewSubmitted', reviewId: 'r1', reviewer: 'matt', state: 'approved', headSha: head1 });
    await sync.idle();

    expect(all('ChangeApproved')).toMatchObject([
      {
        changeId: ID,
        headSha: head1,
        actor: ME,
        depth: {
          summaryViewed: false,
          files: [
            { path: 'src/auth/session.ts', state: 'viewed_elsewhere_or_not_at_all' },
            { path: 'src/cart.ts', state: 'viewed' },
          ],
        },
      },
    ]);
  });

  it('ignores other people\'s approvals and the user\'s non-approving reviews', async () => {
    observe(head1);
    pr({ type: 'ReviewSubmitted', reviewId: 'r1', reviewer: 'lee', state: 'approved', headSha: head1 });
    pr({ type: 'ReviewSubmitted', reviewId: 'r2', reviewer: 'matt', state: 'changes_requested', headSha: head1 });
    pr({ type: 'ReviewSubmitted', reviewId: 'r3', reviewer: 'matt', state: 'commented', headSha: head1 });
    await sync.idle();
    expect(all('ChangeApproved')).toEqual([]);
  });

  it('shows the two states apart in the ledger once the pull request merges', async () => {
    observe(head1);
    await sync.idle();
    view('src/cart.ts');
    pr({ type: 'ReviewSubmitted', reviewId: 'r1', reviewer: 'matt', state: 'approved', headSha: head1 });
    pr({ type: 'PullRequestMerged', mergeSha: 'abc123' });
    await sync.idle();

    expect(all('ChangeMerged')).toMatchObject([{ changeId: ID, mergeSha: 'abc123', into: 'main' }]);
    expect(debtByArea(state)).toEqual({
      auth: { mergedLines: 3, unviewedLines: 0, viewedElsewhereOrNotAtAllLines: 3 },
      checkout: { mergedLines: 2, unviewedLines: 0, viewedElsewhereOrNotAtAllLines: 0 },
    });
  });
});

describe('the end of a pull request', () => {
  it('closes the Change when the pull request is closed unmerged', async () => {
    observe(head1);
    await sync.idle();
    pr({ type: 'PullRequestClosed' });
    await sync.idle();
    expect(all('ChangeClosed')).toMatchObject([{ changeId: ID }]);
    expect(change().status).toBe('closed');
  });
});

describe('robustness', () => {
  it('appends nothing when asked to reconcile again with nothing new', async () => {
    observe(head1);
    pr({ type: 'ReviewSubmitted', reviewId: 'r1', reviewer: 'matt', state: 'approved', headSha: head1 });
    pr({ type: 'PullRequestMerged', mergeSha: 'abc123' });
    await sync.idle();
    const before = store.read().length;

    sync.reconcileAll();
    sync.reconcileAll();
    await sync.idle();
    expect(store.read()).toHaveLength(before);
  });

  it('catches up after a restart from what the log already holds', async () => {
    await sync.stop();
    observe(head1); // arrives while nothing is listening
    expect(state.changes).toEqual({});

    sync.start();
    await sync.idle();
    expect(change().headSha).toBe(head1);
  });

  it('logs a failed fetch and succeeds on a later attempt', async () => {
    failFetch = true;
    observe(head1);
    await sync.idle();
    expect(state.changes).toEqual({});
    expect(logged).toEqual([`could not sync pull request ${ID}: network down`]);

    failFetch = false;
    sync.reconcileAll();
    await sync.idle();
    expect(change().headSha).toBe(head1);
  });

  it('rejects a repository name that could escape the mirror directory', () => {
    expect(() => mirror.dir('../../etc')).toThrow(/owner\/name/);
    expect(() => mirror.dir('../etc')).toThrow(/owner\/name/);
    expect(() => mirror.dir('acme/..')).toThrow(/owner\/name/);
    expect(() => mirror.dir('acme/shop/../../x')).toThrow(/owner\/name/);
  });
});
