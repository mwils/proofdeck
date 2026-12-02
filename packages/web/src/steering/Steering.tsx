import { useState, type FormEvent } from 'react';
import type { AgentAction, PendingApproval, TaskState } from '@proofdeck/shared';
import type { Api } from '../api';
import { ago, plural } from '../format';

type SteeringApi = Pick<Api, 'decide' | 'interrupt' | 'sendMessage'>;

function describe(action: AgentAction): { verb: string; subject: string } {
  switch (action.kind) {
    case 'shell':
      return { verb: 'run', subject: action.command };
    case 'file':
      return { verb: action.access === 'write' ? 'write to' : 'read', subject: action.path };
    case 'network':
      return { verb: 'reach', subject: action.url };
  }
}

/** Shared by every control here: run one command, show its error if it fails. */
function useCommand() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (action: () => Promise<unknown>): Promise<boolean> => {
    setBusy(true);
    setError(undefined);
    try {
      await action();
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The action failed');
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

/** The agent is paused on these. Nothing happens until a person answers. */
export function Approvals({ task, api }: { task: TaskState; api: SteeringApi }) {
  if (task.pendingApprovals.length === 0) return null;
  return (
    <section className="approvals" aria-labelledby="approvals-heading">
      <h2 id="approvals-heading">The agent is waiting for your approval</h2>
      <ul>
        {task.pendingApprovals.map((pending) => (
          <Approval key={pending.requestId} taskId={task.id} pending={pending} api={api} />
        ))}
      </ul>
    </section>
  );
}

function Approval({ taskId, pending, api }: { taskId: string; pending: PendingApproval; api: SteeringApi }) {
  const { busy, error, run } = useCommand();
  const [denying, setDenying] = useState(false);
  const [note, setNote] = useState('');
  const { verb, subject } = describe(pending.action);
  const decide = (decision: 'allow' | 'deny') =>
    void run(() => api.decide(taskId, { requestId: pending.requestId, decision, ...(note.trim() ? { note } : {}) }));

  return (
    <li className="approval">
      <p className="approval-ask">
        It wants to {verb} <code>{subject}</code>
      </p>
      <p className="hint">
        {pending.reason && <>{pending.reason}. </>}
        {pending.rule ? (
          <>
            Policy rule <code>{pending.rule}</code> says to ask.
          </>
        ) : (
          'No policy rule covers this, so the default is to ask.'
        )}{' '}
        Asked {ago(pending.requestedAt)}.
      </p>
      {error && (
        <p className="note warn" role="alert">
          {error}
        </p>
      )}
      {denying ? (
        <form
          className="action-form"
          onSubmit={(event) => {
            event.preventDefault();
            decide('deny');
          }}
        >
          <label htmlFor={`note-${pending.requestId}`}>Tell the agent what to do instead (optional)</label>
          <input id={`note-${pending.requestId}`} autoFocus value={note} onChange={(event) => setNote(event.target.value)} />
          <div className="buttons">
            <button type="submit" className="danger" disabled={busy}>
              Deny
            </button>
            <button type="button" onClick={() => setDenying(false)}>
              Back
            </button>
          </div>
        </form>
      ) : (
        <div className="buttons">
          <button type="button" className="primary" disabled={busy} onClick={() => decide('allow')}>
            Allow once
          </button>
          <button type="button" disabled={busy} onClick={() => setDenying(true)}>
            Deny…
          </button>
        </div>
      )}
    </li>
  );
}

/** Live view of a working agent, with the two ways to steer it: say something, or stop it. */
export function LiveRun({ task, api }: { task: TaskState; api: SteeringApi }) {
  const message = useCommand();
  const interrupt = useCommand();
  const [text, setText] = useState('');
  const [sent, setSent] = useState(0);
  const agentStarted = task.sessionId !== null;

  const send = async (event: FormEvent) => {
    event.preventDefault();
    if (await message.run(() => api.sendMessage(task.id, { text }))) {
      setText('');
      setSent(sent + 1);
    }
  };

  return (
    <section className="live-run" aria-labelledby="live-heading">
      <div className="live-head">
        <h2 id="live-heading" role="status">
          {task.status === 'awaiting_approval' ? 'The agent is paused' : agentStarted ? 'The agent is working' : 'Preparing the worktree'}
        </h2>
        <span className="muted">
          {plural(task.filesEdited, 'edit')}, {plural(task.commandsRun, 'command')}
          {task.commandsFailed > 0 && ` (${task.commandsFailed} failed)`}
        </span>
        <button
          type="button"
          className="quiet-danger"
          disabled={!agentStarted || interrupt.busy}
          onClick={() => void interrupt.run(() => api.interrupt(task.id))}
        >
          {interrupt.busy ? 'Stopping…' : 'Interrupt'}
        </button>
      </div>
      {task.lastOutput && <p className="last-output">{task.lastOutput}</p>}

      <form className="steer" onSubmit={(event) => void send(event)}>
        <label htmlFor="steer-message">Message the agent while it works</label>
        <div className="steer-row">
          <input
            id="steer-message"
            value={text}
            onChange={(event) => setText(event.target.value)}
            placeholder="e.g. Use the existing logger rather than adding a dependency"
            disabled={!agentStarted}
          />
          <button type="submit" disabled={!agentStarted || text.trim() === '' || message.busy}>
            Send
          </button>
        </div>
        {sent > 0 && !message.error && <p className="hint">Sent. The agent reads it at its next step.</p>}
      </form>
      {(message.error ?? interrupt.error) && (
        <p className="note warn" role="alert">
          {message.error ?? interrupt.error}
        </p>
      )}
      <p className="hint">Interrupting keeps the work done so far and sends the task to review.</p>
    </section>
  );
}
