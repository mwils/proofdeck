import { describe, expect, it } from 'vitest';
import {
  EventInputSchema,
  EventSchema,
  approvalDepth,
  areaFor,
  changeDebtByArea,
  debtByArea,
  decisionGaps,
  filesChangedSinceViewed,
  fold,
  subjectOf,
  type Actor,
  type ChangeFile,
  type ChangeOrigin,
  type Event,
} from './index';

const ts = '2026-12-01T10:00:00.000Z';
const alice: Actor = { id: 'user:a1', displayName: 'Alice' };
const bob: Actor = { id: 'user:b2', displayName: 'Bob' };
const agent: Actor = { id: 'agent', displayName: 'Agent' };

let seq = 0;
/** A stored event with the next sequence number, checked against the schema. */
const ev = (body: Record<string, unknown>): Event => EventSchema.parse({ ...body, seq: ++seq, ts });

/** A file whose content version is named by `v`, so a test can say "this file changed" by changing it. */
const file = (path: string, area: string, lines: number, v = 'v1'): ChangeFile => ({
  path,
  area,
  status: 'modified',
  additions: lines,
  deletions: 0,
  blob: `${path}@${v}`,
});

const task: ChangeOrigin = { kind: 'task', ref: 't1' };
const opened = (changeId: string, files: ChangeFile[], origin: ChangeOrigin = task, headSha = 'sha1') =>
  ev({ type: 'ChangeOpened', changeId, repo: '/repo', baseSha: 'base', headSha, origin, files });
const moved = (changeId: string, headSha: string, files: ChangeFile[]) =>
  ev({ type: 'ChangeHeadMoved', changeId, baseSha: 'base', headSha, files });
const merged = (changeId: string) => ev({ type: 'ChangeMerged', changeId, mergeSha: 'm', into: 'main' });
const view = (changeId: string, target: string, headSha = 'sha1', actor: Actor = alice, kind = 'file_diff') =>
  ev({ type: 'ReviewExposure', changeId, kind, target, headSha, durationMs: 5000, actor });
const decision = (changeId: string, decisionId: string, files: string[] = []) =>
  ev({ type: 'DecisionMade', changeId, decisionId, headSha: 'sha1', summary: 's', rationale: 'r', alternativesRejected: ['x'], areas: ['auth'], files, actor: agent });

describe('areaFor', () => {
  const areas = { auth: ['src/auth/**', 'src/middleware/session.ts'], billing: ['src/billing/**'], web: ['src/**'], ci: ['.github/'] };

  it.each([
    ['src/auth/login.ts', 'auth'],
    ['src/middleware/session.ts', 'auth'],
    ['src/billing/invoice/pdf.ts', 'billing'],
    ['src/cart.ts', 'web'],
    ['.github/workflows/ci.yml', 'ci'],
    ['README.md', 'unmapped'],
    ['docs/auth.md', 'unmapped'],
  ])('%s is in %s', (path, area) => {
    expect(areaFor(path, areas)).toBe(area);
  });

  it('gives the first matching area in the order the repo wrote them', () => {
    expect(areaFor('src/auth/login.ts', { web: ['src/**'], auth: ['src/auth/**'] })).toBe('web');
  });

  it('maps everything to "unmapped" when the repo defines no areas', () => {
    expect(areaFor('src/auth/login.ts', {})).toBe('unmapped');
  });
});

