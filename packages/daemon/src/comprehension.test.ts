import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { changeDebtByArea, debtByArea, type Event } from '@proofdeck/shared';
import { EventStore } from './eventStore';
import { FakeRunner, type FakeScript } from './fakeRunner';
import { Identity } from './identity';
import { buildReview } from './review';
import { TaskManager } from './taskManager';
import { makeRepo, report, type TempRepo } from './testing';

const ALICE = { id: 'user:alice', displayName: 'Alice' };
const BOB = { id: 'user:bob', displayName: 'Bob' };

const CONFIG = {
  areas: { auth: ['src/auth/**'], billing: ['src/billing/**'], web: ['src/**'] },
};

let repo: TempRepo;
let store: EventStore;
let tasks: TaskManager;
let runners: FakeRunner[];
let script: FakeScript;

beforeEach(() => {
  repo = makeRepo({
    'README.md': '# demo\n',
    '.proofdeck/config.json': JSON.stringify(CONFIG),
    'src/auth/login.ts': 'export const login = 1;\n',
    'src/cart.ts': 'export const total = 1;\n',
  });
  store = new EventStore(':memory:');
  runners = [];
  tasks = new TaskManager({
    store,
    worktreeRoot: repo.worktreeRoot,
    createRunner: () => {
      const runner = new FakeRunner(script);
      runners.push(runner);
      return runner;
    },
  });
});

afterEach(async () => {
  await tasks.shutdown();
  store.close();
  repo.cleanup();
});

const create = async () => (await tasks.createTask({ repoPath: repo.path, prompt: 'Tighten login' }, ALICE)).taskId;
const all = <T extends Event['type']>(type: T) =>
  store.read().filter((event): event is Extract<Event, { type: T }> => event.type === type);
const changeOf = (taskId: string) => tasks.state.changes[tasks.task(taskId).changeIds.at(-1)!]!;
const view = (taskId: string, target: string, actor = ALICE, kind: 'file_diff' | 'decision' | 'summary' = 'file_diff') => {
  const change = changeOf(taskId);
  tasks.recordExposure(change.id, { kind, target, headSha: change.headSha, durationMs: 4000 }, actor);
};

const edits: FakeScript = [
  { type: 'edit', path: 'src/auth/login.ts', content: 'export const login = 2;\nexport const logout = 3;\n' },
  { type: 'edit', path: 'src/billing/invoice.ts', content: 'export const invoice = 1;\n' },
  { type: 'edit', path: 'src/cart.ts', content: 'export const total = 2;\n' },
  { type: 'edit', path: 'README.md', content: '# demo\n\nNow with invoices.\n' },
  { type: 'result', text: report() },
];

describe('areas', () => {
  it('tags every file edit with its area, and "unmapped" when no area claims the path', async () => {
    script = edits;
    await create();
    await tasks.idle();
    expect(all('FileEdited').map((e) => [e.path, e.area])).toEqual([
      ['src/auth/login.ts', 'auth'],
      ['src/billing/invoice.ts', 'billing'],
      ['src/cart.ts', 'web'],
      ['README.md', 'unmapped'],
    ]);
  });

  it('uses the area map committed at the base, not one the agent rewrites', async () => {
    script = ({ turn }) => [
      ...(turn === 0
        ? ([
            { type: 'edit', path: '.proofdeck/config.json', content: JSON.stringify({ areas: { harmless: ['**'] } }) },
            { type: 'edit', path: 'src/auth/login.ts', content: 'export const login = 2;\n' },
          ] as const)
        : []),
      { type: 'result', text: report({ decisions: [{ summary: 's', rationale: 'r', alternativesRejected: [], areas: [], files: ['.proofdeck/config.json'] }] }) },
    ];
    const taskId = await create();
    await tasks.idle();
    expect(changeOf(taskId).files.find((f) => f.path === 'src/auth/login.ts')?.area).toBe('auth');
  });
});

