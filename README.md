# proofdeck

**A local console for working with coding agents without losing track of your own codebase.**

Agents can change code faster than a person can read it. The gap between what
has changed and what anyone actually understands is *comprehension debt*, and
it grows quietly: every approved-but-unread diff adds to it.

proofdeck runs agent tasks in isolated git worktrees, puts their changes and
your teammates' pull requests on one review surface, and keeps an honest
record of what a person has and has not looked at. It records facts. It does
not score you, and it does not block anything.

> **Status: early.** proofdeck is usable for local experiments, but it is
> pre-1.0, has no packaged release, and its interfaces will change. Run it
> from source.

## What it does

- **Tasks, not files.** You describe an intent; proofdeck creates a branch and
  a worktree for it, runs your setup and checks, and starts an agent there.
  Nothing writes to your own working copy.
- **One review surface for every change.** An agent's task and a GitHub pull
  request are both a *Change* (repo, base, head), so the same diff, area and
  risk views apply to each.
- **Exposure tracking.** proofdeck records which files of a change you had
  open, at which commit. If later commits touch a file, the earlier view no
  longer counts.
- **Agents that explain themselves.** Each task ends with a structured report:
  a summary, assumptions, uncertainties and the decisions made, with the
  alternatives that were rejected.
- **Graduated autonomy.** A policy file in your repo maps shell commands, file
  paths and network hosts to `allow`, `ask` or `deny`. When the answer is
  `ask`, the agent waits for you.
- **A complete audit trail.** Every state change is an event in an append-only
  SQLite log. Current state is derived by folding that log, and events are
  never edited or deleted.
- **Waiting on me.** One view, organised by system area, of what you have not
  yet read: your tasks, your pull requests, and pull requests where your
  review is requested. It is ordered by risk and unviewed change, never by
  age.
- **Read-only GitHub.** proofdeck observes pull requests and fetches their
  commits. It never posts comments, reviews or merges; approving a pull
  request is a link to GitHub.
- **Local by default.** The daemon listens on loopback only. There is no
  login, no hosted service and no webhooks.

## Quick start

You need [Node.js](https://nodejs.org) 20 or later, [pnpm](https://pnpm.io) 9
and git.

```sh
git clone https://github.com/mwils/proofdeck.git
cd proofdeck
pnpm install
PROOFDECK_RUNNER=fake pnpm dev
```

Open the URL that Vite prints (usually <http://localhost:5173>). Create a
task, giving it the path to any git repository on your machine and something
to do. The `fake` runner is a scripted agent, so you can explore the whole
flow without an agent installed or any tokens spent.

### Using a real agent

Install [Claude Code](https://claude.com/claude-code) so that `claude` is on
your `PATH` and signed in, then run:

```sh
pnpm dev
```

The daemon starts on port 4317 and the web app alongside it.

## Configuration

### In the repository a task runs against

Both files are optional and are committed to that repository.

`.proofdeck/config.json` sets up worktrees and names the areas of the system:

```json
{
  "setup": ["pnpm install --frozen-lockfile"],
  "checks": ["pnpm test", "pnpm lint"],
  "areas": { "auth": ["src/auth/**"], "ci": [".github/**"] }
}
```

`setup` runs once in a new worktree. `checks` run before the agent starts and
after it finishes. `areas` maps an area name to path globs, so a change can be
described by the parts of the system it touches.

`.proofdeck/policy.json` decides what an agent may do without asking:

```json
{
  "default": "ask",
  "rules": [
    { "action": "shell", "pattern": "pnpm test*", "decision": "allow" },
    { "action": "file", "pattern": "src/**", "access": "write", "decision": "allow" },
    { "action": "file", "pattern": ".env*", "decision": "deny", "reason": "Secrets" },
    { "action": "network", "pattern": "registry.npmjs.org", "decision": "allow" }
  ]
}
```

Rules are tried in order and the first match decides. The policy is read from
the task's base commit, so an agent cannot loosen its own rules. Without a
policy file, a conservative built-in default applies.

### Watching GitHub pull requests

Create `~/.proofdeck/config.json`:

```json
{
  "github": {
    "repos": ["acme/shop"],
    "pollSeconds": 60,
    "logins": { "<your actor id>": "<your GitHub login>" }
  }
}
```

Your actor id is shown by `curl http://127.0.0.1:4317/identity` while the
daemon is running. The token is taken from `PROOFDECK_GITHUB_TOKEN`, then
`GITHUB_TOKEN`, then `gh auth token`. It is held in memory only and is never
written to the event log, the database or a log line.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PROOFDECK_PORT` | `4317` | HTTP and WebSocket port of the daemon |
| `PROOFDECK_HOME` | `~/.proofdeck` | Where the event log, worktrees and mirrors live |
| `PROOFDECK_DB` | `$PROOFDECK_HOME/events.db` | Path of the event log |
| `PROOFDECK_RUNNER` | `claude` | `claude`, or `fake` for the scripted agent |
| `PROOFDECK_ALLOWED_TOOLS` | none | Comma-separated tools the real agent may use without asking, such as `Bash(pnpm test:*)` |
| `PROOFDECK_GITHUB_TOKEN` | none | Token for the read-only GitHub connector |

## How it is built

proofdeck is a pnpm workspace of three TypeScript packages:

| Package | Role |
| --- | --- |
| [`packages/daemon`](packages/daemon) | Node. Owns tasks, git worktrees, agent processes, connectors and the event log. Headless. |
| [`packages/web`](packages/web) | React and Vite. A client of the daemon over WebSocket (events) and HTTP (commands). Holds no source of truth. |
| [`packages/shared`](packages/shared) | Zod schemas for every event and command, and the pure functions that fold events into state. |

A few principles hold the design together:

- **Event-sourced.** Every state change is an appended event. Schemas only
  change additively, so a log written by an older build always parses.
- **Agents sit behind one interface.** The daemon reaches agents only through
  `AgentRunner`. Claude Code is the first implementation; supporting another
  agent means writing another one.
- **Connectors are read-only sources of events.** GitHub is the first, and all
  GitHub code lives in `packages/daemon/src/connectors/github`.
- **Comprehension belongs to a Change, not a task.** A task is one origin of a
  Change; a pull request is another.

[`CLAUDE.md`](CLAUDE.md) states these rules in full. It is written for coding
agents, and it is also the shortest accurate description of the architecture
for people.

## Contributing

Contributions are welcome: bug reports, ideas and pull requests alike. The
project is young, so a well-described problem is as useful as a patch.

- **Found a bug or have an idea?** Open an
  [issue](https://github.com/mwils/proofdeck/issues). For anything larger than
  a small fix, please open one before writing code so the approach can be
  agreed first.
- **Sending a change?** Fork the repository, make the change with tests, and
  check that this passes before opening a pull request:

  ```sh
  pnpm check   # typecheck, lint and test across the workspace
  ```

  `pnpm typecheck`, `pnpm lint` and `pnpm test` run each step alone.

Some places where help would go a long way:

- more `AgentRunner` implementations, for agents other than Claude Code
- more connectors, for code hosts other than GitHub
- trying proofdeck on your own repositories and reporting what was confusing

Please keep to the rules in [`CLAUDE.md`](CLAUDE.md) when you change code. The
ones that most often matter are that events are never mutated, event schemas
only change additively, and connectors never write to the outside world.

## License

[MIT](LICENSE)
