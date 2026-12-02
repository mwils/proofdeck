import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import {
  AGENT_ACTOR,
  DAEMON_ACTOR,
  DEFAULT_POLICY,
  POLICY_PATH,
  applyEvent,
  approvalDepth,
  areaFor,
  decisionGaps,
  evaluatePolicy,
  fold,
  parsePolicy,
  policyUsesAuto,
  type Actor,
  type AgentAction,
  type AgentReport,
  type AreaMap,
  type ChangeFile,
  type ChangeState,
  type CreateTaskCommand,
  type DecideApprovalCommand,
  type CreateTaskResult,
  type Event,
  type EventInput,
  type Policy,
  type RecordExposureCommand,
  type State,
  type TaskState,
  type TaskStatus,
  withAutoDefault,
} from '@proofdeck/shared';
import type { AgentRunner, Authorization, CreateRunner } from './agentRunner';
import type { EventStore } from './eventStore';
import { checkedOutAt, git, gitTry, identityArgs } from './git';
import { loadRepoConfig, loadRepoConfigAt, REPO_CONFIG_PATH } from './repoConfig';
import { decisionsReminder, parseReport, REPORT_INSTRUCTIONS, REPORT_REMINDER } from './report';
import { describeChange } from './review';
import { parseTestCounts, runShell } from './shell';

/** A command that cannot be carried out; `status` is the HTTP status to answer with. */
export class TaskError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

export interface TaskManagerOptions {
  store: EventStore;
  /** Called once per task; the runner then serves every turn of that task. */
  createRunner: CreateRunner;
  /** Directory that holds one worktree per task. Kept outside any user repository. */
  worktreeRoot: string;
  /** Limit for each setup or check command. Default 10 minutes. */
  checkTimeoutMs?: number;
}

const DAEMON = DAEMON_ACTOR;
const AGENT = AGENT_ACTOR;

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function titleFrom(prompt: string): string {
  const line = prompt.split('\n').find((candidate) => candidate.trim() !== '')?.trim() ?? prompt;
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

function slug(title: string): string {
  const cleaned = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 40).replace(/-+$/, '') || 'task';
}

interface TurnOutcome {
  /** The agent's final message, or null if the turn ended without one. */
  text: string | null;
  error: string | null;
}

/**
 * Owns the life of every task: worktree, agent turns, evidence, and the
 * review actions. Everything it does is recorded by appending events; its
 * in-memory state is only the fold of the log plus handles to live processes.
 */
export class TaskManager {
  private current: State;
  private readonly store: EventStore;
  private readonly runners = new Map<string, AgentRunner>();
  /** The in-flight background work of each task, if any. */
  private readonly active = new Map<string, Promise<void>>();
  private readonly discarding = new Set<string>();
  /** Tasks a person interrupted, and who did it, until the turn winds down. */
  private readonly interrupted = new Map<string, Actor>();
  /** Agents blocked on a person's decision, by approval request id. */
  private readonly waiting = new Map<string, { taskId: string; resolve: (answer: Authorization) => void }>();
  private readonly policies = new Map<string, Policy>();
  private readonly areaMaps = new Map<string, AreaMap>();
  /** Serialises git operations that write to a repository's shared metadata. */
  private readonly repoLocks = new Map<string, Promise<unknown>>();
  private readonly unsubscribe: () => void;

  constructor(private readonly options: TaskManagerOptions) {
    this.store = options.store;
    this.current = fold(this.store.read());
    this.unsubscribe = this.store.subscribe((event) => {
      this.current = applyEvent(this.current, event);
    });
  }

  get state(): State {
    return this.current;
  }

  task(taskId: string): TaskState {
    const task = this.current.tasks[taskId];
    if (!task) throw new TaskError(404, `no task ${taskId}`);
    return task;
  }

