import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { APP_TYPES_PATH } from './appGuide';
import { FakeRunner, type FakeStep } from './fakeRunner';
import { formatReport } from './report';

const pause = (ms: number): FakeStep => ({ type: 'wait', for: new Promise((resolve) => setTimeout(resolve, ms)) });

/**
 * A scripted stand-in for a real agent (PROOFDECK_RUNNER=fake), so the console
 * can be tried end to end without spending anything. It writes a handful of
 * files chosen to exercise the review view's risk ordering.
 */
export function createDemoRunner(): FakeRunner {
  return new FakeRunner(({ turn, prompt, worktreePath }) => {
    // An app workspace: build a small live dashboard instead.
    if (existsSync(join(worktreePath, APP_TYPES_PATH))) {
      // A refinement starts from a published version, so its first turn is not a first build.
      return appBuild(existsSync(join(worktreePath, 'index.html')) ? turn + 1 : turn, prompt);
    }
    if (turn > 0) {
      return [
        { type: 'message', text: 'Addressing the review feedback.' },
        pause(600),
        { type: 'edit', path: 'src/cart.ts', content: CART.replace('0.2', '0.25') },
        { type: 'command', command: 'pnpm test', exitCode: 0, output: 'Tests  4 passed (4)' },
        {
          type: 'result',
          text: `Updated the discount rate as requested.\n\n${formatReport({
            summary: `Followed up on: ${prompt.split('\n')[0]}`,
            assumptions: [],
            uncertainties: ['The new rate was not confirmed against any pricing document.'],
          })}`,
        },
      ];
    }
    return [
      { type: 'message', text: 'Reading the codebase to see how sessions and the cart are structured.' },
      pause(700),
      { type: 'command', command: 'ls src', exitCode: 0, output: 'cart.ts\nauth' },
      { type: 'edit', path: 'src/auth/session.ts', content: SESSION },
      pause(500),
      { type: 'edit', path: 'src/cart.ts', content: CART },
      { type: 'edit', path: 'src/cart.test.ts', content: CART_TEST },
      { type: 'command', command: 'pnpm test', exitCode: 1, output: 'Tests  1 failed | 2 passed (3)\nAssertionError: expected 80 to be 75' },
      { type: 'message', text: 'One test failed: the discount was applied before tax. Fixing.' },
      pause(600),
      { type: 'edit', path: 'src/cart.ts', content: CART },
      { type: 'edit', path: 'db/migrations/0007_session_expiry.sql', content: MIGRATION },
      { type: 'edit', path: 'docs/sessions.md', content: '# Sessions\n\nSessions now expire after 30 minutes of inactivity.\n' },
      { type: 'command', command: 'pnpm test', exitCode: 0, output: 'Tests  3 passed (3)' },
      {
        type: 'result',
        text: `Done.\n\n${formatReport({
          summary:
            'Added idle expiry to sessions (30 minutes), with a migration for the new column, and fixed the cart discount being applied before tax.',
          assumptions: [
            'Thirty minutes is the intended idle timeout; the prompt did not give a number.',
            'Existing sessions can be treated as active at migration time.',
          ],
          uncertainties: [
            'The session expiry path has no test: I could not find an existing harness for auth code.',
            'The migration has not been run against a real database.',
          ],
          decisions: [
            {
              summary: 'Track idle time in a last_seen_at column rather than in the session cookie',
              rationale: 'The server has to be able to expire a session the client still holds; a cookie timestamp can be replayed.',
              alternativesRejected: ['Short-lived cookie with a refresh token', 'Expiry timestamp inside the signed cookie'],
              areas: [],
              files: ['db/migrations/0007_session_expiry.sql', 'src/auth/session.ts'],
            },
            {
              summary: 'Apply the discount after tax',
              rationale: 'The failing test encodes the intended order, and the pricing page describes the discount as off the total.',
              alternativesRejected: ['Discount before tax, as the code did'],
              areas: [],
              files: ['src/cart.ts'],
            },
          ],
        })}`,
      },
    ];
  });
}

