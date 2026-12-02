import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DAEMON_ACTOR, fold, type Event } from '@proofdeck/shared';
import { EventStore } from './eventStore';
import { FakeRunner, type FakeScript } from './fakeRunner';
import { buildReview, readDiff } from './review';
import { TaskError, TaskManager } from './taskManager';
import { gate, makeRepo, report, type TempRepo } from './testing';

const USER = { id: 'user:tester', displayName: 'tester' };

let repo: TempRepo;
let store: EventStore;
let tasks: TaskManager;
let runners: FakeRunner[];
let script: FakeScript;

function manager(): TaskManager {
  return new TaskManager({
    store,
    worktreeRoot: repo.worktreeRoot,
    createRunner: () => {
      const runner = new FakeRunner(script);
      runners.push(runner);
      return runner;
    },
  });
}

beforeEach(() => {
  repo = makeRepo({ 'README.md': '# demo\n', 'src/cart.ts': 'export const total = 1;\n' });
  store = new EventStore(':memory:');
  runners = [];
  script = [{ type: 'result', text: report() }];
  tasks = manager();
});

afterEach(async () => {
  await tasks.shutdown();
  store.close();
  repo.cleanup();
});

const changeOf = (taskId: string) => tasks.task(taskId).changeIds.at(-1)!;
const create = async (prompt = 'Fix the cart total') =>
  (await tasks.createTask({ repoPath: repo.path, prompt }, USER)).taskId;
const types = (taskId: string) => store.read(taskId).map((event) => event.type);
const ofType = <T extends Event['type']>(taskId: string, type: T) =>
  store.read(taskId).filter((event): event is Extract<Event, { type: T }> => event.type === type);
const statuses = (taskId: string) => ofType(taskId, 'TaskStatusChanged').map((event) => event.status);
const worktreesOf = () => repo.git('worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree '));

