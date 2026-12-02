// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventSchema, fold, type ChangeState, type RecordExposureCommand, type Review, type TaskState } from '@proofdeck/shared';
import { ExposureTracker } from '../exposure';
import { ReviewActions } from './ReviewActions';
import { ReviewView } from './ReviewView';

// Monaco needs a real browser; the lazy boundary is what is under test here.
vi.mock('./DiffView', () => ({
  default: ({ path }: { changeId: string; path: string }) => <div data-testid="diff">diff of {path}</div>,
}));

afterEach(cleanup);

const ts = '2026-12-01T10:00:00.000Z';
const me = { id: 'user:me', displayName: 'Me' };
const file = (path: string, area: string, lines: number) => ({ path, area, status: 'modified' as const, additions: lines, deletions: 0, blob: `${path}@1` });

let seq = 0;
const ev = (body: Record<string, unknown>) => EventSchema.parse({ ...body, seq: ++seq, ts });
const events = [
  ev({ type: 'TaskCreated', taskId: 't1', title: 'Expire idle sessions', prompt: 'Expire idle sessions', repoPath: '/repo' }),
  ev({ type: 'WorktreeCreated', taskId: 't1', worktreePath: '/wt/t1', branch: 'proofdeck/expire', baseBranch: 'main', baseCommit: 'base' }),
  ev({
    type: 'ChangeOpened',
    changeId: 'c1',
    repo: '/repo',
    baseSha: 'base',
    headSha: 'head1',
    origin: { kind: 'task', ref: 't1' },
    files: [file('src/auth/session.ts', 'auth', 30), file('package.json', 'unmapped', 3), file('docs/sessions.md', 'unmapped', 4)],
  }),
  ev({ type: 'DecisionMade', changeId: 'c1', decisionId: 'd1', headSha: 'head1', summary: 'Expire on the server, not in the cookie', rationale: 'A client cannot be trusted to expire itself', alternativesRejected: ['Short-lived cookie'], areas: ['auth'], files: ['src/auth/session.ts'] }),
  ev({ type: 'DecisionMade', changeId: 'c1', decisionId: 'd2', headSha: 'head1', summary: 'Add ms for duration parsing', rationale: 'Already a transitive dependency', alternativesRejected: [], areas: [], files: ['package.json'] }),
  ev({ type: 'RunCompleted', taskId: 't1', report: null, headCommit: 'head1' }),
  ev({ type: 'TaskStatusChanged', taskId: 't1', status: 'needs_review' }),
];
const state = (...more: Record<string, unknown>[]) => fold([...events, ...more.map(ev)]);
const task = (over: Partial<TaskState> = {}): TaskState => ({ ...state().tasks.t1!, ...over });
const change = (...more: Record<string, unknown>[]): ChangeState => state(...more).changes.c1!;

const ran = (command: string, exitCode: number) => ({ command, exitCode, durationMs: 1200, outputTail: `${command} said hello` });

const review: Review = {
  changeId: 'c1',
  headSha: 'head1',
  report: {
    summary: 'Added idle expiry to sessions.',
    assumptions: ['Thirty minutes is the intended timeout'],
    uncertainties: ['The expiry path has no test', 'Migration not run against real data'],
  },
  evidence: {
    checks: [
      {
        command: 'pnpm test',
        before: { ...ran('pnpm test', 1), counts: { passed: 4, failed: 2 } },
        after: { ...ran('pnpm test', 0), counts: { passed: 7, failed: 0 } },
        verdict: 'fixed',
      },
      { command: 'pnpm lint', before: { ...ran('pnpm lint', 0), counts: null }, after: { ...ran('pnpm lint', 1), counts: null }, verdict: 'regressed' },
    ],
    setup: [],
    commands: [
      { seq: 10, ...ran('pnpm test', 1) },
      { seq: 11, ...ran('pnpm test', 0) },
    ],
    notes: [{ level: 'warn', text: '1 check got worse during this task: pnpm lint.' }],
  },
  files: [
    {
      path: 'src/auth/session.ts',
      area: 'auth',
      status: 'added',
      additions: 30,
      deletions: 0,
      binary: false,
      score: 70,
      level: 'high',
      reasons: [
        { factor: 'path', label: 'Authentication or security code', points: 45 },
        { factor: 'tests', label: 'No test file found for this code', points: 20 },
        { factor: 'size', label: '30 lines changed', points: 5 },
      ],
    },
    {
      path: 'package.json',
      area: 'unmapped',
      status: 'modified',
      additions: 2,
      deletions: 1,
      binary: false,
      score: 30,
      level: 'medium',
      reasons: [
        { factor: 'path', label: 'Dependency manifest', points: 30 },
        { factor: 'size', label: '3 lines changed', points: 0 },
      ],
    },
    {
      path: 'docs/sessions.md',
      area: 'unmapped',
      status: 'modified',
      additions: 4,
      deletions: 0,
      binary: false,
      score: 0,
      level: 'low',
      reasons: [{ factor: 'size', label: '4 lines changed', points: 0 }],
    },
  ],
  decisionGaps: [],
  filesError: null,
};