describe('change events', () => {
  it('are keyed by change, not by task', () => {
    const events = [
      opened('c1', [file('a.ts', 'web', 1)]),
      moved('c1', 'sha2', [file('a.ts', 'web', 2, 'v2')]),
      decision('c1', 'd1'),
      view('c1', 'a.ts'),
      ev({ type: 'ChangeApproved', changeId: 'c1', headSha: 'sha2', depth: { summaryViewed: false, files: [], decisions: [] }, actor: alice }),
      merged('c1'),
      ev({ type: 'ChangeClosed', changeId: 'c1' }),
    ];
    for (const event of events) {
      expect(event).not.toHaveProperty('taskId');
      expect(subjectOf(event)).toBe('c1');
    }
    // A comprehension event addressed to a task is not a valid event.
    expect(EventInputSchema.safeParse({ type: 'ReviewExposure', taskId: 't1', kind: 'summary', target: 'summary', headSha: 'sha1', durationMs: 1 }).success).toBe(false);
    expect(EventInputSchema.safeParse({ type: 'DecisionMade', taskId: 't1', decisionId: 'd', headSha: 's', summary: 's', rationale: 'r', alternativesRejected: [], areas: [], files: [] }).success).toBe(false);
  });

  it('fold into a Change with its origin, files, decisions, exposures and approvals', () => {
    const depth = { summaryViewed: true, files: [{ path: 'src/auth/login.ts', state: 'viewed' as const }], decisions: [{ decisionId: 'd1', viewed: false }] };
    const state = fold([
      opened('c1', [file('src/auth/login.ts', 'auth', 30)]),
      decision('c1', 'd1', ['src/auth/login.ts']),
      view('c1', 'src/auth/login.ts'),
      view('c1', 'd1', 'sha1', alice, 'decision'),
      view('c1', 'summary', 'sha1', bob, 'summary'),
      ev({ type: 'ChangeApproved', changeId: 'c1', headSha: 'sha1', depth, actor: alice }),
    ]);

    expect(state.tasks).toEqual({});
    expect(state.changes.c1).toMatchObject({
      id: 'c1',
      repo: '/repo',
      baseSha: 'base',
      headSha: 'sha1',
      origin: { kind: 'task', ref: 't1' },
      status: 'open',
      files: [file('src/auth/login.ts', 'auth', 30)],
      decisions: [{ id: 'd1', headSha: 'sha1', summary: 's', rationale: 'r', alternativesRejected: ['x'], areas: ['auth'], files: ['src/auth/login.ts'] }],
      exposures: [
        { kind: 'file_diff', target: 'src/auth/login.ts', actor: alice, durationMs: 5000, headSha: 'sha1', version: 'src/auth/login.ts@v1' },
        { kind: 'decision', target: 'd1', actor: alice, headSha: 'sha1', version: null },
        { kind: 'summary', target: 'summary', actor: bob, headSha: 'sha1', version: null },
      ],
      approvals: [{ actor: alice, headSha: 'sha1', depth }],
    });
  });

  it('link a task to the Changes it produced, and a task can produce more than one', () => {
    const state = fold([
      ev({ type: 'TaskCreated', taskId: 't1', title: 'Fix login' }),
      opened('c1', []),
      opened('c2', [], task, 'sha9'),
      opened('c3', [], { kind: 'pull_request', ref: 'acme/shop#12' }),
    ]);
    expect(state.tasks.t1!.changeIds).toEqual(['c1', 'c2']);
    expect(Object.keys(state.changes)).toEqual(['c1', 'c2', 'c3']);
  });

  it('track merged and closed', () => {
    const state = fold([opened('c1', []), merged('c1'), opened('c2', []), ev({ type: 'ChangeClosed', changeId: 'c2' })]);
    expect([state.changes.c1!.status, state.changes.c2!.status]).toEqual(['merged', 'closed']);
  });
});

describe('structured actors', () => {
  it('are stored as an id and a display name', () => {
    const event = ev({ type: 'TaskDiscarded', taskId: 't', actor: alice });
    expect(event.actor).toEqual({ id: 'user:a1', displayName: 'Alice' });
    expect(EventInputSchema.safeParse({ type: 'TaskDiscarded', taskId: 't', actor: { displayName: 'No id' } }).success).toBe(false);
  });

  it('read the bare names older logs hold as the equivalent structure', () => {
    const actor = (value: string) => ev({ type: 'TaskDiscarded', taskId: 't', actor: value }).actor;
    expect(actor('agent')).toEqual({ id: 'agent', displayName: 'Agent' });
    expect(actor('daemon')).toEqual({ id: 'daemon', displayName: 'Proofdeck' });
    expect(actor('user:matt')).toEqual({ id: 'user:matt', displayName: 'matt' });
    expect(ev({ type: 'TaskDiscarded', taskId: 't' }).actor).toBeUndefined();
  });
});

