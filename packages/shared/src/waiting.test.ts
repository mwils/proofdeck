import { describe, expect, it } from 'vitest';
import { EventSchema, fold, waitingOnMe, type ChangeFile, type ChangeOrigin, type Event, type Me } from './index';

const ts = '2026-12-01T10:00:00.000Z';
const alice = { id: 'user:a1', displayName: 'Alice' };
const bob = { id: 'user:b2', displayName: 'Bob' };
const me: Me = { actorId: alice.id, githubLogin: 'alice' };

let seq = 0;
const ev = (body: Record<string, unknown>): Event => EventSchema.parse({ ...body, seq: ++seq, ts });

const file = (path: string, area: string, lines: number, risk?: number, v = 'v1'): ChangeFile => ({
  path,
  area,
  status: 'modified',
  additions: lines,
  deletions: 0,
  blob: `${path}@${v}`,
  ...(risk === undefined ? {} : { risk }),
});

const task = (id: string, title = `Task ${id}`) => ev({ type: 'TaskCreated', taskId: id, title, prompt: title, repoPath: '/repo' });
const opened = (changeId: string, files: ChangeFile[], origin: ChangeOrigin) =>
  ev({ type: 'ChangeOpened', changeId, repo: '/repo', baseSha: 'base', headSha: 'h1', origin, files });
const taskChange = (changeId: string, taskId: string, files: ChangeFile[]) => [
  task(taskId),
  opened(changeId, files, { kind: 'task', ref: taskId }),
];
const pr = (changeId: string, files: ChangeFile[], author = 'carol', title = `PR ${changeId}`) => [
  opened(changeId, files, { kind: 'pull_request', ref: changeId }),
  ev({ type: 'PullRequestObserved', changeId, repo: 'o/r', number: 7, title, url: 'u', author, baseRef: 'main', baseSha: 'base', headSha: 'h1' }),
];
const request = (changeId: string, reviewer: string) => ev({ type: 'ReviewRequested', changeId, reviewer });
const view = (changeId: string, target: string, headSha = 'h1', actor = alice) =>
  ev({ type: 'ReviewExposure', changeId, kind: 'file_diff', target, headSha, durationMs: 5000, actor });

const areas = (events: Event[], who: Me = me) => waitingOnMe(fold(events), who);

describe('waitingOnMe: what is included', () => {
  it('lists a review request, my pull request and my task', () => {
    const result = areas([
      ...pr('c1', [file('a.ts', 'web', 10)], 'carol', 'Review me'),
      request('c1', 'alice'),
      ...pr('c2', [file('b.ts', 'web', 5)], 'alice', 'Mine'),
      ...taskChange('c3', 't3', [file('c.ts', 'web', 2)]),
    ]);
    expect(result).toHaveLength(1);
    expect(result[0]!.items.map((i) => [i.kind, i.title]).sort()).toEqual([
      ['my_pull_request', 'Mine'],
      ['my_task', 'Task t3'],
      ['review_requested', 'Review me'],
    ]);
  });

  it('prefers review_requested when I am both author and requested', () => {
    const result = areas([...pr('c1', [file('a.ts', 'web', 1)], 'alice'), request('c1', 'alice')]);
    expect(result[0]!.items[0]!.kind).toBe('review_requested');
  });

  it('excludes merged and closed changes', () => {
    const result = areas([
      ...taskChange('c1', 't1', [file('a.ts', 'web', 1)]),
      ev({ type: 'ChangeMerged', changeId: 'c1', mergeSha: 'm', into: 'main' }),
      ...pr('c2', [file('b.ts', 'web', 1)], 'alice'),
      ev({ type: 'PullRequestClosed', changeId: 'c2' }),
    ]);
    expect(result).toEqual([]);
  });

  it('excludes done and discarded tasks', () => {
    const result = areas([
      ...taskChange('c1', 't1', [file('a.ts', 'web', 1)]),
      ev({ type: 'TaskStatusChanged', taskId: 't1', status: 'done' }),
      ...taskChange('c2', 't2', [file('b.ts', 'web', 1)]),
      ev({ type: 'TaskStatusChanged', taskId: 't2', status: 'discarded' }),
    ]);
    expect(result).toEqual([]);
  });

  it('excludes a task change whose task is missing', () => {
    expect(areas([opened('c1', [file('a.ts', 'web', 1)], { kind: 'task', ref: 'ghost' })])).toEqual([]);
  });

  it('excludes pull requests that are not mine, with no login, or with no record', () => {
    const events = [
      ...pr('c1', [file('a.ts', 'web', 1)], 'carol'),
      request('c1', 'dave'),
      ...pr('c2', [file('b.ts', 'web', 1)], 'alice'),
      request('c2', 'alice'),
      opened('c3', [file('c.ts', 'web', 1)], { kind: 'pull_request', ref: 'c3' }),
    ];
    expect(areas(events, { ...me, githubLogin: 'erin' })).toEqual([]);
    expect(areas(events, { ...me, githubLogin: null })).toEqual([]);
    expect(areas(events).flatMap((a) => a.items.map((i) => i.changeId))).toEqual(['c2']);
  });

  it('omits a change with no files', () => {
    expect(areas(taskChange('c1', 't1', []))).toEqual([]);
  });
});

