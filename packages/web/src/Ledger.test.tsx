// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { EventSchema, approvalDepth, fold, initialState } from '@proofdeck/shared';
import { Ledger } from './Ledger';

afterEach(cleanup);

const ts = '2026-12-01T10:00:00.000Z';
const me = { id: 'user:me', displayName: 'Me' };
let seq = 0;
const ev = (body: Record<string, unknown>) => EventSchema.parse({ ...body, seq: ++seq, ts });
const file = (path: string, area: string, lines: number) => ({ path, area, status: 'modified', additions: lines, deletions: 0, blob: `${path}@1` });
const opened = (changeId: string, kind: 'task' | 'pull_request', files: unknown[]) =>
  ev({ type: 'ChangeOpened', changeId, repo: '/r', baseSha: 'b', headSha: 'h', origin: { kind, ref: changeId }, files });

describe('Ledger', () => {
  it('shows unviewed and "viewed elsewhere or not at all" in separate columns', () => {
    const pr = [opened('pr', 'pull_request', [file('src/auth/a.ts', 'auth', 40), file('src/auth/b.ts', 'auth', 8)])];
    const state = fold([
      ...pr,
      ev({ type: 'ReviewExposure', changeId: 'pr', kind: 'file_diff', target: 'src/auth/b.ts', headSha: 'h', durationMs: 1, actor: me }),
      ev({ type: 'ChangeApproved', changeId: 'pr', headSha: 'h', depth: approvalDepth(fold(pr).changes.pr!, me.id, 'elsewhere'), actor: me }),
      ev({ type: 'ChangeMerged', changeId: 'pr', mergeSha: 'm' }),
      opened('task', 'task', [file('src/auth/c.ts', 'auth', 5), file('src/cart.ts', 'checkout', 12)]),
      ev({ type: 'ChangeMerged', changeId: 'task', mergeSha: 'm' }),
      opened('still-open', 'task', [file('src/auth/d.ts', 'auth', 900)]),
    ]);
    render(<Ledger state={state} />);

    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('columnheader').map((h) => h.textContent)).toEqual([
      'Area',
      'Lines merged',
      'Unviewed',
      'Viewed elsewhere or not at all',
    ]);
    expect(within(table).getAllByRole('row').slice(1).map((row) => row.textContent)).toEqual([
      'auth53540', // 53 merged: 5 unviewed (the task), 40 viewed elsewhere or not at all (the pull request)
      'checkout12120',
    ]);
  });

  it('says so when nothing has been merged', () => {
    render(<Ledger state={initialState} />);
    expect(screen.getByText('Nothing has been merged yet.')).toBeTruthy();
  });
});
