// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { EventSchema, fold, type ChangeFile, type Me } from '@proofdeck/shared';
import { WaitingView } from './WaitingView';

afterEach(cleanup);

const ts = '2026-12-01T10:00:00.000Z';
const alice = { id: 'user:a1', displayName: 'Alice' };
const me: Me = { actorId: alice.id, githubLogin: 'alice' };

let seq = 0;
const ev = (body: Record<string, unknown>) => EventSchema.parse({ ...body, seq: ++seq, ts });
const file = (path: string, area: string, lines: number, risk: number, v = 'v1'): ChangeFile => ({
  path, area, status: 'modified', additions: lines, deletions: 0, blob: `${path}@${v}`, risk,
});

const events = [
  ev({ type: 'TaskCreated', taskId: 't1', title: 'Expire sessions', prompt: 'p', repoPath: '/repo' }),
  ev({ type: 'ChangeOpened', changeId: 'c1', repo: '/repo', baseSha: 'b', headSha: 'h1', origin: { kind: 'task', ref: 't1' }, files: [file('s.ts', 'auth', 10, 50), file('p.ts', 'billing', 4, 10)] }),
  ev({ type: 'ChangeOpened', changeId: 'o/r#9', repo: '/repo', baseSha: 'b', headSha: 'h1', origin: { kind: 'pull_request', ref: 'o/r#9' }, files: [file('l.ts', 'auth', 20, 50)] }),
  ev({ type: 'PullRequestObserved', changeId: 'o/r#9', repo: 'o/r', number: 9, title: 'Rework login', url: 'u', author: 'carol', baseRef: 'main', baseSha: 'b', headSha: 'h1' }),
  ev({ type: 'ReviewRequested', changeId: 'o/r#9', reviewer: 'alice' }),
  ev({ type: 'ChangeOpened', changeId: 'c3', repo: '/repo', baseSha: 'b', headSha: 'h1', origin: { kind: 'pull_request', ref: 'c3' }, files: [file('m.ts', 'auth', 2, 10)] }),
  ev({ type: 'PullRequestObserved', changeId: 'c3', repo: 'o/r', number: 3, title: 'My own PR', url: 'u', author: 'alice', baseRef: 'main', baseSha: 'b', headSha: 'h1' }),
  ev({ type: 'ReviewExposure', changeId: 'c1', kind: 'file_diff', target: 's.ts', headSha: 'h1', durationMs: 5000, actor: alice }),
  ev({ type: 'ChangeHeadMoved', changeId: 'c1', baseSha: 'b', headSha: 'h2', files: [file('s.ts', 'auth', 10, 50, 'v2'), file('p.ts', 'billing', 4, 10)] }),
];
const state = fold(events);

describe('WaitingView', () => {
  it('renders areas in score order with three facts each', () => {
    render(<WaitingView state={state} me={me} />);
    expect(screen.getByRole('heading', { name: 'Waiting on me' })).toBeTruthy();
    const sections = screen.getAllByRole('region');
    expect(sections.map((s) => s.getAttribute('aria-label'))).toEqual(['auth', 'billing']);
    const auth = within(sections[0]!);
    // auth: 10 (changed) + 20 + 2 unviewed lines
    expect(auth.getByText('32')).toBeTruthy();
    expect(auth.getByText('Files changed since I viewed them').nextElementSibling?.textContent).toBe('1');
    expect(auth.getByText(/risk 48 × 32 unviewed lines/)).toBeTruthy();
    expect(within(sections[1]!).getByText(/risk 10 × 4 unviewed lines/)).toBeTruthy();
  });

  it('groups items under plain labels in a fixed order', () => {
    render(<WaitingView state={state} me={me} />);
    const auth = within(screen.getAllByRole('region')[0]!);
    const labels = auth.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(labels).toEqual(['Awaiting my review', 'My open pull requests', 'My open tasks']);
    const billing = within(screen.getAllByRole('region')[1]!);
    expect(billing.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['My open tasks']);
  });

  it('links tasks to the task page and pull requests to the change', () => {
    render(<WaitingView state={state} me={me} />);
    const auth = within(screen.getAllByRole('region')[0]!);
    expect(auth.getByRole('link', { name: 'Expire sessions' }).getAttribute('href')).toBe('#/task/t1');
    expect(auth.getByRole('link', { name: 'Rework login' }).getAttribute('href')).toBe(`#/change/${encodeURIComponent('o/r#9')}`);
    expect(auth.getByText('o/r#9')).toBeTruthy();
    expect(auth.getByText(/1 file changed since you viewed them/)).toBeTruthy();
  });

  it('shows the empty state, and the login note when none is configured', () => {
    const { container } = render(<WaitingView state={fold([])} me={{ ...me, githubLogin: null }} />);
    expect(screen.getByText('Nothing is waiting on you.')).toBeTruthy();
    expect(container.textContent).toContain('no GitHub login is configured');
  });

  it('has no login note when a login is configured', () => {
    const { container } = render(<WaitingView state={fold([])} me={me} />);
    expect(container.textContent).not.toContain('no GitHub login');
  });

  it('offers no sort control and shows no age or dates', () => {
    const { container } = render(<WaitingView state={state} me={me} />);
    expect(container.querySelector('select, button, input, [role="combobox"]')).toBeNull();
    expect(container.textContent).not.toMatch(/sort|\bago\b|\bage\b|2026|oldest|newest/i);
  });
});
