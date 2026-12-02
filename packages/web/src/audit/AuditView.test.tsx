// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { z } from 'zod';
import { describeEvent, fold, type AuditPage, type AuditQuerySchema, type Event } from '@proofdeck/shared';
import { AuditView } from './AuditView';

afterEach(cleanup);

type Query = z.input<typeof AuditQuerySchema>;
type Load = (query: Query) => Promise<AuditPage>;

const ts = '2026-12-01T10:00:00.000Z';
const log: Event[] = [
  { seq: 1, ts, type: 'TaskCreated', taskId: 't1', title: 'Fix login' },
  { seq: 2, ts, type: 'TaskCreated', taskId: 't2', title: 'Add audit view', actor: { id: 'user:matt', displayName: 'user:matt' } },
  { seq: 3, ts, type: 'CommandRan', taskId: 't1', command: 'pnpm test', exitCode: 1, durationMs: 1000, actor: { id: 'agent', displayName: 'agent' } },
  { seq: 4, ts, type: 'FileEdited', taskId: 'gone', path: 'src/cart.ts', kind: 'modify', actor: { id: 'agent', displayName: 'agent' } },
  { seq: 5, ts, type: 'ReviewApproved', taskId: 't1', actor: { id: 'user:matt', displayName: 'user:matt' } },
];
const tasks = fold(log).tasks;
const actors = ['agent', 'unknown', 'user:matt'];

const page = (events: Event[], hasMore = false): AuditPage => ({ events, hasMore, actors });
const newestFirst = [...log].reverse();

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const rows = () => screen.queryAllByRole('row').slice(1);
const cells = (row: HTMLElement) => within(row).getAllByRole('cell').map((c) => c.textContent);

