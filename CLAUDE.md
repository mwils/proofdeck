# Agent instructions

This repo is an AI-native development console. The unit of work is a TASK
(an intent plus an isolated change in flight), not a file.

## Architecture

- packages/daemon: Node + TypeScript. Owns tasks, git worktrees, agent
  processes, and an append-only event log in SQLite. Headless; no UI code.
- packages/web: React + TypeScript + Vite. A client of the daemon over
  WebSocket (events) and HTTP (commands). Holds no source of truth.
- packages/shared: Zod schemas for every event and command. Both sides
  import types from here; nothing is defined twice.

## Rules

- Every state change is an event appended to the log. Current state is
  derived by folding events. The log is also the audit trail, so events
  are never mutated or deleted.
- Agents are reached only through the AgentRunner interface. No vendor
  SDK imports outside its implementations.
- Each task runs in its own git worktree on its own branch. Nothing
  writes to the user's working copy.
- Strict TypeScript, pnpm workspaces, Vitest. Every change ships with
  tests and must pass typecheck, lint, and test before it is called done.

## Comprehension model

The product focus is comprehension debt: keeping a person's understanding of
the codebase current as agents change it.

- Comprehension is tracked against a Change (repo, baseSha, headSha, origin),
  never against a task. A task is one origin of a Change. Area, DecisionMade,
  ReviewExposure and approval-depth events carry a changeId, not a taskId.
- Exposure is tied to the head it was viewed at. If later commits touch a
  file, an earlier view of it no longer counts.
- Exposure and approval depth are facts, not scores. Nothing is gated on them.
- Actors are { id, displayName } with a stable id. There is no login.
- Event schemas only change additively: a log written by an older build must
  always parse.

## Connectors

- A Connector is a read-only source of events from outside (`poll()` returns
  new events). GitHub is the first. Nothing outside
  `packages/daemon/src/connectors/github` talks to GitHub or imports a
  GitHub client.
- Strictly read-only: proofdeck posts no comments, reviews or merges. For a
  pull request the approve action is a link to the pull request.
- The token comes from the environment or `gh auth token`, lives in memory
  only, and must never reach the event log, the database, or a log line.
- No webhooks. The daemon listens on loopback only.
- A pull request maps to a Change with origin `pull_request`. Its commits are
  fetched into a daemon-managed bare mirror so the same diff, area and risk
  code runs on it as on a task. The review surface has one code path for
  every origin.

## Apps

Generated mini-apps: small static web apps that run beside proofdeck.

- An app is its own event subject (`appId`), like a task or a change.
  `AppVersionPublished` names a bundle by hash; the files live in the
  `app_bundle_files` table of `events.db`, content-addressed and, like the
  log, never updated or deleted.
- An app runs in an iframe sandboxed without `allow-same-origin`, and its
  files are served with a CSP `sandbox` header, so it always has an opaque
  origin. It reaches proofdeck only through the bridge (`shared/src/apps.ts`,
  host in `web/src/apps/appBridge.ts`); the daemon refuses an opaque origin
  on every route except app files and `/apps/sdk.js`.
- Only the first document in an app frame gets a bridge port. If the frame
  navigates, the port is closed and never replaced.
- Repository files are read from git at a ref, and only from repositories
  proofdeck has run a task in.
- An app is built by an agent task: `POST /apps/build` (or `/apps/:id/refine`)
  creates an ordinary task, marked `forApp` on its TaskCreated, whose repoPath
  is the app's workspace (`$PROOFDECK_HOME/apps/<appId>`, a git repo on
  `main`). It is reviewed like any task; approving merges into the
  workspace, and the merged files are published as a new version. A build
  that is not a publishable app is refused at approval, before the merge.
- A workspace is not the record. Before every build it is brought back in
  step with the app's active version, so building after a rollback starts
  from the version that runs. Its `CLAUDE.md` (`daemon/src/appGuide.ts`) and
  `proofdeck-app.d.ts` (copied from `shared/src/appSdkTypes.ts`) are written
  by proofdeck and never published. appSdkTypes.test.ts fails if the real
  State drifts from what that file promises the agent.
- One open build per app at a time; follow-ups to it go through request
  changes.
- Beyond reading, an app can create tasks (only in repositories proofdeck
  has run a task in), decide approvals and send messages. These go through
  `POST /apps/:id/command` (`daemon/src/appCapabilities.ts`) and are recorded
  under the app's own actor (`app:<appId>`), never the person's. An app
  cannot approve, merge or discard a task, or record review exposure.
- App storage (`app_kv` table in `events.db`) is the one exception to
  "every state change is an event": it is the app's private key-value data,
  not proofdeck state, and is overwritten in place.
- `proofdeck.fetch` is proxied by the daemon (`daemon/src/appFetch.ts`) so
  apps can reach hosts without CORS. It refuses loopback, unspecified and
  link-local addresses, checked on the URL, on every DNS answer and on every
  redirect, so an app can never call the daemon itself. Fetches are not
  logged.
- `proofdeck.claude.complete` goes through the `ModelClient` interface
  (`daemon/src/modelClient.ts`), the only place outside the AgentRunner
  implementations that starts a vendor CLI. Calls have no tools, and at most
  two run at once.
- Starters: each folder in `examples/apps/` with a `.starter.json` (name,
  description) and an index.html is offered on the Apps page
  (`GET`/`POST /apps/starters`, `daemon/src/appStarters.ts`). Adding one
  publishes its files as a new app, the same as any other version; after
  that it is an ordinary app with no tie to its folder.
  appStarters.test.ts checks every shipped starter is a publishable bundle.
- Apps can also be installed from a folder with
  `pnpm --filter @proofdeck/daemon app:install <dir>`.

## Commands

- `pnpm check` runs typecheck, lint, and test across the workspace.
- `pnpm typecheck`, `pnpm lint`, `pnpm test` run each one alone.
- `pnpm dev` starts the daemon (port 4317) and the web app together.
  The daemon does not restart on source changes: it owns running agents, and
  when proofdeck is used on its own repo a merge rewrites its source. Use
  `pnpm --filter @proofdeck/daemon dev:watch` when you want a restarting daemon.
- `PROOFDECK_RUNNER=fake pnpm dev` uses a scripted agent instead of a real one.

## Repo files proofdeck reads (in the repo a task runs against)

- `.proofdeck/config.json`: `setup` and `checks` commands, and `areas`
  (system area name to path globs).
- `.proofdeck/policy.json`: rules mapping shell commands, file paths and
  network hosts to allow, auto, ask or deny. Read from the task's base commit.
  `auto` leaves the action to the agent's own safety check (Claude Code's
  auto mode) instead of a person; with an agent that has none it means ask.
  A task started in auto mode (a tick box on the New task form, recorded on
  its TaskCreated event) treats a policy default of `ask` as `auto`.

## Daemon files (in $PROOFDECK_HOME, default ~/.proofdeck)

- `events.db`: the event log. `identity.json`: the local person's stable id.
- `config.json`: watched GitHub repos, poll interval, and the mapping from
  actor id to GitHub login (see `packages/daemon/src/daemonConfig.ts`).
- `worktrees/`: one per task. `mirrors/`: one bare repository per watched repo.
- `apps/`: one git workspace per app, where its builds run.
