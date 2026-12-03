import { useEffect, useState, type FormEvent } from 'react';
import { BuildAppCommandSchema, type AppStarter, type AppState, type CreateAppResult } from '@proofdeck/shared';
import { api } from '../api';
import { ago } from '../format';

/** The ready-made apps the daemon offers. Injected, so tests can stand in for it. */
export interface StarterSource {
  list(): Promise<AppStarter[]>;
  install(starter: string): Promise<CreateAppResult>;
}

const daemonStarters: StarterSource = { list: () => api.appStarters(), install: (starter) => api.installStarter(starter) };

/** Every app, newest activity first, the box to ask for a new one, and ready-made starters. Archived apps are listed apart. */
export function AppsView({
  apps,
  buildApp = api.buildApp,
  starters = daemonStarters,
  onBuilt = (appId) => {
    location.hash = `#/app/${appId}`;
  },
}: {
  apps: Record<string, AppState>;
  buildApp?: typeof api.buildApp;
  starters?: StarterSource;
  /** Go to an app that was just built or installed. */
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
          No apps yet. Ask for one above, or add a starter below. A folder with an index.html can also be installed
          with <code>pnpm --filter @proofdeck/daemon app:install &lt;dir&gt;</code>.
        </p>
      ) : (
        <AppList apps={live} label="Apps" />
      )}
      <Starters source={starters} onInstalled={onBuilt} />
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

/** Ready-made apps, each added with one click as an app of its own. Hidden if the daemon offers none. */
function Starters({ source, onInstalled }: { source: StarterSource; onInstalled: (appId: string) => void }) {
  const [starters, setStarters] = useState<AppStarter[]>([]);
  const [adding, setAdding] = useState<string | null>(null);
  const [error, setError] = useState<string>();

  useEffect(() => {
    let live = true;
    source.list().then(
      (list) => live && setStarters(list),
      () => live && setStarters([]),
    );
    return () => {
      live = false;
    };
  }, [source]);

  if (starters.length === 0) return null;

  const add = async (id: string) => {
    setAdding(id);
    setError(undefined);
    try {
      onInstalled((await source.install(id)).appId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The request failed');
    } finally {
      setAdding(null);
    }
  };

  return (
    <section className="starters" aria-labelledby="starters-heading">
      <h2 id="starters-heading">Starters</h2>
      <p className="muted hint">Ready-made apps. Adding one makes it yours: rename it, or ask for changes, like any app.</p>
      <ul className="starter-list">
        {starters.map((starter) => (
          <li key={starter.id}>
            <div>
              <span className="app-list-name">{starter.name}</span>
              <p className="muted">{starter.description}</p>
            </div>
            <button type="button" disabled={adding !== null} onClick={() => void add(starter.id)} aria-label={`Add ${starter.name}`}>
              {adding === starter.id ? 'Adding…' : 'Add'}
            </button>
          </li>
        ))}
      </ul>
      {error && (
        <p className="note warn" role="alert">
          {error}
        </p>
      )}
    </section>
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
