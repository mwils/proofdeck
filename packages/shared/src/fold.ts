import { isAppEvent, isPullRequestEvent } from './events';
import type {
  Actor,
  AppEvent,
  AgentAction,
  Autonomy,
  ApprovalDepth,
  ChangeEvent,
  ChangeFile,
  PullRequestEvent,
  ReviewState,
  ChangeOrigin,
  Event,
  ExposureKind,
  Report,
  TaskEvent,
  TaskStatus,
} from './events';

export interface PendingApproval {
  requestId: string;
  action: AgentAction;
  rule: string | null;
  reason: string | null;
  requestedAt: string;
}

export interface TaskState {
  id: string;
  title: string;
  prompt: string;
  repoPath: string | null;
  /** `auto`: actions no policy rule lists are left to the agent's own safety check instead of a person. */
  autonomy: Autonomy;
  /** The app this task builds, if it is an app build. */
  forApp: string | null;
  status: TaskStatus;
  statusReason: string | null;
  createdAt: string;
  updatedAt: string;
  /** seq of the last event that touched this task. */
  lastSeq: number;

  branch: string | null;
  baseBranch: string | null;
  baseCommit: string | null;
  /** null before the worktree exists and again after it is removed. */
  worktreePath: string | null;
  headCommit: string | null;
  sessionId: string | null;

  /** Completed agent turns. */
  runs: number;
  /** Report from the latest completed turn. */
  report: Report | null;
  lastOutput: string | null;
  outputChunks: number;
  commandsRun: number;
  commandsFailed: number;
  filesEdited: number;

  mergeCommit: string | null;
  mergeError: string | null;
  /** An approval is recorded and its merge has neither landed nor failed yet. */
  merging: boolean;

  /** Approval requests nobody has answered yet, oldest first. */
  pendingApprovals: PendingApproval[];

  /** The Changes this task has produced, oldest first. Comprehension is tracked on those, not here. */
  changeIds: string[];
}

export interface DecisionRecord {
  id: string;
  headSha: string;
  summary: string;
  rationale: string;
  alternativesRejected: string[];
  areas: string[];
  files: string[];
}

export interface ExposureRecord {
  kind: ExposureKind;
  target: string;
  actor: Actor | null;
  durationMs: number;
  /** The head the person was looking at. */
  headSha: string;
  /**
   * For file diffs: the content version that was on screen, looked up from
   * the head it was viewed at. null when that head is not one this Change
   * has had, in which case the view cannot be tied to any version.
   */
  version: string | null;
}

export interface ApprovalRecord {
  actor: Actor | null;
  headSha: string;
  depth: ApprovalDepth;
}

export interface ChangeState {
  id: string;
  repo: string;
  baseSha: string;
  headSha: string;
  origin: ChangeOrigin;
  status: 'open' | 'merged' | 'closed';
  openedAt: string;
  updatedAt: string;
  lastSeq: number;

  /** Files the Change touches at its current head, each with its area. */
  files: ChangeFile[];
  /** For every head this Change has had: the content version of each file it touched then. */
  versionsByHead: Record<string, Record<string, string>>;
  decisions: DecisionRecord[];
  exposures: ExposureRecord[];
  approvals: ApprovalRecord[];
}

/** A pull request as last observed on its forge. Keyed by the id of the Change it maps to. */
export interface PullRequestState {
  changeId: string;
  /** "owner/name". */
  repo: string;
  number: number;
  title: string;
  url: string;
  /** Login of the author. */
  author: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
  draft: boolean;
  status: 'open' | 'merged' | 'closed';
  /** Logins with an outstanding review request. Submitting a review clears that reviewer's request. */
  reviewRequested: string[];
  reviews: { reviewId: string; reviewer: string; state: ReviewState; headSha: string }[];
  /** The forge's combined check result, for the head it was reported on. */
  checks: { headSha: string; status: 'pending' | 'passing' | 'failing'; total: number; failed: number } | null;
  observedAt: string;
  updatedAt: string;
}

