import { randomUUID } from 'node:crypto';
import {
  BuildAppCommandSchema,
  CreateAppCommandSchema,
  DAEMON_ACTOR,
  RefineAppCommandSchema,
  openAppBuild,
  PublishAppVersionCommandSchema,
  RepoFileQuerySchema,
  knownRepos,
  type Actor,
  type AppState,
  type BuildAppCommand,
  type BuildAppResult,
  type CreateAppCommand,
  type CreateAppResult,
  type EventInput,
  type PublishAppVersionCommand,
  type RefineAppCommand,
  type RepoFile,
  type RepoFileQuery,
  type State,
} from '@proofdeck/shared';
import { UnpublishableError, type AppWorkspaces } from './appWorkspace';
import type { BundleStore } from './bundleStore';
import type { EventStore } from './eventStore';
import { gitTry } from './git';
import { TaskError, type TaskManager } from './taskManager';

export interface AppManagerOptions {
  store: EventStore;
  bundles: BundleStore;
  /** The folded state, kept current by whoever folds the log (the TaskManager). */
  state: () => State;
  /** Building apps with agent tasks. Without it, apps can only be installed from files. */
  builds?: { tasks: TaskManager; workspaces: AppWorkspaces };
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function nameFrom(prompt: string): string {
  const line = prompt.split('\n').find((candidate) => candidate.trim() !== '')?.trim() ?? prompt;
  return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}

const FOLLOW_GUIDE =
  'CLAUDE.md in this repository says how proofdeck apps are built and what they can use: follow it, and read proofdeck-app.d.ts before writing code.';

/** Largest file readFile returns the content of. */
export const MAX_REPO_FILE_BYTES = 1024 * 1024;

/**
 * Commands about apps, and the files they are served from. Like everything
 * else, every change is an event; the bundles themselves sit in the bundle
 * store under their hash.
 */
export class AppManager {
  /** Publishing in flight, so tests and shutdown can wait for it. */
  private readonly publishing = new Set<Promise<void>>();
  /** Serialises build commands per app, so two cannot both see no open build. */
  private readonly appLocks = new Map<string, Promise<unknown>>();
  private readonly unsubscribe: () => void;

  constructor(private readonly options: AppManagerOptions) {
    // An approved build is published once its merge is recorded, wherever the approval came from.
    this.unsubscribe = options.store.subscribe((event) => {
      if (event.type !== 'TaskMerged') return;
      const task = this.options.state().tasks[event.taskId];
      if (task?.forApp) this.track(this.publishBuild(task.forApp, task.id, event.commit));
    });
  }

  /**
   * Call once at startup: publish any approved build whose merge was recorded
   * but whose version was not, because the daemon stopped in between.
   */
  recover(): void {
    const state = this.options.state();
    for (const task of Object.values(state.tasks)) {
      const app = task.forApp ? state.apps[task.forApp] : undefined;
      if (!app || !task.mergeCommit) continue;
      const published = app.versions.some((v) => v.builtBy?.taskId === task.id);
      if (!published && app.publishFailure?.taskId !== task.id) this.track(this.publishBuild(app.id, task.id, task.mergeCommit));
    }
  }

  /** Resolves when no publish is in flight. */
  async idle(): Promise<void> {
    while (this.publishing.size > 0) await Promise.allSettled([...this.publishing]);
  }

  async shutdown(): Promise<void> {
    this.unsubscribe();
    await this.idle();
  }