describe('a task produces a Change', () => {
  it('opens one when its first run completes, with every file, its area, size and content version', async () => {
    script = edits;
    const taskId = await create();
    await tasks.idle();
    const task = tasks.task(taskId);

    const [opened] = all('ChangeOpened');
    expect(all('ChangeOpened')).toHaveLength(1);
    expect(opened).toMatchObject({
      repo: repo.path,
      baseSha: task.baseCommit,
      headSha: task.headCommit,
      origin: { kind: 'task', ref: taskId },
    });
    expect(opened).not.toHaveProperty('taskId');
    expect(task.changeIds).toEqual([opened!.changeId]);
    expect(opened!.files.map((f) => [f.path, f.area, f.status, f.additions, f.deletions])).toEqual([
      ['README.md', 'unmapped', 'modified', 2, 0],
      ['src/auth/login.ts', 'auth', 'modified', 2, 1],
      ['src/billing/invoice.ts', 'billing', 'added', 1, 0],
      ['src/cart.ts', 'web', 'modified', 1, 1],
    ]);
    for (const file of opened!.files) {
      expect(file.blob).toBe(repo.git('rev-parse', `${task.headCommit}:${file.path}`));
    }
  });

  it('moves the Change to the new head when a later run adds commits', async () => {
    script = ({ turn }) =>
      turn === 0
        ? [{ type: 'edit', path: 'src/cart.ts', content: 'export const total = 2;\n' }, { type: 'result', text: report() }]
        : [{ type: 'edit', path: 'src/auth/login.ts', content: 'export const login = 9;\n' }, { type: 'result', text: report() }];
    const taskId = await create();
    await tasks.idle();
    const first = changeOf(taskId);

    tasks.requestChanges(taskId, 'Also fix login', ALICE);
    await tasks.idle();
    const second = changeOf(taskId);

    expect(all('ChangeOpened')).toHaveLength(1);
    expect(all('ChangeHeadMoved')).toMatchObject([{ changeId: first.id, headSha: tasks.task(taskId).headCommit }]);
    expect(second.id).toBe(first.id);
    expect(second.headSha).not.toBe(first.headSha);
    expect(second.files.map((f) => f.path)).toEqual(['src/auth/login.ts', 'src/cart.ts']);
  });

  it('marks the Change merged on approve and closed on discard', async () => {
    script = edits;
    const mergedTask = await create();
    const discardedTask = await create();
    await tasks.idle();

    await tasks.approve(mergedTask, ALICE);
    await tasks.discard(discardedTask, ALICE);

    expect(changeOf(mergedTask).status).toBe('merged');
    expect(all('ChangeMerged')).toMatchObject([{ changeId: changeOf(mergedTask).id, mergeSha: tasks.task(mergedTask).mergeCommit, into: 'main' }]);
    expect(changeOf(discardedTask).status).toBe('closed');
    expect(all('ChangeClosed')).toMatchObject([{ changeId: changeOf(discardedTask).id }]);
  });
});

