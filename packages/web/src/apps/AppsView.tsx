import type { AppState } from '@proofdeck/shared';
import { ago } from '../format';

/** Every app, newest activity first. Archived apps are listed apart, so they can be restored. */
export function AppsView({ apps }: { apps: Record<string, AppState> }) {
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
      {live.length === 0 ? (
        <div className="note info">
          <p>No apps yet. To add one from a folder with an index.html, run:</p>
          <pre>pnpm --filter @proofdeck/daemon app:install examples/apps/triage-board</pre>
        </div>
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
