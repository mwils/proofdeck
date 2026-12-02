import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CreateRunner } from './agentRunner';
import { ClaudeCodeRunner } from './claudeCodeRunner';
import { createDemoRunner } from './demoRunner';
import { EventStore } from './eventStore';
import { Identity } from './identity';
import { startServer } from './server';
import { TaskManager } from './taskManager';

/*
 * Environment:
 *   PROOFDECK_PORT           HTTP/WebSocket port (default 4317)
 *   PROOFDECK_HOME           where the log and worktrees live (default ~/.proofdeck)
 *   PROOFDECK_DB             event log path (default $PROOFDECK_HOME/events.db)
 *   PROOFDECK_RUNNER         `claude` (default) or `fake` for a scripted demo agent
 *   PROOFDECK_ALLOWED_TOOLS  comma-separated tools the real agent may use without
 *                            asking, e.g. `Bash(pnpm test:*),Bash(git diff:*)`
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
const identity = new Identity(join(home, 'identity.json'));
const server = await startServer({ store, tasks, identity, port });
console.log(`proofdeck daemon on http://127.0.0.1:${server.port} (runner: ${runnerKind}, log: ${dbPath})`);

const shutdown = () => {
  Promise.allSettled([server.close(), tasks.shutdown()])
    .then(() => store.close())
    .catch((error: unknown) => console.error(error))
    .finally(() => process.exit(0));
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
