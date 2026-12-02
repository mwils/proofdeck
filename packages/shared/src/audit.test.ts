import { describe, expect, it } from 'vitest';
import { AuditPageSchema, AuditQuerySchema, EVENT_TYPES, auditQueryString, describeEvent } from './audit';
import { EventSchema, type Event, type EventOf, type EventType } from './events';

const stored = { seq: 1, ts: '2026-12-01T10:00:00.000Z', taskId: 't1' };
const change = { seq: 1, ts: '2026-12-01T10:00:00.000Z', changeId: 'c1' };
const app = { seq: 1, ts: '2026-12-01T10:00:00.000Z', appId: 'a1' };
const hash = 'a'.repeat(64);
const ran = { durationMs: 1200 };
const long = 'Add a test for the expiry path. '.repeat(10).trim();

/** What a server does with the query string; URLSearchParams is not in this package's type environment. */
const parseQuery = (qs: string): Record<string, string> =>
  Object.fromEntries(
    qs
      .split('&')
      .filter(Boolean)
      .map((part): [string, string] => {
        const [key = '', value = ''] = part.split('=');
        return [decodeURIComponent(key), decodeURIComponent(value)];
      }),
  );

/*
 * Keyed by EventType, so adding an event type without a case here fails the
 * typecheck, and the completeness test below fails at runtime too.
 */
