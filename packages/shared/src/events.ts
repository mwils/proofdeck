import { z } from 'zod';

/*
 * Events are never mutated or deleted, so these schemas may only change
 * additively: new event types, or new optional fields on existing ones.
 * A log written by an older build must always parse.
 */

export const TaskStatusSchema = z.enum([
  'queued',
  'running',
  'needs_review',
  'done',
  'failed',
  'discarded',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

/** What every agent run must end with. The review view leads with this. */
export const ReportSchema = z.object({
  summary: z.string().trim().min(1),
  assumptions: z.array(z.string()),
  uncertainties: z.array(z.string()),
});
export type Report = z.infer<typeof ReportSchema>;

export const TestCountsSchema = z.object({
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});
export type TestCounts = z.infer<typeof TestCountsSchema>;

/**
 * Who caused the event: `user:<name>`, `agent`, or `daemon`.
 * Optional because events written before it existed do not carry it.
 */
export const ActorSchema = z.string().min(1);
const base = { taskId: z.string().min(1), actor: ActorSchema.optional() };
const ran = {
  command: z.string().min(1),
  exitCode: z.number().int(),
  durationMs: z.number().nonnegative(),
  /** The end of the combined output, truncated. */
  outputTail: z.string().optional(),
};

export const TaskCreatedSchema = z.object({
  type: z.literal('TaskCreated'),
  ...base,
  title: z.string().trim().min(1),
  prompt: z.string().optional(),
  repoPath: z.string().optional(),
});

export const TaskStatusChangedSchema = z.object({
  type: z.literal('TaskStatusChanged'),
  ...base,
  status: TaskStatusSchema,
  reason: z.string().optional(),
});

export const WorktreeCreatedSchema = z.object({
  type: z.literal('WorktreeCreated'),
  ...base,
  worktreePath: z.string().min(1),
  branch: z.string().min(1),
  baseBranch: z.string().min(1),
  baseCommit: z.string().min(1),
});

export const WorktreeRemovedSchema = z.object({
  type: z.literal('WorktreeRemoved'),
  ...base,
});

export const AgentSessionStartedSchema = z.object({
  type: z.literal('AgentSessionStarted'),
  ...base,
  sessionId: z.string().min(1),
});

/** stdout is what the agent said; stderr is a failure of the agent process itself. */
export const AgentOutputSchema = z.object({
  type: z.literal('AgentOutput'),
  ...base,
  stream: z.enum(['stdout', 'stderr']),
  text: z.string(),
});

export const FileEditedSchema = z.object({
  type: z.literal('FileEdited'),
  ...base,
  /** Relative to the worktree. */
  path: z.string().min(1),
  kind: z.enum(['create', 'modify', 'delete']),
});

/** A command the agent chose to run. */
export const CommandRanSchema = z.object({
  type: z.literal('CommandRan'),
  ...base,
  ...ran,
});

/**
 * A command the daemon ran itself, from the repo's config: setup once, then
 * each check before the agent starts and again after it finishes. This is
 * the evidence that does not depend on the agent's own account.
 */
export const CheckRanSchema = z.object({
  type: z.literal('CheckRan'),
  ...base,
  phase: z.enum(['setup', 'before', 'after']),
  ...ran,
  counts: TestCountsSchema.optional(),
});

/** One agent turn finished and its work was committed to the task branch. */
export const RunCompletedSchema = z.object({
  type: z.literal('RunCompleted'),
  ...base,
  /** null when the agent did not produce a valid report, even after being asked again. */
  report: ReportSchema.nullable(),
  headCommit: z.string().nullable(),
});

export const ReviewApprovedSchema = z.object({ type: z.literal('ReviewApproved'), ...base });

export const ChangesRequestedSchema = z.object({
  type: z.literal('ChangesRequested'),
  ...base,
  message: z.string().trim().min(1),
});

export const TaskDiscardedSchema = z.object({ type: z.literal('TaskDiscarded'), ...base });

export const TaskMergedSchema = z.object({
  type: z.literal('TaskMerged'),
  ...base,
  commit: z.string().min(1),
  into: z.string().min(1),
});

export const MergeFailedSchema = z.object({
  type: z.literal('MergeFailed'),
  ...base,
  reason: z.string(),
});

/** An event as a writer submits it: the log has not yet assigned seq or ts. */
export const EventInputSchema = z.discriminatedUnion('type', [
  TaskCreatedSchema,
  TaskStatusChangedSchema,
  WorktreeCreatedSchema,
  WorktreeRemovedSchema,
  AgentSessionStartedSchema,
  AgentOutputSchema,
  FileEditedSchema,
  CommandRanSchema,
  CheckRanSchema,
  RunCompletedSchema,
  ReviewApprovedSchema,
  ChangesRequestedSchema,
  TaskDiscardedSchema,
  TaskMergedSchema,
  MergeFailedSchema,
]);
export type EventInput = z.infer<typeof EventInputSchema>;

/** Fields the log assigns on append. seq is the total order; ts is ISO-8601 UTC. */
export const StoredFieldsSchema = z.object({
  seq: z.number().int().positive(),
  ts: z.string().datetime(),
});

/** An event as it exists in the log. */
export const EventSchema = EventInputSchema.and(StoredFieldsSchema);
export type Event = z.infer<typeof EventSchema>;
export type EventType = Event['type'];
export type EventOf<T extends EventType> = Extract<Event, { type: T }>;