/** A tracker on a clock the test controls, recording what it reports. */
function tracking() {
  let now = 0;
  const sent: RecordExposureCommand[] = [];
  const tracker = new ExposureTracker((command) => void sent.push(command), () => now);
  return { tracker, sent, advance: (ms: number) => (now += ms) };
}

describe('ReviewView', () => {
  it('leads with the report, then decisions, evidence and files: never the diff', () => {
    render(<ReviewView change={change()} review={review} />);

    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      'What the agent says it did',
      'Decisions 2',
      'Evidence',
      expect.stringMatching(/^Changed files, riskiest first/) as string,
    ]);
    expect(screen.queryByTestId('diff')).toBeNull();
  });

  it('shows the summary with its assumptions and uncertainties', () => {
    render(<ReviewView change={change()} review={review} />);
    expect(screen.getByText('Added idle expiry to sessions.')).toBeTruthy();
    const assumptions = screen.getByRole('heading', { name: /Assumptions/ }).parentElement!;
    expect(within(assumptions).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      'Thirty minutes is the intended timeout',
    ]);
    const uncertainties = screen.getByRole('heading', { name: /Uncertainties/ }).parentElement!;
    expect(within(uncertainties).getAllByRole('listitem')).toHaveLength(2);
  });

  it('says plainly when there is no report', () => {
    render(<ReviewView change={change()} review={{ ...review, report: null }} />);
    expect(screen.getByRole('alert').textContent).toMatch(/did not provide the required summary/);
  });

  it('lists decisions with their areas, and the reasoning on demand', () => {
    render(<ReviewView change={change()} review={review} />);
    const row = screen.getByRole('button', { name: /Expire on the server, not in the cookie/ });
    expect(row.textContent).toContain('auth');
    expect(screen.queryByText('A client cannot be trusted to expire itself')).toBeNull();

    fireEvent.click(row);
    expect(screen.getByText('A client cannot be trusted to expire itself')).toBeTruthy();
    expect(screen.getByText('Short-lived cookie')).toBeTruthy();
  });

  it('warns about changes that should have a decision and do not', () => {
    render(<ReviewView change={change()} review={{ ...review, decisionGaps: [{ path: 'db/migrations/1.sql', kind: 'schema' }] }} />);
    expect(screen.getByText(/No decision was recorded for db\/migrations\/1\.sql \(schema\)/)).toBeTruthy();
  });

  it('shows each check before and after with its verdict', () => {
    render(<ReviewView change={change()} review={review} />);
    const rows = within(screen.getByRole('table')).getAllByRole('row').slice(1);
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringMatching(/pnpm test.*✗ Fail \(exit 1\)4 passed, 2 failed.*✓ Pass7 passed, 0 failed.*Fixed/) as string,
      expect.stringMatching(/pnpm lint.*✓ Pass.*✗ Fail \(exit 1\).*Regressed/) as string,
    ]);
    expect(screen.getByText('1 check got worse during this task: pnpm lint.')).toBeTruthy();
  });

  it('lists the commands the agent ran with pass or fail, and their output on demand', () => {
    render(<ReviewView change={change()} review={review} />);
    const heading = screen.getByRole('heading', { name: /Commands the agent ran/ });
    expect(heading.textContent).toBe('Commands the agent ran 21 failed');
    const list = heading.nextElementSibling as HTMLElement;
    const items = within(list).getAllByRole('listitem');
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringMatching(/^✗ exit 1pnpm test/) as string,
      expect.stringMatching(/^✓pnpm test/) as string,
    ]);

    expect(screen.queryByText('pnpm test said hello')).toBeNull();
    fireEvent.click(within(items[0]!).getByRole('button', { name: 'Output' }));
    expect(within(items[0]!).getByText('pnpm test said hello')).toBeTruthy();
  });

  it('groups files by risk, highest first, with each file\'s area and why it scored as it did', () => {
    render(<ReviewView change={change()} review={review} />);
    const section = screen.getByRole('heading', { name: /Changed files/ }).closest('section')!;

    expect(within(section).getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'High risk 1',
      'Medium risk 1',
      'Low risk 1',
    ]);
    expect(within(section).getAllByRole('button').map((b) => b.textContent)).toEqual([
      expect.stringMatching(/^70src\/auth\/session\.tsauthadded\+30 −0/) as string,
      expect.stringMatching(/^30package\.jsonunmapped\+2 −1/) as string,
      expect.stringMatching(/^0docs\/sessions\.mdunmapped/) as string,
    ]);

    const why = within(section).getByRole('list', { name: 'Why src/auth/session.ts scored 70' });
    expect(within(why).getAllByRole('listitem').map((li) => li.textContent)).toEqual([
      '+45 Authentication or security code',
      '+20 No test file found for this code',
      '+5 30 lines changed',
    ]);
    expect(section.textContent).toMatch(/3 files \+36 −1/);
  });

  it('loads a file diff only when that file is expanded', async () => {
    render(<ReviewView change={change()} review={review} />);
    const row = screen.getByRole('button', { name: /package\.json/ });
    expect(row.getAttribute('aria-expanded')).toBe('false');

    fireEvent.click(row);
    await waitFor(() => expect(screen.getByTestId('diff').textContent).toBe('diff of package.json'));
    expect(screen.getAllByTestId('diff')).toHaveLength(1);

    fireEvent.click(row);
    expect(screen.queryByTestId('diff')).toBeNull();
  });

  it('handles a change with no files, and files that could not be read', () => {
    const { rerender } = render(<ReviewView change={change()} review={{ ...review, files: [] }} />);
    expect(screen.getByText('This change touches no files.')).toBeTruthy();
    rerender(<ReviewView change={change()} review={{ ...review, files: [], filesError: 'bad object c1' }} />);
    expect(screen.getByText(/Could not read the changed files: bad object c1/)).toBeTruthy();
  });
});

