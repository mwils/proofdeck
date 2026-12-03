import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CreateRunner } from './agentRunner';
import { AppCapabilities } from './appCapabilities';
import { AppStarters } from './appStarters';
import { AppManager } from './appManager';
import { AppStorage } from './appStorage';
import { AppWorkspaces } from './appWorkspace';
import { BundleStore } from './bundleStore';
import { ClaudeCodeRunner } from './claudeCodeRunner';
import { GitHubConnector, Poller, resolveGitHubToken } from './connectors';
import { GitHubMirror } from './connectors/github/mirror';
import { loadDaemonConfig } from './daemonConfig';
import { ClaudeCodeModelClient, FakeModelClient } from './modelClient';
import { createDemoRunner } from './demoRunner';
import { EventStore } from './eventStore';
import { Identity } from './identity';
import { PullRequestSync } from './pullRequestSync';
import { startServer } from './server';
import { TaskManager } from './taskManager';

/*
 * Environment:
 *   PROOFDECK_PORT           HTTP/WebSocket port (default 4317)
 *   PROOFDECK_HOME           where the log and worktrees live (default ~/.proofdeck)
 *   PROOFDECK_DB             event log path (default $PROOFDECK_HOME/events.db)
 *   PROOFDECK_RUNNER         `claude` (default) or `fake` for a scripted demo agent
 *                            (and a canned model for apps' model calls)
 *   PROOFDECK_ALLOWED_TOOLS  comma-separated tools the real agent may use without
 *                            asking, e.g. `Bash(pnpm test:*),Bash(git diff:*)`
 *   PROOFDECK_GITHUB_TOKEN   token for the read-only GitHub connector; falls back
 *                            to GITHUB_TOKEN, then to `gh auth token`
 *
 * Watched GitHub repositories and the actor-to-login mapping live in
 * $PROOFDECK_HOME/config.json (see daemonConfig.ts).
 */
const port = Number(process.env.PROOFDECK_PORT ?? 4317);
const home = process.env.PROOFDECK_HOME ?? join(homedir(), '.proofdeck');
const dbPath = process.env.PROOFDECK_DB ?? join(home, 'events.db');
const runnerKind = process.env.PROOFDECK_RUNNER ?? 'claude';
const allowedTools = (process.env.PROOFDECK_ALLOWED_TOOLS ?? '')
  .split(',')
  .map((tool) => tool.trim())
  .filter(Boolean);

const createRunner: CreateRunner =
  runnerKind === 'fake' ? createDemoRunner : () => new ClaudeCodeRunner({ allowedTools });

mkdirSync(dirname(dbPath), { recursive: true });
const store = new EventStore(dbPath);
const tasks = new TaskManager({ store, createRunner, worktreeRoot: join(home, 'worktrees') });
tasks.recover();
const bundles = new BundleStore(dbPath);
const apps = new AppManager({
  store,
  bundles,
  state: () => tasks.state,
  builds: { tasks, workspaces: new AppWorkspaces(join(home, 'apps'), bundles) },
});
apps.recover();
const appStorage = new AppStorage(dbPath);
const capabilities = new AppCapabilities({
  state: () => tasks.state,
  tasks,
  storage: appStorage,
  model: runnerKind === 'fake' ? new FakeModelClient() : new ClaudeCodeModelClient(),
});
const identity = new Identity(join(home, 'identity.json'));
const configPath = join(home, 'config.json');
const config = loadDaemonConfig(configPath);
if (config.error) console.warn(config.error);
const githubLogin = () => config.github.logins[identity.current.id] ?? null;

const server = await startServer({ store, tasks, apps, capabilities, starters: new AppStarters(), identity, githubLogin, port });
console.log(`proofdeck daemon on http://127.0.0.1:${server.port} (runner: ${runnerKind}, log: ${dbPath})`);

/** The read-only GitHub connector: observe pull requests, mirror their commits, keep their Changes in step. */
async function startGitHub(): Promise<() => Promise<void>> {
  const { repos, pollSeconds } = config.github;
  if (repos.length === 0) return () => Promise.resolve();
  const login = githubLogin();
  if (!login) {
    console.warn(`GitHub connector is off: add "${identity.current.id}": "<your GitHub login>" under github.logins in ${configPath}`);
    return () => Promise.resolve();
  }
  const found = await resolveGitHubToken();
  if (!found) {
    console.warn('GitHub connector is off: no token. Set PROOFDECK_GITHUB_TOKEN or sign in with `gh auth login`.');
    return () => Promise.resolve();
  }
  // Held in memory only, and handed out on request: it is never logged or written anywhere.
  const token = () => Promise.resolve(found);

  const mirror = new GitHubMirror({ root: join(home, 'mirrors'), token });
  const sync = new PullRequestSync({
    store,
    state: () => tasks.state,
    fetchPullRequest: (...args) => mirror.fetchPullRequest(...args),
    me: () => ({ actor: identity.current, githubLogin: login }),
  });
  const poller = new Poller({
    connectors: [new GitHubConnector({ repos, login, token })],
    state: () => tasks.state,
    append: (event) => {
      store.append(event);
    },
    intervalMs: pollSeconds * 1000,
  });
  sync.start();
  poller.start();
  // start() waits one interval before its first round; look now so the first screen is not empty for a minute.
  void poller.pollOnce().catch(() => undefined);
  // A fetch that failed (offline, say) is retried on the same cadence as polling.
  const retry = setInterval(() => sync.reconcileAll(), pollSeconds * 1000);
  console.log(`watching ${repos.join(', ')} on GitHub as ${login}, every ${pollSeconds}s (read-only)`);
  return async () => {
    clearInterval(retry);
    await poller.stop();
    await sync.stop();
  };
}
const stopGitHub = await startGitHub();

const shutdown = () => {
  Promise.allSettled([server.close(), tasks.shutdown(), apps.shutdown(), stopGitHub()])
    .then(() => {
      bundles.close();
      appStorage.close();
      store.close();
    })
    .catch((error: unknown) => console.error(error))
    .finally(() => process.exit(0));
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
