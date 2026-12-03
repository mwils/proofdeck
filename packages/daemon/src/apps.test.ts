import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  APPS_PATH,
  APP_SDK_PATH,
  CreateAppResultSchema,
  REPO_FILE_PATH,
  RepoFileSchema,
  TASKS_PATH,
  appFileUrl,
  appPath,
} from '@proofdeck/shared';
import { AppManager } from './appManager';
import { BundleStore, bundleHash } from './bundleStore';
import { EventStore } from './eventStore';
import { FakeRunner } from './fakeRunner';
import { Identity } from './identity';
import { startServer, type DaemonServer } from './server';
import { TaskManager } from './taskManager';
import { makeRepo, type TempRepo } from './testing';

describe('BundleStore', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'proofdeck-bundles-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('gives the same files the same hash, whatever their order', () => {
    expect(bundleHash({ 'a.js': '1', 'b.js': '2' })).toBe(bundleHash({ 'b.js': '2', 'a.js': '1' }));
    expect(bundleHash({ 'a.js': '1' })).not.toBe(bundleHash({ 'a.js': '2' }));
    // A path and content cannot be shuffled into a collision.
    expect(bundleHash({ ab: 'c' })).not.toBe(bundleHash({ a: 'bc' }));
  });

  it('stores bundles durably, once, and refuses to change them', () => {
    const path = join(dir, 'events.db');
    const store = new BundleStore(path);
    const hash = store.put({ 'index.html': '<p>hi</p>', 'js/app.js': 'x' });
    expect(store.put({ 'js/app.js': 'x', 'index.html': '<p>hi</p>' })).toBe(hash);
    store.close();

    const reopened = new BundleStore(path);
    expect(reopened.file(hash, 'js/app.js')?.toString()).toBe('x');
    expect(reopened.file(hash, 'missing')).toBeNull();
    expect(reopened.files(hash)).toEqual({ 'index.html': '<p>hi</p>', 'js/app.js': 'x' });
    reopened.close();

    const raw = new Database(path);
    expect(() => raw.prepare("UPDATE app_bundle_files SET content = 'y'").run()).toThrow(/immutable/);
    expect(() => raw.prepare('DELETE FROM app_bundle_files').run()).toThrow(/immutable/);
    raw.close();
  });
});

