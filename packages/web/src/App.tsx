import { useEffect, useState, useSyncExternalStore, type FormEvent } from 'react';
import { CreateTaskCommandSchema, EVENTS_PATH, TASKS_PATH, type TaskState } from '@proofdeck/shared';
import { EventStreamClient } from './eventStream';

const streamUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${EVENTS_PATH}`;
const client = new EventStreamClient({ url: streamUrl });

const statusColor: Record<TaskState['status'], string> = {
  queued: '#6b7280',
  running: '#2563eb',
  needs_review: '#b45309',
  done: '#15803d',
  failed: '#b91c1c',
  discarded: '#9ca3af',
};

export function App() {
  useEffect(() => {
    client.start();
    return () => client.stop();
  }, []);
  const { state, connection } = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const tasks = Object.values(state.tasks).sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return (
    <main style={{ maxWidth: 720, margin: '2rem auto', padding: '0 1rem', fontFamily: 'system-ui' }}>
      <header style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
        <h1 style={{ fontSize: '1.25rem' }}>Tasks</h1>
        <small role="status">
          {connection} · seq {state.lastSeq}
        </small>
      </header>

      <NewTask />

      {tasks.length === 0 ? (
        <p style={{ color: '#6b7280' }}>No tasks yet.</p>
      ) : (
        <ul style={{ listStyle: 'none', padding: 0 }}>
          {tasks.map((task) => (
            <li
              key={task.id}
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                gap: '1rem',
                padding: '0.6rem 0',
                borderBottom: '1px solid #e5e7eb',
              }}
            >
              <span>{task.title}</span>
              <span style={{ color: statusColor[task.status], whiteSpace: 'nowrap' }}>
                {task.status.replace('_', ' ')}
              </span>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

/** Sends a command only. The new task appears when its event arrives on the stream. */
function NewTask() {
  const [repoPath, setRepoPath] = useState('');
  const [prompt, setPrompt] = useState('');
  const [error, setError] = useState<string>();
  const command = CreateTaskCommandSchema.safeParse({ repoPath, prompt });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!command.success) return;
    setError(undefined);
    try {
      const response = await fetch(TASKS_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(command.data),
      });
      if (!response.ok) throw new Error(`daemon answered ${response.status}`);
      setPrompt('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'request failed');
    }
  };

  return (
    <form onSubmit={(event) => void submit(event)} style={{ display: 'grid', gap: '0.5rem', margin: '1rem 0' }}>
      <input value={repoPath} onChange={(event) => setRepoPath(event.target.value)} placeholder="/path/to/repo" aria-label="Repository path" />
      <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} placeholder="What should the agent do?" aria-label="Prompt" rows={3} />
      <button type="submit" disabled={!command.success}>
        Create task
      </button>
      {error && <span role="alert" style={{ color: '#b91c1c' }}>{error}</span>}
    </form>
  );
}
