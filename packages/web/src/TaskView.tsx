import { useEffect, useMemo, useState } from 'react';
import type { Actor, ChangeState, Review, TaskState } from '@proofdeck/shared';
import { api } from './api';
import { ExposureTracker } from './exposure';
import { STATUS_LABEL, plural } from './format';
import { ReviewActions } from './review/ReviewActions';
import { ReviewView } from './review/ReviewView';
import { Approvals, LiveRun } from './steering/Steering';

/** Fetches the derived review for a Change, again whenever its head moves or its origin task changes state. */
function useReview(change: ChangeState | undefined, version: string): { review?: Review; error?: string } {
  const [result, setResult] = useState<{ key: string; review?: Review; error?: string }>({ key: '' });
  const changeId = change?.id;
  const key = `${changeId}:${change?.headSha}:${version}`;

  useEffect(() => {
    if (!changeId) return;
    let cancelled = false;
    api.review(changeId).then(
      (review) => !cancelled && setResult({ key, review }),
      (cause: unknown) => !cancelled && setResult({ key, error: cause instanceof Error ? cause.message : 'Could not load the review' }),
    );
    return () => {
      cancelled = true;
    };
  }, [changeId, key]);

  return result.key === key ? result : {};
}

/** One tracker per Change on screen. Whatever is still open is reported when the view goes away. */
function useExposureTracker(changeId: string | undefined): ExposureTracker | undefined {
  const tracker = useMemo(
    () => (changeId ? new ExposureTracker((command) => api.exposure(changeId, command)) : undefined),
    [changeId],
  );
  useEffect(() => {
    if (!tracker) return;
    const end = () => tracker.end();
    window.addEventListener('pagehide', end);
    return () => {
      window.removeEventListener('pagehide', end);
      tracker.end();
    };
  }, [tracker]);
  return tracker;
}

export function TaskView({ task, changes, me }: { task: TaskState; changes: Record<string, ChangeState>; me?: Actor }) {
  // A task's review is the review of the Change it produced. Before its first run completes there is none.
  const change = task.changeIds.map((id) => changes[id]).findLast((candidate) => candidate !== undefined);
  const { review, error } = useReview(change, `${task.status}:${task.runs}`);
  const exposure = useExposureTracker(change?.id);
  const working = task.status === 'running' || task.status === 'queued' || task.status === 'awaiting_approval';

  return (
    <article className="task">
      <header className="task-header">
        <div className="task-title">
          <h1>{task.title}</h1>
          <span className={`status ${task.status}`}>{STATUS_LABEL[task.status]}</span>
        </div>
        <p className="meta">
          {task.branch && task.baseBranch && (
            <>
              <code>{task.branch}</code> → <code>{task.baseBranch}</code>
            </>
          )}
          {task.repoPath && <span className="muted"> in {task.repoPath}</span>}
          {task.runs > 1 && <span className="muted"> · {plural(task.runs, 'run')}</span>}
        </p>
        {task.prompt !== task.title && (
          <details className="prompt">
            <summary>Original request</summary>
            <pre>{task.prompt}</pre>
          </details>
        )}
      </header>

      <Approvals task={task} api={api} />
      {working && <LiveRun task={task} api={api} />}
      {task.status === 'needs_review' && task.statusReason && <p className="note info">{task.statusReason}. Its work so far is below.</p>}
      {task.status === 'failed' && (
        <p className="note warn" role="alert">
          This run failed: {task.statusReason ?? 'no reason recorded'}. Any work it did is still on the branch. Request
          changes to continue in the same session, or discard.
        </p>
      )}
      {task.mergeError && (
        <p className="note warn" role="alert">
          The merge did not happen: {task.mergeError}
        </p>
      )}
      {task.status === 'done' && task.mergeCommit && (
        <p className="note info">
          Merged into <code>{task.baseBranch}</code> as <code>{task.mergeCommit.slice(0, 10)}</code>.
        </p>
      )}

      {error && <p className="note warn">{error}</p>}
      {change && review ? (
        // While the agent is working again, the reader is looking at the previous run: do not record that as exposure to what is coming.
        <ReviewView change={change} review={review} exposure={working ? undefined : exposure} />
      ) : (
        change && !error && <p className="muted">Loading review…</p>
      )}

      <ReviewActions task={task} api={api} change={change} me={me} exposure={exposure} />
    </article>
  );
}
