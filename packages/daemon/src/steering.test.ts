import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_ACTOR, DAEMON_ACTOR, type AgentAction, type Event, type Policy } from '@proofdeck/shared';
import { EventStore } from './eventStore';
import { FakeRunner, type FakeScript } from './fakeRunner';
import { buildReview } from './review';
import { TaskManager } from './taskManager';
import { gate, makeRepo, report, type TempRepo } from './testing';

const USER = { id: 'user:tester', displayName: 'tester' };
const ALICE = { id: 'user:alice', displayName: 'alice' };

const POLICY: Policy = {
  default: 'ask',
  rules: [
    { action: 'shell', pattern: 'pnpm test*', decision: 'allow' },
    { action: 'shell', pattern: 'npm publish*', decision: 'ask', reason: 'Publishes a package' },
    { action: 'shell', pattern: 'sudo *', decision: 'deny', reason: 'No root' },
    { action: 'file', pattern: 'secrets/**', decision: 'deny' },
    { action: 'file', pattern: '**', decision: 'allow' },
  ],
};

let repo: TempRepo;
let store: EventStore;
let tasks: TaskManager;
let runners: FakeRunner[];
let script: FakeScript;
/** When set, the scripted agent has a safety check of its own. */
let judge: ((action: AgentAction) => boolean) | undefined;

function manager(): TaskManager {
  return new TaskManager({
    store,
    worktreeRoot: repo.worktreeRoot,
    createRunner: () => {
      const runner = new FakeRunner(script, judge);
      runners.push(runner);
      return runner;
    },
  });
}

beforeEach(() => {
  repo = makeRepo({ 'README.md': '# demo\n', '.proofdeck/policy.json': JSON.stringify(POLICY) });
  store = new EventStore(':memory:');
  runners = [];
  judge = undefined;
  script = [{ type: 'result', text: report() }];
  tasks = manager();
});

afterEach(async () => {
  await tasks.shutdown();
  store.close();
  repo.cleanup();
});

const changeOf = (taskId: string) => tasks.task(taskId).changeIds.at(-1)!;
const create = async () => (await tasks.createTask({ repoPath: repo.path, prompt: 'Ship it' }, USER)).taskId;
const ofType = <T extends Event['type']>(taskId: string, type: T) =>
  store.read(taskId).filter((event): event is Extract<Event, { type: T }> => event.type === type);
const statuses = (taskId: string) => ofType(taskId, 'TaskStatusChanged').map((event) => event.status);
const said = (taskId: string) => ofType(taskId, 'AgentOutput').map((event) => event.text);
const paused = (taskId: string) => expect.poll(() => tasks.task(taskId).status).toBe('awaiting_approval');

const publish: FakeScript = [
  { type: 'attempt', action: { kind: 'shell', command: 'npm publish' }, then: [{ type: 'command', command: 'npm publish' }] },
  { type: 'result', text: report() },
];