  /**
   * Call once at startup. A task recorded as in progress has no process
   * behind it after a restart, so say so in the log rather than leave it
   * looking alive. It can be continued with request-changes or discarded.
   */
  recover(): void {
    for (const task of Object.values(this.current.tasks)) {
      const inProgress = task.status === 'queued' || task.status === 'running' || task.status === 'awaiting_approval';
      if (inProgress) {
        // The agent that asked is gone; close its questions so they do not linger as answerable.
        this.settleApprovals(task.id, DAEMON, 'The daemon restarted before this was decided.');
        this.append({
          type: 'TaskStatusChanged',
          taskId: task.id,
          status: 'failed',
          reason: 'The daemon restarted while this task was in progress.',
          actor: DAEMON,
        });
      } else if (task.mergeCommit && task.status !== 'done' && task.status !== 'discarded') {
        // The merge landed and was recorded, but the daemon stopped before the
        // rest of the approval was: the task was never marked done and its
        // worktree was never removed. Finish it, rather than leave a merged
        // task looking unreviewed and answering every approve with an error.
        const merged = task;
        this.launch(task.id, () => this.completeMerge(merged, task.mergeCommit!, task.baseBranch ?? undefined));
      } else if (task.merging) {
        // The merge was cut off part-way. Say so, so the task does not look like it is merging forever.
        this.append({
          type: 'MergeFailed',
          taskId: task.id,
          reason: `The daemon restarted during the merge. Check whether ${task.baseBranch ?? 'the base branch'} already has this work before approving again.`,
          actor: DAEMON,
        });
      }
    }
  }

  /** Resolves when no task has background work in flight. */
  async idle(): Promise<void> {
    while (this.active.size > 0) await Promise.allSettled([...this.active.values()]);
  }

