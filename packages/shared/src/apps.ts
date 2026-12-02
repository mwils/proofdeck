import { z } from 'zod';
import { AutonomySchema } from './events';
import type { State } from './fold';

/*
 * Generated mini-apps: small static web apps that run beside proofdeck in a
 * sandboxed iframe and reach it only through the bridge defined here.
 *
 * HTTP surface of the daemon:
 *
 *   POST /apps                          CreateAppCommand          -> CreateAppResult
 *   POST /apps/build                    BuildAppCommand           -> BuildAppResult
 *   POST /apps/:id/refine               RefineAppCommand          -> RefineAppResult
 *   POST /apps/:id/versions             PublishAppVersionCommand  -> PublishAppVersionResult
 *   POST /apps/:id/activate             ActivateAppVersionCommand -> ActionResult
 *   POST /apps/:id/rename               RenameAppCommand          -> ActionResult
 *   POST /apps/:id/archive                                        -> ActionResult
 *   POST /apps/:id/restore                                        -> ActionResult
 *   GET  /apps/:id/v/:version/<path>                              -> the file, from the bundle store
 *   GET  /apps/sdk.js                                             -> the bridge client apps import
 *   GET  /repos/file?repo=&path=&ref=                             -> RepoFile
 *
 * App state (names, versions) arrives on the event stream like everything else.
 */

export const APPS_PATH = '/apps';
/** Ask an agent to build a new app. The build is an ordinary task in the app's workspace. */
export const APPS_BUILD_PATH = '/apps/build';
export const APP_SDK_PATH = '/apps/sdk.js';
export const REPO_FILE_PATH = '/repos/file';

export type AppAction = 'versions' | 'refine' | 'activate' | 'rename' | 'archive' | 'restore';
export const appPath = (appId: string, action: AppAction) => `${APPS_PATH}/${encodeURIComponent(appId)}/${action}`;
/** Where a file of one version of an app is served. The empty path is the version's root. */
export const appFileUrl = (appId: string, version: number, path = '') =>
  `${APPS_PATH}/${encodeURIComponent(appId)}/v/${version}/${path.split('/').map(encodeURIComponent).join('/')}`;

export const MAX_APP_FILES = 200;
/** Text only for now, and the daemon takes command bodies of up to 1 MB. */
export const MAX_APP_FILE_BYTES = 512 * 1024;

/**
 * A path inside a bundle: relative, forward slashes, no empty, `.` or `..`
 * segments, so it can never name anything outside the bundle.
 */
export const AppFilePathSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9._ -]+(\/[A-Za-z0-9._ -]+)*$/, 'must be a relative path of letters, digits, ".", "_", "-" and "/"')
  .refine((path) => path.split('/').every((segment) => segment !== '.' && segment !== '..'), 'must not contain . or .. segments');

export const AppFilesSchema = z
  .record(AppFilePathSchema, z.string().max(MAX_APP_FILE_BYTES))
  .refine((files) => Object.keys(files).length > 0, 'an app needs at least one file')
  .refine((files) => Object.keys(files).length <= MAX_APP_FILES, `an app has at most ${MAX_APP_FILES} files`);
export type AppFiles = z.infer<typeof AppFilesSchema>;

const bundle = {
  files: AppFilesSchema,
  /** The file loaded first. Default index.html. */
  entry: AppFilePathSchema.default('index.html'),
};
const entryInFiles = (command: { files: AppFiles; entry: string }) => command.entry in command.files;
const entryMessage = { message: 'entry must be one of the files', path: ['entry'] };

export const CreateAppCommandSchema = z
  .object({ name: z.string().trim().min(1).max(100), prompt: z.string().trim().max(20_000).optional(), ...bundle })
  .refine(entryInFiles, entryMessage);
export type CreateAppCommand = z.input<typeof CreateAppCommandSchema>;

export const CreateAppResultSchema = z.object({ appId: z.string().min(1), version: z.number().int().positive() });
export type CreateAppResult = z.infer<typeof CreateAppResultSchema>;

export const PublishAppVersionCommandSchema = z.object(bundle).refine(entryInFiles, entryMessage);
export type PublishAppVersionCommand = z.input<typeof PublishAppVersionCommandSchema>;

export const PublishAppVersionResultSchema = z.object({ version: z.number().int().positive() });

const buildPrompt = z.string().trim().min(1).max(20_000);

export const BuildAppCommandSchema = z.object({
  /** What the app should do. */
  prompt: buildPrompt,
  /** Defaults to the first line of the prompt. */
  name: z.string().trim().min(1).max(100).optional(),
  autonomy: AutonomySchema.optional(),
});
export type BuildAppCommand = z.infer<typeof BuildAppCommandSchema>;
export const BuildAppResultSchema = z.object({ appId: z.string().min(1), taskId: z.string().min(1) });
export type BuildAppResult = z.infer<typeof BuildAppResultSchema>;