describe('exposure is tied to the head it was viewed at', () => {
  const login = (v: string) => file('src/auth/login.ts', 'auth', 30, v);
  const cart = (v: string) => file('src/cart.ts', 'web', 10, v);
  const viewedBy = (events: Event[], actor = alice) =>
    approvalDepth(fold(events).changes.c1!, actor.id).files.map((f) => `${f.path}: ${f.state}`);

  it('a file viewed at one sha is unviewed again once new commits touch it', () => {
    const events = [opened('c1', [login('v1'), cart('v1')]), view('c1', 'src/auth/login.ts'), view('c1', 'src/cart.ts')];
    expect(viewedBy(events)).toEqual(['src/auth/login.ts: viewed', 'src/cart.ts: viewed']);

    // New commits arrive at sha2 and touch login.ts only.
    const later = [...events, moved('c1', 'sha2', [login('v2'), cart('v1')])];
    expect(viewedBy(later)).toEqual(['src/auth/login.ts: not_viewed', 'src/cart.ts: viewed']);
    expect(filesChangedSinceViewed(fold(later).changes.c1!, alice.id).map((f) => f.path)).toEqual(['src/auth/login.ts']);

    // Viewing it again at the new head settles it.
    expect(viewedBy([...later, view('c1', 'src/auth/login.ts', 'sha2')])).toEqual([
      'src/auth/login.ts: viewed',
      'src/cart.ts: viewed',
    ]);
  });

  it('a view recorded against the old sha after the head moved does not count for the new one', () => {
    // The reviewer still had sha1 on screen when sha2 landed.
    const events = [
      opened('c1', [login('v1')]),
      moved('c1', 'sha2', [login('v2')]),
      view('c1', 'src/auth/login.ts', 'sha1'),
    ];
    expect(viewedBy(events)).toEqual(['src/auth/login.ts: not_viewed']);
  });

  it('a view at a sha this change never had counts for nothing', () => {
    expect(viewedBy([opened('c1', [login('v1')]), view('c1', 'src/auth/login.ts', 'unknown-sha')])).toEqual([
      'src/auth/login.ts: not_viewed',
    ]);
  });

  it('a file that new commits add is unviewed, and one they revert to a viewed version is viewed', () => {
    const events = [
      opened('c1', [login('v1')]),
      view('c1', 'src/auth/login.ts'),
      moved('c1', 'sha2', [login('v2'), cart('v1')]),
      moved('c1', 'sha3', [login('v1'), cart('v1')]),
    ];
    expect(viewedBy(events)).toEqual(['src/auth/login.ts: viewed', 'src/cart.ts: not_viewed']);
  });

  it('a deleted file can be viewed too', () => {
    const gone: ChangeFile = { path: 'src/old.ts', area: 'web', status: 'deleted', additions: 0, deletions: 80, blob: null };
    expect(viewedBy([opened('c1', [gone]), view('c1', 'src/old.ts')])).toEqual(['src/old.ts: viewed']);
  });
});

