import { describe, expect, it } from 'vitest';
import {
  AppFilePathSchema,
  BridgeRequestSchema,
  CreateAppCommandSchema,
  PublishAppVersionCommandSchema,
  RepoFileQuerySchema,
  appFileUrl,
  fold,
  knownRepos,
} from './index';

describe('app file paths', () => {
  it.each(['index.html', 'js/app.js', 'assets/my icon.svg', 'a/b/c-d_e.txt'])('accepts %s', (path) => {
    expect(AppFilePathSchema.safeParse(path).success).toBe(true);
  });

  it.each(['', '/etc/passwd', '../x', 'a/../b', 'a//b', './a', 'a/', 'a\\b', 'C:x', '%2e%2e/x'])('rejects %j', (path) => {
    expect(AppFilePathSchema.safeParse(path).success).toBe(false);
  });
});

describe('app commands', () => {
  it('defaults the entry to index.html and requires it to be one of the files', () => {
    expect(CreateAppCommandSchema.parse({ name: 'Board', files: { 'index.html': '<p>hi' } }).entry).toBe('index.html');
    expect(CreateAppCommandSchema.safeParse({ name: 'Board', files: { 'main.html': '<p>hi' } }).success).toBe(false);
    expect(PublishAppVersionCommandSchema.safeParse({ files: { 'main.html': '' }, entry: 'main.html' }).success).toBe(true);
  });

  it('rejects an empty bundle', () => {
    expect(PublishAppVersionCommandSchema.safeParse({ files: {} }).success).toBe(false);
  });
});

describe('repo file queries', () => {
  it('defaults the ref to HEAD and refuses a ref git could read as an option', () => {
    expect(RepoFileQuerySchema.parse({ repo: '/r', path: 'a.ts' }).ref).toBe('HEAD');
    expect(RepoFileQuerySchema.safeParse({ repo: '/r', path: 'a.ts', ref: '--output=/tmp/x' }).success).toBe(false);
    expect(RepoFileQuerySchema.safeParse({ repo: '/r', path: 'a.ts', ref: 'origin/main~2' }).success).toBe(true);
  });
});

describe('bridge requests', () => {
  it('parses known methods and rejects unknown ones', () => {
    expect(BridgeRequestSchema.safeParse({ id: 1, method: 'getState' }).success).toBe(true);
    expect(BridgeRequestSchema.safeParse({ id: 2, method: 'open', params: { changeId: 'c1' } }).success).toBe(true);
    expect(BridgeRequestSchema.safeParse({ id: 3, method: 'createTask', params: {} }).success).toBe(false);
    expect(BridgeRequestSchema.safeParse({ id: 4, method: 'readFile', params: { path: 'a.ts' } }).success).toBe(true);
  });
});

describe('appFileUrl', () => {
  it('encodes each segment but keeps the slashes', () => {
    expect(appFileUrl('a b', 3, 'js/my app.js')).toBe('/apps/a%20b/v/3/js/my%20app.js');
    expect(appFileUrl('x', 1)).toBe('/apps/x/v/1/');
  });
});

describe('knownRepos', () => {
  it('lists each task repository once, most recently used first', () => {
    const ts = (h: number) => `2026-12-01T${String(h).padStart(2, '0')}:00:00.000Z`;
    const state = fold([
      { seq: 1, ts: ts(1), type: 'TaskCreated', taskId: 'a', title: 'A', repoPath: '/old' },
      { seq: 2, ts: ts(2), type: 'TaskCreated', taskId: 'b', title: 'B', repoPath: '/new' },
      { seq: 3, ts: ts(3), type: 'TaskCreated', taskId: 'c', title: 'C' },
      { seq: 4, ts: ts(4), type: 'TaskCreated', taskId: 'd', title: 'D', repoPath: '/old' },
    ]);
    expect(knownRepos(state)).toEqual(['/old', '/new']);
  });
});