/** The scripted build of a small app: a live count of tasks by status. Later turns restyle it. */
function appBuild(turn: number, prompt: string): FakeStep[] {
  const accent = turn === 0 ? '#2456c9' : '#1a7a3c';
  return [
    { type: 'message', text: turn === 0 ? 'Reading CLAUDE.md and the SDK declarations.' : 'Updating the app as asked.' },
    pause(500),
    { type: 'edit', path: 'index.html', content: APP_HTML },
    { type: 'edit', path: 'app.js', content: APP_JS },
    { type: 'edit', path: 'style.css', content: APP_CSS.replace('ACCENT', accent) },
    pause(300),
    {
      type: 'result',
      text: `Done.\n\n${formatReport({
        summary: turn === 0 ? 'Built a live board counting tasks by status.' : `Followed up on: ${prompt.split('\n')[0]}`,
        assumptions: ['Counting every task, not only those in the picked repository.'],
        uncertainties: ['The app could not be run here: there is no browser.'],
      })}`,
    },
  ];
}

const APP_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <link rel="stylesheet" href="style.css" />
  </head>
  <body>
    <h1>Tasks by status</h1>
    <ul id="counts"><li>Loading…</li></ul>
    <script type="module" src="app.js"></script>
  </body>
</html>
`;

const APP_JS = `import proofdeck from '/apps/sdk.js';

const list = document.getElementById('counts');
let timer = null;

async function render() {
  const state = await proofdeck.getState();
  const counts = {};
  for (const task of Object.values(state.tasks)) counts[task.status] = (counts[task.status] ?? 0) + 1;
  const rows = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  list.replaceChildren(
    ...(rows.length ? rows : [['no tasks yet', '']]).map(([status, count]) => {
      const item = document.createElement('li');
      item.textContent = count === '' ? status : status.replace(/_/g, ' ') + ': ' + count;
      return item;
    }),
  );
}

proofdeck.onEvent(() => {
  clearTimeout(timer);
  timer = setTimeout(render, 150);
});
render().catch((error) => {
  list.textContent = 'Could not read proofdeck: ' + error.message;
});
`;

const APP_CSS = `:root { color-scheme: light dark; font: 14px/1.5 system-ui, sans-serif; }
body { margin: 1rem; }
h1 { font-size: 1.1rem; color: ACCENT; }
li { margin: 0.2rem 0; }
`;

const SESSION = `export interface Session {
  userId: string;
  lastSeenAt: number;
}

const IDLE_LIMIT_MS = 30 * 60 * 1000;

export function isExpired(session: Session, now = Date.now()): boolean {
  return now - session.lastSeenAt > IDLE_LIMIT_MS;
}

export function touch(session: Session, now = Date.now()): Session {
  return { ...session, lastSeenAt: now };
}
`;

const CART = `export interface Line {
  price: number;
  quantity: number;
}

const DISCOUNT = 0.2;

export function total(lines: Line[], taxRate: number): number {
  const subtotal = lines.reduce((sum, line) => sum + line.price * line.quantity, 0);
  const taxed = subtotal * (1 + taxRate);
  return Math.round(taxed * (1 - DISCOUNT) * 100) / 100;
}
`;

const CART_TEST = `import { expect, it } from 'vitest';
import { total } from './cart';

it('applies the discount after tax', () => {
  expect(total([{ price: 100, quantity: 1 }], 0)).toBe(80);
});

it('handles an empty cart', () => {
  expect(total([], 0.2)).toBe(0);
});

it('multiplies by quantity', () => {
  expect(total([{ price: 10, quantity: 3 }], 0)).toBe(24);
});
`;

const MIGRATION = `ALTER TABLE sessions ADD COLUMN last_seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP;
CREATE INDEX sessions_last_seen_at ON sessions (last_seen_at);
`;
