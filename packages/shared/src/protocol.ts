import { z } from 'zod';
import { ActorSchema, AutonomySchema, EventSchema, ExposureKindSchema } from './events';

/*
 * HTTP surface of the daemon.
 *
 *   POST /tasks                       CreateTaskCommand   -> CreateTaskResult
 *   GET  /tasks                                           -> folded State
 *   POST /tasks/:id/approve                               -> ActionResult
 *   POST /tasks/:id/request-changes   RequestChangesCommand -> ActionResult
 *   POST /tasks/:id/discard                               -> ActionResult
 *   POST /tasks/:id/interrupt                             -> ActionResult
 *   POST /tasks/:id/message           SendMessageCommand  -> ActionResult
 *   POST /tasks/:id/decide            DecideApprovalCommand -> ActionResult
 *
 *   GET  /changes/:id/review                              -> Review
 *   GET  /changes/:id/diff?path=...                       -> FileDiff
 *   POST /changes/:id/exposure        RecordExposureCommand -> ActionResult
 *
 *   GET  /identity                                        -> Identity
 *   POST /identity                    SetIdentityCommand  -> Identity
 *   GET  /audit?taskId=&actor=&type=&beforeSeq=&limit=    -> AuditPage
 *
 * Errors are { error: string } with a 4xx/5xx status.
 */
export const TASKS_PATH = '/tasks';
/** WebSocket: connect to `${EVENTS_PATH}?afterSeq=N` to replay events with seq > N, then stream live. */
export const EVENTS_PATH = '/events';

export const CHANGES_PATH = '/changes';
export const IDENTITY_PATH = '/identity';

export type TaskAction =
  | 'approve'
  | 'request-changes'
  | 'discard'
  | 'interrupt'
  | 'message'
  | 'decide';

export const taskPath = (taskId: string, action: TaskAction) =>
  `${TASKS_PATH}/${encodeURIComponent(taskId)}/${action}`;

/** Review, diff and exposure are addressed to a Change, whatever its origin. */
export const changePath = (changeId: string, action: 'review' | 'diff' | 'exposure') =>
  `${CHANGES_PATH}/${encodeURIComponent(changeId)}/${action}`;

export const CreateTaskCommandSchema = z.object({
  /** Any path inside a git repository on the daemon's machine. */
  repoPath: z.string().trim().min(1),
  prompt: z.string().trim().min(1).max(20_000),
  /** `auto` runs the task in auto mode: unlisted actions go to the agent's own safety check, not to a person. Default `ask`. */
  autonomy: AutonomySchema.optional(),
});
export type CreateTaskCommand = z.infer<typeof CreateTaskCommandSchema>;

export const CreateTaskResultSchema = z.object({
  taskId: z.string().min(1),
  seq: z.number().int().positive(),
});
export type CreateTaskResult = z.infer<typeof CreateTaskResultSchema>;

export const RequestChangesCommandSchema = z.object({
  message: z.string().trim().min(1).max(20_000),
});
export type RequestChangesCommand = z.infer<typeof RequestChangesCommandSchema>;

/** A message for the running agent, delivered mid-run. */
export const SendMessageCommandSchema = z.object({
  text: z.string().trim().min(1).max(20_000),
});
export type SendMessageCommand = z.infer<typeof SendMessageCommandSchema>;

/** A person's answer to a pending ApprovalRequested. */
export const DecideApprovalCommandSchema = z.object({
  requestId: z.string().min(1),
  decision: z.enum(['allow', 'deny']),
  /** Passed to the agent when denying, so it knows what to do instead. */
  note: z.string().trim().max(2000).optional(),
});
export type DecideApprovalCommand = z.infer<typeof DecideApprovalCommandSchema>;

/** The web client reporting that a person had part of a review open. */
export const RecordExposureCommandSchema = z.object({
  kind: ExposureKindSchema,
  /** File path, decision id, or "summary". */
  target: z.string().min(1).max(2000),
  /** The head of the Change that was on screen. */
  headSha: z.string().min(1).max(100),
  durationMs: z.number().nonnegative(),
});
export type RecordExposureCommand = z.infer<typeof RecordExposureCommandSchema>;

/** The local person, plus the forge login config maps them to (null when not configured). */
export const IdentitySchema = z.object({
  actor: ActorSchema,
  githubLogin: z.string().nullable(),
});
export type Identity = z.infer<typeof IdentitySchema>;

/** Change the name shown for the local user. The id stays the same. */
export const SetIdentityCommandSchema = z.object({
  displayName: z.string().trim().min(1).max(100),
});
export type SetIdentityCommand = z.infer<typeof SetIdentityCommandSchema>;

export const ActionResultSchema = z.object({ ok: z.literal(true) });
export const ErrorResultSchema = z.object({ error: z.string() });

/** Messages the daemon sends over the events WebSocket. */
export const ServerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('event'), event: EventSchema }),
  /** Sent once after replay: everything up to lastSeq has been delivered. */
  z.object({ type: z.literal('caughtUp'), lastSeq: z.number().int().nonnegative() }),
]);
export type ServerMessage = z.infer<typeof ServerMessageSchema>;
