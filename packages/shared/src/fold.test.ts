import { describe, expect, it } from 'vitest';
import { EventInputSchema, EventSchema, applyEvent, fold, initialState, type Event } from './index';

const ts = '2026-12-01T10:00:00.000Z';
const report = { summary: 'Fixed it', assumptions: ['a'], uncertainties: [] };

const events: Event[] = [
  { seq: 1, ts, type: 'TaskCreated', taskId: 'a', title: 'Fix login', prompt: 'Fix the login bug', repoPath: '/repo' },
  { seq: 2, ts, type: 'WorktreeCreated', taskId: 'a', worktreePath: '/wt/a', branch: 'proofdeck/fix', baseBranch: 'main', baseCommit: 'c0' },
  { seq: 3, ts, type: 'TaskStatusChanged', taskId: 'a', status: 'running' },
  { seq: 4, ts, type: 'AgentSessionStarted', taskId: 'a', sessionId: 's1' },
  { seq: 5, ts, type: 'AgentOutput', taskId: 'a', stream: 'stdout', text: 'working' },
  { seq: 6, ts, type: 'FileEdited', taskId: 'a', path: 'src/login.ts', kind: 'modify' },
  { seq: 7, ts, type: 'CommandRan', taskId: 'a', command: 'pnpm test', exitCode: 1, durationMs: 12 },
  { seq: 8, ts, type: 'CommandRan', taskId: 'a', command: 'pnpm test', exitCode: 0, durationMs: 9 },
  { seq: 9, ts, type: 'TaskCreated', taskId: 'b', title: 'Add audit view' },
  { seq: 10, ts, type: 'RunCompleted', taskId: 'a', report, headCommit: 'c1' },
  { seq: 11, ts, type: 'TaskStatusChanged', taskId: 'a', status: 'needs_review' },
];

