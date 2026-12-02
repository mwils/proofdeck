// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// App wires itself to the live event stream on import; the form under test does not use it.
vi.mock('./stream', () => ({ stream: { subscribe: () => () => undefined, getSnapshot: () => ({}) } }));

import { NewTask } from './App';

beforeEach(() => localStorage.clear());
afterEach(cleanup);

const fill = () => {
  fireEvent.change(screen.getByLabelText('Repository path'), { target: { value: '/repo' } });
  fireEvent.change(screen.getByLabelText('What should the agent do?'), { target: { value: 'Ship it' } });
};
const start = () => fireEvent.click(screen.getByRole('button', { name: 'Start task' }));

describe('NewTask', () => {
  it('starts a task that asks, unless auto mode is ticked', async () => {
    const createTask = vi.fn().mockResolvedValue({ taskId: 't1', seq: 1 });
    const onCreated = vi.fn();
    render(<NewTask onCreated={onCreated} missing={false} createTask={createTask} />);
    fill();
    start();
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('t1'));
    expect(createTask).toHaveBeenLastCalledWith({ repoPath: '/repo', prompt: 'Ship it', autonomy: 'ask' });

    fill();
    fireEvent.click(screen.getByLabelText('Auto mode'));
    expect(screen.getByText(/You are asked less often/)).toBeTruthy();
    start();
    await waitFor(() => expect(createTask).toHaveBeenCalledTimes(2));
    expect(createTask).toHaveBeenLastCalledWith({ repoPath: '/repo', prompt: 'Ship it', autonomy: 'auto' });
  });

  it('remembers the choice for the next task', async () => {
    const createTask = vi.fn().mockResolvedValue({ taskId: 't1', seq: 1 });
    const first = render(<NewTask onCreated={() => undefined} missing={false} createTask={createTask} />);
    fill();
    fireEvent.click(screen.getByLabelText('Auto mode'));
    start();
    await waitFor(() => expect(createTask).toHaveBeenCalled());
    first.unmount();

    render(<NewTask onCreated={() => undefined} missing={false} createTask={createTask} />);
    expect(screen.getByLabelText<HTMLInputElement>('Auto mode').checked).toBe(true);
  });
});
