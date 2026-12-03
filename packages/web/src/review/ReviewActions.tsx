import { useState } from 'react';
import { approvalDepth, type Actor, type ChangeState, type TaskState } from '@proofdeck/shared';
import type { Api } from '../api';
import type { ExposureTracker } from '../exposure';

type Mode = 'idle' | 'changes' | 'discard';

interface Props {
  task: TaskState;
  api: Pick<Api, 'approve' | 'requestChanges' | 'discard'>;
  /** The task's open Change and the local person, for the "what you have opened" line. */
  change?: ChangeState;
  me?: Actor;
  exposure?: ExposureTracker;
}

/** Approve, request changes, discard. Each sends one command; the outcome arrives as events. */
export function ReviewActions({ task, api, change, me, exposure }: Props) {
  const [mode, setMode] = useState<Mode>('idle');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();

  const merging = busy === 'approve' || task.merging;
  // Once approved, the merge is under way: nothing else can be asked of the task until it lands or fails.
  const inReview = task.status === 'needs_review' && !task.merging;
  const canRequest = inReview || (task.status === 'failed' && task.worktreePath !== null);
  const canDiscard = task.status !== 'done' && task.status !== 'discarded';
  if (!canDiscard) return null;

  const run = async (label: string, action: () => Promise<unknown>) => {
    setBusy(label);
    setError(undefined);
    try {
      await action();
      setMode('idle');
      setMessage('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The action failed');
    } finally {
      setBusy(undefined);
    }
  };

  const approve = async () => {
    // Report whatever is on screen right now first, so the approval records it as seen.
    await exposure?.flush();
    await api.approve(task.id);
  };

  return (
    <footer className="actions" aria-label="Review actions">
      {error && (
        <p className="note warn" role="alert">
          {error}
        </p>
      )}

      {mode === 'changes' && (
        <form
          className="action-form"
          onSubmit={(event) => {
            event.preventDefault();
            void run('changes', () => api.requestChanges(task.id, { message }));
          }}
        >
          <label htmlFor="changes-message">What should the agent change? This goes to the same agent session.</label>
          <textarea
            id="changes-message"
            rows={3}
            autoFocus
            value={message}
            onChange={(event) => setMessage(event.target.value)}
          />
          <div className="buttons">
            <button type="submit" className="primary" disabled={message.trim() === '' || busy !== undefined}>
              Send to agent
            </button>
            <button type="button" onClick={() => setMode('idle')}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {mode === 'discard' && (
        <div className="action-form">
          <p>Discard this task? Its worktree and branch are deleted. The event history is kept.</p>
          <div className="buttons">
            <button type="button" className="danger" disabled={busy !== undefined} onClick={() => void run('discard', () => api.discard(task.id))}>
              Yes, discard
            </button>
            <button type="button" onClick={() => setMode('idle')}>
              Keep it
            </button>
          </div>
        </div>
      )}

      {mode === 'idle' && (
        <div className="buttons">
          <button type="button" className="primary" disabled={!inReview || busy !== undefined} onClick={() => void run('approve', approve)}>
            {merging ? (task.forApp ? 'Publishing…' : 'Merging…') : task.forApp ? 'Approve and publish' : `Approve and merge into ${task.baseBranch ?? 'base'}`}
          </button>
          <button type="button" disabled={!canRequest || busy !== undefined} onClick={() => setMode('changes')}>
            Request changes
          </button>
          <button type="button" className="quiet-danger" disabled={busy !== undefined || task.merging} onClick={() => setMode('discard')}>
            Discard
          </button>
          {inReview && change && me ? (
            <Opened change={change} me={me} />
          ) : (
            !inReview && !merging && <span className="muted">Approve becomes available when the run is ready for review.</span>
          )}
        </div>
      )}
    </footer>
  );
}

/** What this person has opened so far. Stated, not judged: approving is allowed whatever it says. */
function Opened({ change, me }: { change: ChangeState; me: Actor }) {
  const depth = approvalDepth(change, me.id);
  const files = depth.files.filter((file) => file.state === 'viewed').length;
  const decisions = depth.decisions.filter((decision) => decision.viewed).length;
  return (
    <span className="muted opened" role="status">
      You have opened {files} of {depth.files.length} files
      {depth.decisions.length > 0 && ` and ${decisions} of ${depth.decisions.length} decisions`}. This is recorded with
      your approval.
    </span>
  );
}