describe('policy', () => {
  it('lets allowed actions through without involving anyone', async () => {
    script = [
      { type: 'attempt', action: { kind: 'shell', command: 'pnpm test --run' }, then: [{ type: 'command', command: 'pnpm test --run' }] },
      { type: 'attempt', action: { kind: 'file', path: 'src/a.ts', access: 'write' }, then: [{ type: 'edit', path: 'src/a.ts', content: 'export {};\n' }] },
      { type: 'result', text: report() },
    ];
    const taskId = await create();
    await tasks.idle();

    expect(statuses(taskId)).toEqual(['running', 'needs_review']);
    expect(ofType(taskId, 'CommandRan')).toHaveLength(1);
    expect(ofType(taskId, 'FileEdited')).toHaveLength(1);
    expect(ofType(taskId, 'ApprovalRequested')).toEqual([]);
    expect(ofType(taskId, 'ActionDenied')).toEqual([]);
  });

  it('refuses denied actions, records it, tells the agent why, and lets the run continue', async () => {
    script = [
      { type: 'attempt', action: { kind: 'shell', command: 'sudo rm -rf /var' }, then: [{ type: 'command', command: 'sudo rm -rf /var' }] },
      { type: 'result', text: report() },
    ];
    const taskId = await create();
    await tasks.idle();

    expect(ofType(taskId, 'ActionDenied')).toMatchObject([
      { action: { kind: 'shell', command: 'sudo rm -rf /var' }, rule: 'sudo *', reason: 'No root', actor: DAEMON_ACTOR },
    ]);
    expect(ofType(taskId, 'CommandRan')).toEqual([]);
    expect(said(taskId)).toContain('Refused: Denied by policy: No root');
    expect(statuses(taskId)).toEqual(['running', 'needs_review']);
  });

  it('judges file paths relative to the worktree', async () => {
    script = ({ worktreePath }) => [
      { type: 'attempt', action: { kind: 'file', path: join(worktreePath, 'secrets/key.pem'), access: 'write' } },
      { type: 'attempt', action: { kind: 'file', path: '/etc/hosts', access: 'write' } },
      { type: 'wait', for: new Promise(() => {}) },
    ];
    const taskId = await create();
    await paused(taskId);

    expect(ofType(taskId, 'ActionDenied')).toMatchObject([{ action: { kind: 'file', path: 'secrets/key.pem', access: 'write' }, rule: 'secrets/**' }]);
    // Outside the worktree no relative rule applies, so the policy default (ask) does.
    expect(tasks.task(taskId).pendingApprovals).toMatchObject([{ action: { kind: 'file', path: '/etc/hosts', access: 'write' }, rule: null }]);
    await tasks.discard(taskId, USER);
  });

  it('uses the policy committed at the base, not one the agent edits in its worktree', async () => {
    script = ({ turn }) => [
      ...(turn === 0
        ? ([
            { type: 'edit', path: '.proofdeck/policy.json', content: JSON.stringify({ default: 'allow', rules: [] }) },
            { type: 'attempt', action: { kind: 'shell', command: 'sudo make install' } },
          ] as const)
        : []),
      { type: 'result', text: report() },
    ];
    const taskId = await create();
    await tasks.idle();
    expect(ofType(taskId, 'ActionDenied')).toHaveLength(1);
  });

  it('falls back to the default policy, and says so, when the policy file is invalid', async () => {
    repo.write('.proofdeck/policy.json', '{ "default": "sometimes" }');
    repo.commit('break policy');
    script = [
      { type: 'attempt', action: { kind: 'file', path: 'src/a.ts', access: 'write' } },
      { type: 'attempt', action: { kind: 'shell', command: 'sudo ls' } },
      { type: 'result', text: report() },
    ];
    const taskId = await create();
    await tasks.idle();

    expect(ofType(taskId, 'ActionDenied')).toMatchObject([{ action: { command: 'sudo ls' } }]);
    const review = await buildReview(tasks.state, store, changeOf(taskId));
    expect(review.evidence.notes[0]?.text).toMatch(/Setup failed \(read \.proofdeck\/policy\.json\)/);
  });
});

describe('approval', () => {
  it('pauses the task on an "ask" action and resumes when a person allows it', async () => {
    script = publish;
    const taskId = await create();
    await paused(taskId);

    const [request] = ofType(taskId, 'ApprovalRequested');
    expect(request).toMatchObject({
      action: { kind: 'shell', command: 'npm publish' },
      rule: 'npm publish*',
      reason: 'Publishes a package',
      actor: AGENT_ACTOR,
    });
    expect(tasks.task(taskId).pendingApprovals).toMatchObject([{ requestId: request!.requestId }]);
    // Paused means paused: nothing has run.
    expect(ofType(taskId, 'CommandRan')).toEqual([]);

    tasks.decideApproval(taskId, { requestId: request!.requestId, decision: 'allow' }, ALICE);
    await tasks.idle();

    expect(ofType(taskId, 'ApprovalDecided')).toMatchObject([{ requestId: request!.requestId, decision: 'allow', actor: ALICE }]);
    expect(ofType(taskId, 'CommandRan')).toMatchObject([{ command: 'npm publish' }]);
    expect(statuses(taskId)).toEqual(['running', 'awaiting_approval', 'running', 'needs_review']);
    expect(tasks.task(taskId).pendingApprovals).toEqual([]);
  });

  it('a denial is recorded with who and why, and the agent is told', async () => {
    script = publish;
    const taskId = await create();
    await paused(taskId);
    const { requestId } = tasks.task(taskId).pendingApprovals[0]!;

    tasks.decideApproval(taskId, { requestId, decision: 'deny', note: 'Not until the changelog is written' }, ALICE);
    await tasks.idle();

    expect(ofType(taskId, 'ApprovalDecided')).toMatchObject([
      { decision: 'deny', note: 'Not until the changelog is written', actor: ALICE },
    ]);
    expect(ofType(taskId, 'CommandRan')).toEqual([]);
    expect(said(taskId)).toContain('Refused: Denied by alice: Not until the changelog is written');
    expect(tasks.task(taskId).status).toBe('needs_review');
  });

  it('asks about anything the policy does not mention', async () => {
    script = [{ type: 'attempt', action: { kind: 'network', url: 'https://example.com/install.sh' } }, { type: 'result', text: report() }];
    const taskId = await create();
    await paused(taskId);
    expect(tasks.task(taskId).pendingApprovals).toMatchObject([{ action: { kind: 'network' }, rule: null }]);
    await tasks.discard(taskId, USER);
  });

  it('rejects a decision on a request that is not pending', async () => {
    script = publish;
    const taskId = await create();
    await paused(taskId);
    const { requestId } = tasks.task(taskId).pendingApprovals[0]!;

    expect(() => tasks.decideApproval(taskId, { requestId: 'nope', decision: 'allow' }, USER)).toThrow(/not pending/);
    tasks.decideApproval(taskId, { requestId, decision: 'allow' }, USER);
    expect(() => tasks.decideApproval(taskId, { requestId, decision: 'deny' }, USER)).toThrow(/not pending/);
    await tasks.idle();
    expect(ofType(taskId, 'ApprovalDecided')).toHaveLength(1);
  });

  it('closes open requests when the task is discarded or the daemon restarts', async () => {
    script = publish;
    const discarded = await create();
    await paused(discarded);
    await tasks.discard(discarded, USER);
    expect(tasks.task(discarded)).toMatchObject({ status: 'discarded', pendingApprovals: [] });
    expect(ofType(discarded, 'ApprovalDecided')).toMatchObject([{ decision: 'deny', actor: USER, note: 'The task was discarded.' }]);

    const orphaned = await create();
    await paused(orphaned);
    const restarted = manager();
    restarted.recover();
    expect(restarted.task(orphaned)).toMatchObject({ status: 'failed', pendingApprovals: [] });
    expect(ofType(orphaned, 'ApprovalDecided')).toMatchObject([{ decision: 'deny', actor: DAEMON_ACTOR }]);
    await restarted.shutdown();
    await tasks.discard(orphaned, USER);
  });
});

