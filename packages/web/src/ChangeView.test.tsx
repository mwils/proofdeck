// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventSchema, fold, type Review } from '@proofdeck/shared';
import { api } from './api';
import { ChangeView } from './ChangeView';

vi.mock('./review/DiffView', () => ({
  default: ({ path }: { changeId: string; path: string }) => <div data-testid="diff">diff of {path}</div>,
}));
vi.mock('./api', () => ({ api: { review: vi.fn(), exposure: vi.fn() } }));

const ts = '2026-12-01T10:00:00.000Z';
const ID = 'pr:acme/shop#12';
let seq = 0;
const ev = (body: Record<string, unknown>) => EventSchema.parse({ changeId: ID, ...body, seq: ++seq, ts });
const state = fold([
  ev({ type: 'PullRequestObserved', repo: 'acme/shop', number: 12, title: 'Expire idle sessions', url: 'https://github.com/acme/shop/pull/12', author: 'ana', baseRef: 'main', baseSha: 'b', headSha: 'head1' }),
  ev({ type: 'ReviewRequested', reviewer: 'matt' }),
  ev({
    type: 'ChangeOpened',
    repo: '/mirrors/acme/shop.git',
    baseSha: 'b',
    headSha: 'head1',
    origin: { kind: 'pull_request', ref: 'acme/shop#12' },
    files: [{ path: 'src/auth/session.ts', area: 'auth', status: 'modified', additions: 2, deletions: 1, blob: 'x', risk: 65 }],
  }),
]);

const review: Review = {
  changeId: ID,
  headSha: 'head1',
  report: null,
  evidence: { checks: [], setup: [], commands: [], notes: [{ level: 'warn', text: 'Checks on the forge are failing at head1: 2 of 7 failed. Proofdeck did not run them.' }] },
  files: [
    {
      path: 'src/auth/session.ts',
      area: 'auth',
      status: 'modified',
      additions: 2,
      deletions: 1,
      binary: false,
      score: 65,
      level: 'high',
      reasons: [{ factor: 'path', label: 'Authentication or security code', points: 45 }],
    },
  ],
  decisionGaps: [],
  filesError: null,
};

beforeEach(() => {
  vi.mocked(api.review).mockResolvedValue(review);
  vi.mocked(api.exposure).mockResolvedValue({ ok: true });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const show = () => render(<ChangeView change={state.changes[ID]!} pullRequest={state.pullRequests[ID]} />);

describe('a pull request in the review surface', () => {
  it('renders the same review sections a task does, from the Change alone', async () => {
    show();
    await screen.findByRole('heading', { name: 'Evidence' });

    expect(api.review).toHaveBeenCalledWith(ID);
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'What the author says',
      'Decisions 0',
      'Evidence',
      expect.stringMatching(/^Changed files, riskiest first/) as string,
    ]);
    expect(screen.getByText(/Checks on the forge are failing/)).toBeTruthy();
    expect(screen.getByRole('button', { name: /src\/auth\/session\.ts/ }).textContent).toContain('auth');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Expire idle sessions');
    expect(screen.getByText(/Review requested from matt/)).toBeTruthy();
  });

  it('replaces approve with a link to the pull request, and offers no way to write to GitHub', async () => {
    show();
    await screen.findByRole('heading', { name: 'Evidence' });

    const link = screen.getByRole('link', { name: 'Open the pull request on GitHub' });
    expect(link.getAttribute('href')).toBe('https://github.com/acme/shop/pull/12');
    for (const name of [/approve/i, /merge/i, /request changes/i, /discard/i, /comment/i]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
  });

  it('records exposure against the pull request\'s Change at the head on screen', async () => {
    show();
    const row = await screen.findByRole('button', { name: /src\/auth\/session\.ts/ });
    fireEvent.click(row);
    fireEvent.click(row);

    await waitFor(() =>
      expect(api.exposure).toHaveBeenCalledWith(ID, expect.objectContaining({ kind: 'file_diff', target: 'src/auth/session.ts', headSha: 'head1' })),
    );
  });
});
