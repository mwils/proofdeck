import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { APP_STARTERS_PATH, AppFilesSchema, AppStarterSchema, CreateAppResultSchema } from '@proofdeck/shared';
import { AppManager } from './appManager';
import { AppStarters, STARTER_MANIFEST } from './appStarters';
import { BundleStore } from './bundleStore';
import { EventStore } from './eventStore';
import { FakeRunner } from './fakeRunner';
import { Identity } from './identity';
import { startServer, type DaemonServer } from './server';
import { TaskManager } from './taskManager';
import { makeRepo, type TempRepo } from './testing';

function write(root: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

describe('starter apps on disk', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'proofdeck-starters-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('lists folders with a manifest and an index.html, and leaves the manifest out of the bundle', () => {
    write(dir, {
      [`board/${STARTER_MANIFEST}`]: JSON.stringify({ name: 'Board', description: 'A board' }),
      'board/index.html': '<p>board</p>',
      'board/js/app.js': 'x',
      [`alpha/${STARTER_MANIFEST}`]: JSON.stringify({ name: 'Alpha', description: '' }),
      'alpha/index.html': 'a',
      'no-manifest/index.html': 'x',
      [`no-index/${STARTER_MANIFEST}`]: JSON.stringify({ name: 'No index', description: '' }),
      [`broken/${STARTER_MANIFEST}`]: '{ not json',
      'broken/index.html': 'x',
      [`Bad_Id/${STARTER_MANIFEST}`]: JSON.stringify({ name: 'Bad id', description: '' }),
      'Bad_Id/index.html': 'x',
      'loose.txt': 'not a folder',
    });
    const starters = new AppStarters(dir);
    expect(starters.list()).toEqual([
      { id: 'alpha', name: 'Alpha', description: '' },
      { id: 'board', name: 'Board', description: 'A board' },
    ]);
    expect(starters.get('board')?.files).toEqual({ 'index.html': '<p>board</p>', 'js/app.js': 'x' });
    expect(starters.get('no-index')).toBeNull();
    expect(starters.get('../board')).toBeNull();
  });

  it('lists nothing when the folder does not exist', () => {
    expect(new AppStarters(join(dir, 'missing')).list()).toEqual([]);
  });

  it('ships three starters, each a bundle that can be published', () => {
    const starters = new AppStarters();
    expect(starters.list().map((starter) => starter.id)).toEqual(['dependency-check', 'repo-dashboard', 'triage-board']);
    for (const starter of starters.list()) {
      expect(AppStarterSchema.parse(starter).description.length).toBeGreaterThan(0);
      const files = AppFilesSchema.parse(starters.get(starter.id)?.files);
      expect(Object.keys(files)).toContain('index.html');
      expect(Object.keys(files)).not.toContain(STARTER_MANIFEST);
      expect(Object.values(files).some((content) => content.includes("from '/apps/sdk.js'"))).toBe(true);
    }
  });
});

describe('installing starters over HTTP', () => {
  let repo: TempRepo;
  let dir: string;
  let store: EventStore;
  let bundles: BundleStore;
  let tasks: TaskManager;
  let server: DaemonServer;
  let identity: Identity;

  beforeEach(async () => {
    repo = makeRepo({ 'README.md': 'x\n' });
    dir = mkdtempSync(join(tmpdir(), 'proofdeck-starters-'));
    write(dir, {
      [`board/${STARTER_MANIFEST}`]: JSON.stringify({ name: 'Board', description: 'Everything that needs you' }),
      'board/index.html': '<p>board</p>',
    });
    store = new EventStore(':memory:');
    bundles = new BundleStore(':memory:');
    tasks = new TaskManager({ store, worktreeRoot: repo.worktreeRoot, createRunner: () => new FakeRunner([]) });
    const apps = new AppManager({ store, bundles, state: () => tasks.state });
    identity = new Identity(null);
    server = await startServer({ store, tasks, apps, starters: new AppStarters(dir), identity });
  });

  afterEach(async () => {
    await server.close();
    await tasks.shutdown();
    bundles.close();
    store.close();
    repo.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
  const install = (body: unknown) =>
    fetch(url(APP_STARTERS_PATH), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  it('lists the starters', async () => {
    const response = await fetch(url(APP_STARTERS_PATH));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ id: 'board', name: 'Board', description: 'Everything that needs you' }]);
  });

  it('installs a starter as a new app, by the local person, with its description as the prompt', async () => {
    const response = await install({ starter: 'board' });
    expect(response.status).toBe(201);
    const { appId, version } = CreateAppResultSchema.parse(await response.json());
    expect(version).toBe(1);
    expect(tasks.state.apps[appId]).toMatchObject({ name: 'Board', prompt: 'Everything that needs you', activeVersion: 1 });
    expect(store.read(appId)[0]).toMatchObject({ type: 'AppCreated', actor: identity.current });
    const file = await fetch(url(`/apps/${appId}/v/1/`));
    expect(await file.text()).toBe('<p>board</p>');

    // Installing again makes a second, separate app.
    const again = CreateAppResultSchema.parse(await (await install({ starter: 'board' })).json());
    expect(again.appId).not.toBe(appId);
  });

  it('refuses an unknown or malformed starter', async () => {
    expect((await install({ starter: 'nope' })).status).toBe(404);
    expect((await install({ starter: '../board' })).status).toBe(400);
    expect((await install({})).status).toBe(400);
  });

  it('refuses an opaque origin', async () => {
    expect((await fetch(url(APP_STARTERS_PATH), { headers: { origin: 'null' } })).status).toBe(403);
  });
});
