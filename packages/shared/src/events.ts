import { z } from 'zod';

/*
 * Events are never mutated or deleted, so these schemas may only change
 * additively: new event types, or new optional fields on existing ones.
 * A log written by an older build must always parse.
 */

export const TaskStatusSchema = z.enum([
  'queued',
  'running',
  /** Paused: the agent attempted an action the policy says a person must approve. */
  'awaiting_approval',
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

/**
 * A non-obvious choice the agent made. Required for any change to a public
 * interface, schema, dependency or config; welcome for anything else a
 * reviewer would otherwise have to reverse-engineer from the diff.
 */
export const DecisionSchema = z.object({
  summary: z.string().trim().min(1),
  rationale: z.string().trim().min(1),
  alternativesRejected: z.array(z.string()).default([]),
  /** Named system areas the decision bears on. The daemon adds the areas of `files`. */
  areas: z.array(z.string()).default([]),
  /** Repo-relative paths the decision is about. */
  files: z.array(z.string()).default([]),
});
export type Decision = z.infer<typeof DecisionSchema>;

/** What the agent writes at the end of a run: the report plus its decisions. */
export const AgentReportSchema = ReportSchema.extend({
  decisions: z.array(DecisionSchema).default([]),
});
export type AgentReport = z.infer<typeof AgentReportSchema>;

/** One file a Change touches, at its current head. `blob` identifies the content, so a view can be tied to a version. */
export const ChangeFileSchema = z.object({
  path: z.string().min(1),
  /** Named system area the path maps to, or "unmapped". */
  area: z.string().min(1),
  status: z.enum(['added', 'modified', 'deleted']),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  /** Git blob id of the file at the head; null when the change deletes it. */
  blob: z.string().nullable(),
  /** Risk score 0-100 from the explicit scoring in risk.ts. Absent on events older than it. */
  risk: z.number().int().min(0).max(100).optional(),
});
export type ChangeFile = z.infer<typeof ChangeFileSchema>;

export const ChangeOriginSchema = z.object({
  /** Only "task" is produced today. */
  kind: z.enum(['task', 'pull_request']),
  /** The task id, or the pull request's reference. */
  ref: z.string().min(1),
});
export type ChangeOrigin = z.infer<typeof ChangeOriginSchema>;

/**
 * A range of commits that someone has to understand: what comprehension is
 * tracked against. A task produces one or more Changes; other origins can
 * produce them too.
 */
export const ChangeSchema = z.object({
  repo: z.string().min(1),
  baseSha: z.string().min(1),
  headSha: z.string().min(1),
  origin: ChangeOriginSchema,
});
export type Change = z.infer<typeof ChangeSchema>;

export const ExposureKindSchema = z.enum(['file_diff', 'decision', 'summary']);
export type ExposureKind = z.infer<typeof ExposureKindSchema>;

export const FileViewStateSchema = z.enum([
  /** The approver had this version's diff open in Proofdeck. */
  'viewed',
  /** Approved in Proofdeck without opening it. */
  'not_viewed',
  /** Approved somewhere Proofdeck cannot see: they may have read it there. */
  'viewed_elsewhere_or_not_at_all',
]);
export type FileViewState = z.infer<typeof FileViewStateSchema>;

/**
 * What an approver had and had not looked at when they approved. Facts
 * only: nothing is scored, and approval is never blocked on it.
 */
export const ApprovalDepthSchema = z.object({
  summaryViewed: z.boolean(),
  files: z.array(z.object({ path: z.string(), state: FileViewStateSchema })),
  decisions: z.array(z.object({ decisionId: z.string(), viewed: z.boolean() })),
});
export type ApprovalDepth = z.infer<typeof ApprovalDepthSchema>;

/** Something an agent attempts that policy can allow, ask about, or deny. */
export const AgentActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('shell'), command: z.string() }),
  /** `path` is relative to the worktree when inside it, absolute otherwise. */
  z.object({ kind: z.literal('file'), path: z.string(), access: z.enum(['read', 'write']) }),
  z.object({ kind: z.literal('network'), url: z.string() }),
]);
export type AgentAction = z.infer<typeof AgentActionSchema>;

export const TestCountsSchema = z.object({
  passed: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});
export type TestCounts = z.infer<typeof TestCountsSchema>;

