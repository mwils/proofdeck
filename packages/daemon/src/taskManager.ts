import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import {
  applyEvent,
  fold,
  type CreateTaskCommand,
  type CreateTaskResult,
  type Event,
  type EventInput,
  type Report,
  type State,
  type TaskState,
} from '@proofdeck/shared';
import type { AgentRunner, CreateRunner } from './agentRunner';
import type { EventStore } from './eventStore';
import { checkedOutAt, git, gitTry, identityArgs } from './git';
import { loadRepoConfig, REPO_CONFIG_PATH } from './repoConfig';
import { parseReport, REPORT_INSTRUCTIONS, REPORT_REMINDER } from './report';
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

const DAEMON = 'daemon';
const AGENT = 'agent';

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
      if (task.status === 'queued' || task.status === 'running') {
        this.append({
          type: 'TaskStatusChanged',
          taskId: task.id,
          status: 'failed',
          reason: 'The daemon restarted while this task was in progress.',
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

  async createTask(command: CreateTaskCommand, actor: string): Promise<CreateTaskResult> {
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
      actor,
    });
    this.launch(taskId, () => this.firstRun(taskId, repoPath, baseBranch, title, command.prompt));
    return { taskId, seq: event.seq };
  }

  /** Send the reviewer's message to the same agent session and run another turn. */
  requestChanges(taskId: string, message: string, actor: string): void {
    const task = this.task(taskId);
    if (task.status !== 'needs_review' && task.status !== 'failed') {
      throw new TaskError(409, `Cannot request changes on a task that is ${task.status}`);
    }
    if (!task.worktreePath) throw new TaskError(409, 'This task has no worktree to work in');
    if (this.active.has(taskId)) throw new TaskError(409, 'The task is still busy');

    this.append({ type: 'ChangesRequested', taskId, message, actor });
    this.append({ type: 'TaskStatusChanged', taskId, status: 'running', actor: DAEMON });
    this.launch(taskId, () => this.agentTurn(taskId, message));
  }

  /** Merge the task branch into the branch it was started from. */
  async approve(taskId: string, actor: string): Promise<void> {
    const task = this.task(taskId);
    if (task.status !== 'needs_review') {
      throw new TaskError(409, `Cannot approve a task that is ${task.status}`);
    }
    const { repoPath, baseBranch, headCommit } = task;
    if (!repoPath || !baseBranch || !headCommit) throw new TaskError(409, 'This task has nothing to merge');

    this.append({ type: 'ReviewApproved', taskId, actor });
    let commit: string;
    try {
      commit = await this.withRepoLock(repoPath, () => this.merge(task, repoPath, baseBranch, headCommit));
    } catch (error) {
      const reason = errorMessage(error);
      this.append({ type: 'MergeFailed', taskId, reason, actor: DAEMON });
      throw new TaskError(409, reason);
    }
    this.append({ type: 'TaskMerged', taskId, commit, into: baseBranch, actor: DAEMON });
    await this.removeWorktree(task);
    this.append({ type: 'TaskStatusChanged', taskId, status: 'done', actor: DAEMON });
  }

  /** Stop any work in progress and delete the worktree and branch. */
  async discard(taskId: string, actor: string): Promise<void> {
    const task = this.task(taskId);
    if (task.status === 'done' || task.status === 'discarded' || this.discarding.has(taskId)) {
      throw new TaskError(409, `Cannot discard a task that is ${this.discarding.has(taskId) ? 'being discarded' : task.status}`);
    }
    this.discarding.add(taskId);
    try {
      this.append({ type: 'TaskDiscarded', taskId, actor });
      await this.runners.get(taskId)?.interrupt();
      await this.active.get(taskId);
      await this.removeWorktree(this.task(taskId));
      this.append({ type: 'TaskStatusChanged', taskId, status: 'discarded', actor: DAEMON });
    } finally {
      this.discarding.delete(taskId);
    }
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

    let report: Report | null = outcome.text === null ? null : parseReport(outcome.text);
    if (!report && !outcome.error && outcome.text !== null) {
      // The report is required. Ask once more, in the same session, before giving up.
      outcome = await this.streamTurn(taskId, runner, worktreePath, REPORT_REMINDER);
      if (this.discarding.has(taskId)) return;
      report = outcome.text === null ? null : parseReport(outcome.text);
    }

    const headCommit = await this.commitWork(worktreePath, task.title);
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

    this.append({ type: 'RunCompleted', taskId, report, headCommit, actor: DAEMON });
    this.append({
      type: 'TaskStatusChanged',
      taskId,
      ...(outcome.error ? { status: 'failed', reason: outcome.error } : { status: 'needs_review' }),
      actor: DAEMON,
    });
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
      for await (const event of runner.start(worktreePath, prompt, { resumeSessionId })) {
        switch (event.type) {
          case 'session':
            if (this.task(taskId).sessionId !== event.sessionId) {
              this.append({ type: 'AgentSessionStarted', taskId, sessionId: event.sessionId, actor: AGENT });
            }
            break;
          case 'message':
            this.append({ type: 'AgentOutput', taskId, stream: 'stdout', text: event.text, actor: AGENT });
            break;
          case 'file_edit':
            this.append({ type: 'FileEdited', taskId, path: toRelative(event.path), kind: event.kind, actor: AGENT });
            break;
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
      throw new Error(`Nothing to merge: ${baseBranch} already contains this task's work`);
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