export interface AppVersionRecord {
  version: number;
  bundleHash: string;
  entry: string;
  files: string[];
  publishedAt: string;
  actor: Actor | null;
  builtBy: { taskId: string; changeId: string | null } | null;
}

/** A generated mini-app. Its files live in the bundle store; this is what the log says about them. */
export interface AppState {
  id: string;
  name: string;
  prompt: string | null;
  createdAt: string;
  updatedAt: string;
  lastSeq: number;
  /** Oldest first. */
  versions: AppVersionRecord[];
  /** The version that runs; null until one is published. */
  activeVersion: number | null;
  /** The last approved build that could not be published, until a version is published after it. */
  publishFailure: { taskId: string; reason: string } | null;
  archived: boolean;
}

export interface State {
  tasks: Record<string, TaskState>;
  changes: Record<string, ChangeState>;
  pullRequests: Record<string, PullRequestState>;
  apps: Record<string, AppState>;
  /** seq of the last event folded in; 0 when empty. */
  lastSeq: number;
}

export const initialState: State = { tasks: {}, changes: {}, pullRequests: {}, apps: {}, lastSeq: 0 };

/** A comparable name for a file's content at some head. A deleted file has a version too. */
export const versionOf = (file: ChangeFile): string => file.blob ?? 'deleted';

const versions = (files: ChangeFile[]) => Object.fromEntries(files.map((file) => [file.path, versionOf(file)]));

function created(event: Extract<Event, { type: 'TaskCreated' }>): TaskState {
  return {
    id: event.taskId,
    title: event.title,
    prompt: event.prompt ?? event.title,
    repoPath: event.repoPath ?? null,
    autonomy: event.autonomy ?? 'ask',
    forApp: event.forApp ?? null,
    status: 'queued',
    statusReason: null,
    createdAt: event.ts,
    updatedAt: event.ts,
    lastSeq: event.seq,
    branch: null,
    baseBranch: null,
    baseCommit: null,
    worktreePath: null,
    headCommit: null,
    sessionId: null,
    runs: 0,
    report: null,
    lastOutput: null,
    outputChunks: 0,
    commandsRun: 0,
    commandsFailed: 0,
    filesEdited: 0,
    mergeCommit: null,
    mergeError: null,
    merging: false,
    pendingApprovals: [],
    changeIds: [],
  };
}

/** What a task event changes on a task that already exists. */
function changeTask(task: TaskState, event: TaskEvent): Partial<TaskState> {
  switch (event.type) {
    case 'TaskCreated':
      return {};
    case 'TaskStatusChanged':
      // A merge only happens while the task sits in review, so any status change ends it.
      return { status: event.status, statusReason: event.reason ?? null, merging: false };
    case 'WorktreeCreated':
      return {
        worktreePath: event.worktreePath,
        branch: event.branch,
        baseBranch: event.baseBranch,
        baseCommit: event.baseCommit,
      };
    case 'WorktreeRemoved':
      return { worktreePath: null };
    case 'AgentSessionStarted':
      return { sessionId: event.sessionId };
    case 'AgentOutput':
      return { outputChunks: task.outputChunks + 1, lastOutput: event.text };
    case 'FileEdited':
      return { filesEdited: task.filesEdited + 1 };
    case 'CommandRan':
      return {
        commandsRun: task.commandsRun + 1,
        commandsFailed: task.commandsFailed + (event.exitCode === 0 ? 0 : 1),
      };
    case 'RunCompleted':
      return { runs: task.runs + 1, report: event.report, headCommit: event.headCommit };
    case 'TaskMerged':
      return { mergeCommit: event.commit, mergeError: null, merging: false };
    case 'MergeFailed':
      return { mergeError: event.reason, merging: false };
    case 'ReviewApproved':
      return { mergeError: null, merging: true };
    case 'ChangesRequested':
      return { mergeError: null };
    case 'ApprovalRequested':
      return {
        pendingApprovals: [
          ...task.pendingApprovals,
          {
            requestId: event.requestId,
            action: event.action,
            rule: event.rule,
            reason: event.reason ?? null,
            requestedAt: event.ts,
          },
        ],
      };
    case 'ApprovalDecided':
      return { pendingApprovals: task.pendingApprovals.filter((p) => p.requestId !== event.requestId) };
    case 'CheckRan':
    case 'TaskDiscarded':
    case 'ActionDenied':
    case 'AgentInterrupted':
    case 'UserMessageSent':
      return {};
  }
}

