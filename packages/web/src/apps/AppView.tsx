import { useEffect, useRef, useState, type FormEvent } from 'react';
import { RefineAppCommandSchema, appFileUrl, type AppContext, type AppState, type Event, type State, type TaskState } from '@proofdeck/shared';
import { api } from '../api';
import { ago, taskStatus } from '../format';
import { AppBridgeHost, type BridgeDeps, type BridgeStatus } from './appBridge';

export type AppActions = Pick<
  typeof api,
  | 'activateApp'
  | 'renameApp'
  | 'archiveApp'
  | 'restoreApp'
  | 'refineApp'
  | 'review'
  | 'diff'
  | 'readRepoFile'
  | 'appCommand'
  | 'appStorage'
  | 'appFetch'
  | 'appComplete'
>;

export interface AppViewProps {
  app: AppState;
  /** The app's build tasks, oldest first. */
  builds?: TaskState[];
  /** Local repositories proofdeck knows, most recent first. */
  repos: string[];
  getState: () => State;
  onEvent: (listener: (event: Event) => void) => () => void;
  actions?: AppActions;
}

const repoKey = (appId: string) => `proofdeck.appRepo.${appId}`;

/** One app, running in its sandboxed frame, with the version and repository it runs against. */
export function AppView({ app, builds = [], repos, getState, onEvent, actions = api }: AppViewProps) {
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
      <Builds app={app} builds={builds} refine={(prompt) => actions.refineApp(app.id, { prompt })} />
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
        <p className="muted">
          {builds.length > 0 ? 'The app runs here once its first build is approved.' : 'This app has no version to run yet.'}
        </p>
      )}
    </section>
  );
}

/**
 * The app's builds: the one in flight (reviewed on its task page like any
 * task), the box to ask for the next change, and the history.
 */
function Builds({ app, builds, refine }: { app: AppState; builds: TaskState[]; refine: (prompt: string) => Promise<unknown> }) {
  const open = builds.find((task) => task.status !== 'done' && task.status !== 'discarded');
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const valid = RefineAppCommandSchema.safeParse({ prompt }).success;
  const failure = app.publishFailure;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    setBusy(true);
    setError(undefined);
    try {
      await refine(prompt);
      setPrompt('');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'The request failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="app-builds" aria-label="Builds">
      {failure && (
        <p className="note warn" role="alert">
          An approved build could not be published: {failure.reason}{' '}
          <a href={`#/task/${failure.taskId}`}>See the build</a>
        </p>
      )}
      {open ? (
        <p className="note info" role="status">
          <span className={`status ${taskStatus(open).className}`}>{taskStatus(open).label}</span>{' '}
          <a href={`#/task/${open.id}`}>{open.title}</a>
          {open.status === 'needs_review'
            ? ': review it, then approve to publish, or request changes.'
            : open.status === 'awaiting_approval'
              ? ': the agent is waiting for you to allow an action.'
              : open.status === 'failed'
                ? ': the build failed. Request changes to continue it, or discard it.'
                : ': the agent is working on it.'}
        </p>
      ) : (
        <form className="refine-form" onSubmit={(event) => void submit(event)}>
          <label htmlFor="refine-prompt">{app.activeVersion === null ? 'Ask for a build' : 'Ask for a change'}</label>
          <div className="refine-row">
            <input
              id="refine-prompt"
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={app.activeVersion === null ? 'What should it do?' : `Starts from v${app.activeVersion}`}
            />
            <button type="submit" disabled={!valid || busy}>
              {busy ? 'Starting…' : 'Build'}
            </button>
          </div>
          {error && (
            <p className="note warn" role="alert">
              {error}
            </p>
          )}
        </form>
      )}
      {builds.length > 0 && (
        <details className="build-history">
          <summary>Builds ({builds.length})</summary>
          <ul>
            {[...builds].reverse().map((task) => {
              const version = app.versions.find((v) => v.builtBy?.taskId === task.id)?.version;
              return (
                <li key={task.id}>
                  <a href={`#/task/${task.id}`}>{task.title}</a>{' '}
                  <span className="muted">
                    {version ? `v${version}` : taskStatus(task).label} · {ago(task.createdAt)}
                  </span>
                </li>
              );
            })}
          </ul>
        </details>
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
      // Always for the app this frame was opened for: the id comes from proofdeck, not from the app.
      command: (command) => latest.current.deps.actions.appCommand(latest.current.context.appId, command),
      storage: async (op) => (await latest.current.deps.actions.appStorage(latest.current.context.appId, op)).result,
      fetch: (request) => latest.current.deps.actions.appFetch(latest.current.context.appId, request),
      complete: (request) => latest.current.deps.actions.appComplete(latest.current.context.appId, request),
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
