import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { APPS_BUILD_PATH, BuildAppResultSchema, appFileUrl, appPath, taskPath, type Actor } from '@proofdeck/shared';
import { APP_GUIDE_PATH, APP_TYPES_PATH } from './appGuide';
import { AppManager } from './appManager';
import { AppWorkspaces, SCAFFOLD, isPublished } from './appWorkspace';
import { BundleStore } from './bundleStore';
import { EventStore } from './eventStore';
import { FakeRunner, type FakeStep } from './fakeRunner';
import { git } from './git';
import { Identity } from './identity';
import { startServer, type DaemonServer } from './server';
import { TaskError, TaskManager } from './taskManager';
import { report } from './testing';

const me: Actor = { id: 'user:me', displayName: 'Me' };

describe('app workspaces', () => {
  it('publish the app, never proofdeck’s scaffold, dotfiles or node_modules', () => {
    expect(isPublished('index.html')).toBe(true);
    expect(isPublished('js/app.js')).toBe(true);
    expect(isPublished(APP_GUIDE_PATH)).toBe(false);
    expect(isPublished(APP_TYPES_PATH)).toBe(false);
    expect(isPublished('.gitignore')).toBe(false);
    expect(isPublished('.proofdeck/policy.json')).toBe(false);
    expect(isPublished('node_modules/x/index.js')).toBe(false);
    // Only at the root is CLAUDE.md proofdeck's.
    expect(isPublished('docs/CLAUDE.md')).toBe(true);
  });

  it('give the agent the SDK declarations as a self-contained file', () => {
    const types = SCAFFOLD[APP_TYPES_PATH]!;
    expect(types).toContain('export interface ProofdeckSdk');
    expect(types).not.toMatch(/^\s*import\s/m);
    expect(SCAFFOLD[APP_GUIDE_PATH]).toContain("import proofdeck from '/apps/sdk.js'");
  });
});