describe('creating a task', () => {
  it('runs the agent in its own worktree and branch, leaving the working copy alone', async () => {
    script = [
      { type: 'edit', path: 'src/cart.ts', content: 'export const total = 2;\n' },
      { type: 'edit', path: 'src/new.ts', content: 'export {};\n' },
      { type: 'result', text: report() },
    ];
    repo.write('scratch.txt', 'uncommitted work\n');
    const headBefore = repo.git('rev-parse', 'HEAD');

    const taskId = await create();
    await tasks.idle();
    const task = tasks.task(taskId);

    expect(task.status).toBe('needs_review');
    expect(task.branch).toMatch(/^proofdeck\/fix-the-cart-total-[0-9a-f]{8}$/);
    expect(task.worktreePath).toBe(join(repo.worktreeRoot, taskId));
    expect(task.baseBranch).toBe('main');
    expect(task.baseCommit).toBe(headBefore);
    expect(runners[0]!.prompts[0]).toMatch(/^Fix the cart total\n/);

    // The work is committed on the task branch, in the worktree.
    expect(readFileSync(join(task.worktreePath!, 'src/cart.ts'), 'utf8')).toBe('export const total = 2;\n');
    expect(repo.git('rev-parse', task.branch!)).toBe(task.headCommit);
    expect(repo.git('diff', '--name-only', headBefore, task.headCommit!).split('\n')).toEqual(['src/cart.ts', 'src/new.ts']);
    expect(repo.git('-C', task.worktreePath!, 'status', '--porcelain')).toBe('');

    // The user's checkout: same branch, same commit, same files, same uncommitted work.
    expect(repo.git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(repo.git('rev-parse', 'HEAD')).toBe(headBefore);
    expect(readFileSync(join(repo.path, 'src/cart.ts'), 'utf8')).toBe('export const total = 1;\n');
    expect(existsSync(join(repo.path, 'src/new.ts'))).toBe(false);
    expect(repo.git('status', '--porcelain')).toBe('?? scratch.txt');
  });

  it('accepts a path inside the repository and resolves it to the root', async () => {
    const taskId = (await tasks.createTask({ repoPath: join(repo.path, 'src'), prompt: 'x' }, USER)).taskId;
    expect(tasks.task(taskId).repoPath).toBe(repo.path);
  });

  it('rejects paths that are not usable repositories, without logging anything', async () => {
    await expect(tasks.createTask({ repoPath: '/nonexistent/path', prompt: 'x' }, USER)).rejects.toMatchObject({ status: 400 });
    await expect(tasks.createTask({ repoPath: join(repo.path, '..'), prompt: 'x' }, USER)).rejects.toThrow(/not inside a git repository/);
    repo.git('checkout', '-q', '--detach');
    await expect(tasks.createTask({ repoPath: repo.path, prompt: 'x' }, USER)).rejects.toThrow(/detached HEAD/);
    expect(store.read()).toEqual([]);
  });

  it('records who created it', async () => {
    const taskId = await create();
    expect(ofType(taskId, 'TaskCreated')[0]).toMatchObject({ actor: USER, prompt: 'Fix the cart total', repoPath: repo.path });
  });
});

describe('mapping what the agent does to events', () => {
  it('logs messages, edits and commands with exit codes, in order', async () => {
    script = [
      { type: 'message', text: 'Looking at the cart.' },
      { type: 'edit', path: 'src/cart.ts', content: 'export const total = 2;\n' },
      { type: 'edit', path: 'src/new.ts', content: 'export {};\n' },
      { type: 'edit', path: 'README.md', content: null },
      { type: 'command', command: 'pnpm test', exitCode: 1, output: '1 failed', durationMs: 40 },
      { type: 'command', command: 'pnpm test', exitCode: 0, output: '3 passed', durationMs: 35 },
      { type: 'result', text: `All done.\n${report({ summary: 'Doubled the total.' })}` },
    ];
    const taskId = await create();
    await tasks.idle();

    expect(types(taskId)).toEqual([
      'TaskCreated',
      'WorktreeCreated',
      'TaskStatusChanged',
      'AgentSessionStarted',
      'AgentOutput',
      'FileEdited',
      'FileEdited',
      'FileEdited',
      'CommandRan',
      'CommandRan',
      'AgentOutput',
      'RunCompleted',
      'TaskStatusChanged',
    ]);
    expect(ofType(taskId, 'FileEdited').map((e) => [e.path, e.kind])).toEqual([
      ['src/cart.ts', 'modify'],
      ['src/new.ts', 'create'],
      ['README.md', 'delete'],
    ]);
    expect(ofType(taskId, 'CommandRan').map((e) => [e.command, e.exitCode, e.durationMs, e.outputTail, e.actor?.id])).toEqual([
      ['pnpm test', 1, 40, '1 failed', 'agent'],
      ['pnpm test', 0, 35, '3 passed', 'agent'],
    ]);
    expect(ofType(taskId, 'AgentSessionStarted')[0]!.sessionId).toBe(runners[0]!.sessionId);
    expect(statuses(taskId)).toEqual(['running', 'needs_review']);
  });

  it('marks the task failed, and keeps its work, when the agent errors', async () => {
    script = [
      { type: 'edit', path: 'src/half.ts', content: 'export {};\n' },
      { type: 'error', message: 'rate limited' },
    ];
    const taskId = await create();
    await tasks.idle();
    const task = tasks.task(taskId);

    expect(task).toMatchObject({ status: 'failed', statusReason: 'rate limited', report: null });
    expect(ofType(taskId, 'AgentOutput').at(-1)).toMatchObject({ stream: 'stderr', text: 'rate limited' });
    expect(repo.git('diff', '--name-only', task.baseCommit!, task.headCommit!)).toBe('src/half.ts');
  });

  it('fails the task when the runner itself throws', async () => {
    tasks = new TaskManager({
      store,
      worktreeRoot: repo.worktreeRoot,
      createRunner: () => ({
        // eslint-disable-next-line require-yield
        async *start() {
          await Promise.resolve();
          throw new Error('spawn ENOENT');
        },
        interrupt: () => Promise.resolve(),
        sendMessage: () => Promise.resolve(),
      }),
    });
    const taskId = await create();
    await tasks.idle();
    expect(tasks.task(taskId)).toMatchObject({ status: 'failed', statusReason: 'spawn ENOENT' });
  });
});

describe('the required report', () => {
  it('records the structured report from the end of the run', async () => {
    script = [
      {
        type: 'result',
        text: `Finished.\n${report({ summary: 'Fixed rounding.', assumptions: ['Totals are in cents'], uncertainties: ['Not tested with refunds'] })}`,
      },
    ];
    const taskId = await create();
    await tasks.idle();
    expect(tasks.task(taskId).report).toEqual({
      summary: 'Fixed rounding.',
      assumptions: ['Totals are in cents'],
      uncertainties: ['Not tested with refunds'],
    });
    expect(runners[0]!.prompts).toHaveLength(1);
    expect(runners[0]!.prompts[0]).toContain('proofdeck-report');
  });

  it('asks again in the same session when the report is missing', async () => {
    script = ({ turn }) =>
      turn === 0 ? [{ type: 'result', text: 'Done, I think.' }] : [{ type: 'result', text: report({ summary: 'Second try.' }) }];
    const taskId = await create();
    await tasks.idle();

    expect(runners).toHaveLength(1);
    expect(runners[0]!.prompts).toHaveLength(2);
    expect(runners[0]!.prompts[1]).toMatch(/did not end with the required report/);
    expect(tasks.task(taskId)).toMatchObject({ status: 'needs_review', report: { summary: 'Second try.' }, runs: 1 });
  });

  it('records a null report, visibly, when the agent never provides one', async () => {
    script = [{ type: 'result', text: 'No report from me.' }];
    const taskId = await create();
    await tasks.idle();
    expect(runners[0]!.prompts).toHaveLength(2);
    expect(ofType(taskId, 'RunCompleted')[0]!.report).toBeNull();
    expect(tasks.task(taskId).status).toBe('needs_review');
  });
});

describe('checks', () => {
  it('runs setup once, then each check before and after the agent', async () => {
    repo.write('.proofdeck/config.json', JSON.stringify({ setup: ['echo installing > setup.log'], checks: ['test -f fixed.txt', 'echo "Tests  3 passed (3)"'] }));
    repo.commit('add config');
    script = [
      { type: 'edit', path: 'fixed.txt', content: 'yes\n' },
      { type: 'result', text: report() },
    ];
    const taskId = await create();
    await tasks.idle();

    expect(ofType(taskId, 'CheckRan').map((e) => [e.phase, e.command, e.exitCode])).toEqual([
      ['setup', 'echo installing > setup.log', 0],
      ['before', 'test -f fixed.txt', 1],
      ['before', 'echo "Tests  3 passed (3)"', 0],
      ['after', 'test -f fixed.txt', 0],
      ['after', 'echo "Tests  3 passed (3)"', 0],
    ]);
    expect(ofType(taskId, 'CheckRan')[2]).toMatchObject({ counts: { passed: 3, failed: 0 }, actor: DAEMON_ACTOR });
    // Checks ran in the worktree, not the user's checkout.
    expect(existsSync(join(repo.path, 'setup.log'))).toBe(false);

    const review = await buildReview(tasks.state, store, changeOf(taskId));
    expect(review.evidence.checks.map((c) => [c.command, c.verdict])).toEqual([
      ['test -f fixed.txt', 'fixed'],
      ['echo "Tests  3 passed (3)"', 'still_passing'],
    ]);
  });

  it('still re-runs the baseline checks when the agent removes them from the config', async () => {
    repo.write('.proofdeck/config.json', JSON.stringify({ checks: ['test ! -f broken.txt'] }));
    repo.commit('add config');
    script = [
      { type: 'edit', path: '.proofdeck/config.json', content: '{"checks": []}' },
      { type: 'edit', path: 'broken.txt', content: 'oops\n' },
      { type: 'result', text: report() },
    ];
    const taskId = await create();
    await tasks.idle();
    const review = await buildReview(tasks.state, store, changeOf(taskId));
    expect(review.evidence.checks).toMatchObject([{ command: 'test ! -f broken.txt', verdict: 'regressed' }]);
  });

  it('reports an unusable config as a failed setup step', async () => {
    repo.write('.proofdeck/config.json', '{ not json');
    repo.commit('bad config');
    const taskId = await create();
    await tasks.idle();
    expect(ofType(taskId, 'CheckRan')).toMatchObject([{ phase: 'setup', command: 'read .proofdeck/config.json', exitCode: 1 }]);
    expect(tasks.task(taskId).status).toBe('needs_review');
  });
});

describe('concurrency', () => {
  it('runs several tasks at once, each isolated in its own worktree', async () => {
    const hold = gate();
    script = ({ prompt }) => {
      const name = prompt.split('\n')[0]!;
      return [
        { type: 'edit', path: 'shared.txt', content: `${name}\n` },
        { type: 'wait', for: hold.promise },
        { type: 'result', text: report({ summary: name }) },
      ];
    };

    const ids = await Promise.all(['alpha', 'beta', 'gamma'].map((name) => create(name)));
    // All three agents have started and are mid-turn at the same moment.
    await expect.poll(() => ids.every((id) => ofType(id, 'FileEdited').length === 1)).toBe(true);
    expect(ids.map((id) => tasks.task(id).status)).toEqual(['running', 'running', 'running']);
    expect(runners).toHaveLength(3);

    hold.open();
    await tasks.idle();

    const done = ids.map((id) => tasks.task(id));
    expect(done.map((task) => task.status)).toEqual(['needs_review', 'needs_review', 'needs_review']);
    expect(new Set(done.map((task) => task.worktreePath)).size).toBe(3);
    expect(new Set(done.map((task) => task.branch)).size).toBe(3);
    // Each wrote the same path; none saw another's version.
    expect(done.map((task) => repo.git('show', `${task.headCommit}:shared.txt`))).toEqual(['alpha', 'beta', 'gamma']);
    expect(done.map((task) => task.report?.summary)).toEqual(['alpha', 'beta', 'gamma']);
    expect(worktreesOf()).toHaveLength(4);
    expect(existsSync(join(repo.path, 'shared.txt'))).toBe(false);
  });
});

describe('discard', () => {
  it('removes the worktree and branch of a finished task', async () => {
    script = [{ type: 'edit', path: 'x.txt', content: 'x\n' }, { type: 'result', text: report() }];
    const taskId = await create();
    await tasks.idle();
    const { worktreePath, branch } = tasks.task(taskId);

    await tasks.discard(taskId, USER);

    expect(existsSync(worktreePath!)).toBe(false);
    expect(repo.git('branch', '--list', branch!)).toBe('');
    expect(worktreesOf()).toHaveLength(1);
    expect(tasks.task(taskId)).toMatchObject({ status: 'discarded', worktreePath: null });
    expect(types(taskId).slice(-3)).toEqual(['TaskDiscarded', 'WorktreeRemoved', 'TaskStatusChanged']);
    expect(ofType(taskId, 'TaskDiscarded')[0]!.actor).toEqual(USER);
    expect(repo.git('status', '--porcelain')).toBe('');
  });

  it('interrupts a running agent first, and does not send the task to review', async () => {
    script = [
      { type: 'edit', path: 'x.txt', content: 'x\n' },
      { type: 'wait', for: new Promise(() => {}) },
      { type: 'result', text: report() },
    ];
    const taskId = await create();
    await expect.poll(() => ofType(taskId, 'FileEdited').length).toBe(1);
    const { worktreePath } = tasks.task(taskId);

    await tasks.discard(taskId, USER);

    expect(runners[0]!.interrupts).toBe(1);
    expect(existsSync(worktreePath!)).toBe(false);
    expect(statuses(taskId)).toEqual(['running', 'discarded']);
    expect(ofType(taskId, 'RunCompleted')).toEqual([]);
    await tasks.idle();
  });

  it('refuses to discard twice', async () => {
    const taskId = await create();
    await tasks.idle();
    await tasks.discard(taskId, USER);
    await expect(tasks.discard(taskId, USER)).rejects.toMatchObject({ status: 409 });
  });
});

describe('request changes', () => {
  it('sends the message to the same agent session and returns to review', async () => {
    script = ({ turn, prompt }) =>
      turn === 0
        ? [{ type: 'edit', path: 'a.txt', content: 'first\n' }, { type: 'result', text: report({ summary: 'First pass.' }) }]
        : [{ type: 'edit', path: 'a.txt', content: `second: ${prompt.split('\n')[0]}\n` }, { type: 'result', text: report({ summary: 'Second pass.' }) }];
    const taskId = await create();
    await tasks.idle();
    const firstHead = tasks.task(taskId).headCommit;

    tasks.requestChanges(taskId, 'Use a clearer name', USER);
    expect(tasks.task(taskId).status).toBe('running');
    await tasks.idle();

    const task = tasks.task(taskId);
    expect(runners).toHaveLength(1);
    expect(runners[0]!.prompts[1]).toMatch(/^Use a clearer name\n/);
    expect(ofType(taskId, 'AgentSessionStarted')).toHaveLength(1);
    expect(ofType(taskId, 'ChangesRequested')[0]).toMatchObject({ message: 'Use a clearer name', actor: USER });
    expect(task).toMatchObject({ status: 'needs_review', runs: 2, report: { summary: 'Second pass.' } });
    expect(task.headCommit).not.toBe(firstHead);
    expect(repo.git('show', `${task.headCommit}:a.txt`)).toBe('second: Use a clearer name');
  });

  it('resumes the recorded session after a daemon restart', async () => {
    const taskId = await create();
    await tasks.idle();
    const sessionId = tasks.task(taskId).sessionId;
    await tasks.shutdown();

    tasks = manager();
    tasks.recover();
    tasks.requestChanges(taskId, 'One more thing', USER);
    await tasks.idle();

    expect(runners).toHaveLength(2);
    expect(runners[1]!.resumed).toEqual([sessionId]);
    expect(ofType(taskId, 'AgentSessionStarted')).toHaveLength(1);
    expect(tasks.task(taskId).status).toBe('needs_review');
  });

  it('is refused while the task is running or after it is closed', async () => {
    const hold = gate();
    script = [{ type: 'wait', for: hold.promise }, { type: 'result', text: report() }];
    const taskId = await create();
    await expect.poll(() => tasks.task(taskId).status).toBe('running');
    expect(() => tasks.requestChanges(taskId, 'x', USER)).toThrow(TaskError);
    hold.open();
    await tasks.idle();
    await tasks.discard(taskId, USER);
    expect(() => tasks.requestChanges(taskId, 'x', USER)).toThrow(/discarded/);
  });
});

describe('approve', () => {
  const finished = async () => {
    script = [{ type: 'edit', path: 'src/cart.ts', content: 'export const total = 2;\n' }, { type: 'result', text: report() }];
    const taskId = await create();
    await tasks.idle();
    return taskId;
  };

  it('merges the branch into the checked-out base branch and cleans up', async () => {
    const taskId = await finished();
    const before = tasks.task(taskId);
    repo.write('scratch.txt', 'my own uncommitted work\n');

    await tasks.approve(taskId, USER);

    const task = tasks.task(taskId);
    expect(task).toMatchObject({ status: 'done', worktreePath: null, mergeError: null });
    expect(repo.git('rev-parse', 'main')).toBe(task.mergeCommit);
    expect(repo.git('rev-list', '--parents', '-n', '1', 'main').split(' ')).toEqual([task.mergeCommit, before.baseCommit, before.headCommit]);
    expect(repo.git('log', '-1', '--format=%s', 'main')).toBe('Merge task: Fix the cart total');
    // The user's checkout moved forward with the merge and kept their own work.
    expect(readFileSync(join(repo.path, 'src/cart.ts'), 'utf8')).toBe('export const total = 2;\n');
    expect(repo.git('status', '--porcelain')).toBe('?? scratch.txt');
    expect(existsSync(before.worktreePath!)).toBe(false);
    expect(repo.git('branch', '--list', before.branch!)).toBe('');
    // Merged is reported as soon as the merge lands, ahead of the slower worktree removal.
    expect(types(taskId).slice(-4)).toEqual(['ReviewApproved', 'TaskMerged', 'TaskStatusChanged', 'WorktreeRemoved']);
    expect(ofType(taskId, 'ReviewApproved')[0]!.actor).toEqual(USER);
  });

  it('merges when the base branch has moved on without conflict', async () => {
    const taskId = await finished();
    repo.write('other.txt', 'unrelated\n');
    const moved = repo.commit('unrelated work on main');

    await tasks.approve(taskId, USER);

    expect(repo.git('rev-list', '--parents', '-n', '1', 'main').split(' ')[1]).toBe(moved);
    expect(readFileSync(join(repo.path, 'src/cart.ts'), 'utf8')).toBe('export const total = 2;\n');
    expect(readFileSync(join(repo.path, 'other.txt'), 'utf8')).toBe('unrelated\n');
  });

  it('moves only the ref when the base branch is not checked out anywhere', async () => {
    const taskId = await finished();
    repo.git('checkout', '-q', '-b', 'elsewhere');
    await tasks.approve(taskId, USER);
    expect(repo.git('rev-parse', 'main')).toBe(tasks.task(taskId).mergeCommit);
    expect(repo.git('rev-parse', '--abbrev-ref', 'HEAD')).toBe('elsewhere');
    expect(readFileSync(join(repo.path, 'src/cart.ts'), 'utf8')).toBe('export const total = 1;\n');
  });

  it('shows as merging from the moment it is approved, and as merged before the worktree is cleaned up', async () => {
    const taskId = await finished();
    const before = store.read().length;

    const approving = tasks.approve(taskId, USER);
    // Recorded before any git work, so the UI can change at once.
    expect(tasks.task(taskId)).toMatchObject({ status: 'needs_review', merging: true });
    // A second click, or another action, while the merge is under way is refused.
    await expect(tasks.approve(taskId, USER)).rejects.toThrow(/already being merged/);
    expect(() => tasks.requestChanges(taskId, 'x', USER)).toThrow(/being merged/);
    await expect(tasks.discard(taskId, USER)).rejects.toThrow(/being merged/);
    await approving;

    // What a client folding the stream shows after each event of the approval.
    const log = store.read();
    const seen = log.slice(before).flatMap((event, index) => {
      if (!('taskId' in event) || event.taskId !== taskId) return [];
      const task = fold(log.slice(0, before + index + 1)).tasks[taskId]!;
      return [`${event.type}: ${task.merging ? 'merging' : task.status}`];
    });
    expect(seen).toEqual(['ReviewApproved: merging', 'TaskMerged: needs_review', 'TaskStatusChanged: done', 'WorktreeRemoved: done']);
    expect(ofType(taskId, 'ReviewApproved')).toHaveLength(1);
  });

  it('says so when the daemon restarted part-way through a merge', async () => {
    const taskId = await finished();
    store.append({ type: 'ReviewApproved', taskId, actor: USER });

    const restarted = manager();
    restarted.recover();
    expect(restarted.task(taskId)).toMatchObject({ status: 'needs_review', merging: false, mergeError: expect.stringMatching(/restarted during the merge/) as string });
    await restarted.shutdown();
  });

  it('records a failed merge and changes nothing when there is a conflict', async () => {
    const taskId = await finished();
    repo.write('src/cart.ts', 'export const total = 99;\n');
    const moved = repo.commit('conflicting work on main');

    await expect(tasks.approve(taskId, USER)).rejects.toThrow(/Merge conflicts with main in: src\/cart.ts/);

    const task = tasks.task(taskId);
    expect(task).toMatchObject({ status: 'needs_review', merging: false });
    expect(task.mergeError).toMatch(/src\/cart.ts/);
    expect(types(taskId).slice(-2)).toEqual(['ReviewApproved', 'MergeFailed']);
    expect(repo.git('rev-parse', 'main')).toBe(moved);
    expect(existsSync(task.worktreePath!)).toBe(true);
  });

  it('refuses rather than overwrite uncommitted changes in the working copy', async () => {
    const taskId = await finished();
    const head = repo.git('rev-parse', 'main');
    repo.write('src/cart.ts', 'export const total = "my local edit";\n');

    await expect(tasks.approve(taskId, USER)).rejects.toThrow(/Could not update main/);

    expect(repo.git('rev-parse', 'main')).toBe(head);
    expect(readFileSync(join(repo.path, 'src/cart.ts'), 'utf8')).toBe('export const total = "my local edit";\n');
    expect(tasks.task(taskId).status).toBe('needs_review');
  });

  it('refuses when there is nothing to merge or the task is not in review', async () => {
    const empty = await create();
    await tasks.idle();
    await expect(tasks.approve(empty, USER)).rejects.toThrow(/Nothing to merge: this task made no changes/);

    const hold = gate();
    script = [{ type: 'wait', for: hold.promise }, { type: 'result', text: report() }];
    const running = await create();
    await expect(tasks.approve(running, USER)).rejects.toMatchObject({ status: 409 });
    hold.open();
  });
});

describe('review', () => {
  it('scores the changed files and serves both sides of a diff', async () => {
    script = [
      { type: 'edit', path: 'src/cart.ts', content: 'export const total = 2;\n' },
      { type: 'edit', path: 'src/auth/login.ts', content: 'export const login = () => true;\n' },
      { type: 'edit', path: 'README.md', content: null },
      { type: 'result', text: report({ summary: 'Reviewed.' }) },
    ];
    const taskId = await create();
    await tasks.idle();

    const review = await buildReview(tasks.state, store, changeOf(taskId));
    expect(review).toMatchObject({ changeId: changeOf(taskId), report: { summary: 'Reviewed.' }, filesError: null });
    expect(review.files.map((f) => [f.path, f.status, f.level])).toEqual([
      ['src/auth/login.ts', 'added', 'high'],
      ['src/cart.ts', 'modified', 'low'],
      ['README.md', 'deleted', 'low'],
    ]);
    expect(review.files[1]).toMatchObject({ additions: 1, deletions: 1 });

    expect(await readDiff(tasks.state, changeOf(taskId), 'src/cart.ts')).toEqual({
      path: 'src/cart.ts',
      original: 'export const total = 1;\n',
      modified: 'export const total = 2;\n',
      unreadable: false,
    });
    expect(await readDiff(tasks.state, changeOf(taskId), 'src/auth/login.ts')).toMatchObject({ original: '', modified: 'export const login = () => true;\n' });
    expect(await readDiff(tasks.state, changeOf(taskId), 'README.md')).toMatchObject({ original: '# demo\n', modified: '' });
    await expect(readDiff(tasks.state, changeOf(taskId), '.git/config')).rejects.toMatchObject({ status: 404 });
  });

  it('still shows the change after the task is merged and its worktree is gone', async () => {
    script = [{ type: 'edit', path: 'src/cart.ts', content: 'export const total = 2;\n' }, { type: 'result', text: report() }];
    const taskId = await create();
    await tasks.idle();
    await tasks.approve(taskId, USER);
    const review = await buildReview(tasks.state, store, changeOf(taskId));
    expect(review.files.map((f) => f.path)).toEqual(['src/cart.ts']);
    expect((await readDiff(tasks.state, changeOf(taskId), 'src/cart.ts')).modified).toBe('export const total = 2;\n');
  });
});

describe('an approval cut off by the daemon stopping', () => {
  const finished = async () => {
    script = [{ type: 'edit', path: 'src/cart.ts', content: 'export const total = 2;\n' }, { type: 'result', text: report() }];
    const taskId = await create();
    await tasks.idle();
    return taskId;
  };
  /** What the daemon does up to the point it died: the merge is on the base branch, and (optionally) recorded. */
  const mergeThenDie = (taskId: string, recorded: boolean) => {
    const { branch } = tasks.task(taskId);
    repo.git('merge', '-q', '--no-ff', '-m', 'Merge task', branch!);
    const commit = repo.git('rev-parse', 'HEAD');
    store.append({ type: 'ReviewApproved', taskId, actor: USER });
    if (recorded) store.append({ type: 'TaskMerged', taskId, commit, into: 'main', actor: DAEMON_ACTOR });
    return commit;
  };

  it('is finished at the next start: the task is done, its Change merged, its worktree and branch removed', async () => {
    const taskId = await finished();
    const { worktreePath, branch } = tasks.task(taskId);
    const commit = mergeThenDie(taskId, true);
    expect(tasks.task(taskId).status).toBe('needs_review'); // merged, yet still asking for review: the stuck state

    const restarted = manager();
    restarted.recover();
    await restarted.idle();

    expect(restarted.task(taskId)).toMatchObject({ status: 'done', mergeCommit: commit, worktreePath: null });
    expect(restarted.state.changes[restarted.task(taskId).changeIds[0]!]!.status).toBe('merged');
    expect(types(taskId).slice(-3)).toEqual(['TaskMerged', 'TaskStatusChanged', 'WorktreeRemoved']);
    expect(existsSync(worktreePath!)).toBe(false);
    expect(repo.git('branch', '--list', branch!)).toBe('');
    expect(repo.git('rev-parse', 'main')).toBe(commit); // nothing was merged twice
    await restarted.shutdown();
  });

  it('is finished only once, however many times the daemon restarts', async () => {
    const taskId = await finished();
    mergeThenDie(taskId, true);
    for (let i = 0; i < 3; i++) {
      const restarted = manager();
      restarted.recover();
      await restarted.idle();
      await restarted.shutdown();
    }
    expect(statuses(taskId).filter((status) => status === 'done')).toHaveLength(1);
    expect(ofType(taskId, 'WorktreeRemoved')).toHaveLength(1);
  });

  it('approving again completes the task when the merge landed but was never recorded', async () => {
    const taskId = await finished();
    const commit = mergeThenDie(taskId, false);
    const restarted = manager();
    restarted.recover(); // marks the interrupted merge as failed, as before
    expect(restarted.task(taskId)).toMatchObject({ status: 'needs_review', mergeCommit: null });

    await restarted.approve(taskId, USER);

    expect(restarted.task(taskId)).toMatchObject({ status: 'done', mergeCommit: commit, mergeError: null });
    expect(repo.git('rev-parse', 'main')).toBe(commit);
    expect(ofType(taskId, 'TaskMerged')).toMatchObject([{ commit, into: 'main' }]);
    await restarted.shutdown();
  });

  it('approving a task whose branch someone merged by hand completes it rather than failing', async () => {
    const taskId = await finished();
    repo.git('merge', '-q', '--no-ff', '-m', 'merged by hand', tasks.task(taskId).branch!);
    repo.write('later.txt', 'more work on main\n');
    repo.commit('later work');

    await tasks.approve(taskId, USER);

    expect(tasks.task(taskId).status).toBe('done');
    expect(repo.git('log', '-1', '--format=%s', tasks.task(taskId).mergeCommit!)).toBe('merged by hand');
    expect(ofType(taskId, 'MergeFailed')).toEqual([]);
  });
});

describe('restart', () => {
  it('marks tasks that were in progress as failed, and derives the same state from the log', async () => {
    const hold = gate();
    script = [{ type: 'wait', for: hold.promise }, { type: 'result', text: report() }];
    const taskId = await create();
    await expect.poll(() => tasks.task(taskId).status).toBe('running');

    // A new manager over the same log, as after a crash: the old one's process is simply gone.
    const restarted = manager();
    restarted.recover();
    expect(restarted.task(taskId)).toMatchObject({ status: 'failed', statusReason: expect.stringMatching(/restarted/) as string });
    expect(restarted.state).toEqual(fold(store.read()));
    await restarted.shutdown();

    await tasks.discard(taskId, USER);
  });
});
