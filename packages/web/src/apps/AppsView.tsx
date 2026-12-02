import { useState, type FormEvent } from 'react';
import { BuildAppCommandSchema, type AppState } from '@proofdeck/shared';
import { api } from '../api';
import { ago } from '../format';

/** Every app, newest activity first, and the box to ask for a new one. Archived apps are listed apart. */
export function AppsView({
  apps,
  buildApp = api.buildApp,
  onBuilt = (appId) => {
    location.hash = `#/app/${appId}`;
  },
}: {
  apps: Record<string, AppState>;
  buildApp?: typeof api.buildApp;
  onBuilt?: (appId: string) => void;
}) {
  const all = Object.values(apps).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const live = all.filter((app) => !app.archived);
  const archived = all.filter((app) => app.archived);

  return (
    <section className="apps">
      <h1>Apps</h1>
      <p className="muted">
        Small tools that run beside proofdeck in a sandboxed frame. They can read what proofdeck knows and react to it
        live, but they reach it only through the app bridge.
      </p>
      <BuildForm buildApp={buildApp} onBuilt={onBuilt} />
      {live.length === 0 ? (
        <p className="muted">
          No apps yet. Ask for one above, or install a folder with an index.html:{' '}
          <code>pnpm --filter @proofdeck/daemon app:install examples/apps/triage-board</code>
        </p>
      ) : (
        <AppList apps={live} label="Apps" />
      )}
      {archived.length > 0 && (
        <details className="apps-archived">
          <summary>Archived ({archived.length})</summary>
          <AppList apps={archived} label="Archived apps" />
        </details>
      )}
    </section>
  );
}

function AppList({ apps, label }: { apps: AppState[]; label: string }) {
  return (
    <ul className="app-list" aria-label={label}>
      {apps.map((app) => (
        <li key={app.id}>
          <a href={`#/app/${app.id}`}>
            <span className="app-list-name">{app.name}</span>
            <span className="muted">
              {app.activeVersion === null ? 'no version' : `v${app.activeVersion}`}
              {app.versions.length > 1 ? ` of ${app.versions.length}` : ''} · {ago(app.updatedAt)}
            </span>
          </a>
          {app.prompt && <p className="muted app-list-prompt">{app.prompt}</p>}
        </li>
      ))}
    </ul>
  );
}

const AUTO_KEY = 'proofdeck.appAutoMode';

/** Starts an agent task that builds the app. The app appears when its event arrives; it runs once the build is approved. */
function BuildForm({ buildApp, onBuilt }: { buildApp: typeof api.buildApp; onBuilt: (appId: string) => void }) {
  const [prompt, setPrompt] = useState('');
  const [name, setName] = useState('');
  const [auto, setAuto] = useState(() => localStorage.getItem(AUTO_KEY) === 'true');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const command = BuildAppCommandSchema.safeParse({
    prompt,
    ...(name.trim() ? { name } : {}),
    autonomy: auto ? 'auto' : 'ask',
  });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!command.success) return;
    setBusy(true);
    setError(undefined);
    try {
      const { appId } = await buildApp(command.data);
      localStorage.setItem(AUTO_KEY, String(auto));
      setPrompt('');
      setName('');
      onBuilt(appId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The request failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="build-form" onSubmit={(event) => void submit(event)}>
      <label htmlFor="app-prompt">Ask for an app</label>
      <textarea
        id="app-prompt"
        rows={4}
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
        placeholder="A kanban of my review requests, grouped by area, with the riskiest first"
      />
      <div className="build-form-row">
        <label htmlFor="app-name">Name</label>
        <input id="app-name" value={name} onChange={(event) => setName(event.target.value)} placeholder="from the first line" />
        <label className="check">
          <input type="checkbox" checked={auto} onChange={(event) => setAuto(event.target.checked)} />
          Auto mode
        </label>
        <button type="submit" className="primary" disabled={!command.success || busy}>
          {busy ? 'Starting…' : 'Build it'}
        </button>
      </div>
      <p className="muted hint">
        An agent builds it as a task. You review its work like any other, and approving publishes the app.
      </p>
      {error && (
        <p className="note warn" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