  /**
   * Ask an agent to build a new app. The app exists from now on, with no
   * version until its build is approved; the build is an ordinary task in the
   * app's own workspace, reviewed like any other.
   */
  async buildApp(command: BuildAppCommand, actor: Actor): Promise<BuildAppResult> {
    const { tasks, workspaces } = this.requireBuilds();
    const { prompt, name = nameFrom(prompt), autonomy } = BuildAppCommandSchema.parse(command);
    const appId = randomUUID();
    this.append({ type: 'AppCreated', appId, name, prompt, actor });
    return this.withAppLock(appId, async () => {
      const repoPath = await workspaces.prepare(this.app(appId));
      const { taskId } = await tasks.createTask(
        { repoPath, prompt: `${prompt}\n\nBuild this as the proofdeck app "${name}". ${FOLLOW_GUIDE}`, ...(autonomy ? { autonomy } : {}) },
        actor,
        { forApp: appId },
      );
      return { appId, taskId };
    });
  }

  /** Ask an agent to change an app. The build starts from the version that is active now. */
  async refine(appId: string, command: RefineAppCommand, actor: Actor): Promise<string> {
    const { tasks, workspaces } = this.requireBuilds();
    const { prompt, autonomy } = RefineAppCommandSchema.parse(command);
    return this.withAppLock(appId, async () => {
      const app = this.app(appId);
      const open = openAppBuild(this.options.state(), appId);
      if (open) {
        throw new TaskError(409, `The build "${open.title}" is still open: approve it, discard it, or request changes on it instead.`);
      }
      const repoPath = await workspaces.prepare(app);
      const current = app.activeVersion === null ? 'This repository holds what there is of it so far.' : `This repository holds version ${app.activeVersion}, the one running now.`;
      const { taskId } = await tasks.createTask(
        // The person's words come first: the task is titled by its first line.
        { repoPath, prompt: `${prompt}\n\nThis is a change to the proofdeck app "${app.name}". ${current} ${FOLLOW_GUIDE}`, ...(autonomy ? { autonomy } : {}) },
        actor,
        { forApp: appId },
      );
      return taskId;
    });
  }

  /**
   * Called before a task is approved. An app build whose files could not be
   * published is refused here, while it can still be fixed by requesting
   * changes, rather than after its merge.
   */
  async checkApproval(taskId: string): Promise<void> {
    const task = this.options.state().tasks[taskId];
    if (!task?.forApp || !task.headCommit || !this.options.builds) return;
    try {
      await this.options.builds.workspaces.filesAt(task.forApp, task.headCommit);
    } catch (error) {
      if (error instanceof UnpublishableError) {
        throw new TaskError(409, `${error.message} Request changes to have the agent fix it, then approve.`);
      }
      throw error;
    }
  }

  app(appId: string): AppState {
    const app = this.options.state().apps[appId];
    if (!app) throw new TaskError(404, 'No such app');
    return app;
  }

  createApp(command: CreateAppCommand, actor: Actor): CreateAppResult {
    const { name, prompt, files, entry } = CreateAppCommandSchema.parse(command);
    const appId = randomUUID();
    this.append({ type: 'AppCreated', appId, name, ...(prompt ? { prompt } : {}), actor });
    const version = this.publishFiles(appId, files, entry, actor);
    return { appId, version };
  }

  publish(appId: string, command: PublishAppVersionCommand, actor: Actor): number {
    this.app(appId);
    const { files, entry } = PublishAppVersionCommandSchema.parse(command);
    return this.publishFiles(appId, files, entry, actor);
  }

  activate(appId: string, version: number, actor: Actor): void {
    const app = this.app(appId);
    if (!app.versions.some((v) => v.version === version)) throw new TaskError(404, `The app has no version ${version}`);
    if (app.activeVersion === version) return;
    this.append({ type: 'AppVersionActivated', appId, version, actor });
  }

  rename(appId: string, name: string, actor: Actor): void {
    if (this.app(appId).name === name) return;
    this.append({ type: 'AppRenamed', appId, name, actor });
  }

  archive(appId: string, actor: Actor): void {
    if (!this.app(appId).archived) this.append({ type: 'AppArchived', appId, actor });
  }

  restore(appId: string, actor: Actor): void {
    if (this.app(appId).archived) this.append({ type: 'AppRestored', appId, actor });
  }