describe('waitingOnMe: per-area numbers', () => {
  it('splits a change across the areas its files touch', () => {
    const result = areas(taskChange('c1', 't1', [file('a.ts', 'auth', 10, 50), file('b.ts', 'auth', 5, 20), file('c.ts', 'billing', 7, 10)]));
    const byArea = Object.fromEntries(result.map((a) => [a.area, a]));
    expect(byArea.auth!.items).toHaveLength(1);
    expect(byArea.auth!.unviewedLines).toBe(15);
    expect(byArea.auth!.score).toBe(10 * 50 + 5 * 20);
    expect(byArea.auth!.risk).toBe(Math.round(600 / 15));
    expect(byArea.billing!.unviewedLines).toBe(7);
    expect(byArea.billing!.score).toBe(70);
    expect(byArea.billing!.risk).toBe(10);
  });

  it('counts additions plus deletions', () => {
    const f: ChangeFile = { ...file('a.ts', 'web', 0, 10), additions: 3, deletions: 4 };
    expect(areas(taskChange('c1', 't1', [f]))[0]!.unviewedLines).toBe(7);
  });

  it('counts only files I have not viewed; views by others do not count', () => {
    const result = areas([
      ...taskChange('c1', 't1', [file('a.ts', 'web', 10, 10), file('b.ts', 'web', 20, 10), file('c.ts', 'web', 40, 10)]),
      view('c1', 'a.ts', 'h1', alice),
      view('c1', 'b.ts', 'h1', bob),
    ]);
    expect(result[0]!.unviewedLines).toBe(60);
    expect(result[0]!.changedSinceViewed).toBe(0);
  });

  it('counts a file I viewed and that then changed as unviewed and changed-since-viewed', () => {
    const result = areas([
      ...taskChange('c1', 't1', [file('a.ts', 'web', 10, 10), file('b.ts', 'web', 20, 10)]),
      view('c1', 'a.ts'),
      view('c1', 'b.ts'),
      ev({ type: 'ChangeHeadMoved', changeId: 'c1', baseSha: 'base', headSha: 'h2', files: [file('a.ts', 'web', 12, 10, 'v2'), file('b.ts', 'web', 20, 10)] }),
    ]);
    const area = result[0]!;
    expect(area.unviewedLines).toBe(12);
    expect(area.changedSinceViewed).toBe(1);
    expect(area.items[0]!.changedSinceViewed).toEqual(['a.ts']);
    expect(area.items[0]!.unviewedLines).toBe(12);
  });

  it('treats missing risk as 0', () => {
    const area = areas(taskChange('c1', 't1', [file('a.ts', 'web', 10), file('b.ts', 'web', 10, 80)]))[0]!;
    expect(area.score).toBe(800);
    expect(area.risk).toBe(40);
  });

  it('still lists an all-viewed area, with zeros', () => {
    const area = areas([...taskChange('c1', 't1', [file('a.ts', 'web', 10, 90)]), view('c1', 'a.ts')])[0]!;
    expect(area).toMatchObject({ area: 'web', unviewedLines: 0, changedSinceViewed: 0, risk: 0, score: 0 });
    expect(area.items).toHaveLength(1);
  });

  it('treats unmapped as an area like any other', () => {
    expect(areas(taskChange('c1', 't1', [file('a.ts', 'unmapped', 3)]))[0]!.area).toBe('unmapped');
  });
});

describe('waitingOnMe: order', () => {
  it('sorts areas by score, then unviewed lines, then name', () => {
    const result = areas(
      taskChange('c1', 't1', [
        file('a', 'low', 100, 1), // 100
        file('b', 'high', 10, 50), // 500
        file('c', 'zeta', 20, 10), // 200, 20 lines
        file('d', 'alpha', 10, 20), // 200, 10 lines
        file('e', 'beta', 10, 20), // 200, 10 lines
      ]),
    );
    expect(result.map((a) => a.area)).toEqual(['high', 'zeta', 'alpha', 'beta', 'low']);
  });

  it('puts all-zero areas last, by name', () => {
    const result = areas([...taskChange('c1', 't1', [file('a', 'b', 5, 5), file('b', 'a', 5, 5), file('c', 'c', 1, 1)]), view('c1', 'a'), view('c1', 'b')]);
    expect(result.map((a) => a.area)).toEqual(['c', 'a', 'b']);
  });

  it('sorts items in an area by their own contribution, then title', () => {
    const result = areas([
      ...taskChange('c1', 't1', [file('a', 'web', 10, 10)]), // 100
      ...taskChange('c2', 't2', [file('b', 'web', 10, 30)]), // 300
      ...taskChange('c3', 't3', [file('c', 'web', 10, 10)]), // 100
    ]);
    expect(result[0]!.items.map((i) => i.title)).toEqual(['Task t2', 'Task t1', 'Task t3']);
  });
});