const cases: { [T in EventType]: [EventOf<T>, string][] } = {
  TaskCreated: [
    [{ ...stored, type: 'TaskCreated', title: 'Fix login' }, 'Created task "Fix login"'],
    [{ ...stored, type: 'TaskCreated', title: 'A board', forApp: 'a1' }, 'Created an app build "A board"'],
  ],
  TaskStatusChanged: [
    [
      { ...stored, type: 'TaskStatusChanged', status: 'needs_review', reason: 'Run finished' },
      'Status changed to needs review (Run finished)',
    ],
    [{ ...stored, type: 'TaskStatusChanged', status: 'running' }, 'Status changed to running'],
  ],
  WorktreeCreated: [
    [
      { ...stored, type: 'WorktreeCreated', worktreePath: '/wt', branch: 'proofdeck/login', baseBranch: 'main', baseCommit: 'abcdef123456' },
      'Created worktree on branch proofdeck/login from main at abcdef1',
    ],
  ],
  WorktreeRemoved: [[{ ...stored, type: 'WorktreeRemoved' }, 'Removed the worktree']],
  AgentSessionStarted: [[{ ...stored, type: 'AgentSessionStarted', sessionId: 's-1' }, 'Started agent session s-1']],
  AgentOutput: [
    [{ ...stored, type: 'AgentOutput', stream: 'stdout', text: 'Looking at\n  the cart' }, 'Agent said: "Looking at the cart"'],
    [{ ...stored, type: 'AgentOutput', stream: 'stderr', text: 'ENOENT' }, 'Agent process error: "ENOENT"'],
  ],
  FileEdited: [
    [{ ...stored, type: 'FileEdited', path: 'src/cart.ts', kind: 'modify' }, 'Edited src/cart.ts'],
    [{ ...stored, type: 'FileEdited', path: 'src/new.ts', kind: 'create' }, 'Created src/new.ts'],
    [{ ...stored, type: 'FileEdited', path: 'src/old.ts', kind: 'delete' }, 'Deleted src/old.ts'],
  ],
  CommandRan: [[{ ...stored, ...ran, type: 'CommandRan', command: 'pnpm test', exitCode: 1 }, 'Ran `pnpm test` (exit 1)']],
  CheckRan: [
    [
      { ...stored, ...ran, type: 'CheckRan', phase: 'before', command: 'pnpm test', exitCode: 1, counts: { passed: 2, failed: 1 } },
      'Check `pnpm test` before the run: failed (2 passed, 1 failed)',
    ],
    [{ ...stored, ...ran, type: 'CheckRan', phase: 'after', command: 'pnpm lint', exitCode: 0 }, 'Check `pnpm lint` after the run: passed'],
    [{ ...stored, ...ran, type: 'CheckRan', phase: 'setup', command: 'pnpm install', exitCode: 2 }, 'Setup `pnpm install`: failed (exit 2)'],
  ],
  RunCompleted: [
    [
      { ...stored, type: 'RunCompleted', report: { summary: 'Fixed the login', assumptions: [], uncertainties: [] }, headCommit: 'c1' },
      'Finished a run: "Fixed the login"',
    ],
    [{ ...stored, type: 'RunCompleted', report: null, headCommit: null }, 'Finished a run without a valid report'],
  ],
  ReviewApproved: [[{ ...stored, type: 'ReviewApproved' }, 'Approved the review']],
  ChangesRequested: [
    [{ ...stored, type: 'ChangesRequested', message: 'Add a test' }, 'Requested changes: "Add a test"'],
    [{ ...stored, type: 'ChangesRequested', message: long }, `Requested changes: "${long.slice(0, 119).trimEnd()}…"`],
  ],
  TaskDiscarded: [[{ ...stored, type: 'TaskDiscarded' }, 'Discarded the task']],
  TaskMerged: [[{ ...stored, type: 'TaskMerged', commit: '0123456789ab', into: 'main' }, 'Merged 0123456 into main']],
  MergeFailed: [[{ ...stored, type: 'MergeFailed', reason: 'Conflicts in src/cart.ts' }, 'Merge failed: Conflicts in src/cart.ts']],
  ApprovalRequested: [
    [
      { ...stored, type: 'ApprovalRequested', requestId: 'r1', action: { kind: 'shell', command: 'npm publish' }, rule: 'npm publish*' },
      'Asked for approval to run `npm publish`',
    ],
    [
      { ...stored, type: 'ApprovalRequested', requestId: 'r2', action: { kind: 'network', url: 'https://x.test' }, rule: null, reason: 'Network is ask' },
      'Asked for approval to fetch https://x.test (Network is ask)',
    ],
  ],
  ApprovalDecided: [
    [{ ...stored, type: 'ApprovalDecided', requestId: 'r1', decision: 'allow' }, 'Allowed approval request'],
    [{ ...stored, type: 'ApprovalDecided', requestId: 'r1', decision: 'deny', note: 'Not today' }, 'Denied approval request: "Not today"'],
  ],
  ActionDenied: [
    [
      { ...stored, type: 'ActionDenied', action: { kind: 'file', path: '.git/config', access: 'write' }, rule: '.git/**' },
      'Policy denied writing .git/config',
    ],
    [
      { ...stored, type: 'ActionDenied', action: { kind: 'file', path: '/etc/passwd', access: 'read' }, rule: null, reason: 'Outside the worktree' },
      'Policy denied reading /etc/passwd (Outside the worktree)',
    ],
    [{ ...stored, type: 'ActionDenied', action: { kind: 'shell', command: 'rm -rf /' }, rule: 'rm *' }, 'Policy denied running `rm -rf /`'],
    [
      { ...stored, type: 'ActionDenied', action: { kind: 'shell', command: 'make deploy' }, rule: null, by: 'agent' },
      "The agent's own safety check refused running `make deploy`",
    ],
  ],
  AgentInterrupted: [[{ ...stored, type: 'AgentInterrupted' }, 'Interrupted the agent']],
  UserMessageSent: [[{ ...stored, type: 'UserMessageSent', text: 'Use the v2 API' }, 'Sent the agent a message: "Use the v2 API"']],
  ChangeOpened: [
    [
      { ...change, type: 'ChangeOpened', repo: '/r', baseSha: 'b', headSha: 'abcdef1234', origin: { kind: 'task', ref: 't1' }, files: [] },
      'Opened a change from a task: 0 files at abcdef12',
    ],
    [
      { ...change, type: 'ChangeOpened', repo: 'acme/shop', baseSha: 'b', headSha: 'abcdef1234', origin: { kind: 'pull_request', ref: 'acme/shop#12' }, files: [] },
      'Opened a change from pull request acme/shop#12: 0 files at abcdef12',
    ],
  ],
  ChangeHeadMoved: [[{ ...change, type: 'ChangeHeadMoved', baseSha: 'b', headSha: 'abcdef1234', files: [] }, 'Change moved to abcdef12: 0 files']],
  ChangeMerged: [
    [{ ...change, type: 'ChangeMerged', mergeSha: 'm', into: 'main' }, 'Change merged into main'],
    [{ ...change, type: 'ChangeMerged', mergeSha: null }, 'Change merged'],
  ],
  ChangeClosed: [[{ ...change, type: 'ChangeClosed' }, 'Change closed without merging']],
  DecisionMade: [
    [
      { ...change, type: 'DecisionMade', decisionId: 'd1', headSha: 'abcdef1234', summary: 'Use argon2', rationale: 'r', alternativesRejected: [], areas: ['auth'], files: [] },
      'Decided: "Use argon2"',
    ],
  ],
  ReviewExposure: [
    [{ ...change, type: 'ReviewExposure', kind: 'file_diff', target: 'src/a.ts', headSha: 'abcdef1234', durationMs: 4200 }, 'Had the diff of src/a.ts open for 4s at abcdef12'],
    [{ ...change, type: 'ReviewExposure', kind: 'decision', target: 'd1', headSha: 'abcdef1234', durationMs: 900 }, 'Had decision d1 open for 1s at abcdef12'],
    [{ ...change, type: 'ReviewExposure', kind: 'summary', target: 'summary', headSha: 'abcdef1234', durationMs: 12000 }, 'Had the summary open for 12s at abcdef12'],
  ],
  ChangeApproved: [
    [
      {
        ...change,
        type: 'ChangeApproved',
        headSha: 'abcdef1234',
        depth: { summaryViewed: true, files: [{ path: 'a', state: 'viewed' }, { path: 'b', state: 'not_viewed' }], decisions: [] },
      },
      'Approved at abcdef12 having opened 1 of 2 files',
    ],
  ],
  PullRequestObserved: [
    [
      { ...change, type: 'PullRequestObserved', repo: 'acme/shop', number: 12, title: 'Fix tax', url: 'https://x/12', author: 'ana', baseRef: 'main', baseSha: 'b', headSha: 'h', draft: false },
      'Saw pull request acme/shop#12 by ana: "Fix tax"',
    ],
  ],
  PullRequestHeadChanged: [[{ ...change, type: 'PullRequestHeadChanged', baseSha: 'b', headSha: 'abcdef1234' }, 'Pull request moved to abcdef12']],
  ReviewRequested: [[{ ...change, type: 'ReviewRequested', reviewer: 'matt' }, 'Review requested from matt']],
  ReviewSubmitted: [
    [
      { ...change, type: 'ReviewSubmitted', reviewId: '1', reviewer: 'matt', state: 'changes_requested', headSha: 'abcdef1234' },
      'matt reviewed on the forge: changes requested at abcdef12',
    ],
  ],
  CheckStatusChanged: [
    [{ ...change, type: 'CheckStatusChanged', headSha: 'abcdef1234', status: 'failing', total: 7, failed: 2 }, 'Checks failing at abcdef12 (2 of 7 failed)'],
  ],
  PullRequestMerged: [[{ ...change, type: 'PullRequestMerged', mergeSha: 'm' }, 'Pull request merged']],
  PullRequestClosed: [[{ ...change, type: 'PullRequestClosed' }, 'Pull request closed without merging']],
  AppCreated: [[{ ...app, type: 'AppCreated', name: 'Triage board' }, 'Created app "Triage board"']],
  AppVersionPublished: [
    [
      { ...app, type: 'AppVersionPublished', version: 2, bundleHash: hash, entry: 'index.html', files: ['index.html', 'app.js'] },
      'Published version 2 of the app (2 files)',
    ],
    [
      { ...app, type: 'AppVersionPublished', version: 1, bundleHash: hash, entry: 'index.html', files: ['index.html'], builtBy: { taskId: 't1' } },
      'Published version 1 of the app (1 file, built by a task)',
    ],
  ],
  AppPublishFailed: [
    [{ ...app, type: 'AppPublishFailed', buildTaskId: 't1', reason: 'No index.html' }, 'Could not publish the approved build: No index.html'],
  ],
  AppVersionActivated: [[{ ...app, type: 'AppVersionActivated', version: 1 }, 'Switched the app to version 1']],
  AppRenamed: [[{ ...app, type: 'AppRenamed', name: 'Board' }, 'Renamed the app to "Board"']],
  AppArchived: [[{ ...app, type: 'AppArchived' }, 'Archived the app']],
  AppRestored: [[{ ...app, type: 'AppRestored' }, 'Restored the app']],
};