describe('fold', () => {
  it('derives task state from events', () => {
    const state = fold(events);
    expect(state.lastSeq).toBe(11);
    expect(state.tasks.a).toEqual({
      id: 'a',
      title: 'Fix login',
      prompt: 'Fix the login bug',
      repoPath: '/repo',
      autonomy: 'ask',
      forApp: null,
      status: 'needs_review',
      statusReason: null,
      createdAt: ts,
      updatedAt: ts,
      lastSeq: 11,
      branch: 'proofdeck/fix',
      baseBranch: 'main',
      baseCommit: 'c0',
      worktreePath: '/wt/a',
      headCommit: 'c1',
      sessionId: 's1',
      runs: 1,
      report,
      lastOutput: 'working',
      outputChunks: 1,
      commandsRun: 2,
      commandsFailed: 1,
      filesEdited: 1,
      mergeCommit: null,
      mergeError: null,
      merging: false,
      pendingApprovals: [],
      changeIds: [],
    });
  });

  it('reads a TaskCreated written before prompt and repoPath existed', () => {
    expect(fold(events).tasks.b).toMatchObject({
      title: 'Add audit view',
      prompt: 'Add audit view',
      repoPath: null,
      status: 'queued',
      lastSeq: 9,
    });
  });

  it('tracks the review outcome', () => {
    const merged = fold(
      [
        { seq: 12, ts, type: 'ReviewApproved', taskId: 'a' },
        { seq: 13, ts, type: 'MergeFailed', taskId: 'a', reason: 'conflict' },
      ],
      fold(events),
    );
    expect(merged.tasks.a).toMatchObject({ mergeError: 'conflict', status: 'needs_review', merging: false });

    // Between the approval and the merge's outcome the task is merging, whatever its status still says.
    const approved = fold([{ seq: 14, ts, type: 'ReviewApproved', taskId: 'a' }], merged);
    expect(approved.tasks.a).toMatchObject({ merging: true, mergeError: null, status: 'needs_review' });

    const done = fold(
      [
        { seq: 14, ts, type: 'ReviewApproved', taskId: 'a' },
        { seq: 15, ts, type: 'TaskMerged', taskId: 'a', commit: 'm1', into: 'main' },
        { seq: 16, ts, type: 'WorktreeRemoved', taskId: 'a' },
        { seq: 17, ts, type: 'TaskStatusChanged', taskId: 'a', status: 'done' },
      ],
      merged,
    );
    expect(done.tasks.a).toMatchObject({
      status: 'done',
      mergeCommit: 'm1',
      mergeError: null,
      merging: false,
      worktreePath: null,
    });
  });

  it('tracks approval requests until they are decided', () => {
    const asked = fold(
      [
        { seq: 12, ts, type: 'ApprovalRequested', taskId: 'a', requestId: 'r1', action: { kind: 'shell', command: 'npm publish' }, rule: 'npm publish*' },
        { seq: 13, ts, type: 'ApprovalRequested', taskId: 'a', requestId: 'r2', action: { kind: 'network', url: 'https://example.com' }, rule: null, reason: 'default' },
      ],
      fold(events),
    );
    expect(asked.tasks.a!.pendingApprovals).toEqual([
      { requestId: 'r1', action: { kind: 'shell', command: 'npm publish' }, rule: 'npm publish*', reason: null, requestedAt: ts },
      { requestId: 'r2', action: { kind: 'network', url: 'https://example.com' }, rule: null, reason: 'default', requestedAt: ts },
    ]);

    const decided = fold(
      [{ seq: 14, ts, type: 'ApprovalDecided', taskId: 'a', requestId: 'r1', decision: 'deny', actor: { id: 'user:1', displayName: 'matt' } }],
      asked,
    );
    expect(decided.tasks.a!.pendingApprovals.map((p) => p.requestId)).toEqual(['r2']);
  });

  it('records why a status changed', () => {
    const state = fold(
      [{ seq: 12, ts, type: 'TaskStatusChanged', taskId: 'a', status: 'failed', reason: 'agent crashed' }],
      fold(events),
    );
    expect(state.tasks.a).toMatchObject({ status: 'failed', statusReason: 'agent crashed' });
  });

  it('ignores events it has already applied', () => {
    const once = fold(events);
    expect(fold(events, once)).toBe(once);
    expect(fold([...events, ...events])).toEqual(once);
  });

  it('gives the same result folded in one pass or resumed part-way', () => {
    const resumed = fold(events.slice(3), fold(events.slice(0, 3)));
    expect(resumed).toEqual(fold(events));
  });

  it('advances lastSeq past events for unknown tasks without inventing a task', () => {
    const state = applyEvent(initialState, {
      seq: 1,
      ts,
      type: 'TaskStatusChanged',
      taskId: 'ghost',
      status: 'running',
    });
    expect(state).toEqual({ tasks: {}, changes: {}, pullRequests: {}, apps: {}, lastSeq: 1 });
  });

  it('reads the autonomy a task was started with, and ask when the event has none', () => {
    const state = fold([
      { seq: 1, ts, type: 'TaskCreated', taskId: 'x', title: 'Old' },
      { seq: 2, ts, type: 'TaskCreated', taskId: 'y', title: 'New', autonomy: 'auto' },
    ]);
    expect(state.tasks.x!.autonomy).toBe('ask');
    expect(state.tasks.y!.autonomy).toBe('auto');
  });

  it('does not let a second TaskCreated overwrite a task', () => {
    const state = fold(
      [{ seq: 12, ts, type: 'TaskCreated', taskId: 'a', title: 'Impostor' }],
      fold(events),
    );
    expect(state.tasks.a).toMatchObject({ title: 'Fix login', status: 'needs_review' });
  });

  it('does not mutate the state it is given', () => {
    const before = fold(events.slice(0, 2));
    const snapshot = JSON.parse(JSON.stringify(before)) as unknown;
    fold(events.slice(2), before);
    expect(before).toEqual(snapshot);
  });
});

describe('schemas', () => {
  it('rejects unknown event types and bad fields', () => {
    expect(EventInputSchema.safeParse({ type: 'Nope', taskId: 'a' }).success).toBe(false);
    expect(
      EventInputSchema.safeParse({ type: 'TaskStatusChanged', taskId: 'a', status: 'paused' })
        .success,
    ).toBe(false);
    expect(EventInputSchema.safeParse({ type: 'TaskCreated', taskId: 'a', title: ' ' }).success).toBe(
      false,
    );
    expect(
      EventInputSchema.safeParse({
        type: 'RunCompleted',
        taskId: 'a',
        headCommit: null,
        report: { summary: '', assumptions: [], uncertainties: [] },
      }).success,
    ).toBe(false);
  });

  it('requires seq and ts on stored events', () => {
    expect(EventSchema.safeParse({ type: 'TaskCreated', taskId: 'a', title: 'x' }).success).toBe(
      false,
    );
    for (const event of events) expect(EventSchema.parse(event)).toEqual(event);
  });
});