// Each build runs real git and a scripted agent; under a full parallel test run they need more than the 5s default.
describe('building apps with agent tasks', { timeout: 20_000 }, () => {
  let root: string;
  let store: EventStore;
  let bundles: BundleStore;
  let tasks: TaskManager;
  let workspaces: AppWorkspaces;
  let apps: AppManager;
  /** What the scripted agent does next, given the worktree it runs in. */
  let build: (worktreePath: string, turn: number) => FakeStep[];
  /** Files the agent found in its worktree when each turn started. */
  let seen: Record<string, string | null>[];

  const done = (summary = 'Built it.'): FakeStep => ({ type: 'result', text: report({ summary }) });
  const writes = (files: Record<string, string>): FakeStep[] => Object.entries(files).map(([path, content]) => ({ type: 'edit', path, content }));
  const peek = (worktreePath: string) =>
    Object.fromEntries(
      ['index.html', 'app.js', APP_GUIDE_PATH, APP_TYPES_PATH].map((path) => [
        path,
        existsSync(join(worktreePath, path)) ? readFileSync(join(worktreePath, path), 'utf8') : null,
      ]),
    );

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'proofdeck-appbuilds-')));
    store = new EventStore(':memory:');
    bundles = new BundleStore(':memory:');
    seen = [];
    build = () => [...writes({ 'index.html': '<h1>v1</h1>', 'app.js': 'one' }), done()];
    tasks = new TaskManager({
      store,
      worktreeRoot: join(root, 'worktrees'),
      createRunner: () =>
        new FakeRunner(({ worktreePath, turn }) => {
          seen.push(peek(worktreePath));
          return build(worktreePath, turn);
        }),
    });
    workspaces = new AppWorkspaces(join(root, 'apps'), bundles);
    apps = new AppManager({ store, bundles, state: () => tasks.state, builds: { tasks, workspaces } });
  });

  afterEach(async () => {
    await tasks.shutdown();
    await apps.shutdown();
    bundles.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const settle = async () => {
    await tasks.idle();
    await apps.idle();
  };
  async function approve(taskId: string) {
    await apps.checkApproval(taskId);
    await tasks.approve(taskId, me);
    await settle();
  }
  const versions = (appId: string) => tasks.state.apps[appId]!.versions;

  it('runs the build as a task in the app’s workspace, and publishes it as a version when approved', async () => {
    const { appId, taskId } = await apps.buildApp({ prompt: 'A board of my pull requests\nwith filters' }, me);
    await settle();

    const task = tasks.task(taskId);
    expect(tasks.state.apps[appId]).toMatchObject({ name: 'A board of my pull requests', prompt: 'A board of my pull requests\nwith filters', activeVersion: null });
    expect(task).toMatchObject({ forApp: appId, repoPath: workspaces.path(appId), status: 'needs_review', title: 'A board of my pull requests' });
    expect(task.prompt).toContain('Build this as the proofdeck app "A board of my pull requests"');
    // The agent starts from the scaffold.
    expect(seen[0]).toMatchObject({ 'index.html': null, [APP_GUIDE_PATH]: SCAFFOLD[APP_GUIDE_PATH], [APP_TYPES_PATH]: SCAFFOLD[APP_TYPES_PATH] });
    // Nothing is published before approval.
    expect(versions(appId)).toEqual([]);

    await approve(taskId);
    expect(tasks.task(taskId).status).toBe('done');
    expect(versions(appId)).toMatchObject([
      { version: 1, files: ['app.js', 'index.html'], builtBy: { taskId, changeId: tasks.task(taskId).changeIds.at(-1) } },
    ]);
    expect(tasks.state.apps[appId]!.activeVersion).toBe(1);
    expect(bundles.files(versions(appId)[0]!.bundleHash)).toEqual({ 'index.html': '<h1>v1</h1>', 'app.js': 'one' });
  });

  it('refines from the active version, one open build at a time', async () => {
    const { appId, taskId } = await apps.buildApp({ prompt: 'A board', name: 'Board' }, me);
    await settle();
    await expect(apps.refine(appId, { prompt: 'Add a filter' }, me)).rejects.toThrow('The build "A board" is still open');
    await approve(taskId);

    build = () => [...writes({ 'app.js': 'two' }), done('Added a filter.')];
    const refine = await apps.refine(appId, { prompt: 'Add a filter' }, me);
    await settle();
    expect(tasks.task(refine)).toMatchObject({ title: 'Add a filter', forApp: appId });
    expect(tasks.task(refine).prompt).toMatch(/^Add a filter\n\nThis is a change to the proofdeck app "Board"\. This repository holds version 1/);
    expect(seen.at(-1)).toMatchObject({ 'index.html': '<h1>v1</h1>', 'app.js': 'one' });

    await approve(refine);
    expect(versions(appId).map((v) => v.version)).toEqual([1, 2]);
    expect(bundles.files(versions(appId)[1]!.bundleHash)).toEqual({ 'index.html': '<h1>v1</h1>', 'app.js': 'two' });
  });

  it('starts a refinement from a version that was rolled back to', async () => {
    const { appId, taskId } = await apps.buildApp({ prompt: 'A board' }, me);
    await settle();
    await approve(taskId);
    build = () => [...writes({ 'index.html': '<h1>v2</h1>' }), done()];
    await approve(await apps.refine(appId, { prompt: 'v2' }, me).then(async (id) => (await settle(), id)));
    apps.activate(appId, 1, me);

    build = () => [...writes({ 'app.js': 'three' }), done()];
    const third = await apps.refine(appId, { prompt: 'From v1' }, me);
    await settle();
    expect(tasks.task(third).prompt).toContain('This repository holds version 1');
    expect(seen.at(-1)).toMatchObject({ 'index.html': '<h1>v1</h1>' });
    await approve(third);
    expect(bundles.files(versions(appId)[2]!.bundleHash)).toEqual({ 'index.html': '<h1>v1</h1>', 'app.js': 'three' });
  });

  it('refuses to approve a build that is not a publishable app, before merging anything', async () => {
    build = () => [...writes({ 'app.js': 'no entry' }), done()];
    const { appId, taskId } = await apps.buildApp({ prompt: 'A board' }, me);
    await settle();
    const refusal = apps.checkApproval(taskId);
    await expect(refusal).rejects.toBeInstanceOf(TaskError);
    await expect(refusal).rejects.toThrow('The app has no index.html at its root. Request changes');
    expect(tasks.task(taskId).status).toBe('needs_review');
    expect(versions(appId)).toEqual([]);
  });

  it('records a merged build it could not publish', async () => {
    build = () => [...writes({ 'logo.bin': 'a\u0000b', 'index.html': 'x' }), done()];
    const { appId, taskId } = await apps.buildApp({ prompt: 'A board' }, me);
    await settle();
    await tasks.approve(taskId, me); // bypassing checkApproval, as a stale client might
    await settle();
    expect(tasks.state.apps[appId]!.publishFailure).toEqual({
      taskId,
      reason: 'logo.bin is binary; apps can only hold text files for now.',
    });
    expect(versions(appId)).toEqual([]);
  });

  it('publishes on startup a build whose merge was recorded but whose version was not', async () => {
    const { appId, taskId } = await apps.buildApp({ prompt: 'A board' }, me);
    await settle();
    await apps.shutdown(); // the daemon stops listening before the merge lands
    await tasks.approve(taskId, me);
    await settle();
    expect(versions(appId)).toEqual([]);

    apps = new AppManager({ store, bundles, state: () => tasks.state, builds: { tasks, workspaces } });
    apps.recover();
    await apps.idle();
    expect(versions(appId)).toMatchObject([{ version: 1, builtBy: { taskId } }]);
    // And only once.
    apps.recover();
    await apps.idle();
    expect(versions(appId)).toHaveLength(1);
  });

  it('keeps the workspace on main with the published files after a merge', async () => {
    const { appId, taskId } = await apps.buildApp({ prompt: 'A board' }, me);
    await settle();
    await approve(taskId);
    const dir = workspaces.path(appId);
    expect(await git(dir, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    expect(readFileSync(join(dir, 'index.html'), 'utf8')).toBe('<h1>v1</h1>');
    expect(await git(dir, ['status', '--porcelain'])).toBe('');
  });

  describe('over HTTP', () => {
    let server: DaemonServer;
    beforeEach(async () => {
      server = await startServer({ store, tasks, apps, identity: new Identity(null) });
    });
    afterEach(() => server.close());
    const post = (path: string, body: unknown = {}) =>
      fetch(`http://127.0.0.1:${server.port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    it('builds, refuses an unpublishable approval with 409, then publishes and serves the build', async () => {
      build = (_path, turn) =>
        turn === 0 ? [...writes({ 'app.js': 'no entry yet' }), done()] : [...writes({ 'index.html': '<p>served</p>' }), done()];
      const response = await post(APPS_BUILD_PATH, { prompt: 'A board', autonomy: 'auto' });
      expect(response.status).toBe(201);
      const { appId, taskId } = BuildAppResultSchema.parse(await response.json());
      await settle();
      expect(tasks.task(taskId).autonomy).toBe('auto');

      const refused = await post(taskPath(taskId, 'approve'));
      expect(refused.status).toBe(409);
      expect(tasks.task(taskId).merging).toBe(false);

      expect((await post(taskPath(taskId, 'request-changes'), { message: 'Add index.html' })).status).toBe(200);
      await settle();
      expect((await post(taskPath(taskId, 'approve'))).status).toBe(200);
      await settle();
      const served = await fetch(`http://127.0.0.1:${server.port}${appFileUrl(appId, 1)}`);
      expect(await served.text()).toBe('<p>served</p>');

      expect((await post(appPath(appId, 'refine'), { prompt: '' })).status).toBe(400);
      expect((await post(appPath('nope', 'refine'), { prompt: 'x' })).status).toBe(404);
    });
  });
});