  /** Interrupts every running agent and waits for the work to wind down. */
  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.runners.values()].map((runner) => runner.interrupt()));
    await this.idle();
    this.unsubscribe();
  }

  // ── Commands ────────────────────────────────────────────────────────────

  /**
   * `extra.forApp` marks the task as a build of that app. It is not part of
   * the HTTP command: only the daemon's own app builds set it.
   */
  async createTask(command: CreateTaskCommand, actor: Actor, extra: { forApp?: string } = {}): Promise<CreateTaskResult> {
    const isDirectory = await stat(command.repoPath).then(
      (info) => info.isDirectory(),
      () => false,
    );
    if (!isDirectory) throw new TaskError(400, `${command.repoPath} is not a directory`);

    const top = await gitTry(command.repoPath, ['rev-parse', '--show-toplevel']);
    if (top.code !== 0) throw new TaskError(400, `${command.repoPath} is not inside a git repository`);
    const repoPath = top.stdout.trim();
    if ((await gitTry(repoPath, ['rev-parse', '--verify', '--quiet', 'HEAD'])).code !== 0) {
      throw new TaskError(400, 'The repository has no commits yet');
    }
    const head = await gitTry(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (head.code !== 0) {
      throw new TaskError(400, 'The repository is on a detached HEAD; check out a branch first');
    }
    const baseBranch = head.stdout.trim();

    const taskId = randomUUID();
    const title = titleFrom(command.prompt);
    const event = this.append({
      type: 'TaskCreated',
      taskId,
      title,
      prompt: command.prompt,
      repoPath,
      ...(command.autonomy === 'auto' ? { autonomy: 'auto' as const } : {}),
      ...(extra.forApp ? { forApp: extra.forApp } : {}),
      actor,
    });
    this.launch(taskId, () => this.firstRun(taskId, repoPath, baseBranch, title, command.prompt));
    return { taskId, seq: event.seq };
  }

  /** Send the reviewer's message to the same agent session and run another turn. */
  requestChanges(taskId: string, message: string, actor: Actor): void {
    const task = this.task(taskId);
    if (task.status !== 'needs_review' && task.status !== 'failed') {
      throw new TaskError(409, `Cannot request changes on a task that is ${task.status}`);
    }
    if (task.merging) throw new TaskError(409, 'This task is being merged');
    if (!task.worktreePath) throw new TaskError(409, 'This task has no worktree to work in');
    if (this.active.has(taskId)) throw new TaskError(409, 'The task is still busy');

    this.append({ type: 'ChangesRequested', taskId, message, actor });
    this.append({ type: 'TaskStatusChanged', taskId, status: 'running', actor: DAEMON });
    this.launch(taskId, () => this.agentTurn(taskId, message));
  }

  /** Merge the task branch into the branch it was started from. */
  async approve(taskId: string, actor: Actor): Promise<void> {
    const task = this.task(taskId);
    if (task.status !== 'needs_review') {
      throw new TaskError(409, `Cannot approve a task that is ${task.status}`);
    }
    if (task.merging) throw new TaskError(409, 'This task is already being merged');
    const { repoPath, baseBranch, headCommit } = task;
    if (!repoPath || !baseBranch || !headCommit) throw new TaskError(409, 'This task has nothing to merge');

    this.append({ type: 'ReviewApproved', taskId, actor });
    // What this approver had opened beforehand, recorded against the Change. A fact; it does not gate the approval.
    const change = this.openChange(task);
    if (change) {
      this.append({
        type: 'ChangeApproved',
        changeId: change.id,
        headSha: change.headSha,
        depth: approvalDepth(change, actor.id),
        actor,
      });
    }
    let commit: string;
    try {
      commit = await this.withRepoLock(repoPath, () => this.merge(task, repoPath, baseBranch, headCommit));
    } catch (error) {
      const reason = errorMessage(error);
      this.append({ type: 'MergeFailed', taskId, reason, actor: DAEMON });
      throw new TaskError(409, reason);
    }
    this.append({ type: 'TaskMerged', taskId, commit, into: baseBranch, actor: DAEMON });
    await this.completeMerge(task, commit, baseBranch);
  }

  /**
   * Everything that follows a merge landing: the Change is merged, the task
   * is done, the worktree goes. Also run at startup for a task whose merge
   * was recorded but whose approval was cut off before it got this far.
   */
  private async completeMerge(task: TaskState, commit: string, into: string | undefined): Promise<void> {
    const change = this.openChange(task);
    if (change) {
      this.append({ type: 'ChangeMerged', changeId: change.id, mergeSha: commit, ...(into ? { into } : {}), actor: DAEMON });
    }
    // Say it is done before removing the worktree. Removal can take a long time (think node_modules),
    // and the task should not look unreviewed while that goes on.
    this.append({ type: 'TaskStatusChanged', taskId: task.id, status: 'done', actor: DAEMON });
    await this.removeWorktree(task);
  }

  /** Stop any work in progress and delete the worktree and branch. */
  async discard(taskId: string, actor: Actor): Promise<void> {
    const task = this.task(taskId);
    if (task.status === 'done' || task.status === 'discarded' || this.discarding.has(taskId)) {
      throw new TaskError(409, `Cannot discard a task that is ${this.discarding.has(taskId) ? 'being discarded' : task.status}`);
    }
    if (task.merging) throw new TaskError(409, 'Cannot discard a task that is being merged');
    this.discarding.add(taskId);
    try {
      this.append({ type: 'TaskDiscarded', taskId, actor });
      this.settleApprovals(taskId, actor, 'The task was discarded.');
      await this.runners.get(taskId)?.interrupt();
      await this.active.get(taskId);
      await this.removeWorktree(this.task(taskId));
      const change = this.openChange(this.task(taskId));
      if (change) this.append({ type: 'ChangeClosed', changeId: change.id, actor: DAEMON });
      this.append({ type: 'TaskStatusChanged', taskId, status: 'discarded', actor: DAEMON });
    } finally {
      this.discarding.delete(taskId);
    }
  }

  /** A person had part of a review open. Reported by the web client; recorded as is. */
  recordExposure(changeId: string, command: RecordExposureCommand, actor: Actor): void {
    if (!this.current.changes[changeId]) throw new TaskError(404, `no change ${changeId}`);
    this.append({ type: 'ReviewExposure', changeId, ...command, actor });
  }

  /** The task's Change that is still open, if it has produced one. */
  private openChange(task: TaskState): ChangeState | undefined {
    return task.changeIds.map((id) => this.current.changes[id]).find((change) => change?.status === 'open');
  }

  // ── Steering ────────────────────────────────────────────────────────────

  private requireLive(taskId: string, verb: string): AgentRunner {
    const task = this.task(taskId);
    const runner = this.runners.get(taskId);
    const live = task.status === 'running' || task.status === 'awaiting_approval';
    if (!live || !runner || !this.active.has(taskId)) {
      throw new TaskError(409, `Cannot ${verb} a task that is ${task.status}: no agent is running`);
    }
    return runner;
  }

  /** Stop the running agent. Its work so far is kept and goes to review. */
  async interrupt(taskId: string, actor: Actor): Promise<void> {
    const runner = this.requireLive(taskId, 'interrupt');
    if (this.interrupted.has(taskId)) throw new TaskError(409, 'This task is already being interrupted');
    this.interrupted.set(taskId, actor);
    this.append({ type: 'AgentInterrupted', taskId, actor });
    this.settleApprovals(taskId, actor, 'The agent was interrupted.');
    await runner.interrupt();
  }

  /** Deliver a message to the agent while it is working. */
  async sendMessage(taskId: string, text: string, actor: Actor): Promise<void> {
    const runner = this.requireLive(taskId, 'message');
    try {
      await runner.sendMessage(text);
    } catch (error) {
      throw new TaskError(409, `The message could not be delivered: ${errorMessage(error)}`);
    }
    this.append({ type: 'UserMessageSent', taskId, text, actor });
  }

  /** Record a person's answer to an approval request and let the agent continue. */
  decideApproval(taskId: string, command: DecideApprovalCommand, actor: Actor): void {
    const task = this.task(taskId);
    if (!task.pendingApprovals.some((pending) => pending.requestId === command.requestId)) {
      throw new TaskError(409, 'That approval request is not pending: it may already have been decided');
    }
    this.append({
      type: 'ApprovalDecided',
      taskId,
      requestId: command.requestId,
      decision: command.decision,
      ...(command.note ? { note: command.note } : {}),
      actor,
    });
    const who = actor.displayName;
    this.release(command.requestId, {
      allow: command.decision === 'allow',
      reason: command.note ? `Denied by ${who}: ${command.note}` : `Denied by ${who}`,
    });
  }

  /** Unblock the agent waiting on `requestId`, and resume the task once nothing else is pending. */
  private release(requestId: string, answer: Authorization): void {
    const waiter = this.waiting.get(requestId);
    if (!waiter) return;
    this.waiting.delete(requestId);
    const task = this.task(waiter.taskId);
    if (task.status === 'awaiting_approval' && task.pendingApprovals.length === 0) {
      this.append({ type: 'TaskStatusChanged', taskId: task.id, status: 'running', actor: DAEMON });
    }
    waiter.resolve(answer);
  }

  /** Answer every pending request of a task with a denial, e.g. because its agent is being stopped. */
  private settleApprovals(taskId: string, actor: Actor, note: string): void {
    for (const pending of this.task(taskId).pendingApprovals) {
      this.append({ type: 'ApprovalDecided', taskId, requestId: pending.requestId, decision: 'deny', note, actor });
      const waiter = this.waiting.get(pending.requestId);
      this.waiting.delete(pending.requestId);
      waiter?.resolve({ allow: false, reason: note });
    }
  }

  // ── Areas ───────────────────────────────────────────────────────────────

  /** The repo's area map, read like the policy from the commit the task started from. */
  private async areasFor(task: TaskState): Promise<AreaMap> {
    const cached = this.areaMaps.get(task.id);
    if (cached) return cached;
    const areas = task.repoPath && task.baseCommit ? (await loadRepoConfigAt(task.repoPath, task.baseCommit)).areas : {};
    this.areaMaps.set(task.id, areas);
    return areas;
  }

  /** Every file the task branch changes against its base, with its area and content version. */
  private async changesOf(task: TaskState, headCommit: string, areas: AreaMap): Promise<ChangeFile[]> {
    if (!task.repoPath || !task.baseCommit) return [];
    return describeChange(task.repoPath, task.baseCommit, headCommit, areas);
  }

  // ── Policy ──────────────────────────────────────────────────────────────

  /**
   * The policy is read from the commit the task started from, not from the
   * worktree, so an agent cannot widen its own permissions by editing it.
   */
  private async policyFor(task: TaskState): Promise<Policy> {
    const cached = this.policies.get(task.id);
    if (cached) return cached;
    let policy = DEFAULT_POLICY;
    if (task.repoPath && task.baseCommit) {
      const file = await gitTry(task.repoPath, ['show', `${task.baseCommit}:${POLICY_PATH}`]);
      if (file.code === 0) {
        const parsed = parsePolicy(file.stdout);
        policy = parsed.policy;
        if (parsed.error) {
          this.append({
            type: 'CheckRan',
            taskId: task.id,
            phase: 'setup',
            command: `read ${POLICY_PATH}`,
            exitCode: 1,
            durationMs: 0,
            outputTail: `${parsed.error}\nThe default policy is in force instead.`,
            actor: DAEMON,
          });
        }
      }
    }
    // The person who started the task chose auto mode: what no rule lists goes to the agent's own check.
    if (task.autonomy === 'auto') policy = withAutoDefault(policy);
    this.policies.set(task.id, policy);
    return policy;
  }

  /**
   * Apply the policy to one attempted action: allow, refuse, leave it to the
   * agent's own safety check (`mayDefer`: the runner has one), or pause the
   * task and ask a person.
   */
  private async authorize(taskId: string, policy: Policy, action: AgentAction, mayDefer: boolean): Promise<Authorization> {
    const verdict = evaluatePolicy(policy, action);
    if (verdict.decision === 'allow') return { allow: true };
    if (verdict.decision === 'auto' && mayDefer) return { allow: false, deferToRunner: true };

    const detail = { action, rule: verdict.rule, ...(verdict.reason ? { reason: verdict.reason } : {}) };
    if (verdict.decision === 'deny') {
      this.append({ type: 'ActionDenied', taskId, ...detail, actor: DAEMON });
      return { allow: false, reason: `Denied by policy${verdict.reason ? `: ${verdict.reason}` : ''}` };
    }
    if (this.discarding.has(taskId) || this.interrupted.has(taskId)) {
      return { allow: false, reason: 'The task is being stopped.' };
    }

    const requestId = randomUUID();
    const answer = new Promise<Authorization>((resolve) => {
      this.waiting.set(requestId, { taskId, resolve });
    });
    this.append({ type: 'ApprovalRequested', taskId, requestId, ...detail, actor: AGENT });
    if (this.task(taskId).status === 'running') {
      this.append({ type: 'TaskStatusChanged', taskId, status: 'awaiting_approval', actor: DAEMON });
    }
    return answer;
  }

  // ── Runs ────────────────────────────────────────────────────────────────

  private append(input: EventInput): Event {
    return this.store.append(input);
  }

  /** Start background work for a task; a throw becomes a `failed` status, never an unhandled rejection. */
  private launch(taskId: string, work: () => Promise<void>): void {
    const run: Promise<void> = work()
      .catch((error: unknown) => {
        if (this.discarding.has(taskId)) return;
        this.append({
          type: 'TaskStatusChanged',
          taskId,
          status: 'failed',
          reason: errorMessage(error),
          actor: DAEMON,
        });
      })
      .finally(() => {
        this.interrupted.delete(taskId);
        if (this.active.get(taskId) === run) this.active.delete(taskId);
      });
    this.active.set(taskId, run);
  }

  private withRepoLock<T>(repoPath: string, work: () => Promise<T>): Promise<T> {
    const previous = this.repoLocks.get(repoPath) ?? Promise.resolve();
    const next = previous.then(work, work);
    this.repoLocks.set(
      repoPath,
      next.catch(() => {}),
    );
    return next;
  }

  private async firstRun(
    taskId: string,
    repoPath: string,
    baseBranch: string,
    title: string,
    prompt: string,
  ): Promise<void> {
    const worktreePath = join(this.options.worktreeRoot, taskId);
    const branch = `proofdeck/${slug(title)}-${taskId.slice(0, 8)}`;
    const baseCommit = await this.withRepoLock(repoPath, async () => {
      const commit = await git(repoPath, ['rev-parse', `refs/heads/${baseBranch}`]);
      await mkdir(this.options.worktreeRoot, { recursive: true });
      // A new worktree is a separate directory: the user's checkout is not touched.
      await git(repoPath, ['worktree', 'add', '-b', branch, worktreePath, commit]);
      return commit;
    });
    this.append({ type: 'WorktreeCreated', taskId, worktreePath, branch, baseBranch, baseCommit, actor: DAEMON });
    this.append({ type: 'TaskStatusChanged', taskId, status: 'running', actor: DAEMON });

    const config = await loadRepoConfig(worktreePath);
    if (config.error) {
      this.append({
        type: 'CheckRan',
        taskId,
        phase: 'setup',
        command: `read ${REPO_CONFIG_PATH}`,
        exitCode: 1,
        durationMs: 0,
        outputTail: config.error,
        actor: DAEMON,
      });
    }
    for (const command of config.setup) {
      if (this.discarding.has(taskId)) return;
      await this.runCheck(taskId, worktreePath, 'setup', command);
    }
    for (const command of config.checks) {
      if (this.discarding.has(taskId)) return;
      await this.runCheck(taskId, worktreePath, 'before', command);
    }
    if (this.discarding.has(taskId)) return;

    await this.agentTurn(taskId, prompt);
  }

  private async runCheck(
    taskId: string,
    worktreePath: string,
    phase: 'setup' | 'before' | 'after',
    command: string,
  ): Promise<void> {
    const result = await runShell(command, worktreePath, this.options.checkTimeoutMs ?? 10 * 60_000);
    const counts = phase === 'setup' ? undefined : parseTestCounts(result.outputTail);
    this.append({
      type: 'CheckRan',
      taskId,
      phase,
      command,
      ...result,
      ...(counts ? { counts } : {}),
      actor: DAEMON,
    });
  }

  /** One agent turn, then: require the report, commit the work, re-run the checks, hand over for review. */
  private async agentTurn(taskId: string, prompt: string): Promise<void> {
    const task = this.task(taskId);
    const worktreePath = task.worktreePath;
    if (!worktreePath) throw new Error('the task has no worktree');

    let runner = this.runners.get(taskId);
    if (!runner) {
      runner = this.options.createRunner();
      this.runners.set(taskId, runner);
    }

    let outcome = await this.streamTurn(taskId, runner, worktreePath, prompt + REPORT_INSTRUCTIONS);
    if (this.discarding.has(taskId)) return;

    let report: AgentReport | null = outcome.text === null ? null : parseReport(outcome.text);
    if (!report && !outcome.error && outcome.text !== null && !this.interrupted.has(taskId)) {
      // The report is required. Ask once more, in the same session, before giving up.
      outcome = await this.streamTurn(taskId, runner, worktreePath, REPORT_REMINDER);
      if (this.discarding.has(taskId)) return;
      report = outcome.text === null ? null : parseReport(outcome.text);
    }

    const areas = await this.areasFor(task);
    let headCommit = await this.commitWork(worktreePath, task.title);
    let files = await this.changesOf(task, headCommit, areas);

    // Schema, dependency and config changes must come with a decision. If the
    // report leaves one unexplained, ask once; whatever is still missing is
    // shown to the reviewer as a gap rather than hidden.
    const earlier = this.openChange(this.task(taskId))?.decisions ?? [];
    const gaps = report ? decisionGaps(files, [...earlier, ...report.decisions]) : [];
    if (report && gaps.length > 0 && !outcome.error && !this.interrupted.has(taskId)) {
      const again = await this.streamTurn(taskId, runner, worktreePath, decisionsReminder(gaps));
      if (this.discarding.has(taskId)) return;
      report = (again.text === null ? null : parseReport(again.text)) ?? report;
      if (again.error && !this.interrupted.has(taskId)) outcome = again;
      headCommit = await this.commitWork(worktreePath, task.title);
      files = await this.changesOf(task, headCommit, areas);
    }

    // The work now exists as a Change: a range of commits someone has to
    // understand. Decisions and exposure are recorded against it, not the task.
    let change = this.openChange(this.task(taskId));
    if (!change && task.repoPath && task.baseCommit) {
      const changeId = randomUUID();
      this.append({
        type: 'ChangeOpened',
        changeId,
        repo: task.repoPath,
        baseSha: task.baseCommit,
        headSha: headCommit,
        origin: { kind: 'task', ref: taskId },
        files,
        actor: DAEMON,
      });
      change = this.current.changes[changeId];
    } else if (change && change.headSha !== headCommit) {
      this.append({ type: 'ChangeHeadMoved', changeId: change.id, baseSha: change.baseSha, headSha: headCommit, files, actor: DAEMON });
    }

    for (const decision of change ? (report?.decisions ?? []) : []) {
      this.append({
        type: 'DecisionMade',
        changeId: change!.id,
        decisionId: randomUUID(),
        headSha: headCommit,
        summary: decision.summary,
        rationale: decision.rationale,
        alternativesRejected: decision.alternativesRejected,
        areas: [...new Set([...decision.files.map((file) => areaFor(file, areas)), ...decision.areas])],
        files: decision.files,
        actor: AGENT,
      });
    }

    // Re-run exactly what was run as the baseline, as recorded in the log: the
    // agent cannot drop a check by editing the config.
    const baseline = new Set<string>();
    for (const event of this.store.read(taskId)) {
      if (event.type === 'CheckRan' && event.phase === 'before') baseline.add(event.command);
    }
    for (const command of baseline) {
      if (this.discarding.has(taskId)) return;
      await this.runCheck(taskId, worktreePath, 'after', command);
    }
    if (this.discarding.has(taskId)) return;

    this.append({
      type: 'RunCompleted',
      taskId,
      report: report && { summary: report.summary, assumptions: report.assumptions, uncertainties: report.uncertainties },
      headCommit,
      actor: DAEMON,
    });
    const interruptedBy = this.interrupted.get(taskId);
    this.interrupted.delete(taskId);
    // An interrupted run is not a failure: whatever it got done is there to review.
    const next: { status: TaskStatus; reason?: string } = interruptedBy
      ? { status: 'needs_review', reason: `Interrupted by ${interruptedBy.displayName}` }
      : outcome.error
        ? { status: 'failed', reason: outcome.error }
        : { status: 'needs_review' };
    this.append({ type: 'TaskStatusChanged', taskId, ...next, actor: DAEMON });
  }

  /** Run one turn and record everything the agent does as events. */
  private async streamTurn(
    taskId: string,
    runner: AgentRunner,
    worktreePath: string,
    prompt: string,
  ): Promise<TurnOutcome> {
    const outcome: TurnOutcome = { text: null, error: null };
    const roots = [worktreePath, realpathSync(worktreePath)];
    const toRelative = (path: string) => {
      if (!isAbsolute(path)) return path;
      for (const root of roots) {
        const candidate = relative(root, path);
        if (candidate && !candidate.startsWith('..') && !isAbsolute(candidate)) return candidate;
      }
      return path;
    };

    try {
      const resumeSessionId = this.task(taskId).sessionId ?? undefined;
      const policy = await this.policyFor(this.task(taskId));
      const areas = await this.areasFor(this.task(taskId));
      // `auto` needs an agent with a safety check of its own; with any other, those actions are asked about.
      const mayDefer = runner.judgesActions === true && policyUsesAuto(policy);
      const localise = (action: AgentAction): AgentAction =>
        action.kind === 'file' ? { ...action, path: toRelative(action.path) } : action;
      const authorize = (action: AgentAction) => this.authorize(taskId, policy, localise(action), mayDefer);
      // A discard or interrupt may have arrived while the policy was loading,
      // before there was an agent to stop. Honour it rather than start one.
      if (this.discarding.has(taskId) || this.interrupted.has(taskId)) {
        return { text: null, error: 'The task was stopped before the agent started' };
      }
      for await (const event of runner.start(worktreePath, prompt, { resumeSessionId, authorize, mayDefer })) {
        switch (event.type) {
          case 'session':
            if (this.task(taskId).sessionId !== event.sessionId) {
              this.append({ type: 'AgentSessionStarted', taskId, sessionId: event.sessionId, actor: AGENT });
            }
            break;
          case 'message':
            this.append({ type: 'AgentOutput', taskId, stream: 'stdout', text: event.text, actor: AGENT });
            break;
          case 'file_edit': {
            const path = toRelative(event.path);
            this.append({ type: 'FileEdited', taskId, path, kind: event.kind, area: areaFor(path, areas), actor: AGENT });
            break;
          }
          case 'command':
            this.append({
              type: 'CommandRan',
              taskId,
              command: event.command || '(empty command)',
              exitCode: event.exitCode,
              durationMs: event.durationMs,
              outputTail: event.output,
              actor: AGENT,
            });
            break;
          case 'action_refused':
            this.append({
              type: 'ActionDenied',
              taskId,
              action: localise(event.action),
              rule: null,
              by: 'agent',
              actor: AGENT,
            });
            break;
          case 'result':
            outcome.text = event.text;
            if (event.isError) outcome.error = event.text || 'The agent reported an error';
            break;
          case 'error':
            outcome.error = event.message;
            this.append({ type: 'AgentOutput', taskId, stream: 'stderr', text: event.message, actor: AGENT });
            break;
        }
      }
    } catch (error) {
      outcome.error = errorMessage(error);
      this.append({ type: 'AgentOutput', taskId, stream: 'stderr', text: outcome.error, actor: DAEMON });
    }
    if (outcome.text === null && !outcome.error) outcome.error = 'The agent stopped without finishing its turn';
    return outcome;
  }

  /** Commit whatever the agent left uncommitted, so the task branch holds all of its work. */
  private async commitWork(worktreePath: string, title: string): Promise<string> {
    await git(worktreePath, ['add', '-A']);
    const staged = await gitTry(worktreePath, ['diff', '--cached', '--quiet']);
    if (staged.code !== 0) {
      await git(worktreePath, [
        ...(await identityArgs(worktreePath)),
        'commit',
        '--no-verify',
        '-m',
        `proofdeck: ${title}`,
      ]);
    }
    return git(worktreePath, ['rev-parse', 'HEAD']);
  }

  // ── Git plumbing for review actions ─────────────────────────────────────

  /**
   * Create a merge commit of the task branch into the base branch without
   * checking anything out, then move the base branch to it.
   *
   * If the base branch is checked out somewhere (usually the user's working
   * copy) it is advanced with a fast-forward there, which git refuses if it
   * would overwrite local changes. That is the one place this tool writes to
   * the user's checkout, and only because they approved the merge.
   */
  private async merge(task: TaskState, repoPath: string, baseBranch: string, headCommit: string): Promise<string> {
    const tip = await git(repoPath, ['rev-parse', `refs/heads/${baseBranch}`]);
    if ((await gitTry(repoPath, ['merge-base', '--is-ancestor', headCommit, tip])).code === 0) {
      if (headCommit === task.baseCommit) throw new Error('Nothing to merge: this task made no changes');
      // The work is already on the base branch: an earlier approval merged it
      // and was cut off before recording that, or someone merged the branch by
      // hand. Either way the approval's job is done; report the merge that
      // brought it in instead of failing every time the button is pressed.
      const merges = await git(repoPath, ['rev-list', '--ancestry-path', '--merges', `${headCommit}..${tip}`]);
      return merges.split('\n').filter(Boolean).at(-1) ?? headCommit;
    }

    const merged = await gitTry(repoPath, ['merge-tree', '--write-tree', '--name-only', tip, headCommit]);
    const [tree, ...rest] = merged.stdout.split('\n');
    if (merged.code !== 0) {
      const files = rest.slice(0, rest.indexOf('')).filter(Boolean);
      throw new Error(
        files.length > 0
          ? `Merge conflicts with ${baseBranch} in: ${files.join(', ')}. Request changes to have the agent resolve them.`
          : `Could not merge into ${baseBranch}: ${merged.stderr.trim()}`,
      );
    }

    const commit = await git(repoPath, [
      ...(await identityArgs(repoPath)),
      'commit-tree',
      tree!,
      '-p',
      tip,
      '-p',
      headCommit,
      '-m',
      `Merge task: ${task.title}\n\nproofdeck task ${task.id}`,
    ]);

    const checkout = await checkedOutAt(repoPath, baseBranch);
    if (checkout) {
      const result = await gitTry(checkout, ['merge', '--ff-only', commit]);
      if (result.code !== 0) {
        throw new Error(
          `Could not update ${baseBranch} in ${checkout}: ${result.stderr.trim() || result.stdout.trim()}`,
        );
      }
    } else {
      await git(repoPath, ['update-ref', `refs/heads/${baseBranch}`, commit, tip]);
    }
    return commit;
  }

  private async removeWorktree(task: TaskState): Promise<void> {
    this.runners.delete(task.id);
    this.policies.delete(task.id);
    this.areaMaps.delete(task.id);
    const { repoPath, worktreePath, branch } = task;
    if (!repoPath || !worktreePath) return;
    await this.withRepoLock(repoPath, async () => {
      const removed = await gitTry(repoPath, ['worktree', 'remove', '--force', worktreePath]);
      if (removed.code !== 0) {
        await rm(worktreePath, { recursive: true, force: true });
        await gitTry(repoPath, ['worktree', 'prune']);
      }
      if (branch) await gitTry(repoPath, ['branch', '-D', branch]);
    });
    this.append({ type: 'WorktreeRemoved', taskId: task.id, actor: DAEMON });
  }
}