describe('exposure from the review', () => {
  it('reports a file diff when it is closed: the path, the head it was viewed at, and how long', () => {
    const { tracker, sent, advance } = tracking();
    render(<ReviewView change={change()} review={review} exposure={tracker} />);
    const row = screen.getByRole('button', { name: /src\/auth\/session\.ts/ });

    fireEvent.click(row);
    expect(sent).toEqual([]);
    advance(4200);
    fireEvent.click(row);

    expect(sent).toEqual([{ kind: 'file_diff', target: 'src/auth/session.ts', headSha: 'head1', durationMs: 4200 }]);
  });

  it('reports a decision when it is read', () => {
    const { tracker, sent, advance } = tracking();
    render(<ReviewView change={change()} review={review} exposure={tracker} />);
    const row = screen.getByRole('button', { name: /Add ms for duration parsing/ });

    fireEvent.click(row);
    advance(900);
    fireEvent.click(row);

    expect(sent).toEqual([{ kind: 'decision', target: 'd2', headSha: 'head1', durationMs: 900 }]);
  });

  it('reports the summary for as long as the review was open', () => {
    const { tracker, sent, advance } = tracking();
    const { unmount } = render(<ReviewView change={change()} review={review} exposure={tracker} />);
    advance(15000);
    unmount();
    expect(sent).toEqual([{ kind: 'summary', target: 'summary', headSha: 'head1', durationMs: 15000 }]);
  });

  it('reports nothing for things that were never opened, and nothing without a tracker', () => {
    const { tracker, sent } = tracking();
    const { unmount } = render(<ReviewView change={change()} review={{ ...review, report: null }} exposure={tracker} />);
    unmount();
    expect(sent).toEqual([]);
  });
});