describe('apps over HTTP', () => {
  let repo: TempRepo;
  let store: EventStore;
  let bundles: BundleStore;
  let tasks: TaskManager;
  let server: DaemonServer;
  let identity: Identity;

  beforeEach(async () => {
    repo = makeRepo({ 'src/cart.ts': 'export const total = 1;\n', 'logo.bin': 'a\u0000b' });
    store = new EventStore(':memory:');
    bundles = new BundleStore(':memory:');
    tasks = new TaskManager({ store, worktreeRoot: repo.worktreeRoot, createRunner: () => new FakeRunner([]) });
    const apps = new AppManager({ store, bundles, state: () => tasks.state });
    identity = new Identity(null);
    server = await startServer({ store, tasks, apps, identity });
  });

  afterEach(async () => {
    await server.close();
    await tasks.shutdown();
    bundles.close();
    store.close();
    repo.cleanup();
  });

  const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
  const get = (path: string, headers: Record<string, string> = {}) => fetch(url(path), { headers });
  const post = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
    fetch(url(path), { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

  const files = { 'index.html': '<script type="module" src="app.js"></script>', 'app.js': 'console.log(1)', 'docs/index.html': 'docs' };

  async function createApp() {
    const response = await post(APPS_PATH, { name: 'Triage board', prompt: 'A board of my PRs', files });
    expect(response.status).toBe(201);
    return CreateAppResultSchema.parse(await response.json());
  }

  it('creates an app with its first version, attributed to the local person', async () => {
    const { appId, version } = await createApp();
    expect(version).toBe(1);
    expect(store.read(appId).map((event) => event.type)).toEqual(['AppCreated', 'AppVersionPublished']);
    expect(store.read(appId)[1]).toMatchObject({
      bundleHash: bundleHash(files),
      entry: 'index.html',
      files: ['app.js', 'docs/index.html', 'index.html'],
      actor: identity.current,
    });
    expect(tasks.state.apps[appId]).toMatchObject({ name: 'Triage board', prompt: 'A board of my PRs', activeVersion: 1 });
  });

  it('serves a version: entry at the root, index.html for a directory, sandboxed and immutable', async () => {
    const { appId } = await createApp();
    const root = await get(appFileUrl(appId, 1));
    expect(root.status).toBe(200);
    expect(await root.text()).toBe(files['index.html']);
    expect(root.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(root.headers.get('content-security-policy')).toBe('sandbox allow-scripts allow-forms');
    expect(root.headers.get('cache-control')).toContain('immutable');
    expect(root.headers.get('x-content-type-options')).toBe('nosniff');

    const script = await get(appFileUrl(appId, 1, 'app.js'));
    expect(script.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
    expect(await script.text()).toBe('console.log(1)');
    expect(await (await get(appFileUrl(appId, 1, 'docs/'))).text()).toBe('docs');
  });

  it('answers 404 for unknown apps, versions, files and paths outside the bundle', async () => {
    const { appId } = await createApp();
    expect((await get(appFileUrl(appId, 1, 'nope.js'))).status).toBe(404);
    expect((await get(appFileUrl(appId, 2))).status).toBe(404);
    expect((await get(appFileUrl('nope', 1))).status).toBe(404);
    for (const path of ['..%2F..%2Fetc%2Fpasswd', '%2e%2e/app.js', 'docs//index.html', '%E0%A4%A']) {
      expect((await get(`/apps/${appId}/v/1/${path}`)).status).toBe(404);
    }
  });

  it('lets a sandboxed app frame load its files and the SDK, and nothing else', async () => {
    const { appId } = await createApp();
    const opaque = { origin: 'null' };
    const file = await get(appFileUrl(appId, 1, 'app.js'), opaque);
    expect(file.status).toBe(200);
    expect(file.headers.get('access-control-allow-origin')).toBe('*');
    const sdk = await get(APP_SDK_PATH, opaque);
    expect(sdk.status).toBe(200);
    expect(await sdk.text()).toContain("window.parent.postMessage({ type: HELLO }, '*')");

    // The app frame cannot reach state, commands or repository files directly: only through the bridge.
    expect((await get(TASKS_PATH, opaque)).status).toBe(403);
    expect((await post(APPS_PATH, { name: 'x', files }, opaque)).status).toBe(403);
    expect((await get(`${REPO_FILE_PATH}?repo=${encodeURIComponent(repo.path)}&path=src/cart.ts`, opaque)).status).toBe(403);
    // And a remote page cannot load app files at all.
    expect((await get(appFileUrl(appId, 1), { origin: 'https://evil.example' })).status).toBe(403);
  });

  it('publishes, rolls back, renames, archives and restores', async () => {
    const { appId } = await createApp();
    const v2 = await post(appPath(appId, 'versions'), { files: { 'main.html': 'v2' }, entry: 'main.html' });
    expect(await v2.json()).toEqual({ version: 2 });
    expect(await (await get(appFileUrl(appId, 2))).text()).toBe('v2');
    // Older versions stay servable.
    expect(await (await get(appFileUrl(appId, 1, 'app.js'))).text()).toBe('console.log(1)');

    expect((await post(appPath(appId, 'activate'), { version: 1 })).status).toBe(200);
    expect((await post(appPath(appId, 'activate'), { version: 7 })).status).toBe(404);
    expect((await post(appPath(appId, 'rename'), { name: 'Board' })).status).toBe(200);
    expect((await post(appPath(appId, 'archive'))).status).toBe(200);
    expect(tasks.state.apps[appId]).toMatchObject({ activeVersion: 1, name: 'Board', archived: true });
    expect((await post(appPath(appId, 'restore'))).status).toBe(200);
    expect(tasks.state.apps[appId]!.archived).toBe(false);

    // Commands that change nothing append nothing.
    const before = store.read(appId).length;
    await post(appPath(appId, 'activate'), { version: 1 });
    await post(appPath(appId, 'rename'), { name: 'Board' });
    await post(appPath(appId, 'restore'));
    expect(store.read(appId)).toHaveLength(before);
  });

  it('rejects bad bundles without appending', async () => {
    expect((await post(APPS_PATH, { name: 'x', files: { '../evil': 'x', 'index.html': '' } })).status).toBe(400);
    expect((await post(APPS_PATH, { name: 'x', files: { 'main.html': '' } })).status).toBe(400);
    expect((await post(appPath('nope', 'versions'), { files })).status).toBe(404);
    expect(store.read()).toEqual([]);
  });

  describe('repository files', () => {
    const fileUrl = (query: Record<string, string>) => `${REPO_FILE_PATH}?${new URLSearchParams(query).toString()}`;

    it('reads a file from git in a repository proofdeck has run a task in', async () => {
      store.append({ type: 'TaskCreated', taskId: 't1', title: 't', repoPath: repo.path });
      const response = await get(fileUrl({ repo: repo.path, path: 'src/cart.ts' }));
      expect(RepoFileSchema.parse(await response.json())).toEqual({
        repo: repo.path,
        path: 'src/cart.ts',
        ref: 'HEAD',
        size: 24,
        content: 'export const total = 1;\n',
      });
      // From git, not the working copy.
      repo.write('src/cart.ts', 'uncommitted');
      expect(RepoFileSchema.parse(await (await get(fileUrl({ repo: repo.path, path: 'src/cart.ts' }))).json()).content).toBe('export const total = 1;\n');
    });

    it('returns no content for a binary file', async () => {
      store.append({ type: 'TaskCreated', taskId: 't1', title: 't', repoPath: repo.path });
      expect(await (await get(fileUrl({ repo: repo.path, path: 'logo.bin' }))).json()).toMatchObject({ size: 3, content: null });
    });

    it('refuses unknown repositories, missing files and refs git would read as options', async () => {
      expect((await get(fileUrl({ repo: repo.path, path: 'src/cart.ts' }))).status).toBe(404);
      store.append({ type: 'TaskCreated', taskId: 't1', title: 't', repoPath: repo.path });
      expect((await get(fileUrl({ repo: repo.path, path: 'nope.ts' }))).status).toBe(404);
      expect((await get(fileUrl({ repo: repo.path, path: 'src/cart.ts', ref: '--output=/tmp/x' }))).status).toBe(400);
      expect((await get(fileUrl({ repo: '/etc', path: 'passwd' }))).status).toBe(404);
    });
  });
});
