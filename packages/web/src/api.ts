import { z } from 'zod';
import {
  APP_STARTERS_PATH,
  AppStarterSchema,
  AppCompleteResultSchema,
  AppFetchResponseSchema,
  AppStorageResultSchema,
  type AppCommand,
  type AppCompleteRequest,
  type AppFetchRequest,
  type AppStorageOp,
  APPS_BUILD_PATH,
  APPS_PATH,
  BuildAppResultSchema,
  RefineAppResultSchema,
  type BuildAppCommand,
  type RefineAppCommand,
  CreateAppResultSchema,
  PublishAppVersionResultSchema,
  REPO_FILE_PATH,
  RepoFileSchema,
  appPath,
  type CreateAppCommand,
  type PublishAppVersionCommand,
  type RepoFileQuery,
  AUDIT_PATH,
  ActionResultSchema,
  AuditPageSchema,
  CreateTaskResultSchema,
  ErrorResultSchema,
  FileDiffSchema,
  IDENTITY_PATH,
  IdentitySchema,
  ReviewSchema,
  TASKS_PATH,
  auditQueryString,
  changePath,
  taskPath,
  type AuditQuerySchema,
  type CreateTaskCommand,
  type DecideApprovalCommand,
  type RecordExposureCommand,
  type RequestChangesCommand,
  type SendMessageCommand,
} from '@proofdeck/shared';

async function call<S extends z.ZodType>(schema: S, path: string, body?: unknown, keepalive = false): Promise<z.infer<S>> {
  const response = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    keepalive,
  });
  const json: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = ErrorResultSchema.safeParse(json);
    throw new Error(error.success ? error.data.error : `The daemon answered ${response.status}`);
  }
  return schema.parse(json);
}

/** Queries and commands. None of these return state to keep: state arrives on the event stream. */
export const api = {
  createTask: (command: CreateTaskCommand) => call(CreateTaskResultSchema, TASKS_PATH, command),
  approve: (taskId: string) => call(ActionResultSchema, taskPath(taskId, 'approve'), {}),
  requestChanges: (taskId: string, command: RequestChangesCommand) =>
    call(ActionResultSchema, taskPath(taskId, 'request-changes'), command),
  discard: (taskId: string) => call(ActionResultSchema, taskPath(taskId, 'discard'), {}),
  interrupt: (taskId: string) => call(ActionResultSchema, taskPath(taskId, 'interrupt'), {}),
  sendMessage: (taskId: string, command: SendMessageCommand) => call(ActionResultSchema, taskPath(taskId, 'message'), command),
  decide: (taskId: string, command: DecideApprovalCommand) => call(ActionResultSchema, taskPath(taskId, 'decide'), command),

  review: (changeId: string) => call(ReviewSchema, changePath(changeId, 'review')),
  diff: (changeId: string, path: string) =>
    call(FileDiffSchema, `${changePath(changeId, 'diff')}?path=${encodeURIComponent(path)}`),
  /** keepalive lets the report go out even as the page is closing. */
  exposure: (changeId: string, command: RecordExposureCommand) =>
    call(ActionResultSchema, changePath(changeId, 'exposure'), command, true),

  events: (query: z.input<typeof AuditQuerySchema>) => call(AuditPageSchema, `${AUDIT_PATH}?${auditQueryString(query)}`),
  identity: () => call(IdentitySchema, IDENTITY_PATH),
  rename: (displayName: string) => call(IdentitySchema, IDENTITY_PATH, { displayName }),

  createApp: (command: CreateAppCommand) => call(CreateAppResultSchema, APPS_PATH, command),
  buildApp: (command: BuildAppCommand) => call(BuildAppResultSchema, APPS_BUILD_PATH, command),
  appStarters: () => call(z.array(AppStarterSchema), APP_STARTERS_PATH),
  installStarter: (starter: string) => call(CreateAppResultSchema, APP_STARTERS_PATH, { starter }),
  refineApp: (appId: string, command: RefineAppCommand) => call(RefineAppResultSchema, appPath(appId, 'refine'), command),
  /** On behalf of an app frame: what it may do beyond reading. */
  appCommand: (appId: string, command: AppCommand) =>
    call(z.union([CreateTaskResultSchema, ActionResultSchema]), appPath(appId, 'command'), command),
  appStorage: (appId: string, op: AppStorageOp) => call(AppStorageResultSchema, appPath(appId, 'storage'), op),
  appFetch: (appId: string, request: AppFetchRequest) => call(AppFetchResponseSchema, appPath(appId, 'fetch'), request),
  appComplete: (appId: string, request: AppCompleteRequest) => call(AppCompleteResultSchema, appPath(appId, 'complete'), request),
  publishApp: (appId: string, command: PublishAppVersionCommand) =>
    call(PublishAppVersionResultSchema, appPath(appId, 'versions'), command),
  activateApp: (appId: string, version: number) => call(ActionResultSchema, appPath(appId, 'activate'), { version }),
  renameApp: (appId: string, name: string) => call(ActionResultSchema, appPath(appId, 'rename'), { name }),
  archiveApp: (appId: string) => call(ActionResultSchema, appPath(appId, 'archive'), {}),
  restoreApp: (appId: string) => call(ActionResultSchema, appPath(appId, 'restore'), {}),
  readRepoFile: (query: RepoFileQuery) =>
    call(
      RepoFileSchema,
      `${REPO_FILE_PATH}?${new URLSearchParams(Object.entries(query).filter((entry): entry is [string, string] => typeof entry[1] === 'string')).toString()}`,
    ),
};

export type Api = typeof api;