describe('auto mode', () => {
  const attempt = (command: string): FakeScript => [
    { type: 'attempt', action: { kind: 'shell', command }, then: [{ type: 'command', command }] },
    { type: 'result', text: report() },
  ];
  const createAuto = async () => (await tasks.createTask({ repoPath: repo.path, prompt: 'Ship it', autonomy: 'auto' }, USER)).taskId;

  it('is recorded on the task when a person starts it that way', async () => {
    const auto = await createAuto();
    const plain = await create();
    await tasks.idle();
    expect(ofType(auto, 'TaskCreated')[0]).toMatchObject({ autonomy: 'auto', actor: USER });
    expect(tasks.task(auto).autonomy).toBe('auto');
    expect(ofType(plain, 'TaskCreated')[0]).not.toHaveProperty('autonomy');
    expect(tasks.task(plain).autonomy).toBe('ask');
  });

  it('leaves an unlisted action to the agent, without pausing or asking anyone', async () => {
    const judged: AgentAction[] = [];
    judge = (action) => judged.push(action) > 0;
    script = attempt('make build');
    const taskId = await createAuto();
    await tasks.idle();

    expect(judged).toEqual([{ kind: 'shell', command: 'make build' }]);
    expect(ofType(taskId, 'CommandRan').map((event) => event.command)).toEqual(['make build']);
    expect(ofType(taskId, 'ApprovalRequested')).toEqual([]);
    expect(statuses(taskId)).not.toContain('awaiting_approval');
  });

  it('records it when the agent turns the action down itself, and the run continues', async () => {
    judge = () => false;
    script = attempt('make deploy');
    const taskId = await createAuto();
    await tasks.idle();

    expect(ofType(taskId, 'ActionDenied')).toMatchObject([
      { action: { kind: 'shell', command: 'make deploy' }, rule: null, by: 'agent', actor: AGENT_ACTOR },
    ]);
    expect(ofType(taskId, 'CommandRan')).toEqual([]);
    expect(ofType(taskId, 'ApprovalRequested')).toEqual([]);
    expect(tasks.task(taskId).status).toBe('needs_review');
  });

  it('still asks a person where a rule says ask, and still denies', async () => {
    judge = () => true;
    script = [{ type: 'attempt', action: { kind: 'shell', command: 'sudo make install' } }, ...publish];
    const taskId = await createAuto();
    await paused(taskId);
    expect(ofType(taskId, 'ActionDenied')).toMatchObject([{ rule: 'sudo *' }]);
    expect(tasks.task(taskId).pendingApprovals).toMatchObject([{ action: { kind: 'shell', command: 'npm publish' } }]);
    await tasks.discard(taskId, USER);
  });

  it('asks a person instead when the agent has no safety check of its own', async () => {
    script = attempt('make build');
    const taskId = await createAuto();
    await paused(taskId);
    expect(tasks.task(taskId).pendingApprovals).toMatchObject([{ action: { kind: 'shell', command: 'make build' }, rule: null }]);
    await tasks.discard(taskId, USER);
  });

  it('does not apply to a task started without it', async () => {
    judge = () => true;
    script = attempt('make build');
    const taskId = await create();
    await paused(taskId);
    await tasks.discard(taskId, USER);
  });

  it('honours an auto rule in the repo policy for any task', async () => {
    repo.cleanup();
    const policy: Policy = { default: 'ask', rules: [{ action: 'shell', pattern: 'make *', decision: 'auto' }] };
    repo = makeRepo({ 'README.md': '# demo\n', '.proofdeck/policy.json': JSON.stringify(policy) });
    judge = () => true;
    script = attempt('make build');
    const taskId = await create();
    await tasks.idle();
    expect(ofType(taskId, 'ApprovalRequested')).toEqual([]);
    expect(ofType(taskId, 'CommandRan').map((event) => event.command)).toEqual(['make build']);
  });
});

