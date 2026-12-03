import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { CreateTaskCommandSchema, appBuilds, knownRepos, type Identity, type TaskState, type TaskStatus } from '@proofdeck/shared';
import { api } from './api';
import { AppsView } from './apps/AppsView';
import { AppView } from './apps/AppView';
import { AuditView } from './audit/AuditView';
import { ChangeView } from './ChangeView';
import { ago, taskStatus } from './format';
import { Ledger } from './Ledger';
import { stream as client } from './stream';
import { TaskView } from './TaskView';
import { WaitingView } from './waiting/WaitingView';

/** The selected task lives in the URL hash, so a review can be linked to and survives a reload. */
function useSelectedTask(): [string | null, (taskId: string | null) => void] {
  const read = () => /^#\/task\/(.+)$/.exec(location.hash)?.[1] ?? null;
  const [selected, setSelected] = useState(read);
  useEffect(() => {
    const onChange = () => setSelected(read());
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return [
    selected,
    (taskId) => {
      location.hash = taskId ? `#/task/${taskId}` : '#/';
    },
  ];
}

/** What needs a person comes first. */
const ORDER: Record<TaskStatus, number> = { awaiting_approval: -1, needs_review: 0, failed: 1, running: 2, queued: 3, done: 4, discarded: 5 };

export function App() {
  useEffect(() => {
    client.start();
    return () => client.stop();
  }, []);
  const { state, connection } = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const [selectedId, select] = useSelectedTask();
  const [route, setRoute] = useState(location.hash);
  useEffect(() => {
    const onChange = () => setRoute(location.hash);
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  const onEvents = route === '#/events';
  const onWaiting = route === '#/waiting';
  const onApps = route === '#/apps';
  const appRoute = /^#\/app\/([^/]+)$/.exec(route)?.[1];
  const app = appRoute ? state.apps[decodeURIComponent(appRoute)] : undefined;
  const changeRoute = /^#\/change\/(.+)$/.exec(route)?.[1];
  const change = changeRoute ? state.changes[decodeURIComponent(changeRoute)] : undefined;
  const [me, setMe] = useState<Identity>();
  useEffect(() => {
    api.identity().then(setMe, () => undefined);
  }, []);

  const tasks = Object.values(state.tasks).sort(
    (a, b) => ORDER[a.status] - ORDER[b.status] || b.createdAt.localeCompare(a.createdAt),
  );
  // A Change that came from a task is shown on that task's page, which has the task's actions.
  const selected = change?.origin.kind === 'task' ? state.tasks[change.origin.ref] : selectedId ? state.tasks[selectedId] : undefined;

  return (
    <div className="layout">
      <aside className="sidebar">
        <header className="brand">
          <a href="#/" className="logo">
            proofdeck
          </a>
          <small role="status" className={`connection ${connection === 'live' ? 'connected' : connection}`}>
            {connection}
          </small>
        </header>
        <a href="#/waiting" className="nav-top" aria-current={onWaiting ? 'page' : undefined}>
          Waiting on me
        </a>
        <a href="#/apps" className="nav-top" aria-current={onApps || appRoute ? 'page' : undefined}>
          Apps
        </a>
        <button type="button" className="new-task" onClick={() => select(null)}>
          New task
        </button>
        <TaskList tasks={tasks} selectedId={selectedId} />
        <footer className="sidebar-foot">
          <a href="#/events" aria-current={onEvents ? 'page' : undefined}>
            Events
          </a>
          {me && <ActorField me={me.actor} onChange={setMe} />}
        </footer>
      </aside>
      <main className="main">
        {onApps ? (
          <AppsView apps={state.apps} />
        ) : app ? (
          <AppView
            key={app.id}
            app={app}
            builds={appBuilds(state, app.id)}
            repos={knownRepos(state)}
            getState={() => client.getSnapshot().state}
            onEvent={client.onEvent}
          />
        ) : appRoute ? (
          <p className="muted">{connection === 'live' ? 'That app does not exist.' : 'Loading…'}</p>
        ) : onWaiting ? (
          me ? (
            <>
              <WaitingView state={state} me={{ actorId: me.actor.id, githubLogin: me.githubLogin }} />
              <Ledger state={state} />
            </>
          ) : (
            <p className="muted">Loading…</p>
          )
        ) : change && change.origin.kind !== 'task' ? (
          <ChangeView key={change.id} change={change} pullRequest={state.pullRequests[change.id]} />
        ) : changeRoute && !selected ? (
          <p className="muted">{connection === 'live' ? 'That change does not exist.' : 'Loading…'}</p>
        ) : onEvents ? (
          <AuditView tasks={state.tasks} lastSeq={state.lastSeq} load={api.events} />
        ) : selected ? (
          <TaskView
            key={selected.id}
            task={selected}
            changes={state.changes}
            me={me?.actor}
            app={selected.forApp ? state.apps[selected.forApp] : undefined}
          />
        ) : selectedId && connection !== 'live' ? (
          <p className="muted">Loading…</p>
        ) : (
          <NewTask onCreated={select} missing={selectedId !== null} />
        )}
      </main>
    </div>
  );
}

function TaskList({ tasks, selectedId }: { tasks: TaskState[]; selectedId: string | null }) {
  if (tasks.length === 0) return <p className="muted pad">No tasks yet.</p>;
  return (
    <nav aria-label="Tasks">
      <ul className="task-list">
        {tasks.map((task) => (
          <li key={task.id}>
            <a href={`#/task/${task.id}`} aria-current={task.id === selectedId ? 'page' : undefined}>
              <span className="task-list-title">{task.title}</span>
              <span className="task-list-meta">
                <span className={`status ${taskStatus(task).className}`}>{taskStatus(task).label}</span>
                <span className="muted">{ago(task.updatedAt)}</span>
              </span>
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** The name shown for the local person. Their id is fixed; only the name can be edited here. */
function ActorField({ me, onChange }: { me: Identity['actor']; onChange: (identity: Identity) => void }) {
  const [name, setName] = useState(me.displayName);
  const save = () => {
    if (name.trim() === '' || name === me.displayName) return setName(me.displayName);
    api.rename(name).then(onChange, () => setName(me.displayName));
  };
  return (
    <>
      <label htmlFor="actor">Acting as</label>
      <input
        id="actor"
        value={name}
        onChange={(event) => setName(event.target.value)}
        onBlur={save}
        onKeyDown={(event) => event.key === 'Enter' && event.currentTarget.blur()}
      />
    </>
  );
}

const REPO_KEY = 'proofdeck.repoPath';

/** Sends a command only. The new task appears when its event arrives on the stream. */
/** Whether the last task was started in auto mode, so the choice sticks until it is changed. */
const AUTO_KEY = 'proofdeck.autoMode';

export function NewTask({
  onCreated,
  missing,
  createTask = api.createTask,
}: {
  onCreated: (taskId: string) => void;
  missing: boolean;
  createTask?: typeof api.createTask;
}) {
  const [repoPath, setRepoPath] = useState(() => localStorage.getItem(REPO_KEY) ?? '');
  const [prompt, setPrompt] = useState('');
  const [auto, setAuto] = useState(() => localStorage.getItem(AUTO_KEY) === 'true');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const command = CreateTaskCommandSchema.safeParse({ repoPath, prompt, autonomy: auto ? 'auto' : 'ask' });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!command.success) return;
    setError(undefined);
    setBusy(true);
    try {
      const { taskId } = await createTask(command.data);
      localStorage.setItem(REPO_KEY, command.data.repoPath);
      localStorage.setItem(AUTO_KEY, String(auto));
      setPrompt('');
      onCreated(taskId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The request failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="new-task-form" onSubmit={(event) => void submit(event)}>
      <h1>New task</h1>
      {missing && <p className="note warn">That task does not exist.</p>}
      <p className="muted">
        The agent works in its own git worktree on a new branch. Your working copy is not touched until you approve a
        merge.
      </p>
      <label htmlFor="repo-path">Repository path</label>
      <input
        id="repo-path"
        value={repoPath}
        onChange={(event) => setRepoPath(event.target.value)}
        placeholder="/Users/you/code/project"
        spellCheck={false}
      />
      <label htmlFor="prompt">What should the agent do?</label>
      <textarea id="prompt" rows={6} value={prompt} onChange={(event) => setPrompt(event.target.value)} />
      <label className="check">
        <input type="checkbox" checked={auto} onChange={(event) => setAuto(event.target.checked)} />
        Auto mode
      </label>
      <p className="muted hint">
        {auto
          ? 'You are asked less often. The agent’s own safety check decides on anything the repo’s policy does not list, and refuses what it judges risky. Rules that say ask or deny still apply.'
          : 'You are asked before anything the repo’s policy does not list.'}
      </p>
      {error && (
        <p className="note warn" role="alert">
          {error}
        </p>
      )}
      <div className="buttons">
        <button type="submit" className="primary" disabled={!command.success || busy}>
          {busy ? 'Starting…' : 'Start task'}
        </button>
      </div>
    </form>
  );
}
