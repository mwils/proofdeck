import { randomUUID } from 'node:crypto';
import {
  CreateAppCommandSchema,
  PublishAppVersionCommandSchema,
  RepoFileQuerySchema,
  knownRepos,
  type Actor,
  type AppState,
  type CreateAppCommand,
  type CreateAppResult,
  type EventInput,
  type PublishAppVersionCommand,
  type RepoFile,
  type RepoFileQuery,
  type State,
} from '@proofdeck/shared';
import type { BundleStore } from './bundleStore';
import type { EventStore } from './eventStore';
import { gitTry } from './git';
import { TaskError } from './taskManager';

export interface AppManagerOptions {
  store: EventStore;
  bundles: BundleStore;
  /** The folded state, kept current by whoever folds the log (the TaskManager). */
  state: () => State;
}

/** Largest file readFile returns the content of. */
export const MAX_REPO_FILE_BYTES = 1024 * 1024;

/**
 * Commands about apps, and the files they are served from. Like everything
 * else, every change is an event; the bundles themselves sit in the bundle
 * store under their hash.
 */
export class AppManager {
  constructor(private readonly options: AppManagerOptions) {}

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

  private publishFiles(appId: string, files: Record<string, string>, entry: string, actor: Actor): number {
    const bundleHash = this.options.bundles.put(files);
    const version = (this.app(appId).versions.at(-1)?.version ?? 0) + 1;
    this.append({
      type: 'AppVersionPublished',
      appId,
      version,
      bundleHash,
      entry,
      files: Object.keys(files).sort(),
      actor,
    });
    return version;
  }

  private append(event: EventInput): void {
    this.options.store.append(event);
  }
}