describe('approvalDepth', () => {
  const events = [
    opened('c1', [file('src/auth/login.ts', 'auth', 30), file('src/cart.ts', 'web', 10), file('README.md', 'unmapped', 2)]),
    decision('c1', 'd1'),
    decision('c1', 'd2'),
    view('c1', 'src/auth/login.ts', 'sha1', alice),
    view('c1', 'src/cart.ts', 'sha1', bob),
    view('c1', 'd2', 'sha1', alice, 'decision'),
  ];

  it('records, per file and decision, what this approver opened', () => {
    expect(approvalDepth(fold(events).changes.c1!, alice.id)).toEqual({
      summaryViewed: false,
      files: [
        { path: 'src/auth/login.ts', state: 'viewed' },
        { path: 'src/cart.ts', state: 'not_viewed' },
        { path: 'README.md', state: 'not_viewed' },
      ],
      decisions: [
        { decisionId: 'd1', viewed: false },
        { decisionId: 'd2', viewed: true },
      ],
    });
  });

  it('is per person: someone else having looked does not count for the approver', () => {
    const depth = approvalDepth(fold(events).changes.c1!, bob.id);
    expect(depth.files.filter((f) => f.state === 'viewed').map((f) => f.path)).toEqual(['src/cart.ts']);
    expect(depth.decisions.every((d) => !d.viewed)).toBe(true);
  });

  it('keys on the stable id, not the display name', () => {
    const renamed = [...events, view('c1', 'summary', 'sha1', { id: alice.id, displayName: 'Alice B.' }, 'summary')];
    expect(approvalDepth(fold(renamed).changes.c1!, alice.id).summaryViewed).toBe(true);
    expect(approvalDepth(fold(renamed).changes.c1!, 'user:someone-called-alice').summaryViewed).toBe(false);
  });

  it('for an approval made elsewhere, calls unopened files "viewed elsewhere or not at all"', () => {
    const depth = approvalDepth(fold(events).changes.c1!, alice.id, 'elsewhere');
    expect(depth.files).toEqual([
      { path: 'src/auth/login.ts', state: 'viewed' },
      { path: 'src/cart.ts', state: 'viewed_elsewhere_or_not_at_all' },
      { path: 'README.md', state: 'viewed_elsewhere_or_not_at_all' },
    ]);
  });
});

describe('lines merged that no human viewed, per area', () => {
  const files = [
    file('src/auth/login.ts', 'auth', 30),
    file('src/auth/session.ts', 'auth', 12),
    file('src/billing/invoice.ts', 'billing', 20),
    file('README.md', 'unmapped', 5),
  ];

  it('is derived for a merged Change from its events alone', () => {
    const change = fold([
      opened('c1', files),
      view('c1', 'src/auth/login.ts', 'sha1', alice),
      view('c1', 'src/billing/invoice.ts', 'sha1', bob),
      merged('c1'),
    ]).changes.c1!;

    expect(changeDebtByArea(change)).toEqual({
      auth: { mergedLines: 42, unviewedLines: 12, viewedElsewhereOrNotAtAllLines: 0 }, // session.ts was never opened
      billing: { mergedLines: 20, unviewedLines: 0, viewedElsewhereOrNotAtAllLines: 0 }, // opened by a person, whoever approved
      unmapped: { mergedLines: 5, unviewedLines: 5, viewedElsewhereOrNotAtAllLines: 0 },
    });
  });

  it('counts deletions as lines too', () => {
    const gone: ChangeFile = { path: 'src/old.ts', area: 'web', status: 'deleted', additions: 0, deletions: 80, blob: null };
    expect(changeDebtByArea(fold([opened('c1', [gone]), merged('c1')]).changes.c1!)).toEqual({
      web: { mergedLines: 80, unviewedLines: 80, viewedElsewhereOrNotAtAllLines: 0 },
    });
  });

  it('treats a file as unviewed when new commits touched it after it was looked at', () => {
    const change = fold([
      opened('c1', [file('src/auth/login.ts', 'auth', 30, 'v1')]),
      view('c1', 'src/auth/login.ts'),
      moved('c1', 'sha2', [file('src/auth/login.ts', 'auth', 50, 'v2')]),
      merged('c1'),
    ]).changes.c1!;
    expect(changeDebtByArea(change)).toEqual({ auth: { mergedLines: 50, unviewedLines: 50, viewedElsewhereOrNotAtAllLines: 0 } });
  });

  it('only counts people: an agent "viewing" pays nothing down', () => {
    const change = fold([opened('c1', [file('src/auth/login.ts', 'auth', 30)]), view('c1', 'src/auth/login.ts', 'sha1', agent), merged('c1')]).changes.c1!;
    expect(changeDebtByArea(change).auth).toEqual({ mergedLines: 30, unviewedLines: 30, viewedElsewhereOrNotAtAllLines: 0 });
  });

  it('lets the debt be paid down by viewing after the merge', () => {
    const before = [opened('c1', files), merged('c1')];
    expect(changeDebtByArea(fold(before).changes.c1!).auth).toEqual({ mergedLines: 42, unviewedLines: 42, viewedElsewhereOrNotAtAllLines: 0 });
    const after = fold([...before, view('c1', 'src/auth/login.ts'), view('c1', 'src/auth/session.ts')]).changes.c1!;
    expect(changeDebtByArea(after).auth).toEqual({ mergedLines: 42, unviewedLines: 0, viewedElsewhereOrNotAtAllLines: 0 });
  });

  it('runs over every merged Change regardless of origin, and over nothing unmerged', () => {
    const state = fold([
      opened('c1', files),
      view('c1', 'src/auth/login.ts'),
      merged('c1'),
      // A pull request, with no task anywhere in the log.
      opened('pr', [file('src/auth/token.ts', 'auth', 8), file('ci.yml', 'ci', 3)], { kind: 'pull_request', ref: 'acme/shop#12' }),
      merged('pr'),
      opened('closed', [file('src/auth/huge.ts', 'auth', 900)]),
      ev({ type: 'ChangeClosed', changeId: 'closed' }),
      opened('open', [file('src/billing/tax.ts', 'billing', 70)]),
    ]);

    expect(state.tasks).toEqual({});
    expect(changeDebtByArea(state.changes.closed!)).toEqual({});
    expect(changeDebtByArea(state.changes.open!)).toEqual({});
    expect(debtByArea(state)).toEqual({
      auth: { mergedLines: 50, unviewedLines: 20, viewedElsewhereOrNotAtAllLines: 0 },
      billing: { mergedLines: 20, unviewedLines: 20, viewedElsewhereOrNotAtAllLines: 0 },
      unmapped: { mergedLines: 5, unviewedLines: 5, viewedElsewhereOrNotAtAllLines: 0 },
      ci: { mergedLines: 3, unviewedLines: 3, viewedElsewhereOrNotAtAllLines: 0 },
    });
  });
});

