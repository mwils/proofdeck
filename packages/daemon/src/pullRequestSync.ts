import {
  DAEMON_ACTOR,
  approvalDepth,
  isPullRequestEvent,
  pullRequestRef,
  type Actor,
  type EventInput,
  type State,
} from '@proofdeck/shared';
import type { FetchedPullRequest } from './connectors/github/mirror';
import type { EventStore } from './eventStore';
import { loadRepoConfigAt } from './repoConfig';
import { describeChange } from './review';

export interface PullRequestSyncOptions {
  store: EventStore;
  state: () => State;
  /** Brings a pull request's commits into a local repository. */
  fetchPullRequest: (repo: string, number: number, baseRef: string, expectedHead: string) => Promise<FetchedPullRequest>;
  /** The local person and the forge login config maps them to. */
  me: () => { actor: Actor; githubLogin: string | null };
  log?: (line: string) => void;
}

/**
 * Keeps each observed pull request's Change in step with it.
 *
 * The connector only reports what the forge says. This turns that into the
 * Change that comprehension is tracked against: its commits are fetched, and
 * its files are area-mapped and risk-scored by the same code as a task's.
 * A new head moves the Change, which is what makes earlier views of touched
 * files stop counting. Nothing here writes to the forge.
 */
export class PullRequestSync {
  private readonly store: EventStore;
  private readonly log: (line: string) => void;
  private queue: Promise<void> = Promise.resolve();
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly options: PullRequestSyncOptions) {
    this.store = options.store;
    this.log = options.log ?? ((line) => console.warn(line));
  }

  /** React to pull request events as they are appended, and catch up on anything already in the log. */
  start(): void {
    this.unsubscribe = this.store.subscribe((event) => {
      if (isPullRequestEvent(event)) this.enqueue(event.changeId);
    });
    this.reconcileAll();
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    await this.idle();
  }

  /** Re-examine every pull request. Safe to call at any time: it only appends what is missing. */
  reconcileAll(): void {
    for (const changeId of Object.keys(this.options.state().pullRequests)) this.enqueue(changeId);
  }

  /** Resolves when nothing is queued or in flight. */
  async idle(): Promise<void> {
    let seen: Promise<void> | undefined;
    while (seen !== this.queue) {
      seen = this.queue;
      await seen;
    }
  }

  private enqueue(changeId: string): void {
    // One at a time, in order: each step reads the state the previous one left.
    this.queue = this.queue.then(() =>
      this.reconcile(changeId).catch((error: unknown) => {
        this.log(`could not sync pull request ${changeId}: ${error instanceof Error ? error.message : String(error)}`);
      }),
    );
  }

  private append(event: EventInput): void {
    this.store.append(event);
  }

  /** Bring one pull request's Change up to date. Idempotent: a second call with nothing new appends nothing. */
  private async reconcile(changeId: string): Promise<void> {
    const pr = this.options.state().pullRequests[changeId];
    if (!pr) return;
    const change = () => this.options.state().changes[changeId];

    // 1. The Change exists and is at the pull request's head. A pull request
    //    that was already finished before its commits were ever fetched is
    //    left alone: there is nothing waiting on anyone there.
    const existing = change();
    if (pr.status === 'open' && (!existing || existing.headSha !== pr.headSha)) {
      const fetched = await this.options.fetchPullRequest(pr.repo, pr.number, pr.baseRef, pr.headSha);
      const { areas } = await loadRepoConfigAt(fetched.dir, fetched.baseSha);
      const files = await describeChange(fetched.dir, fetched.baseSha, fetched.headSha, areas);
      if (!change()) {
        this.append({
          type: 'ChangeOpened',
          changeId,
          repo: fetched.dir,
          baseSha: fetched.baseSha,
          headSha: fetched.headSha,
          origin: { kind: 'pull_request', ref: pullRequestRef(pr.repo, pr.number) },
          files,
          actor: DAEMON_ACTOR,
        });
      } else if (change()!.headSha !== fetched.headSha) {
        this.append({
          type: 'ChangeHeadMoved',
          changeId,
          baseSha: fetched.baseSha,
          headSha: fetched.headSha,
          files,
          actor: DAEMON_ACTOR,
        });
      }
    }

    // 2. Approvals the local person gave on the forge. Proofdeck saw what it
    //    saw; whatever they did not open here may have been read there, so
    //    those files are recorded as "viewed elsewhere or not at all".
    const { actor, githubLogin } = this.options.me();
    const current = change();
    if (current && githubLogin) {
      for (const review of pr.reviews) {
        if (review.reviewer !== githubLogin || review.state !== 'approved') continue;
        const recorded = change()!.approvals.some(
          (approval) => approval.actor?.id === actor.id && approval.headSha === review.headSha,
        );
        if (recorded) continue;
        this.append({
          type: 'ChangeApproved',
          changeId,
          headSha: review.headSha,
          depth: approvalDepth(change()!, actor.id, 'elsewhere'),
          actor,
        });
      }
    }

    // 3. The pull request ended.
    if (change()?.status === 'open') {
      if (pr.status === 'merged') {
        const merged = this.store.read(changeId).findLast((event) => event.type === 'PullRequestMerged');
        this.append({
          type: 'ChangeMerged',
          changeId,
          mergeSha: merged?.type === 'PullRequestMerged' ? merged.mergeSha : null,
          into: pr.baseRef,
          actor: DAEMON_ACTOR,
        });
      } else if (pr.status === 'closed') {
        this.append({ type: 'ChangeClosed', changeId, actor: DAEMON_ACTOR });
      }
    }
  }
}
