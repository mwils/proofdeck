import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { AppFilePathSchema, MAX_APP_FILES, MAX_APP_FILE_BYTES, type AppFiles, type AppState } from '@proofdeck/shared';
import { APP_GUIDE, APP_GUIDE_PATH, APP_TYPES_PATH } from './appGuide';
import type { BundleStore } from './bundleStore';
import { git, gitTry, identityArgs } from './git';

/** The declarations apps are built against, from the shared package, copied as is. */
const APP_TYPES = `// Written by proofdeck: what this app can use. Do not edit.\n${readFileSync(
  new URL('../../shared/src/appSdkTypes.ts', import.meta.url),
  'utf8',
)}`;

/** Files proofdeck writes into every workspace for the agent, and never publishes. */
export const SCAFFOLD: AppFiles = { [APP_GUIDE_PATH]: APP_GUIDE, [APP_TYPES_PATH]: APP_TYPES };

/** Whether a file in a workspace is part of the app, as opposed to proofdeck's scaffold or tooling. */
export function isPublished(path: string): boolean {
  if (path in SCAFFOLD) return false;
  return path.split('/').every((segment) => !segment.startsWith('.') && segment !== 'node_modules');
}

/** A build whose files cannot be published as an app; the message says why, for the person. */
export class UnpublishableError extends Error {}

/**
 * One git repository per app under `root`, where its build tasks run. It is a
 * workspace, not the record: the record is the versions in the event log and
 * the bundle store, and before every build the workspace is brought back in
 * step with the app's active version, so a build after a rollback starts from
 * the version that is actually running.
 */
export class AppWorkspaces {
  constructor(
    private readonly root: string,
    private readonly bundles: BundleStore,
  ) {}

  path(appId: string): string {
    return join(this.root, appId);
  }

  /**
   * Make the workspace's main branch hold exactly the scaffold plus the
   * files of the app's active version (none for a new app), committing
   * whatever that changes. Returns the workspace path.
   */
  async prepare(app: AppState): Promise<string> {
    const dir = this.path(app.id);
    await mkdir(dir, { recursive: true });
    if (!existsSync(join(dir, '.git'))) await git(dir, ['init', '-q', '-b', 'main']);

    const record = app.versions.find((v) => v.version === app.activeVersion);
    const wanted: AppFiles = { ...(record ? this.bundles.files(record.bundleHash) : {}), ...SCAFFOLD };
    const tracked = (await git(dir, ['ls-files', '-z'])).split('\0').filter(Boolean);
    for (const path of tracked) if (!(path in wanted)) await rm(join(dir, path), { force: true });
    for (const [path, content] of Object.entries(wanted)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), content);
    }

    await git(dir, ['add', '-A']);
    const hasHead = (await gitTry(dir, ['rev-parse', '--verify', '--quiet', 'HEAD'])).code === 0;
    const staged = hasHead ? (await gitTry(dir, ['diff', '--cached', '--quiet'])).code !== 0 : true;
    if (staged) {
      const message = record ? `proofdeck: in step with version ${record.version}` : `proofdeck: start ${app.name}`;
      await git(dir, [...(await identityArgs(dir)), 'commit', '-q', '--no-verify', '-m', message]);
    }
    return dir;
  }

  /** The app's files at `commit` in its workspace, checked against what a bundle may hold. */
  async filesAt(appId: string, commit: string): Promise<AppFiles> {
    const dir = this.path(appId);
    const listing = await git(dir, ['ls-tree', '-r', '-z', '--name-only', commit]);
    const paths = listing.split('\0').filter(Boolean).filter(isPublished);
    if (!paths.includes('index.html')) throw new UnpublishableError('The app has no index.html at its root.');
    if (paths.length > MAX_APP_FILES) throw new UnpublishableError(`The app has ${paths.length} files; at most ${MAX_APP_FILES} are allowed.`);

    const files: AppFiles = {};
    for (const path of paths) {
      if (!AppFilePathSchema.safeParse(path).success) throw new UnpublishableError(`${path}: not a name an app file can have.`);
      const size = Number(await git(dir, ['cat-file', '-s', `${commit}:${path}`]));
      if (size > MAX_APP_FILE_BYTES) throw new UnpublishableError(`${path} is ${size} bytes; at most ${MAX_APP_FILE_BYTES} are allowed.`);
      const content = (await gitTry(dir, ['cat-file', 'blob', `${commit}:${path}`])).stdout;
      if (content.includes('\u0000')) throw new UnpublishableError(`${path} is binary; apps can only hold text files for now.`);
      files[path] = content;
    }
    return files;
  }
}