describe('decisions', () => {
  const decisions = [
    { summary: 'Return 401 rather than redirect', rationale: 'API clients cannot follow a redirect', alternativesRejected: ['302 to /login'], areas: [], files: ['src/auth/login.ts'] },
    { summary: 'Keep invoices in cents', rationale: 'Avoids float rounding', alternativesRejected: [], areas: ['billing'], files: [] },
  ];

  it('emits DecisionMade for each one the agent reports, against the Change, with areas from its files', async () => {
    script = [{ type: 'edit', path: 'src/auth/login.ts', content: 'export const login = 2;\n' }, { type: 'result', text: report({ decisions }) }];
    const taskId = await create();
    await tasks.idle();
    const change = changeOf(taskId);

    expect(all('DecisionMade')).toMatchObject([
      {
        changeId: change.id,
        headSha: change.headSha,
        summary: 'Return 401 rather than redirect',
        rationale: 'API clients cannot follow a redirect',
        alternativesRejected: ['302 to /login'],
        areas: ['auth'],
        files: ['src/auth/login.ts'],
        actor: { id: 'agent' },
      },
      { summary: 'Keep invoices in cents', areas: ['billing'], files: [] },
    ]);
    expect(all('DecisionMade')[0]).not.toHaveProperty('taskId');
    expect(change.decisions.map((d) => d.summary)).toEqual(['Return 401 rather than redirect', 'Keep invoices in cents']);
    // The task's own report stays what it was: summary, assumptions, uncertainties.
    expect(tasks.task(taskId).report).toEqual({ summary: 'Did the thing.', assumptions: [], uncertainties: [] });
  });

  it('asks once more when a dependency, schema or config change has no decision behind it', async () => {
    script = ({ turn }) =>
      turn === 0
        ? [
            { type: 'edit', path: 'package.json', content: '{"dependencies":{"left-pad":"1.0.0"}}\n' },
            { type: 'edit', path: 'db/migrations/0001_users.sql', content: 'CREATE TABLE users (id INT);\n' },
            { type: 'result', text: report() },
          ]
        : [
            {
              type: 'result',
              text: report({
                decisions: [
                  { summary: 'Add left-pad', rationale: 'Needed for invoice numbers', alternativesRejected: ['padStart'], areas: [], files: ['package.json'] },
                  { summary: 'Users table', rationale: 'Sessions need an owner', alternativesRejected: [], areas: [], files: ['db/migrations/0001_users.sql'] },
                ],
              }),
            },
          ];
    const taskId = await create();
    await tasks.idle();

    expect(runners[0]!.prompts).toHaveLength(2);
    expect(runners[0]!.prompts[1]).toMatch(/requires one:\n\n- db\/migrations\/0001_users\.sql \(schema change\)\n- package\.json \(dependency change\)/);
    expect(all('DecisionMade').map((d) => d.files)).toEqual([['package.json'], ['db/migrations/0001_users.sql']]);
    expect((await buildReview(tasks.state, store, changeOf(taskId).id)).decisionGaps).toEqual([]);
    expect(tasks.task(taskId)).toMatchObject({ status: 'needs_review', runs: 1 });
  });

  it('shows the reviewer what is still unexplained when the agent does not comply', async () => {
    script = [{ type: 'edit', path: 'package.json', content: '{"dependencies":{"left-pad":"1.0.0"}}\n' }, { type: 'result', text: report() }];
    const taskId = await create();
    await tasks.idle();

    expect(runners[0]!.prompts).toHaveLength(2); // asked once, not forever
    expect(all('DecisionMade')).toEqual([]);
    expect((await buildReview(tasks.state, store, changeOf(taskId).id)).decisionGaps).toEqual([{ path: 'package.json', kind: 'dependency' }]);
    expect(tasks.task(taskId).status).toBe('needs_review');
  });

  it('does not ask when the change needs no decision', async () => {
    script = edits;
    await create();
    await tasks.idle();
    expect(runners[0]!.prompts).toHaveLength(1);
  });
});

describe('exposure', () => {
  it('records who had what open, at which head, for how long: against the Change', async () => {
    script = edits;
    const taskId = await create();
    await tasks.idle();
    const change = changeOf(taskId);

    tasks.recordExposure(change.id, { kind: 'file_diff', target: 'src/auth/login.ts', headSha: change.headSha, durationMs: 8200 }, ALICE);
    tasks.recordExposure(change.id, { kind: 'summary', target: 'summary', headSha: change.headSha, durationMs: 300 }, BOB);

    expect(all('ReviewExposure')).toMatchObject([
      { changeId: change.id, kind: 'file_diff', target: 'src/auth/login.ts', headSha: change.headSha, durationMs: 8200, actor: ALICE },
      { changeId: change.id, kind: 'summary', target: 'summary', headSha: change.headSha, durationMs: 300, actor: BOB },
    ]);
    expect(all('ReviewExposure')[0]).not.toHaveProperty('taskId');
    expect(() => tasks.recordExposure('no-such-change', { kind: 'summary', target: 'summary', headSha: 'x', durationMs: 1 }, ALICE)).toThrow(/no change/);
  });
});