const table = Object.values(cases).flat() as [Event, string][];

describe('describeEvent', () => {
  it.each(table)('%#: %j', (event, expected) => {
    // Fixtures must be real events, or the expected lines prove nothing.
    expect(EventSchema.parse(event)).toEqual(event);
    expect(describeEvent(event)).toBe(expected);
  });

  it('never includes the actor', () => {
    expect(describeEvent({ ...stored, type: 'ReviewApproved', actor: { id: 'user:1', displayName: 'matt' } })).not.toContain('matt');
  });

  it('keeps long text to about 120 characters', () => {
    const line = describeEvent({ ...stored, type: 'UserMessageSent', text: long });
    expect(line.length).toBeLessThan(160);
    expect(line.endsWith('…"')).toBe(true);
  });
});

describe('EVENT_TYPES', () => {
  it('lists every event type exactly once', () => {
    expect([...EVENT_TYPES].sort()).toEqual(Object.keys(cases).sort());
    expect(new Set(EVENT_TYPES).size).toBe(EVENT_TYPES.length);
  });
});

describe('AuditQuerySchema', () => {
  it('defaults limit and leaves filters unset', () => {
    expect(AuditQuerySchema.parse({})).toEqual({ limit: 100 });
  });

  it('coerces numbers from a query string', () => {
    const query = AuditQuerySchema.parse(parseQuery('taskId=t1&actor=agent&type=CommandRan&beforeSeq=42&limit=25'));
    expect(query).toEqual({ taskId: 't1', actor: 'agent', type: 'CommandRan', beforeSeq: 42, limit: 25 });
  });

  it.each([
    ['unknown type', { type: 'NotAnEvent' }],
    ['empty task id', { taskId: '' }],
    ['empty actor', { actor: '' }],
    ['zero beforeSeq', { beforeSeq: '0' }],
    ['fractional beforeSeq', { beforeSeq: '1.5' }],
    ['limit too large', { limit: '501' }],
    ['limit zero', { limit: '0' }],
    ['non-numeric limit', { limit: 'lots' }],
  ])('rejects %s', (_, input) => {
    expect(AuditQuerySchema.safeParse(input).success).toBe(false);
  });
});

describe('AuditPageSchema', () => {
  it('accepts a page of stored events', () => {
    const page = { events: [{ ...stored, type: 'ReviewApproved' }], hasMore: false, actors: ['agent'] };
    expect(AuditPageSchema.parse(page)).toEqual(page);
  });
});

describe('auditQueryString', () => {
  it('omits unset fields', () => {
    expect(auditQueryString({ taskId: 'abc', limit: 100 })).toBe('taskId=abc&limit=100');
    expect(auditQueryString({})).toBe('');
  });

  it('serialises every field and escapes values', () => {
    expect(auditQueryString({ taskId: 't 1', actor: 'user:matt', type: 'FileEdited', beforeSeq: 7, limit: 50 })).toBe(
      'taskId=t%201&actor=user%3Amatt&type=FileEdited&beforeSeq=7&limit=50',
    );
  });

  it('round-trips through the schema', () => {
    const input = { actor: 'unknown', type: 'CheckRan' as const, beforeSeq: 9, limit: 20 };
    expect(AuditQuerySchema.parse(parseQuery(auditQueryString(input)))).toEqual(input);
  });
});