/**
 * Who caused an event. `id` is stable and is what everything keys on;
 * `displayName` is for people to read and may change. Human ids start with
 * `user:`. There is no login: the daemon holds one local identity.
 *
 * Logs written before actors were structured hold a bare string (`agent`,
 * `daemon`, `user:<name>`); those are read as the equivalent structure.
 */
const StructuredActorSchema = z.object({ id: z.string().min(1), displayName: z.string().min(1) });
export const ActorSchema = z.preprocess((value) => {
  if (typeof value !== 'string') return value;
  if (value === 'agent') return AGENT_ACTOR;
  if (value === 'daemon') return DAEMON_ACTOR;
  return { id: value, displayName: value.replace(/^user:/, '') };
}, StructuredActorSchema);
export type Actor = z.infer<typeof StructuredActorSchema>;

export const AGENT_ACTOR: Actor = { id: 'agent', displayName: 'Agent' };
export const DAEMON_ACTOR: Actor = { id: 'daemon', displayName: 'Proofdeck' };
export const isHuman = (actor: Actor | null | undefined): actor is Actor => !!actor && actor.id.startsWith('user:');

/** Task events: about one unit of work inside Proofdeck. */
const base = { taskId: z.string().min(1), actor: ActorSchema.optional() };
/**
 * Change events: about a range of commits someone has to understand,
 * whatever produced it. Never keyed to a task.
 */
const changeBase = { changeId: z.string().min(1), actor: ActorSchema.optional() };
const ran = {
  command: z.string().min(1),
  exitCode: z.number().int(),
  durationMs: z.number().nonnegative(),
  /** The end of the combined output, truncated. */
  outputTail: z.string().optional(),
};

/**
 * What happens to an agent action that no policy rule lists. `ask`: the task
 * pauses for a person. `auto`: the agent's own safety check decides (see
 * policy.ts). Rules that say ask or deny hold either way.
 */
export const AutonomySchema = z.enum(['ask', 'auto']);
export type Autonomy = z.infer<typeof AutonomySchema>;

