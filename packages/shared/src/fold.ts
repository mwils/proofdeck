import type { Event, Report, TaskStatus } from './events';

export interface TaskState {
  id: string;
  title: string;
  prompt: string;
  repoPath: string | null;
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
}

export interface State {
  tasks: Record<string, TaskState>;
  /** seq of the last event folded in; 0 when empty. */
  lastSeq: number;
}

export const initialState: State = { tasks: {}, lastSeq: 0 };

function created(event: Extract<Event, { type: 'TaskCreated' }>): TaskState {
  return {
    id: event.taskId,
    title: event.title,
    prompt: event.prompt ?? event.title,
    repoPath: event.repoPath ?? null,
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
  };
}

/** What an event changes on a task that already exists. */
function change(task: TaskState, event: Event): Partial<TaskState> {
  switch (event.type) {
    case 'TaskCreated':
      return {};
    case 'TaskStatusChanged':
      return { status: event.status, statusReason: event.reason ?? null };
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
      return { mergeCommit: event.commit, mergeError: null };
    case 'MergeFailed':
      return { mergeError: event.reason };
    case 'ReviewApproved':
    case 'ChangesRequested':
      return { mergeError: null };
    case 'CheckRan':
    case 'TaskDiscarded':
      return {};
  }
}

/**
 * Fold one event into state. Pure, and idempotent on seq: an event at or
 * below state.lastSeq returns the same state object, so a replayed or
 * re-delivered event can never be applied twice.
 */
export function applyEvent(state: State, event: Event): State {
  if (event.seq <= state.lastSeq) return state;

  const existing = state.tasks[event.taskId];
  let task: TaskState | undefined;
  if (existing) {
    // A second TaskCreated for the same id does not overwrite the first.
    task = { ...existing, ...change(existing, event), updatedAt: event.ts, lastSeq: event.seq };
  } else if (event.type === 'TaskCreated') {
    task = created(event);
  }

  return {
    tasks: task ? { ...state.tasks, [task.id]: task } : state.tasks,
    lastSeq: event.seq,
  };
}

export function fold(events: Iterable<Event>, from: State = initialState): State {
  let state = from;
  for (const event of events) state = applyEvent(state, event);
  return state;
}