describe('decisionGaps', () => {
  it('lists schema, dependency and config changes that no decision names', () => {
    const files = [
      file('db/migrations/0007_add_expiry.sql', 'db', 4),
      file('package.json', 'unmapped', 2),
      file('tsconfig.json', 'unmapped', 1),
      file('pnpm-lock.yaml', 'unmapped', 400),
      file('src/cart.ts', 'web', 30),
    ];
    expect(decisionGaps(files, [])).toEqual([
      { path: 'db/migrations/0007_add_expiry.sql', kind: 'schema' },
      { path: 'package.json', kind: 'dependency' },
      { path: 'tsconfig.json', kind: 'config' },
    ]);
    expect(decisionGaps(files, [{ files: ['package.json', 'tsconfig.json'] }, { files: ['db/migrations/0007_add_expiry.sql'] }])).toEqual([]);
  });

  it('asks nothing of ordinary code and docs', () => {
    expect(decisionGaps([file('src/cart.ts', 'web', 30), file('README.md', 'unmapped', 2)], [])).toEqual([]);
  });
});

describe('pull requests', () => {
  const id = 'pr:acme/shop#12';
  const pr = (body: Record<string, unknown>) => ev({ changeId: id, ...body });
  const observed = pr({ type: 'PullRequestObserved', repo: 'acme/shop', number: 12, title: 'Fix tax', url: 'https://github.com/acme/shop/pull/12', author: 'ana', baseRef: 'main', baseSha: 'b1', headSha: 'h1' });

  it('fold into what was last observed on the forge', () => {
    const state = fold([
      observed,
      pr({ type: 'ReviewRequested', reviewer: 'matt' }),
      pr({ type: 'ReviewRequested', reviewer: 'matt' }),
      pr({ type: 'ReviewRequested', reviewer: 'lee' }),
      pr({ type: 'CheckStatusChanged', headSha: 'h1', status: 'failing', total: 7, failed: 2 }),
      pr({ type: 'PullRequestHeadChanged', baseSha: 'b1', headSha: 'h2' }),
      pr({ type: 'ReviewSubmitted', reviewId: 'r1', reviewer: 'matt', state: 'approved', headSha: 'h2' }),
    ]);
    expect(state.pullRequests[id]).toMatchObject({
      changeId: id,
      repo: 'acme/shop',
      number: 12,
      title: 'Fix tax',
      author: 'ana',
      baseRef: 'main',
      headSha: 'h2',
      draft: false,
      status: 'open',
      reviewRequested: ['lee'], // matt's request was answered by his review
      reviews: [{ reviewId: 'r1', reviewer: 'matt', state: 'approved', headSha: 'h2' }],
      checks: { headSha: 'h1', status: 'failing', total: 7, failed: 2 },
    });
    // Observing a pull request does not by itself create the Change: that needs its commits.
    expect(state.changes).toEqual({});
  });

  it('track merged and closed, and ignore events for a pull request never observed', () => {
    expect(fold([observed, pr({ type: 'PullRequestMerged', mergeSha: 'm' })]).pullRequests[id]!.status).toBe('merged');
    expect(fold([observed, pr({ type: 'PullRequestClosed' })]).pullRequests[id]!.status).toBe('closed');
    expect(fold([pr({ type: 'ReviewRequested', reviewer: 'matt' })]).pullRequests).toEqual({});
  });
});

