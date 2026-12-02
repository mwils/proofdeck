import { describe, expect, it } from 'vitest';
import { EventInputSchema, fold, subjectOf, type Event } from './index';

const ts = '2026-12-01T10:00:00.000Z';
const later = '2026-12-01T11:00:00.000Z';
const hash = (c: string) => c.repeat(64);
const me = { id: 'user:1', displayName: 'Me' };

const created: Event = { seq: 1, ts, type: 'AppCreated', appId: 'app1', name: 'Triage board', prompt: 'A kanban of my PRs', actor: me };
const v1: Event = {
  seq: 2,
  ts,
  type: 'AppVersionPublished',
  appId: 'app1',
  version: 1,
  bundleHash: hash('a'),
  entry: 'index.html',
  files: ['index.html'],
  actor: me,
};
const v2: Event = {
  seq: 3,
  ts: later,
  type: 'AppVersionPublished',
  appId: 'app1',
  version: 2,
  bundleHash: hash('b'),
  entry: 'index.html',
  files: ['index.html', 'app.js'],
  builtBy: { taskId: 't1', changeId: 'c1' },
};

describe('app fold', () => {
  it('creates an app with no version until one is published', () => {
    expect(fold([created]).apps.app1).toEqual({
      id: 'app1',
      name: 'Triage board',
      prompt: 'A kanban of my PRs',
      createdAt: ts,
      updatedAt: ts,
      lastSeq: 1,
      versions: [],
      activeVersion: null,
      publishFailure: null,
      archived: false,
    });
  });

  it('activates each version as it is published, keeping every one', () => {
    const app = fold([created, v1, v2]).apps.app1!;
    expect(app.activeVersion).toBe(2);
    expect(app.updatedAt).toBe(later);
    expect(app.versions).toEqual([
      { version: 1, bundleHash: hash('a'), entry: 'index.html', files: ['index.html'], publishedAt: ts, actor: me, builtBy: null },
      {
        version: 2,
        bundleHash: hash('b'),
        entry: 'index.html',
        files: ['index.html', 'app.js'],
        publishedAt: later,
        actor: null,
        builtBy: { taskId: 't1', changeId: 'c1' },
      },
    ]);
  });

  it('ignores a version that does not follow the last one', () => {
    const app = fold([created, v1, { ...v2, version: 5 }]).apps.app1!;
    expect(app.versions.map((v) => v.version)).toEqual([1]);
    expect(app.activeVersion).toBe(1);
  });

  it('rolls back to an earlier version, and ignores one that does not exist', () => {
    const state = fold([
      created,
      v1,
      v2,
      { seq: 4, ts, type: 'AppVersionActivated', appId: 'app1', version: 1 },
      { seq: 5, ts, type: 'AppVersionActivated', appId: 'app1', version: 9 },
    ]);
    expect(state.apps.app1!.activeVersion).toBe(1);
  });

  it('renames, archives and restores', () => {
    const base = [created, { seq: 2, ts, type: 'AppRenamed', appId: 'app1', name: 'Board' } as Event];
    expect(fold(base).apps.app1!.name).toBe('Board');
    const archived = fold([...base, { seq: 3, ts, type: 'AppArchived', appId: 'app1' }]);
    expect(archived.apps.app1!.archived).toBe(true);
    expect(fold([{ seq: 4, ts, type: 'AppRestored', appId: 'app1' }], archived).apps.app1!.archived).toBe(false);
  });

  it('ignores events for an app that was never created, and a second AppCreated', () => {
    const state = fold([{ ...v1, seq: 1 }, { ...created, seq: 2 }, { ...created, seq: 3, name: 'Impostor' }]);
    expect(state.apps.app1!.name).toBe('Triage board');
    expect(state.apps.app1!.versions).toEqual([]);
  });

  it('keeps app events out of tasks and changes, and indexes them by app id', () => {
    const state = fold([created, v1]);
    expect(state.tasks).toEqual({});
    expect(state.changes).toEqual({});
    expect(subjectOf(created)).toBe('app1');
  });

  it('records a build that could not be published, until a version is published after it', () => {
    const failed = fold([created, v1, { seq: 3, ts, type: 'AppPublishFailed', appId: 'app1', buildTaskId: 't1', reason: 'No index.html' }]);
    expect(failed.apps.app1!.publishFailure).toEqual({ taskId: 't1', reason: 'No index.html' });
    expect(fold([{ ...v2, seq: 4 }], failed).apps.app1!.publishFailure).toBeNull();
  });

  it('links a build task to its app without making it an app event', () => {
    const state = fold([created, { seq: 2, ts, type: 'TaskCreated', taskId: 't1', title: 'Build', repoPath: '/ws', forApp: 'app1' }]);
    expect(state.tasks.t1!.forApp).toBe('app1');
    expect(state.apps.app1!.lastSeq).toBe(1);
  });

  it('rejects a bundle hash that is not a sha256', () => {
    const input: Record<string, unknown> = { ...v1 };
    delete input.seq;
    delete input.ts;
    expect(EventInputSchema.safeParse({ ...input, bundleHash: 'abc' }).success).toBe(false);
    expect(EventInputSchema.safeParse(input).success).toBe(true);
  });
});
