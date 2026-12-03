import { z } from 'zod';
import { AutonomySchema, type Actor } from './events';
import type { State } from './fold';

/*
 * Generated mini-apps: small static web apps that run beside proofdeck in a
 * sandboxed iframe and reach it only through the bridge defined here.
 *
 * HTTP surface of the daemon:
 *
 *   POST /apps                          CreateAppCommand          -> CreateAppResult
 *   POST /apps/build                    BuildAppCommand           -> BuildAppResult
 *   GET  /apps/starters                                           -> AppStarter[]
 *   POST /apps/starters                 InstallStarterCommand     -> CreateAppResult
 *   POST /apps/:id/refine               RefineAppCommand          -> RefineAppResult
 *   POST /apps/:id/command              AppCommand                -> ActionResult | CreateTaskResult
 *   POST /apps/:id/storage              AppStorageOp              -> AppStorageResult
 *   POST /apps/:id/fetch                AppFetchRequest           -> AppFetchResponse
 *   POST /apps/:id/complete             AppCompleteRequest        -> AppCompleteResult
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
 *
 * The four capability routes are called by the proofdeck page on behalf of
 * the app frame it hosts, never by the frame itself (it has an opaque origin,
 * which the daemon refuses there). Commands are attributed to the app's actor.
 */

export const APPS_PATH = '/apps';
/** Ask an agent to build a new app. The build is an ordinary task in the app's workspace. */
export const APPS_BUILD_PATH = '/apps/build';
export const APP_STARTERS_PATH = '/apps/starters';
export const APP_SDK_PATH = '/apps/sdk.js';
export const REPO_FILE_PATH = '/repos/file';

export type AppAction =
  | 'versions'
  | 'refine'
  | 'activate'
  | 'rename'
  | 'archive'
  | 'restore'
  | 'command'
  | 'storage'
  | 'fetch'
  | 'complete';

/** Who an app's commands are attributed to. Not a person: isHuman is false for it. */
export const appActor = (appId: string, appName: string): Actor => ({ id: `app:${appId}`, displayName: `${appName} (app)` });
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

/** A ready-made app proofdeck ships with, installed as is rather than built by an agent. */
export const AppStarterSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1).max(100),
  description: z.string().max(1000),
});
export type AppStarter = z.infer<typeof AppStarterSchema>;

export const InstallStarterCommandSchema = z.object({ starter: AppStarterSchema.shape.id });
export type InstallStarterCommand = z.infer<typeof InstallStarterCommandSchema>;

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

/* ---------------------------------------------------------------- *
 * Capabilities: what an app can do beyond reading.
 * ---------------------------------------------------------------- */

/** Commands an app may issue. Each lands in the log attributed to the app. */
export const AppCommandSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('createTask'),
    /** One of the repositories proofdeck has run tasks in. */
    repoPath: z.string().trim().min(1),
    prompt: z.string().trim().min(1).max(20_000),
    autonomy: AutonomySchema.optional(),
  }),
  z.object({
    kind: z.literal('decideApproval'),
    taskId: z.string().min(1),
    requestId: z.string().min(1),
    decision: z.enum(['allow', 'deny']),
    note: z.string().trim().max(2000).optional(),
  }),
  z.object({ kind: z.literal('sendMessage'), taskId: z.string().min(1), text: z.string().trim().min(1).max(20_000) }),
]);
export type AppCommand = z.infer<typeof AppCommandSchema>;

export const MAX_APP_STORAGE_VALUE_BYTES = 256 * 1024;
export const MAX_APP_STORAGE_BYTES = 5 * 1024 * 1024;
const StorageKeySchema = z.string().min(1).max(200);

/**
 * An app's own key-value store, kept by the daemon. Values are any JSON.
 * Not events: this is the app's private data, not proofdeck's state, and
 * logging every write would bury the audit trail.
 */
export const AppStorageOpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('get'), key: StorageKeySchema }),
  z.object({ op: z.literal('set'), key: StorageKeySchema, value: z.json() }),
  z.object({ op: z.literal('delete'), key: StorageKeySchema }),
  z.object({ op: z.literal('keys'), prefix: z.string().max(200).optional() }),
]);
export type AppStorageOp = z.infer<typeof AppStorageOpSchema>;
/** get: the value or null; keys: the sorted keys; set and delete: null. */
export const AppStorageResultSchema = z.object({ result: z.json() });

/** A request made through the daemon, so an app can reach hosts that do not allow cross-origin calls. */
export const AppFetchRequestSchema = z.object({
  url: z.string().url().max(8000),
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']).default('GET'),
  headers: z.record(z.string(), z.string()).default({}),
  /** Text only. */
  body: z.string().max(1024 * 1024).optional(),
});
export type AppFetchRequest = z.input<typeof AppFetchRequestSchema>;

export const AppFetchResponseSchema = z.object({
  /** After redirects. */
  url: z.string(),
  status: z.number().int(),
  statusText: z.string(),
  headers: z.record(z.string(), z.string()),
  bodyBase64: z.string(),
});
export type AppFetchResponse = z.infer<typeof AppFetchResponseSchema>;

/** One model completion, with no tools. */
export const AppCompleteRequestSchema = z.object({
  prompt: z.string().min(1).max(200_000),
  system: z.string().max(20_000).optional(),
});
export type AppCompleteRequest = z.infer<typeof AppCompleteRequestSchema>;
export const AppCompleteResultSchema = z.object({ text: z.string() });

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
  /** Start a task; repo defaults to the picked repository. */
  request(
    'createTask',
    z.object({ repo: z.string().min(1).optional(), prompt: z.string().min(1), autonomy: AutonomySchema.optional() }),
  ),
  request(
    'decideApproval',
    z.object({
      taskId: z.string().min(1),
      requestId: z.string().min(1),
      decision: z.enum(['allow', 'deny']),
      note: z.string().optional(),
    }),
  ),
  request('sendMessage', z.object({ taskId: z.string().min(1), text: z.string().min(1) })),
  request('storage', AppStorageOpSchema),
  request('fetch', AppFetchRequestSchema),
  request('complete', AppCompleteRequestSchema),
]);
export type BridgeRequest = z.infer<typeof BridgeRequestSchema>;
export type BridgeMethod = BridgeRequest['method'];

export type BridgeMessage =
  | { type: 'response'; id: number; ok: true; result: unknown }
  | { type: 'response'; id: number; ok: false; error: string }
  | { type: 'event'; event: unknown }
  | { type: 'context'; context: AppContext };