function opened(event: Extract<Event, { type: 'ChangeOpened' }>): ChangeState {
  return {
    id: event.changeId,
    repo: event.repo,
    baseSha: event.baseSha,
    headSha: event.headSha,
    origin: event.origin,
    status: 'open',
    openedAt: event.ts,
    updatedAt: event.ts,
    lastSeq: event.seq,
    files: event.files,
    versionsByHead: { [event.headSha]: versions(event.files) },
    decisions: [],
    exposures: [],
    approvals: [],
  };
}

function observed(event: Extract<Event, { type: 'PullRequestObserved' }>): PullRequestState {
  return {
    changeId: event.changeId,
    repo: event.repo,
    number: event.number,
    title: event.title,
    url: event.url,
    author: event.author,
    baseRef: event.baseRef,
    baseSha: event.baseSha,
    headSha: event.headSha,
    draft: event.draft,
    status: 'open',
    reviewRequested: [],
    reviews: [],
    checks: null,
    observedAt: event.ts,
    updatedAt: event.ts,
  };
}

/** What a pull request event changes on a pull request that has been observed. */
function changePullRequest(pr: PullRequestState, event: PullRequestEvent): Partial<PullRequestState> {
  switch (event.type) {
    case 'PullRequestObserved':
      return {};
    case 'PullRequestHeadChanged':
      return { headSha: event.headSha, baseSha: event.baseSha };
    case 'ReviewRequested':
      return pr.reviewRequested.includes(event.reviewer) ? {} : { reviewRequested: [...pr.reviewRequested, event.reviewer] };
    case 'ReviewSubmitted':
      return {
        reviewRequested: pr.reviewRequested.filter((login) => login !== event.reviewer),
        reviews: [...pr.reviews, { reviewId: event.reviewId, reviewer: event.reviewer, state: event.state, headSha: event.headSha }],
      };
    case 'CheckStatusChanged':
      return { checks: { headSha: event.headSha, status: event.status, total: event.total, failed: event.failed } };
    case 'PullRequestMerged':
      return { status: 'merged' };
    case 'PullRequestClosed':
      return { status: 'closed' };
  }
}

/** What a change event changes on a Change that already exists. */
function changeChange(change: ChangeState, event: Exclude<ChangeEvent, PullRequestEvent>): Partial<ChangeState> {
  switch (event.type) {
    case 'ChangeOpened':
      return {};
    case 'ChangeHeadMoved':
      return {
        baseSha: event.baseSha,
        headSha: event.headSha,
        files: event.files,
        versionsByHead: { ...change.versionsByHead, [event.headSha]: versions(event.files) },
      };
    case 'ChangeMerged':
      return { status: 'merged' };
    case 'ChangeClosed':
      return { status: 'closed' };
    case 'DecisionMade':
      return {
        decisions: [
          ...change.decisions,
          {
            id: event.decisionId,
            headSha: event.headSha,
            summary: event.summary,
            rationale: event.rationale,
            alternativesRejected: event.alternativesRejected,
            areas: event.areas,
            files: event.files,
          },
        ],
      };
    case 'ReviewExposure':
      return {
        exposures: [
          ...change.exposures,
          {
            kind: event.kind,
            target: event.target,
            actor: event.actor ?? null,
            durationMs: event.durationMs,
            headSha: event.headSha,
            version: event.kind === 'file_diff' ? (change.versionsByHead[event.headSha]?.[event.target] ?? null) : null,
          },
        ],
      };
    case 'ChangeApproved':
      return {
        approvals: [...change.approvals, { actor: event.actor ?? null, headSha: event.headSha, depth: event.depth }],
      };
  }
}