describe('AuditView', () => {
  it('renders rows newest first with task titles and descriptions', async () => {
    const load = vi.fn<Load>(() => Promise.resolve(page(newestFirst)));
    render(<AuditView tasks={tasks} lastSeq={5} load={load} />);

    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(load).toHaveBeenCalledWith({ limit: 100 });
    expect(load).toHaveBeenCalledTimes(1);

    const [approved, edited, , , created] = rows();
    expect(cells(approved!).slice(1)).toEqual(['Fix login', 'user:matt', 'ReviewApproved', 'Approved the review']);
    // Unknown tasks fall back to the id; missing actors read as unknown.
    expect(cells(edited!).slice(1)).toEqual(['gone', 'agent', 'FileEdited', 'Edited src/cart.ts']);
    expect(cells(created!).slice(1)).toEqual(['Fix login', 'unknown', 'TaskCreated', 'Created task "Fix login"']);

    const link = within(approved!).getByRole('link', { name: 'Fix login' });
    expect(link.getAttribute('href')).toBe('#/task/t1');
    expect(within(edited!).getByRole('link').getAttribute('href')).toBe('#/task/gone');
  });

  it('offers every task, actor and event type, each with All', async () => {
    const load = vi.fn<Load>(() => Promise.resolve(page(newestFirst)));
    render(<AuditView tasks={tasks} lastSeq={5} load={load} />);
    await waitFor(() => expect(rows()).toHaveLength(5));

    const options = (label: string) =>
      within(screen.getByLabelText(label)).getAllByRole('option').map((o) => o.textContent);
    const taskOptions = options('Task');
    expect(taskOptions[0]).toBe('All');
    expect(taskOptions.slice(1).sort()).toEqual(['Add audit view', 'Fix login']);
    expect(options('Actor')).toEqual(['All', ...actors]);
    expect(options('Action type')).toContain('ApprovalDecided');
    expect(options('Action type')[0]).toBe('All');
  });

  it('each filter loads the first page with the right query and resets paging', async () => {
    const load = vi.fn<Load>(() => Promise.resolve(page(newestFirst.slice(0, 2), true)));
    render(<AuditView tasks={tasks} lastSeq={5} load={load} />);
    await waitFor(() => expect(rows()).toHaveLength(2));

    fireEvent.click(screen.getByRole('button', { name: 'Load older' }));
    await waitFor(() => expect(load).toHaveBeenLastCalledWith({ beforeSeq: 4, limit: 100 }));
    await waitFor(() => expect(rows()).toHaveLength(4));

    fireEvent.change(screen.getByLabelText('Task'), { target: { value: 't1' } });
    await waitFor(() => expect(load).toHaveBeenLastCalledWith({ taskId: 't1', limit: 100 }));
    // Back to a single page: the appended one is gone.
    await waitFor(() => expect(rows()).toHaveLength(2));

    fireEvent.change(screen.getByLabelText('Actor'), { target: { value: 'unknown' } });
    await waitFor(() => expect(load).toHaveBeenLastCalledWith({ taskId: 't1', actor: 'unknown', limit: 100 }));

    fireEvent.change(screen.getByLabelText('Action type'), { target: { value: 'CommandRan' } });
    await waitFor(() =>
      expect(load).toHaveBeenLastCalledWith({ taskId: 't1', actor: 'unknown', type: 'CommandRan', limit: 100 }),
    );

    fireEvent.change(screen.getByLabelText('Task'), { target: { value: '' } });
    await waitFor(() => expect(load).toHaveBeenLastCalledWith({ actor: 'unknown', type: 'CommandRan', limit: 100 }));

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(load).toHaveBeenLastCalledWith({ limit: 100 }));
    await waitFor(() => expect(rows()).toHaveLength(2));
  });

  it('Load older appends the next page using beforeSeq', async () => {
    const load = vi.fn<Load>((query) =>
      Promise.resolve(query.beforeSeq === undefined ? page(newestFirst.slice(0, 3), true) : page(newestFirst.slice(3), false)),
    );
    render(<AuditView tasks={tasks} lastSeq={5} load={load} />);
    await waitFor(() => expect(rows()).toHaveLength(3));

    fireEvent.click(screen.getByRole('button', { name: 'Load older' }));
    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(load).toHaveBeenLastCalledWith({ beforeSeq: 3, limit: 100 });
    expect(rows().map((r) => cells(r)[4])).toEqual(newestFirst.map(describeEvent));
    expect(screen.queryByRole('button', { name: 'Load older' })).toBeNull();
  });

  it('shows an empty state', async () => {
    const load = vi.fn<Load>(() => Promise.resolve(page([])));
    render(<AuditView tasks={tasks} lastSeq={5} load={load} />);
    await screen.findByText('No events match these filters.');
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Load older' })).toBeNull();
  });

  it('shows why loading failed', async () => {
    const load = vi.fn<Load>(() => Promise.reject(new Error('daemon unreachable')));
    render(<AuditView tasks={tasks} lastSeq={5} load={load} />);
    expect((await screen.findByRole('alert')).textContent).toContain('daemon unreachable');
    expect(screen.queryByText('No events match these filters.')).toBeNull();
  });

  it('refreshes the first page, debounced, when lastSeq changes', async () => {
    const load = vi.fn<Load>(() => Promise.resolve(page(newestFirst.slice(1))));
    const { rerender } = render(<AuditView tasks={tasks} lastSeq={4} load={load} />);
    await waitFor(() => expect(rows()).toHaveLength(4));
    expect(load).toHaveBeenCalledTimes(1);

    load.mockImplementation(() => Promise.resolve(page(newestFirst)));
    // A burst of events causes one refresh, not one per event.
    rerender(<AuditView tasks={tasks} lastSeq={5} load={load} />);
    rerender(<AuditView tasks={tasks} lastSeq={6} load={load} />);
    rerender(<AuditView tasks={tasks} lastSeq={7} load={load} />);
    expect(load).toHaveBeenCalledTimes(1);

    await waitFor(() => expect(rows()).toHaveLength(5));
    expect(load).toHaveBeenCalledTimes(2);
    expect(load).toHaveBeenLastCalledWith({ limit: 100 });

    // Re-rendering with the same lastSeq (or a new load function) does not refetch.
    rerender(<AuditView tasks={tasks} lastSeq={7} load={(q) => load(q)} />);
    await new Promise((r) => setTimeout(r, 400));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('ignores a slow response that a newer request has superseded', async () => {
    const slow = deferred<AuditPage>();
    const fast = deferred<AuditPage>();
    const load = vi.fn<Load>((query) => (query.taskId === 't2' ? fast.promise : slow.promise));
    render(<AuditView tasks={tasks} lastSeq={5} load={load} />);

    fireEvent.change(screen.getByLabelText('Task'), { target: { value: 't2' } });
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));

    await act(async () => {
      fast.resolve(page([log[1]!]));
      await fast.promise;
    });
    await waitFor(() => expect(rows()).toHaveLength(1));

    await act(async () => {
      slow.resolve(page(newestFirst));
      await slow.promise;
    });
    expect(rows()).toHaveLength(1);
    expect(cells(rows()[0]!)[1]).toBe('Add audit view');
  });
});