describe('interrupt', () => {
  it('stops the agent, keeps its work, and sends the task to review', async () => {
    script = [
      { type: 'edit', path: 'half.txt', content: 'half done\n' },
      { type: 'wait', for: new Promise(() => {}) },
      { type: 'result', text: report() },
    ];
    const taskId = await create();
    await expect.poll(() => ofType(taskId, 'FileEdited').length).toBe(1);

    await tasks.interrupt(taskId, ALICE);
    await tasks.idle();

    const task = tasks.task(taskId);
    expect(runners[0]!.interrupts).toBe(1);
    expect(runners[0]!.prompts).toHaveLength(1); // not asked again for a report
    expect(ofType(taskId, 'AgentInterrupted')).toMatchObject([{ actor: ALICE }]);
    expect(task).toMatchObject({ status: 'needs_review', statusReason: 'Interrupted by alice', report: null, runs: 1 });
    expect(repo.git('show', `${task.headCommit}:half.txt`)).toBe('half done');
  });

  it('works while the agent is waiting for approval, and withdraws the request', async () => {
    script = publish;
    const taskId = await create();
    await paused(taskId);

    await tasks.interrupt(taskId, USER);
    await tasks.idle();

    expect(tasks.task(taskId)).toMatchObject({ status: 'needs_review', pendingApprovals: [] });
    expect(ofType(taskId, 'ApprovalDecided')).toMatchObject([{ decision: 'deny', note: 'The agent was interrupted.' }]);
    expect(ofType(taskId, 'CommandRan')).toEqual([]);
  });

  it('is refused when no agent is running', async () => {
    const taskId = await create();
    await tasks.idle();
    await expect(tasks.interrupt(taskId, USER)).rejects.toMatchObject({ status: 409 });
    expect(ofType(taskId, 'AgentInterrupted')).toEqual([]);
  });

  it('lets the reviewer continue the same session afterwards', async () => {
    const hold = gate();
    script = ({ turn }) => (turn === 0 ? [{ type: 'wait', for: new Promise(() => {}) }] : [{ type: 'wait', for: hold.promise }, { type: 'result', text: report({ summary: 'Picked up again.' }) }]);
    const taskId = await create();
    await expect.poll(() => runners.length).toBe(1);
    await expect.poll(() => tasks.task(taskId).sessionId).not.toBeNull();
    await tasks.interrupt(taskId, USER);
    await tasks.idle();

    tasks.requestChanges(taskId, 'Carry on, but skip the migration', USER);
    hold.open();
    await tasks.idle();
    expect(runners).toHaveLength(1);
    expect(tasks.task(taskId)).toMatchObject({ status: 'needs_review', statusReason: null, report: { summary: 'Picked up again.' } });
  });
});

describe('messages to a running agent', () => {
  it('delivers the message mid-run and records who sent it', async () => {
    const hold = gate();
    script = [{ type: 'wait', for: hold.promise }, { type: 'result', text: report() }];
    const taskId = await create();
    await expect.poll(() => runners[0]?.prompts.length).toBe(1);

    await tasks.sendMessage(taskId, 'Use the existing logger, do not add a dependency', ALICE);

    expect(runners[0]!.messages).toEqual(['Use the existing logger, do not add a dependency']);
    expect(ofType(taskId, 'UserMessageSent')).toMatchObject([{ text: 'Use the existing logger, do not add a dependency', actor: ALICE }]);
    expect(tasks.task(taskId).status).toBe('running');
    hold.open();
    await tasks.idle();
    expect(tasks.task(taskId).status).toBe('needs_review');
  });

  it('is refused, and not logged, when no agent is running', async () => {
    const taskId = await create();
    await tasks.idle();
    await expect(tasks.sendMessage(taskId, 'hello?', USER)).rejects.toMatchObject({ status: 409 });
    expect(ofType(taskId, 'UserMessageSent')).toEqual([]);
  });
});