/** What an app event changes on an app that already exists. */
function changeApp(app: AppState, event: AppEvent): Partial<AppState> {
  switch (event.type) {
    case 'AppCreated':
      return {};
    case 'AppVersionPublished':
      // Versions are numbered by the writer; one that does not follow the last is a stale write and is ignored.
      if (event.version !== (app.versions.at(-1)?.version ?? 0) + 1) return {};
      return {
        versions: [
          ...app.versions,
          {
            version: event.version,
            bundleHash: event.bundleHash,
            entry: event.entry,
            files: event.files,
            publishedAt: event.ts,
            actor: event.actor ?? null,
            builtBy: event.builtBy ? { taskId: event.builtBy.taskId, changeId: event.builtBy.changeId ?? null } : null,
          },
        ],
        activeVersion: event.version,
        publishFailure: null,
      };
    case 'AppPublishFailed':
      return { publishFailure: { taskId: event.buildTaskId, reason: event.reason } };
    case 'AppVersionActivated':
      return app.versions.some((v) => v.version === event.version) ? { activeVersion: event.version } : {};
    case 'AppRenamed':
      return { name: event.name };
    case 'AppArchived':
      return { archived: true };
    case 'AppRestored':
      return { archived: false };
  }
}

function createdApp(event: Extract<Event, { type: 'AppCreated' }>): AppState {
  return {
    id: event.appId,
    name: event.name,
    prompt: event.prompt ?? null,
    createdAt: event.ts,
    updatedAt: event.ts,
    lastSeq: event.seq,
    versions: [],
    activeVersion: null,
    publishFailure: null,
    archived: false,
  };
}

/**
 * Fold one event into state. Pure, and idempotent on seq: an event at or
 * below state.lastSeq returns the same state object, so a replayed or
 * re-delivered event can never be applied twice.
 */
export function applyEvent(state: State, event: Event): State {
  if (event.seq <= state.lastSeq) return state;
  const stamp = { updatedAt: event.ts, lastSeq: event.seq };
  let { tasks, changes, pullRequests, apps } = state;

  if (isAppEvent(event)) {
    const existing = apps[event.appId];
    const app = existing
      ? { ...existing, ...changeApp(existing, event), ...stamp }
      : event.type === 'AppCreated'
        ? createdApp(event)
        : undefined;
    if (app) apps = { ...apps, [app.id]: app };
  } else if ('taskId' in event) {
    const existing = tasks[event.taskId];
    // A second TaskCreated for the same id does not overwrite the first.
    const task = existing
      ? { ...existing, ...changeTask(existing, event), ...stamp }
      : event.type === 'TaskCreated'
        ? created(event)
        : undefined;
    if (task) tasks = { ...tasks, [task.id]: task };
  } else if (isPullRequestEvent(event)) {
    const existing = pullRequests[event.changeId];
    const pr = existing
      ? { ...existing, ...changePullRequest(existing, event), updatedAt: event.ts }
      : event.type === 'PullRequestObserved'
        ? observed(event)
        : undefined;
    if (pr) pullRequests = { ...pullRequests, [pr.changeId]: pr };
  } else {
    const existing = changes[event.changeId];
    const change = existing
      ? { ...existing, ...changeChange(existing, event), ...stamp }
      : event.type === 'ChangeOpened'
        ? opened(event)
        : undefined;
    if (change) changes = { ...changes, [change.id]: change };

    // A task keeps a list of the Changes it produced; that is the only link from task to change.
    if (event.type === 'ChangeOpened' && !existing && event.origin.kind === 'task') {
      const task = tasks[event.origin.ref];
      if (task) tasks = { ...tasks, [task.id]: { ...task, changeIds: [...task.changeIds, event.changeId] } };
    }
  }

  return { tasks, changes, pullRequests, apps, lastSeq: event.seq };
}

export function fold(events: Iterable<Event>, from: State = initialState): State {
  let state = from;
  for (const event of events) state = applyEvent(state, event);
  return state;
}