describe('ReviewActions', () => {
  const fakeApi = () => ({
    approve: vi.fn().mockResolvedValue({ ok: true }),
    requestChanges: vi.fn().mockResolvedValue({ ok: true }),
    discard: vi.fn().mockResolvedValue({ ok: true }),
  });

  it('approve sends one command', async () => {
    const api = fakeApi();
    render(<ReviewActions task={task()} api={api} />);
    fireEvent.click(screen.getByRole('button', { name: 'Approve and merge into main' }));
    await waitFor(() => expect(api.approve).toHaveBeenCalledWith('t1'));
    expect(api.approve).toHaveBeenCalledTimes(1);
  });

  it('says approving an app build publishes it', () => {
    const { rerender } = render(<ReviewActions task={task({ forApp: 'a1' })} api={fakeApi()} />);
    expect(screen.getByRole('button', { name: 'Approve and publish' })).toBeTruthy();
    rerender(<ReviewActions task={task({ forApp: 'a1', merging: true })} api={fakeApi()} />);
    expect(screen.getByRole('button', { name: 'Publishing…' })).toHaveProperty('disabled', true);
  });

  it('shows the merge as under way once the approval is recorded, and offers nothing else meanwhile', () => {
    render(<ReviewActions task={task({ merging: true })} api={fakeApi()} />);
    expect(screen.getByRole('button', { name: 'Merging…' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Request changes' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Discard' })).toHaveProperty('disabled', true);
    expect(screen.queryByText(/Approve becomes available/)).toBeNull();
  });

  it('reports what is on screen before approving, so the approval can record it as seen', async () => {
    const api = fakeApi();
    const { tracker, sent, advance } = tracking();
    const order: string[] = [];
    api.approve.mockImplementation(() => {
      order.push(`approve after ${sent.length} exposures`);
      return Promise.resolve({ ok: true });
    });
    render(
      <>
        <ReviewView change={change()} review={review} exposure={tracker} />
        <ReviewActions task={task()} api={api} change={change()} me={me} exposure={tracker} />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: /src\/auth\/session\.ts/ })); // open, and leave open
    advance(3000);

    fireEvent.click(screen.getByRole('button', { name: 'Approve and merge into main' }));
    await waitFor(() => expect(api.approve).toHaveBeenCalled());

    expect(order).toEqual(['approve after 2 exposures']);
    expect(sent).toEqual([
      { kind: 'summary', target: 'summary', headSha: 'head1', durationMs: 3000 },
      { kind: 'file_diff', target: 'src/auth/session.ts', headSha: 'head1', durationMs: 3000 },
    ]);
  });

  it('states what this person has opened, without gating the approval on it', () => {
    const viewed = change(
      { type: 'ReviewExposure', changeId: 'c1', kind: 'file_diff', target: 'package.json', headSha: 'head1', durationMs: 1, actor: me },
      { type: 'ReviewExposure', changeId: 'c1', kind: 'file_diff', target: 'docs/sessions.md', headSha: 'head1', durationMs: 1, actor: { id: 'user:other', displayName: 'Other' } },
      { type: 'ReviewExposure', changeId: 'c1', kind: 'decision', target: 'd1', headSha: 'head1', durationMs: 1, actor: me },
    );
    const { rerender } = render(<ReviewActions task={task()} api={fakeApi()} change={viewed} me={me} />);
    expect(screen.getByRole('status').textContent).toBe(
      'You have opened 1 of 3 files and 1 of 2 decisions. This is recorded with your approval.',
    );
    expect(screen.getByRole('button', { name: /Approve/ })).toHaveProperty('disabled', false);

    rerender(<ReviewActions task={task()} api={fakeApi()} change={change()} me={me} />);
    expect(screen.getByRole('status').textContent).toMatch(/opened 0 of 3 files and 0 of 2 decisions/);
    expect(screen.getByRole('button', { name: /Approve/ })).toHaveProperty('disabled', false);
  });

  it('request changes sends the message to the agent', async () => {
    const api = fakeApi();
    render(<ReviewActions task={task()} api={api} />);
    fireEvent.click(screen.getByRole('button', { name: 'Request changes' }));
    const send = screen.getByRole('button', { name: 'Send to agent' });
    expect(send).toHaveProperty('disabled', true);

    fireEvent.change(screen.getByLabelText(/What should the agent change/), { target: { value: 'Add a test for expiry' } });
    fireEvent.click(send);
    await waitFor(() => expect(api.requestChanges).toHaveBeenCalledWith('t1', { message: 'Add a test for expiry' }));
    await waitFor(() => expect(screen.queryByLabelText(/What should the agent change/)).toBeNull());
  });

  it('discard asks first', async () => {
    const api = fakeApi();
    render(<ReviewActions task={task()} api={api} />);
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(api.discard).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    fireEvent.click(screen.getByRole('button', { name: 'Yes, discard' }));
    await waitFor(() => expect(api.discard).toHaveBeenCalledWith('t1'));
  });

  it('shows why an action failed', async () => {
    const api = fakeApi();
    api.approve.mockRejectedValue(new Error('Merge conflicts with main in: src/cart.ts'));
    render(<ReviewActions task={task()} api={api} />);
    fireEvent.click(screen.getByRole('button', { name: /Approve/ }));
    expect((await screen.findByRole('alert')).textContent).toBe('Merge conflicts with main in: src/cart.ts');
  });

  it('only offers what the task state allows', () => {
    const api = fakeApi();
    const { rerender, container } = render(<ReviewActions task={task({ status: 'running' })} api={api} />);
    expect(screen.getByRole('button', { name: /Approve/ })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Request changes' })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Discard' })).toHaveProperty('disabled', false);

    rerender(<ReviewActions task={task({ status: 'failed' })} api={api} />);
    expect(screen.getByRole('button', { name: /Approve/ })).toHaveProperty('disabled', true);
    expect(screen.getByRole('button', { name: 'Request changes' })).toHaveProperty('disabled', false);

    rerender(<ReviewActions task={task({ status: 'done' })} api={api} />);
    expect(container.textContent).toBe('');
  });
});