/** Change an app: a new build task that starts from the app's active version. */
export const RefineAppCommandSchema = z.object({ prompt: buildPrompt, autonomy: AutonomySchema.optional() });
export type RefineAppCommand = z.infer<typeof RefineAppCommandSchema>;
export const RefineAppResultSchema = z.object({ taskId: z.string().min(1) });

/** An app's build tasks, oldest first. */
export const appBuilds = (state: State, appId: string) =>
  Object.values(state.tasks)
    .filter((task) => task.forApp === appId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

/** The build still in flight for an app, if any: one that is neither merged nor discarded. */
export const openAppBuild = (state: State, appId: string) =>
  appBuilds(state, appId).find((task) => task.status !== 'done' && task.status !== 'discarded');

export const ActivateAppVersionCommandSchema = z.object({ version: z.number().int().positive() });
export const RenameAppCommandSchema = z.object({ name: z.string().trim().min(1).max(100) });

/** A ref proofdeck will pass to git: no leading dash, so it can never be read as an option. */
const GitRefSchema = z.string().regex(/^[A-Za-z0-9._/@{}~^][A-Za-z0-9._/@{}~^-]*$/, 'not a git ref').max(200);

export const RepoFileQuerySchema = z.object({
  /** One of the repositories proofdeck knows (see knownRepos). */
  repo: z.string().min(1),
  /** From the repository root. */
  path: z.string().min(1).max(1000),
  ref: GitRefSchema.default('HEAD'),
});
export type RepoFileQuery = z.input<typeof RepoFileQuerySchema>;

export const RepoFileSchema = z.object({
  repo: z.string(),
  path: z.string(),
  ref: z.string(),
  size: z.number().int().nonnegative(),
  /** null when the file is binary or too large to send. */
  content: z.string().nullable(),
});
export type RepoFile = z.infer<typeof RepoFileSchema>;

/** Local repositories proofdeck has run tasks against, most recently used first. */
export function knownRepos(state: State): string[] {
  const seen = new Map<string, string>();
  for (const task of Object.values(state.tasks)) {
    // An app build runs in the app's own workspace, which is proofdeck's, not one of the person's repositories.
    if (!task.repoPath || task.forApp) continue;
    const last = seen.get(task.repoPath);
    if (!last || last < task.updatedAt) seen.set(task.repoPath, task.updatedAt);
  }
  return [...seen].sort((a, b) => b[1].localeCompare(a[1]) || a[0].localeCompare(b[0])).map(([repo]) => repo);
}

/* ------------------------------------------------------------------------ *
 * The bridge: messages between an app (in its iframe) and the proofdeck page
 * that hosts it. The app says hello on window.parent; the host answers once
 * with a MessagePort, and everything after travels on that port.
 * ------------------------------------------------------------------------ */

export const BRIDGE_HELLO = 'proofdeck:hello';
export const BRIDGE_CONNECT = 'proofdeck:connect';

/** What an app knows about where it is running. Pushed again whenever it changes. */
export const AppContextSchema = z.object({
  appId: z.string(),
  appName: z.string(),
  version: z.number().int().positive(),
  /** The repository picked in the app's toolbar, if any. */
  repo: z.string().nullable(),
  repos: z.array(z.string()),
});
export type AppContext = z.infer<typeof AppContextSchema>;

const request = <M extends string, P extends z.ZodType>(method: M, params: P) =>
  z.object({ id: z.number().int(), method: z.literal(method), params });
const none = z.object({}).optional();

export const BridgeRequestSchema = z.discriminatedUnion('method', [
  request('getContext', none),
  /** The whole folded state, as proofdeck's own views see it. */
  request('getState', none),
  /** Start or stop pushing each new event to the app. */
  request('subscribe', none),
  request('unsubscribe', none),
  request('getReview', z.object({ changeId: z.string().min(1) })),
  request('getDiff', z.object({ changeId: z.string().min(1), path: z.string().min(1) })),
  request('readFile', RepoFileQuerySchema.partial({ repo: true })),
  /** Show a task or change in proofdeck itself. */
  request('open', z.union([z.object({ taskId: z.string().min(1) }), z.object({ changeId: z.string().min(1) })])),
]);
export type BridgeRequest = z.infer<typeof BridgeRequestSchema>;
export type BridgeMethod = BridgeRequest['method'];

export type BridgeMessage =
  | { type: 'response'; id: number; ok: true; result: unknown }
  | { type: 'response'; id: number; ok: false; error: string }
  | { type: 'event'; event: unknown }
  | { type: 'context'; context: AppContext };