describe('the ledger keeps "viewed elsewhere or not at all" apart from "unviewed"', () => {
  const files = [file('src/auth/login.ts', 'auth', 30), file('src/auth/session.ts', 'auth', 12), file('src/cart.ts', 'web', 10)];
  const prOrigin: ChangeOrigin = { kind: 'pull_request', ref: 'acme/shop#12' };

  it('a change approved on the forge: unopened files may have been read there', () => {
    const before = fold([opened('pr', files, prOrigin), view('pr', 'src/auth/login.ts')]).changes.pr!;
    const state = fold([
      opened('pr', files, prOrigin),
      view('pr', 'src/auth/login.ts'),
      ev({ type: 'ChangeApproved', changeId: 'pr', headSha: 'sha1', depth: approvalDepth(before, alice.id, 'elsewhere'), actor: alice }),
      merged('pr'),
    ]);
    expect(debtByArea(state)).toEqual({
      auth: { mergedLines: 42, unviewedLines: 0, viewedElsewhereOrNotAtAllLines: 12 },
      web: { mergedLines: 10, unviewedLines: 0, viewedElsewhereOrNotAtAllLines: 10 },
    });
  });

  it('a change approved in Proofdeck, or never approved: unopened files are unviewed', () => {
    const before = fold([opened('c1', files)]).changes.c1!;
    const inProofdeck = fold([
      opened('c1', files),
      ev({ type: 'ChangeApproved', changeId: 'c1', headSha: 'sha1', depth: approvalDepth(before, alice.id), actor: alice }),
      merged('c1'),
    ]);
    expect(debtByArea(inProofdeck).auth).toEqual({ mergedLines: 42, unviewedLines: 42, viewedElsewhereOrNotAtAllLines: 0 });

    const neverApproved = fold([opened('pr', files, prOrigin), merged('pr')]);
    expect(debtByArea(neverApproved).auth).toEqual({ mergedLines: 42, unviewedLines: 42, viewedElsewhereOrNotAtAllLines: 0 });
  });

  it('the two are summed separately across changes', () => {
    const prBefore = fold([opened('pr', [file('src/auth/a.ts', 'auth', 5)], prOrigin)]).changes.pr!;
    const state = fold([
      opened('pr', [file('src/auth/a.ts', 'auth', 5)], prOrigin),
      ev({ type: 'ChangeApproved', changeId: 'pr', headSha: 'sha1', depth: approvalDepth(prBefore, alice.id, 'elsewhere'), actor: alice }),
      merged('pr'),
      opened('c1', [file('src/auth/b.ts', 'auth', 7)]),
      merged('c1'),
    ]);
    expect(debtByArea(state)).toEqual({ auth: { mergedLines: 12, unviewedLines: 7, viewedElsewhereOrNotAtAllLines: 5 } });
  });
});
