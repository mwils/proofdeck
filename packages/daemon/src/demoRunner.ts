import { FakeRunner, type FakeStep } from './fakeRunner';
import { formatReport } from './report';

const pause = (ms: number): FakeStep => ({ type: 'wait', for: new Promise((resolve) => setTimeout(resolve, ms)) });

/**
 * A scripted stand-in for a real agent (PROOFDECK_RUNNER=fake), so the console
 * can be tried end to end without spending anything. It writes a handful of
 * files chosen to exercise the review view's risk ordering.
 */
export function createDemoRunner(): FakeRunner {
  return new FakeRunner(({ turn, prompt }) => {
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
