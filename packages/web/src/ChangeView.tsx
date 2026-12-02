import type { ChangeState, PullRequestState } from '@proofdeck/shared';
import { ChangeReview, useExposureTracker } from './ChangeReview';

const STATUS: Record<PullRequestState['status'], string> = { open: 'Open', merged: 'Merged', closed: 'Closed' };

/**
 * A pull request's page. The review below is the same component a task
 * uses. What differs is the frame: Proofdeck is read-only towards the forge,
 * so instead of an approve button there is a link to the pull request.
 */
export function ChangeView({ change, pullRequest }: { change: ChangeState; pullRequest: PullRequestState | undefined }) {
  const exposure = useExposureTracker(change.id);
  return (
    <article className="task">
      <header className="task-header">
        <div className="task-title">
          <h1>{pullRequest?.title ?? change.origin.ref}</h1>
          {pullRequest && <span className={`status pr-${pullRequest.status}`}>{STATUS[pullRequest.status]}</span>}
        </div>
        <p className="meta">
          <code>{change.origin.ref}</code>
          {pullRequest && (
            <span className="muted">
              {' '}
              by {pullRequest.author} into <code>{pullRequest.baseRef}</code>
              {pullRequest.draft && ' · draft'}
            </span>
          )}
        </p>
        {pullRequest && pullRequest.reviewRequested.length > 0 && (
          <p className="meta muted">Review requested from {pullRequest.reviewRequested.join(', ')}</p>
        )}
      </header>

      <ChangeReview change={change} version={`${pullRequest?.checks?.status}:${pullRequest?.status}`} exposure={exposure} />

      <footer className="actions" aria-label="Review actions">
        <div className="buttons">
          {pullRequest && (
            <a className="button primary" href={pullRequest.url} target="_blank" rel="noreferrer">
              Open the pull request on GitHub
            </a>
          )}
          <span className="muted">
            Proofdeck does not post reviews, comments or merges. Approve on GitHub; what you opened here is recorded when
            your approval is seen.
          </span>
        </div>
      </footer>
    </article>
  );
}
