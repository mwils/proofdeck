import type { Actor, AppState, ChangeState, TaskState } from '@proofdeck/shared';
import { api } from './api';
import { ChangeReview, useExposureTracker } from './ChangeReview';
import { plural, taskStatus } from './format';
import { ReviewActions } from './review/ReviewActions';
import { Approvals, LiveRun } from './steering/Steering';

export function TaskView({
  task,
  changes,
  me,
  app,
}: {
  task: TaskState;
  changes: Record<string, ChangeState>;
  me?: Actor;
  /** The app this task builds, when it is an app build. */
  app?: AppState;
}) {
  // A task's review is the review of the Change it produced. Before its first run completes there is none.
  const change = task.changeIds.map((id) => changes[id]).findLast((candidate) => candidate !== undefined);
  const exposure = useExposureTracker(change?.id);
  const status = taskStatus(task);
  const working = task.status === 'running' || task.status === 'queued' || task.status === 'awaiting_approval';

  return (
    <article className="task">
      <header className="task-header">
        <div className="task-title">
          <h1>{task.title}</h1>
          <span className={`status ${status.className}`}>{status.label}</span>
          {task.autonomy === 'auto' && (
            <span className="status auto" title="The agent's own safety check decides on actions the policy does not list">
              Auto mode
            </span>
          )}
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

      {app && <AppBuildNote task={task} app={app} />}
      <Approvals task={task} api={api} />
      {working && <LiveRun task={task} api={api} />}
      {task.status === 'needs_review' && task.statusReason && <p className="note info">{task.statusReason}. Its work so far is below.</p>}
      {task.status === 'failed' && (
        <p className="note warn" role="alert">
          This run failed: {task.statusReason ?? 'no reason recorded'}. Any work it did is still on the branch. Request
          changes to continue in the same session, or discard.
        </p>
      )}
      {task.merging && (
        <p className="note info" role="status">
          Approved. Merging into <code>{task.baseBranch}</code>…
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

      {change && (
        // While the agent is working again, the reader is looking at the previous run: that is not exposure to what is coming.
        <ChangeReview change={change} version={`${task.status}:${task.runs}`} recordExposure={!working} exposure={exposure} />
      )}

      <ReviewActions task={task} api={api} change={change} me={me} exposure={exposure} />
    </article>
  );
}

/** On an app build: which app it builds, and what approving it does or did. */
function AppBuildNote({ task, app }: { task: TaskState; app: AppState }) {
  const published = app.versions.find((v) => v.builtBy?.taskId === task.id);
  const failure = app.publishFailure?.taskId === task.id ? app.publishFailure.reason : null;
  const link = <a href={`#/app/${app.id}`}>{app.name}</a>;
  if (published) {
    return (
      <p className="note info">
        Published as version {published.version} of {link}.
      </p>
    );
  }
  if (failure) {
    return (
      <p className="note warn" role="alert">
        This build of {link} was merged but could not be published: {failure}
      </p>
    );
  }
  return (
    <p className="note info">
      This task builds the app {link}. Approving it publishes the result as a new version.
    </p>
  );
}