  /**
   * One file of one version, with the path it was found at. A path that
   * names a directory (empty, or ending in "/") gets that directory's
   * index.html, and the version's root gets its entry.
   */
  file(appId: string, version: number, path: string): { path: string; content: Buffer } | null {
    const record = this.app(appId).versions.find((v) => v.version === version);
    if (!record) return null;
    const wanted = path === '' ? record.entry : path.endsWith('/') ? `${path}index.html` : path;
    const content = this.options.bundles.file(record.bundleHash, wanted);
    return content ? { path: wanted, content } : null;
  }

  /**
   * A file from one of the repositories proofdeck has run tasks in, read
   * from git at `ref` (never from the working copy). Any other path on the
   * machine is refused.
   */
  async readFile(query: RepoFileQuery | Record<string, string>): Promise<RepoFile> {
    const parsed = RepoFileQuerySchema.safeParse(query);
    if (!parsed.success) throw new TaskError(400, parsed.error.issues.map((issue) => issue.message).join('; '));
    const { repo, path, ref } = parsed.data;
    if (!knownRepos(this.options.state()).includes(repo)) {
      throw new TaskError(404, 'proofdeck has not run a task in that repository');
    }
    const object = `${ref}:${path.replace(/^\/+/, '')}`;
    const size = await gitTry(repo, ['cat-file', '-s', object]);
    if (size.code !== 0) throw new TaskError(404, `No file ${path} at ${ref}`);
    const bytes = Number(size.stdout.trim());
    if (bytes > MAX_REPO_FILE_BYTES) return { repo, path, ref, size: bytes, content: null };
    const blob = await gitTry(repo, ['cat-file', 'blob', object]);
    if (blob.code !== 0) throw new TaskError(404, `No file ${path} at ${ref}`);
    return { repo, path, ref, size: bytes, content: blob.stdout.includes('\u0000') ? null : blob.stdout };
  }

  private async publishBuild(appId: string, taskId: string, commit: string): Promise<void> {
    if (this.app(appId).versions.some((v) => v.builtBy?.taskId === taskId)) return;
    const { workspaces } = this.requireBuilds();
    let files: Record<string, string>;
    try {
      files = await workspaces.filesAt(appId, commit);
    } catch (error) {
      this.append({ type: 'AppPublishFailed', appId, buildTaskId: taskId, reason: errorMessage(error), actor: DAEMON_ACTOR });
      return;
    }
    const changeId = this.options.state().tasks[taskId]?.changeIds.at(-1);
    this.publishFiles(appId, files, 'index.html', DAEMON_ACTOR, { taskId, ...(changeId ? { changeId } : {}) });
  }

  private track(work: Promise<void>): void {
    const running = work
      .catch((error: unknown) => console.error('publishing an app build failed', error))
      .finally(() => this.publishing.delete(running));
    this.publishing.add(running);
  }

  private withAppLock<T>(appId: string, work: () => Promise<T>): Promise<T> {
    const next = (this.appLocks.get(appId) ?? Promise.resolve()).then(work, work);
    this.appLocks.set(appId, next.catch(() => {}));
    return next;
  }

  private requireBuilds(): NonNullable<AppManagerOptions['builds']> {
    if (!this.options.builds) throw new TaskError(409, 'Building apps is not set up in this daemon');
    return this.options.builds;
  }

  private publishFiles(
    appId: string,
    files: Record<string, string>,
    entry: string,
    actor: Actor,
    builtBy?: { taskId: string; changeId?: string },
  ): number {
    const bundleHash = this.options.bundles.put(files);
    const version = (this.app(appId).versions.at(-1)?.version ?? 0) + 1;
    this.append({
      type: 'AppVersionPublished',
      appId,
      version,
      bundleHash,
      entry,
      files: Object.keys(files).sort(),
      ...(builtBy ? { builtBy } : {}),
      actor,
    });
    return version;
  }

  private append(event: EventInput): void {
    this.options.store.append(event);
  }
}
