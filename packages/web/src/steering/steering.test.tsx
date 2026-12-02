// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fold, type Event, type TaskState } from '@proofdeck/shared';
import { Approvals, LiveRun } from './Steering';

afterEach(cleanup);

const ts = new Date().toISOString();
const base: Event[] = [
  { seq: 1, ts, type: 'TaskCreated', taskId: 't1', title: 'Ship it', prompt: 'Ship it', repoPath: '/repo' },
  { seq: 2, ts, type: 'TaskStatusChanged', taskId: 't1', status: 'running' },
  { seq: 3, ts, type: 'AgentSessionStarted', taskId: 't1', sessionId: 's1' },
  { seq: 4, ts, type: 'AgentOutput', taskId: 't1', stream: 'stdout', text: 'Reading the release script.' },
];
const task = (...more: Event[]): TaskState => fold([...base, ...more]).tasks.t1!;

const fakeApi = () => ({
  decide: vi.fn().mockResolvedValue({ ok: true }),
  interrupt: vi.fn().mockResolvedValue({ ok: true }),
  sendMessage: vi.fn().mockResolvedValue({ ok: true }),
});

const asked = task(
  { seq: 5, ts, type: 'ApprovalRequested', taskId: 't1', requestId: 'r1', action: { kind: 'shell', command: 'npm publish' }, rule: 'npm publish*', reason: 'Publishes a package' },
  { seq: 6, ts, type: 'ApprovalRequested', taskId: 't1', requestId: 'r2', action: { kind: 'file', path: '/etc/hosts', access: 'write' }, rule: null },
  { seq: 7, ts, type: 'TaskStatusChanged', taskId: 't1', status: 'awaiting_approval' },
);

describe('Approvals', () => {
  it('renders nothing when nothing is pending', () => {
    const { container } = render(<Approvals task={task()} api={fakeApi()} />);
    expect(container.textContent).toBe('');
  });

  it('says what the agent wants to do and which rule made it ask', () => {
    render(<Approvals task={asked} api={fakeApi()} />);
    const items = screen.getAllByRole('listitem');
    expect(items[0]!.textContent).toMatch(/It wants to run npm publish/);
    expect(items[0]!.textContent).toMatch(/Publishes a package\. Policy rule npm publish\* says to ask\./);
    expect(items[1]!.textContent).toMatch(/It wants to write to \/etc\/hosts/);
    expect(items[1]!.textContent).toMatch(/No policy rule covers this, so the default is to ask\./);
  });

  it('allow sends the decision for that request', async () => {
    const api = fakeApi();
    render(<Approvals task={asked} api={api} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Allow once' })[0]!);
    await waitFor(() => expect(api.decide).toHaveBeenCalledWith('t1', { requestId: 'r1', decision: 'allow' }));
  });

  it('deny can carry a note for the agent', async () => {
    const api = fakeApi();
    render(<Approvals task={asked} api={api} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Deny…' })[1]!);
    expect(api.decide).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/Tell the agent what to do instead/), { target: { value: 'Use a temp file' } });
    fireEvent.click(screen.getByRole('button', { name: 'Deny' }));
    await waitFor(() => expect(api.decide).toHaveBeenCalledWith('t1', { requestId: 'r2', decision: 'deny', note: 'Use a temp file' }));
  });

  it('shows an error when the decision is rejected', async () => {
    const api = fakeApi();
    api.decide.mockRejectedValue(new Error('That approval request is not pending'));
    render(<Approvals task={asked} api={api} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Allow once' })[0]!);
    expect((await screen.findByRole('alert')).textContent).toBe('That approval request is not pending');
  });
});

describe('LiveRun', () => {
  it('shows what the agent last said and how much it has done', () => {
    render(<LiveRun task={task({ seq: 5, ts, type: 'CommandRan', taskId: 't1', command: 'ls', exitCode: 1, durationMs: 1 })} api={fakeApi()} />);
    expect(screen.getByRole('status').textContent).toBe('The agent is working');
    expect(screen.getByText('Reading the release script.')).toBeTruthy();
    expect(screen.getByText('0 edits, 1 command (1 failed)')).toBeTruthy();
  });

  it('says so when the agent is paused for approval', () => {
    render(<LiveRun task={asked} api={fakeApi()} />);
    expect(screen.getByRole('status').textContent).toBe('The agent is paused');
  });

  it('sends a message to the running agent and clears the box', async () => {
    const api = fakeApi();
    render(<LiveRun task={task()} api={api} />);
    const box = screen.getByLabelText('Message the agent while it works');
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toHaveProperty('disabled', true);

    fireEvent.change(box, { target: { value: 'Skip the migration' } });
    fireEvent.click(send);
    await waitFor(() => expect(api.sendMessage).toHaveBeenCalledWith('t1', { text: 'Skip the migration' }));
    await waitFor(() => expect(box).toHaveProperty('value', ''));
    expect(screen.getByText(/The agent reads it at its next step/)).toBeTruthy();
  });

  it('interrupt sends one command and reports failure', async () => {
    const api = fakeApi();
    api.interrupt.mockRejectedValue(new Error('no agent is running'));
    render(<LiveRun task={task()} api={api} />);
    fireEvent.click(screen.getByRole('button', { name: 'Interrupt' }));
    await waitFor(() => expect(api.interrupt).toHaveBeenCalledWith('t1'));
    expect((await screen.findByRole('alert')).textContent).toBe('no agent is running');
  });

  it('does not offer steering before the agent has started', () => {
    render(<LiveRun task={fold(base.slice(0, 2)).tasks.t1!} api={fakeApi()} />);
    expect(screen.getByRole('status').textContent).toBe('Preparing the worktree');
    expect(screen.getByRole('button', { name: 'Interrupt' })).toHaveProperty('disabled', true);
    expect(screen.getByLabelText('Message the agent while it works')).toHaveProperty('disabled', true);
  });
});