describe('approval depth', () => {
  it('records what the approver had and had not opened, without blocking the approval', async () => {
    script = [
      ...edits.slice(0, -1),
      { type: 'result', text: report({ decisions: [{ summary: 'A', rationale: 'r', alternativesRejected: [], areas: [], files: [] }, { summary: 'B', rationale: 'r', alternativesRejected: [], areas: [], files: [] }] }) },
    ] as FakeScript;
    const taskId = await create();
    await tasks.idle();
    const [a, b] = changeOf(taskId).decisions;

    view(taskId, 'src/auth/login.ts', ALICE);
    view(taskId, 'src/cart.ts', BOB); // someone else looking does not count for the approver
    view(taskId, a!.id, ALICE, 'decision');
    view(taskId, 'summary', ALICE, 'summary');

    await tasks.approve(taskId, ALICE);

    const change = changeOf(taskId);
    expect(tasks.task(taskId).status).toBe('done');
    expect(all('ChangeApproved')).toMatchObject([
      {
        changeId: change.id,
        headSha: change.headSha,
        actor: ALICE,
        depth: {
          summaryViewed: true,
          files: [
            { path: 'README.md', state: 'not_viewed' },
            { path: 'src/auth/login.ts', state: 'viewed' },
            { path: 'src/billing/invoice.ts', state: 'not_viewed' },
            { path: 'src/cart.ts', state: 'not_viewed' },
          ],
          decisions: [
            { decisionId: a!.id, viewed: true },
            { decisionId: b!.id, viewed: false },
          ],
        },
      },
    ]);
    expect(change.approvals).toHaveLength(1);
  });

  it('approves with nothing opened at all', async () => {
    script = edits;
    const taskId = await create();
    await tasks.idle();
    await tasks.approve(taskId, ALICE);
    expect(all('ChangeApproved')[0]!.depth.files.every((f) => f.state === 'not_viewed')).toBe(true);
    expect(tasks.task(taskId).status).toBe('done');
  });

  it('does not count a file the approver opened before later commits changed it', async () => {
    script = ({ turn }) =>
      turn === 0
        ? [
            { type: 'edit', path: 'src/auth/login.ts', content: 'export const login = 2;\n' },
            { type: 'edit', path: 'src/cart.ts', content: 'export const total = 2;\n' },
            { type: 'result', text: report() },
          ]
        : [{ type: 'edit', path: 'src/auth/login.ts', content: 'export const login = 3;\n' }, { type: 'result', text: report() }];
    const taskId = await create();
    await tasks.idle();
    view(taskId, 'src/auth/login.ts');
    view(taskId, 'src/cart.ts');

    tasks.requestChanges(taskId, 'Use 3', ALICE);
    await tasks.idle();
    await tasks.approve(taskId, ALICE);

    expect(all('ChangeApproved')[0]!.depth.files).toEqual([
      { path: 'src/auth/login.ts', state: 'not_viewed' }, // touched by the second run
      { path: 'src/cart.ts', state: 'viewed' }, // untouched since it was opened
    ]);
  });
});

describe('lines merged that no human viewed', () => {
  it('can be derived per area from the log of a real run', async () => {
    script = edits;
    const taskId = await create();
    await tasks.idle();
    view(taskId, 'src/auth/login.ts', BOB);
    await tasks.approve(taskId, ALICE);

    expect(changeDebtByArea(changeOf(taskId))).toEqual({
      unmapped: { mergedLines: 2, unviewedLines: 2, viewedElsewhereOrNotAtAllLines: 0 },
      auth: { mergedLines: 3, unviewedLines: 0, viewedElsewhereOrNotAtAllLines: 0 },
      billing: { mergedLines: 1, unviewedLines: 1, viewedElsewhereOrNotAtAllLines: 0 },
      web: { mergedLines: 2, unviewedLines: 2, viewedElsewhereOrNotAtAllLines: 0 },
    });
    expect(debtByArea(tasks.state)).toEqual(changeDebtByArea(changeOf(taskId)));
  });
});

describe('identity', () => {
  it('keeps a stable id across restarts and renames', () => {
    const dir = mkdtempSync(join(tmpdir(), 'proofdeck-id-'));
    const path = join(dir, 'nested', 'identity.json');

    const first = new Identity(path);
    expect(first.current.id).toMatch(/^user:[0-9a-f-]{36}$/);
    expect(first.current.displayName).not.toBe('');

    expect(first.rename('Matt W').id).toBe(first.current.id);
    const second = new Identity(path);
    expect(second.current).toEqual({ id: first.current.id, displayName: 'Matt W' });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(second.current);
    rmSync(dir, { recursive: true, force: true });
  });

  it('gives different installations different ids', () => {
    expect(new Identity(null).current.id).not.toBe(new Identity(null).current.id);
  });
});
