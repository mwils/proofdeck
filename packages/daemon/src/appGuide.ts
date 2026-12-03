import { MAX_APP_FILES, MAX_APP_FILE_BYTES } from '@proofdeck/shared';

/** Files proofdeck puts in every app workspace for the agent. They are never published as part of the app. */
export const APP_GUIDE_PATH = 'CLAUDE.md';
export const APP_TYPES_PATH = 'proofdeck-app.d.ts';

/**
 * The CLAUDE.md of an app workspace: everything an agent needs to build a
 * proofdeck app, and the limits it must stay inside.
 */
export const APP_GUIDE = `# Building a proofdeck app

This repository is one proofdeck app: a small static web app that runs beside
proofdeck, in a sandboxed frame, and reads what proofdeck knows through a
bridge. When your work is approved, the files here become a new version of the
app.

## What gets published

- Every file in this repository except this ${APP_GUIDE_PATH}, ${APP_TYPES_PATH},
  dotfiles and anything under a directory whose name starts with a dot.
- \`index.html\` at the root is the entry point. It must exist.
- Text files only (HTML, JS, CSS, SVG, JSON, Markdown), at most ${MAX_APP_FILES} files,
  each under ${Math.floor(MAX_APP_FILE_BYTES / 1024)} KB. Paths may use letters, digits, \`.\`, \`_\`, \`-\`, spaces and \`/\`.
- There is no build step: what you write is served as is. Use plain JavaScript
  ES modules (\`<script type="module">\`). No package.json, no npm install, no
  TypeScript that needs compiling.
- Refer to your own files with relative paths (\`./app.js\`, \`style.css\`).

## Reading proofdeck

\`\`\`js
import proofdeck from '/apps/sdk.js'; // exactly this path

const context = await proofdeck.getContext(); // { appName, repo, repos, ... }
const state = await proofdeck.getState();     // tasks, changes, pullRequests
proofdeck.onEvent(() => { /* re-read state */ });
proofdeck.onContext((next) => { /* e.g. another repository was picked */ });
\`\`\`

${APP_TYPES_PATH} declares the whole SDK and the shape of the state. Read it
before writing code. In short:

- \`getState()\` returns everything at once. On \`onEvent\`, call it again
  rather than folding events yourself; events come in bursts while an agent
  works, so coalesce them (wait ~150 ms, then re-read once).
- \`readFile(path, { repo, ref })\` reads a file from git in a repository
  proofdeck has run tasks in. \`repo\` defaults to the one picked in the app's
  toolbar.
- \`getReview(changeId)\` and \`getDiff(changeId, path)\` give what proofdeck's
  review screen shows.
- \`open({ taskId })\` or \`open({ changeId })\` shows it in proofdeck.

## Acting, keeping data, reaching out

\`\`\`js
await proofdeck.createTask('Add a test for the expiry path');  // in the picked repo
await proofdeck.decideApproval(taskId, requestId, 'allow');     // a task's pendingApprovals
await proofdeck.sendMessage(taskId, 'Use the staging config');
await proofdeck.storage.set('filters', { area: 'auth' });       // any JSON, kept across reloads
const res = await proofdeck.fetch('https://jira.example.com/rest/api/2/issue/X-1', {
  headers: { authorization: \`Bearer \${token}\` },
});
const summary = await proofdeck.claude.complete('Summarise these changes: ...');
\`\`\`

- Everything an app does is recorded in proofdeck's log as done by this app.
  Only act when the person asks: a button they click, never on load or on a
  timer. Never allow an agent's action (\`decideApproval\`) without the
  person choosing to, and show what is being allowed before they do.
- An app cannot approve or merge a task, or discard one. That stays with
  people, in proofdeck.
- \`storage\` is this app's own, and survives new versions. Use it for
  settings and for tokens the person pastes in (ask for them in the app; do
  not put any in the code).
- \`proofdeck.fetch\` works with hosts that do not allow cross-origin calls,
  but cannot reach this machine (localhost). Request bodies are text.
- \`proofdeck.claude.complete\` is one completion, with no tools and no
  memory between calls. It takes seconds: show that something is happening,
  and do not call it in a loop or on every event.

## The sandbox

The app runs with an opaque origin, so:

- No cookies, and \`localStorage\`, \`sessionStorage\` and IndexedDB throw. Use
  \`proofdeck.storage\` for anything that should last.
- No \`alert\`, \`confirm\` or \`prompt\`, no popups, no new tabs.
- Never navigate the frame away from index.html (no plain links to other
  pages, no \`location = ...\`): proofdeck then cuts the app off from the
  bridge. Build multiple views inside one page, with hash changes or plain
  DOM, if you need them.
- The browser's own \`fetch\` to other hosts works only when they send CORS
  headers; use \`proofdeck.fetch\` otherwise. Prefer no dependencies; if you
  need one, import it as an ES module from a CDN such as https://esm.sh.

## Look and feel

- Follow the system theme: support light and dark with
  \`prefers-color-scheme\`, and use \`system-ui\` text at about 14px.
- The frame is roughly 900px wide and as tall as the window. Keep it
  readable at 600px.
- Show a short "loading" state until the first \`getState()\` returns, and a
  plain message if a call fails. Many fields can be null or empty.
- Escape any text from proofdeck before putting it into HTML.

## Checking your work

There is no browser here, so you cannot run the app. Keep the code small and
direct, and re-read it for mistakes. Do not edit ${APP_GUIDE_PATH} or ${APP_TYPES_PATH}:
proofdeck owns them and rewrites them.
`;
