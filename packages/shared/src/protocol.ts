import { z } from 'zod';
import { EventSchema } from './events';

/*
 * HTTP surface of the daemon.
 *
 *   POST /tasks                       CreateTaskCommand   -> CreateTaskResult
 *   GET  /tasks                                           -> folded State
 *   GET  /tasks/:id/review                                -> Review
 *   GET  /tasks/:id/diff?path=...                         -> FileDiff
 *   POST /tasks/:id/approve                               -> ActionResult
 *   POST /tasks/:id/request-changes   RequestChangesCommand -> ActionResult
 *   POST /tasks/:id/discard                               -> ActionResult
 *
 * Errors are { error: string } with a 4xx/5xx status.
 */
export const TASKS_PATH = '/tasks';
/** WebSocket: connect to `${EVENTS_PATH}?afterSeq=N` to replay events with seq > N, then stream live. */
export const EVENTS_PATH = '/events';

export const taskPath = (taskId: string, action: 'review' | 'diff' | 'approve' | 'request-changes' | 'discard') =>
  `${TASKS_PATH}/${encodeURIComponent(taskId)}/${action}`;

export const CreateTaskCommandSchema = z.object({
  /** Any path inside a git repository on the daemon's machine. */
  repoPath: z.string().trim().min(1),
  prompt: z.string().trim().min(1).max(20_000),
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

export const ActionResultSchema = z.object({ ok: z.literal(true) });
export const ErrorResultSchema = z.object({ error: z.string() });

/** Messages the daemon sends over the events WebSocket. */
export const ServerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('event'), event: EventSchema }),
  /** Sent once after replay: everything up to lastSeq has been delivered. */
  z.object({ type: z.literal('caughtUp'), lastSeq: z.number().int().nonnegative() }),
]);
export type ServerMessage = z.infer<typeof ServerMessageSchema>;
