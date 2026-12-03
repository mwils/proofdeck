import { z } from 'zod';
import { EventInputSchema, EventSchema, type AgentAction, type Event, type EventType } from './events';

/*
 * The event log is the audit trail. These are the query and page shapes for
 * reading it filtered, plus the plain-English line each event shows as.
 */

export const AUDIT_PATH = '/audit';

/** Derived from the event union itself, so a new event type appears here without anyone remembering to add it. */
export const EVENT_TYPES: readonly EventType[] = EventInputSchema.options.map((option) => option.shape.type.value);

const EventTypeSchema = z.enum(EVENT_TYPES as [EventType, ...EventType[]]);

/** Actor filter value that selects events written before `actor` existed. */
export const UNKNOWN_ACTOR = 'unknown';

/** `taskId` matches the event's subject: a task id or a change id. */
/** Query string of GET /audit. All filters optional and combined with AND. */
export const AuditQuerySchema = z.object({
  taskId: z.string().min(1).optional(),
  /** Exact match; the literal 'unknown' selects events with no actor. */
  actor: z.string().min(1).optional(),
  type: EventTypeSchema.optional(),
  /** Page backwards: only events with seq < beforeSeq. */
  beforeSeq: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type AuditQuery = z.infer<typeof AuditQuerySchema>;
export type AuditQueryInput = z.input<typeof AuditQuerySchema>;

export const AuditPageSchema = z.object({
  /** Newest first. */
  events: z.array(EventSchema),
  /** True when older matching events exist beyond this page. */
  hasMore: z.boolean(),
  /** Every distinct actor in the whole log ('unknown' included if any event lacks one), sorted. For the filter control. */
  actors: z.array(z.string()),
});
export type AuditPage = z.infer<typeof AuditPageSchema>;

const QUERY_KEYS = ['taskId', 'actor', 'type', 'beforeSeq', 'limit'] as const;

/** Serialise a query for the URL, omitting unset fields. No leading '?'. */
export function auditQueryString(query: AuditQueryInput): string {
  // Built by hand because shared also runs where URLSearchParams is not in the type environment.
  const parts: string[] = [];
  for (const key of QUERY_KEYS) {
    // Coerced fields have an `unknown` input type; only strings and numbers belong in a URL.
    const value: unknown = query[key];
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    if (value === '') continue;
    parts.push(`${key}=${encodeURIComponent(value)}`);
  }
  return parts.join('&');
}

const MAX_TEXT = 120;

/** One line, so free text cannot break a table row; long text is cut to keep rows scannable. */
function clip(text: string, max = MAX_TEXT): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

const quoted = (text: string) => `"${clip(text)}"`;
const code = (command: string) => `\`${clip(command)}\``;
const short = (commit: string) => commit.slice(0, 7);
const withReason = (line: string, reason: string | null | undefined) =>
  reason ? `${line} (${clip(reason)})` : line;

/** "to run `x`" / "denied running `x`": the same action read as a verb or a gerund. */
function actionPhrase(action: AgentAction, form: 'verb' | 'gerund'): string {
  const verb = form === 'verb';
  switch (action.kind) {
    case 'shell':
      return `${verb ? 'run' : 'running'} ${code(action.command)}`;
    case 'file':
      return action.access === 'write'
        ? `${verb ? 'write' : 'writing'} ${clip(action.path)}`
        : `${verb ? 'read' : 'reading'} ${clip(action.path)}`;
    case 'network':
      return `${verb ? 'fetch' : 'fetching'} ${clip(action.url)}`;
  }
}

/** One plain-English line saying what happened, for a table row. The actor is shown separately. */
export function describeEvent(event: Event): string {
  switch (event.type) {
    case 'TaskCreated':
      return `Created ${event.forApp ? 'an app build' : 'task'} ${quoted(event.title)}${event.autonomy === 'auto' ? ' in auto mode' : ''}`;
    case 'TaskStatusChanged':
      return withReason(`Status changed to ${event.status.replace(/_/g, ' ')}`, event.reason);
    case 'WorktreeCreated':
      return `Created worktree on branch ${event.branch} from ${event.baseBranch} at ${short(event.baseCommit)}`;
    case 'WorktreeRemoved':
      return 'Removed the worktree';
    case 'AgentSessionStarted':
      return `Started agent session ${event.sessionId}`;
    case 'AgentOutput':
      return event.stream === 'stdout'
        ? `Agent said: ${quoted(event.text)}`
        : `Agent process error: ${quoted(event.text)}`;
    case 'FileEdited': {
      const verb = { create: 'Created', modify: 'Edited', delete: 'Deleted' }[event.kind];
      return `${verb} ${event.path}`;
    }
    case 'CommandRan':
      return `Ran ${code(event.command)} (exit ${event.exitCode})`;
    case 'CheckRan': {
      const label = event.phase === 'setup' ? `Setup ${code(event.command)}` : `Check ${code(event.command)} ${event.phase} the run`;
      const outcome = event.exitCode === 0 ? 'passed' : 'failed';
      const detail = event.counts
        ? ` (${event.counts.passed} passed, ${event.counts.failed} failed)`
        : event.exitCode === 0
          ? ''
          : ` (exit ${event.exitCode})`;
      return `${label}: ${outcome}${detail}`;
    }
    case 'RunCompleted':
      return event.report
        ? `Finished a run: ${quoted(event.report.summary)}`
        : 'Finished a run without a valid report';
    case 'ReviewApproved':
      return 'Approved the review';
    case 'ChangesRequested':
      return `Requested changes: ${quoted(event.message)}`;
    case 'TaskDiscarded':
      return 'Discarded the task';
    case 'TaskMerged':
      return `Merged ${short(event.commit)} into ${event.into}`;
    case 'MergeFailed':
      return `Merge failed: ${clip(event.reason)}`;
    case 'ApprovalRequested':
      return withReason(`Asked for approval to ${actionPhrase(event.action, 'verb')}`, event.reason);
    case 'ApprovalDecided': {
      const line = event.decision === 'allow' ? 'Allowed approval request' : 'Denied approval request';
      return event.note ? `${line}: ${quoted(event.note)}` : line;
    }
    case 'ActionDenied':
      return withReason(
        `${event.by === 'agent' ? "The agent's own safety check refused" : 'Policy denied'} ${actionPhrase(event.action, 'gerund')}`,
        event.reason,
      );
    case 'AgentInterrupted':
      return 'Interrupted the agent';
    case 'UserMessageSent':
      return `Sent the agent a message: ${quoted(event.text)}`;
    case 'ChangeOpened':
      return `Opened a change from ${event.origin.kind === 'task' ? 'a task' : `pull request ${event.origin.ref}`}: ${event.files.length} files at ${event.headSha.slice(0, 8)}`;
    case 'ChangeHeadMoved':
      return `Change moved to ${event.headSha.slice(0, 8)}: ${event.files.length} files`;
    case 'ChangeMerged':
      return `Change merged${event.into ? ` into ${event.into}` : ''}`;
    case 'ChangeClosed':
      return 'Change closed without merging';
    case 'DecisionMade':
      return `Decided: ${quoted(event.summary)}`;
    case 'ReviewExposure': {
      const what = event.kind === 'file_diff' ? `the diff of ${event.target}` : event.kind === 'decision' ? `decision ${event.target}` : 'the summary';
      return `Had ${what} open for ${Math.round(event.durationMs / 1000)}s at ${event.headSha.slice(0, 8)}`;
    }
    case 'ChangeApproved': {
      const viewed = event.depth.files.filter((file) => file.state === 'viewed').length;
      return `Approved at ${event.headSha.slice(0, 8)} having opened ${viewed} of ${event.depth.files.length} files`;
    }
    case 'PullRequestObserved':
      return `Saw pull request ${event.repo}#${event.number} by ${event.author}: ${quoted(event.title)}`;
    case 'PullRequestHeadChanged':
      return `Pull request moved to ${event.headSha.slice(0, 8)}`;
    case 'ReviewRequested':
      return `Review requested from ${event.reviewer}`;
    case 'ReviewSubmitted':
      return `${event.reviewer} reviewed on the forge: ${event.state.replace('_', ' ')} at ${event.headSha.slice(0, 8)}`;
    case 'CheckStatusChanged':
      return `Checks ${event.status} at ${event.headSha.slice(0, 8)} (${event.failed} of ${event.total} failed)`;
    case 'PullRequestMerged':
      return 'Pull request merged';
    case 'PullRequestClosed':
      return 'Pull request closed without merging';
    case 'AppCreated':
      return `Created app ${quoted(event.name)}`;
    case 'AppVersionPublished':
      return `Published version ${event.version} of the app (${event.files.length} ${event.files.length === 1 ? 'file' : 'files'}${event.builtBy ? ', built by a task' : ''})`;
    case 'AppPublishFailed':
      return `Could not publish the approved build: ${clip(event.reason)}`;
    case 'AppVersionActivated':
      return `Switched the app to version ${event.version}`;
    case 'AppRenamed':
      return `Renamed the app to ${quoted(event.name)}`;
    case 'AppArchived':
      return 'Archived the app';
    case 'AppRestored':
      return 'Restored the app';
  }
}
