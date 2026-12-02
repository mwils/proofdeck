import { useEffect, useRef, useState } from 'react';
import { appFileUrl, type AppContext, type AppState, type Event, type State } from '@proofdeck/shared';
import { api } from '../api';
import { ago } from '../format';
import { AppBridgeHost, type BridgeDeps, type BridgeStatus } from './appBridge';

export type AppActions = Pick<
  typeof api,
  'activateApp' | 'renameApp' | 'archiveApp' | 'restoreApp' | 'review' | 'diff' | 'readRepoFile'
>;

export interface AppViewProps {
  app: AppState;
  /** Local repositories proofdeck knows, most recent first. */
  repos: string[];
  getState: () => State;
  onEvent: (listener: (event: Event) => void) => () => void;
  actions?: AppActions;
}

const repoKey = (appId: string) => `proofdeck.appRepo.${appId}`;

/** One app, running in its sandboxed frame, with the version and repository it runs against. */
export function AppView({ app, repos, getState, onEvent, actions = api }: AppViewProps) {
  // Follows the active version unless the person picked another one to try.
  const [picked, setPicked] = useState<number | null>(null);
  const version = picked ?? app.activeVersion;
  const [storedRepo, setStoredRepo] = useState(() => localStorage.getItem(repoKey(app.id)));
  const repo = storedRepo && repos.includes(storedRepo) ? storedRepo : (repos[0] ?? null);
  const [error, setError] = useState<string>();
  const [reloads, setReloads] = useState(0);

  const pickRepo = (next: string) => {
    localStorage.setItem(repoKey(app.id), next);
    setStoredRepo(next);
  };
  const run = (action: () => Promise<unknown>) => {
    setError(undefined);
    action().catch((cause: unknown) => setError(cause instanceof Error ? cause.message : 'The request failed'));
  };
  const rename = () => {
    const name = window.prompt('Rename app', app.name)?.trim();
    if (name && name !== app.name) run(() => actions.renameApp(app.id, name));
  };

  const record = app.versions.find((v) => v.version === version);
  const context: AppContext | null = version === null ? null : { appId: app.id, appName: app.name, version, repo, repos };

  return (
    <section className="app-view">
      <header className="app-bar">
        <h1>
          <a href="#/apps" className="muted">
            Apps
          </a>{' '}
          / {app.name}
        </h1>
        <div className="app-controls">
          {app.versions.length > 0 && (
            <label>
              Version{' '}
              <select
                value={version ?? ''}
                onChange={(event) => {
                  const next = Number(event.target.value);
                  setPicked(next === app.activeVersion ? null : next);
                }}
              >
                {[...app.versions].reverse().map((v) => (
                  <option key={v.version} value={v.version}>
                    v{v.version} · {ago(v.publishedAt)}
                    {v.version === app.activeVersion ? ' · active' : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
          {version !== null && version !== app.activeVersion && (
            <button
              type="button"
              onClick={() => run(async () => {
                await actions.activateApp(app.id, version);
                setPicked(null);
              })}
            >
              Make v{version} active
            </button>
          )}
          <label>
            Repository{' '}
            <select value={repo ?? ''} disabled={repos.length === 0} onChange={(event) => pickRepo(event.target.value)}>
              {repos.length === 0 && <option value="">none yet</option>}
              {repos.map((path) => (
                <option key={path} value={path}>
                  {path}
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="link" onClick={rename}>
            Rename
          </button>
          {app.archived ? (
            <button type="button" className="link" onClick={() => run(() => actions.restoreApp(app.id))}>
              Restore
            </button>
          ) : (
            <button type="button" className="link" onClick={() => run(() => actions.archiveApp(app.id))}>
              Archive
            </button>
          )}
        </div>
      </header>
      {app.archived && <p className="note info">This app is archived. It still runs; restore it to list it again.</p>}
      {app.prompt && <p className="muted app-prompt">{app.prompt}</p>}
      {error && (
        <p className="note warn" role="alert">
          {error}
        </p>
      )}
      {record && context ? (
        <AppFrame
          key={`${app.id}:${record.version}:${reloads}`}
          src={appFileUrl(app.id, record.version)}
          title={app.name}
          context={context}
          deps={{ getState, onEvent, actions }}
          onReload={() => setReloads((n) => n + 1)}
        />
      ) : (
        <p className="muted">This app has no version to run yet.</p>
      )}
    </section>
  );
}

interface FrameDeps {
  getState: () => State;
  onEvent: (listener: (event: Event) => void) => () => void;
  actions: AppActions;
}

/**
 * The sandboxed frame and its bridge. Keyed by version, so a different
 * version is a fresh frame with a fresh bridge; the bridge lives exactly as
 * long as the frame does.
 */
function AppFrame({
  src,
  title,
  context,
  deps,
  onReload,
}: {
  src: string;
  title: string;
  context: AppContext;
  deps: FrameDeps;
  onReload: () => void;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const hostRef = useRef<AppBridgeHost | null>(null);
  const latest = useRef({ context, deps });
  latest.current = { context, deps };
  const [status, setStatus] = useState<BridgeStatus>('waiting');

  useEffect(() => {
    const bridge: BridgeDeps = {
      getState: () => latest.current.deps.getState(),
      context: () => latest.current.context,
      onEvent: (listener) => latest.current.deps.onEvent(listener),
      review: (changeId) => latest.current.deps.actions.review(changeId),
      diff: (changeId, path) => latest.current.deps.actions.diff(changeId, path),
      readRepoFile: (query) => latest.current.deps.actions.readRepoFile(query),
      open: (target) => {
        location.hash = 'taskId' in target ? `#/task/${target.taskId}` : `#/change/${encodeURIComponent(target.changeId)}`;
      },
    };
    const host = new AppBridgeHost(() => frameRef.current?.contentWindow ?? null, bridge);
    hostRef.current = host;
    const stopStatus = host.onStatus(setStatus);
    const onMessage = (event: MessageEvent) => host.handleWindowMessage(event);
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      stopStatus();
      host.close();
      hostRef.current = null;
    };
  }, []);

  // Tell the app when what it runs against changes.
  const { repo, appName } = context;
  useEffect(() => {
    if (hostRef.current?.status === 'connected') hostRef.current.pushContext();
  }, [repo, appName]);

  return (
    <>
      {status === 'closed' && (
        <p className="note warn" role="alert">
          The app left its own page, so proofdeck closed its connection.{' '}
          <button type="button" className="link" onClick={onReload}>
            Reload the app
          </button>
        </p>
      )}
      <iframe
        ref={frameRef}
        className="app-frame"
        src={src}
        title={title}
        sandbox="allow-scripts allow-forms"
        referrerPolicy="no-referrer"
        onLoad={() => hostRef.current?.frameLoaded()}
      />
    </>
  );
}