export const TaskCreatedSchema = z.object({
  type: z.literal('TaskCreated'),
  ...base,
  title: z.string().trim().min(1),
  prompt: z.string().optional(),
  repoPath: z.string().optional(),
  /** Chosen by the person who started the task. Absent (older logs) means `ask`. */
  autonomy: AutonomySchema.optional(),
  /**
   * The app this task builds, when it is an app build: approving it publishes
   * the merged files as a new version of that app. Not named appId, which
   * marks an app event.
   */
  forApp: z.string().min(1).optional(),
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
  /** Named system area the path maps to, or "unmapped". Absent only on events older than area mapping. */
  area: z.string().optional(),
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

/** The agent attempted an action the policy marks `ask`; the task is paused until someone decides. */
export const ApprovalRequestedSchema = z.object({
  type: z.literal('ApprovalRequested'),
  ...base,
  requestId: z.string().min(1),
  action: AgentActionSchema,
  /** The policy rule pattern that matched, or null when the policy default applied. */
  rule: z.string().nullable(),
  reason: z.string().optional(),
});

/** A person's answer to an ApprovalRequested. `actor` is who decided. */
export const ApprovalDecidedSchema = z.object({
  type: z.literal('ApprovalDecided'),
  ...base,
  requestId: z.string().min(1),
  decision: z.enum(['allow', 'deny']),
  note: z.string().optional(),
});

/**
 * An action was refused without anyone being asked: by a `deny` rule or, for
 * an action the policy leaves to the agent (`auto`), by the agent's own
 * safety check.
 */
export const ActionDeniedSchema = z.object({
  type: z.literal('ActionDenied'),
  ...base,
  action: AgentActionSchema,
  rule: z.string().nullable(),
  reason: z.string().optional(),
  /** What refused it. Absent (older logs) means the policy. */
  by: z.enum(['policy', 'agent']).optional(),
});

/** A person stopped the running agent. */
export const AgentInterruptedSchema = z.object({ type: z.literal('AgentInterrupted'), ...base });

/** A person sent the running agent a message mid-run. */
export const UserMessageSentSchema = z.object({
  type: z.literal('UserMessageSent'),
  ...base,
  text: z.string().trim().min(1),
});

/** A Change came into existence. `files` is what it touches at `headSha`, each tagged with its area. */
export const ChangeOpenedSchema = z.object({
  type: z.literal('ChangeOpened'),
  ...changeBase,
  ...ChangeSchema.shape,
  files: z.array(ChangeFileSchema),
});

/** New commits: the Change has a new head (and possibly base), and so a new set of files. */
export const ChangeHeadMovedSchema = z.object({
  type: z.literal('ChangeHeadMoved'),
  ...changeBase,
  baseSha: z.string().min(1),
  headSha: z.string().min(1),
  files: z.array(ChangeFileSchema),
});

/** The Change's commits reached its target branch. */
export const ChangeMergedSchema = z.object({
  type: z.literal('ChangeMerged'),
  ...changeBase,
  mergeSha: z.string().nullable(),
  into: z.string().optional(),
});

/** The Change ended without being merged. */
export const ChangeClosedSchema = z.object({ type: z.literal('ChangeClosed'), ...changeBase });

/** The author recorded a non-obvious choice behind the Change. */
export const DecisionMadeSchema = z.object({
  type: z.literal('DecisionMade'),
  ...changeBase,
  decisionId: z.string().min(1),
  /** The head the decision was recorded at. */
  headSha: z.string().min(1),
  summary: z.string().min(1),
  rationale: z.string().min(1),
  alternativesRejected: z.array(z.string()),
  areas: z.array(z.string()),
  files: z.array(z.string()),
});

/**
 * A person had part of a Change open: a file's diff, a decision, or the
 * summary. `target` is the file path, the decision id, or "summary", and
 * `headSha` is the head they were looking at. Records that it happened and
 * for how long; it does not judge.
 */
export const ReviewExposureSchema = z.object({
  type: z.literal('ReviewExposure'),
  ...changeBase,
  kind: ExposureKindSchema,
  target: z.string().min(1),
  headSha: z.string().min(1),
  durationMs: z.number().nonnegative(),
});

/** Someone approved the Change at `headSha`; `depth` is what they had looked at by then. */
export const ChangeApprovedSchema = z.object({
  type: z.literal('ChangeApproved'),
  ...changeBase,
  headSha: z.string().min(1),
  depth: ApprovalDepthSchema,
});

/*
 * Pull request events: facts observed on a forge by a read-only connector.
 * A pull request is one origin of a Change, so these carry the changeId of
 * the Change it maps to. People are forge logins here, not Proofdeck actors;
 * config maps one to the other.
 */

/** A pull request was seen for the first time. `repo` is "owner/name". */
export const PullRequestObservedSchema = z.object({
  type: z.literal('PullRequestObserved'),
  ...changeBase,
  repo: z.string().min(1),
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string().min(1),
  /** Login of the author. */
  author: z.string().min(1),
  baseRef: z.string().min(1),
  baseSha: z.string().min(1),
  headSha: z.string().min(1),
  draft: z.boolean().default(false),
});

export const PullRequestHeadChangedSchema = z.object({
  type: z.literal('PullRequestHeadChanged'),
  ...changeBase,
  baseSha: z.string().min(1),
  headSha: z.string().min(1),
});

/** A review was requested from `reviewer` (a login). */
export const ReviewRequestedSchema = z.object({
  type: z.literal('ReviewRequested'),
  ...changeBase,
  reviewer: z.string().min(1),
});

export const ReviewStateSchema = z.enum(['approved', 'changes_requested', 'commented', 'dismissed']);
export type ReviewState = z.infer<typeof ReviewStateSchema>;

/** `reviewer` (a login) submitted a review on the forge, against `headSha`. */
export const ReviewSubmittedSchema = z.object({
  type: z.literal('ReviewSubmitted'),
  ...changeBase,
  reviewId: z.string().min(1),
  reviewer: z.string().min(1),
  state: ReviewStateSchema,
  headSha: z.string().min(1),
});

/** The combined result of the forge's checks on `headSha` changed. */
export const CheckStatusChangedSchema = z.object({
  type: z.literal('CheckStatusChanged'),
  ...changeBase,
  headSha: z.string().min(1),
  status: z.enum(['pending', 'passing', 'failing']),
  total: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});

export const PullRequestMergedSchema = z.object({
  type: z.literal('PullRequestMerged'),
  ...changeBase,
  mergeSha: z.string().nullable(),
});

/** Closed without merging. */
export const PullRequestClosedSchema = z.object({ type: z.literal('PullRequestClosed'), ...changeBase });

/**
 * App events: about one generated mini-app. Never keyed to a task or a
 * change, so the key is `appId`; a build task is linked through `builtBy`.
 */
const appBase = { appId: z.string().min(1), actor: ActorSchema.optional() };

export const AppCreatedSchema = z.object({
  type: z.literal('AppCreated'),
  ...appBase,
  name: z.string().trim().min(1).max(100),
  /** What the person asked for, when the app came from a prompt. */
  prompt: z.string().optional(),
});

/**
 * A new version of the app's files was stored and made the active one. The
 * files themselves live in the bundle store under `bundleHash`, so the log
 * stays small; a bundle is never changed once stored.
 */
export const AppVersionPublishedSchema = z.object({
  type: z.literal('AppVersionPublished'),
  ...appBase,
  /** 1 for the first version, then one more than the last. */
  version: z.number().int().positive(),
  bundleHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** The file loaded first, relative to the bundle root. */
  entry: z.string().min(1),
  files: z.array(z.string().min(1)),
  /** The agent task and Change that produced this version, when it was built by one. */
  builtBy: z.object({ taskId: z.string().min(1), changeId: z.string().min(1).optional() }).optional(),
});

/** An earlier (or the latest) version became the one that runs. */
export const AppVersionActivatedSchema = z.object({
  type: z.literal('AppVersionActivated'),
  ...appBase,
  version: z.number().int().positive(),
});

export const AppRenamedSchema = z.object({
  type: z.literal('AppRenamed'),
  ...appBase,
  name: z.string().trim().min(1).max(100),
});

/** An approved build could not be published as a version: the files at its merge were not a valid app. */
export const AppPublishFailedSchema = z.object({
  type: z.literal('AppPublishFailed'),
  ...appBase,
  /** The approved build task. Not named taskId, which marks a task event. */
  buildTaskId: z.string().min(1),
  reason: z.string(),
});

/** Hidden from the app list. Its versions are kept, like everything in the log. */
export const AppArchivedSchema = z.object({ type: z.literal('AppArchived'), ...appBase });
export const AppRestoredSchema = z.object({ type: z.literal('AppRestored'), ...appBase });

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
  ApprovalRequestedSchema,
  ApprovalDecidedSchema,
  ActionDeniedSchema,
  AgentInterruptedSchema,
  UserMessageSentSchema,
  ChangeOpenedSchema,
  ChangeHeadMovedSchema,
  ChangeMergedSchema,
  ChangeClosedSchema,
  DecisionMadeSchema,
  ReviewExposureSchema,
  ChangeApprovedSchema,
  PullRequestObservedSchema,
  PullRequestHeadChangedSchema,
  ReviewRequestedSchema,
  ReviewSubmittedSchema,
  CheckStatusChangedSchema,
  PullRequestMergedSchema,
  PullRequestClosedSchema,
  AppCreatedSchema,
  AppVersionPublishedSchema,
  AppVersionActivatedSchema,
  AppPublishFailedSchema,
  AppRenamedSchema,
  AppArchivedSchema,
  AppRestoredSchema,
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
export type TaskEvent = Extract<Event, { taskId: string }>;
export type ChangeEvent = Extract<Event, { changeId: string }>;
export type AppEvent = Extract<Event, { appId: string }>;
export const isAppEvent = (event: Event): event is AppEvent => 'appId' in event;

const PULL_REQUEST_EVENT_TYPES = [
  'PullRequestObserved',
  'PullRequestHeadChanged',
  'ReviewRequested',
  'ReviewSubmitted',
  'CheckStatusChanged',
  'PullRequestMerged',
  'PullRequestClosed',
] as const;
export type PullRequestEvent = Extract<Event, { type: (typeof PULL_REQUEST_EVENT_TYPES)[number] }>;
export const isPullRequestEvent = (event: Event): event is PullRequestEvent =>
  (PULL_REQUEST_EVENT_TYPES as readonly string[]).includes(event.type);

/** The id of the Change a pull request maps to. Deterministic, so a connector needs no memory to know it. */
export const pullRequestChangeId = (repo: string, number: number): string => `pr:${repo}#${number}`;
/** The origin ref of that Change. */
export const pullRequestRef = (repo: string, number: number): string => `${repo}#${number}`;

/** The task, change or app an event is about. The log indexes events by this. */
export const subjectOf = (event: EventInput): string =>
  'taskId' in event ? event.taskId : 'appId' in event ? event.appId : event.changeId;
