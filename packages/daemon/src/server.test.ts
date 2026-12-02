import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import {
  AUDIT_PATH,
  AuditPageSchema,
  CreateTaskResultSchema,
  IDENTITY_PATH,
  IdentitySchema,
  EVENTS_PATH,
  FileDiffSchema,
  ReviewSchema,
  ServerMessageSchema,
  TASKS_PATH,
  fold,
  changePath,
  taskPath,
  type ServerMessage,
} from '@proofdeck/shared';
import { EventStore } from './eventStore';
import { FakeRunner, type FakeScript } from './fakeRunner';
import { Identity } from './identity';
import { startServer, type DaemonServer } from './server';
import { TaskManager } from './taskManager';
import { makeRepo, report, waitFor, type TempRepo } from './testing';

let repo: TempRepo;
let store: EventStore;
let tasks: TaskManager;
let server: DaemonServer;
let identity: Identity;
let script: FakeScript;
const sockets: WebSocket[] = [];

beforeEach(async () => {
  repo = makeRepo({ 'src/cart.ts': 'export const total = 1;\n' });
  store = new EventStore(':memory:');
  script = [
    { type: 'edit', path: 'src/cart.ts', content: 'export const total = 2;\n' },
    { type: 'command', command: 'pnpm test', exitCode: 0 },
    { type: 'result', text: report({ summary: 'Doubled it.' }) },
  ];
  tasks = new TaskManager({ store, worktreeRoot: repo.worktreeRoot, createRunner: () => new FakeRunner(script) });
  identity = new Identity(null);
  server = await startServer({ store, tasks, identity });
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await server.close();
  await tasks.shutdown();
  store.close();
  repo.cleanup();
});

const changeOf = (taskId: string) => tasks.task(taskId).changeIds.at(-1)!;
const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;

/** Opens the event stream and collects every message it receives. */
function openStream(query = '', headers: Record<string, string> = {}) {
  const socket = new WebSocket(`ws://127.0.0.1:${server.port}${EVENTS_PATH}${query}`, { headers });
  sockets.push(socket);
  const messages: ServerMessage[] = [];
  let closeCode: number | undefined;
  let refused = false;
  socket.on('message', (data: Buffer) => {
    messages.push(ServerMessageSchema.parse(JSON.parse(data.toString('utf8'))));
  });
  socket.on('close', (code) => {
    closeCode = code;
  });
  socket.on('error', () => {
    refused = true;
  });
  return { messages, closeCode: () => closeCode, refused: () => refused };
}

function post(path: string, body: unknown = {}, headers: Record<string, string> = {}) {
  return fetch(url(path), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function createTask(prompt = 'Double the total', headers: Record<string, string> = {}) {
  const response = await post(TASKS_PATH, { repoPath: repo.path, prompt }, headers);
  expect(response.status).toBe(201);
  return CreateTaskResultSchema.parse(await response.json());
}

const append = (taskId: string) => store.append({ type: 'TaskCreated', taskId, title: 't' });

describe('HTTP commands', () => {
  it('creates a task, runs it, and records who asked', async () => {
    const { taskId, seq } = await createTask('Double the total');
    await tasks.idle();

    expect(store.read(taskId)[0]).toMatchObject({ seq, type: 'TaskCreated', prompt: 'Double the total', actor: identity.current });
    expect(tasks.task(taskId).status).toBe('needs_review');
  });

  it('rejects invalid commands without appending', async () => {
    expect((await post(TASKS_PATH, { repoPath: repo.path, prompt: '' })).status).toBe(400);
    expect((await post(TASKS_PATH, { prompt: 'no repo' })).status).toBe(400);
    expect((await post(TASKS_PATH, 'not json')).status).toBe(400);
    const notRepo = await post(TASKS_PATH, { repoPath: '/nonexistent', prompt: 'x' });
    expect(notRepo.status).toBe(400);
    expect(await notRepo.json()).toEqual({ error: '/nonexistent is not a directory' });
    expect(store.read()).toEqual([]);
  });

  it('serves folded state', async () => {
    append('a');
    const response = await fetch(url(TASKS_PATH));
    expect(await response.json()).toEqual(fold(store.read()));
  });

  it('serves the review and a file diff', async () => {
    const { taskId } = await createTask();
    await tasks.idle();

    const review = ReviewSchema.parse(await (await fetch(url(changePath(changeOf(taskId), 'review')))).json());
    expect(review.report?.summary).toBe('Doubled it.');
    expect(review.files.map((file) => file.path)).toEqual(['src/cart.ts']);
    expect(review.evidence.commands).toMatchObject([{ command: 'pnpm test', exitCode: 0 }]);

    const diff = FileDiffSchema.parse(
      await (await fetch(url(`${changePath(changeOf(taskId), 'diff')}?path=${encodeURIComponent('src/cart.ts')}`))).json(),
    );
    expect(diff).toMatchObject({ original: 'export const total = 1;\n', modified: 'export const total = 2;\n' });

    expect((await fetch(url(changePath(changeOf(taskId), 'diff')))).status).toBe(400);
    expect((await fetch(url(changePath('nope', 'review')))).status).toBe(404);
  });

  it('approves: merges and reports conflicts as 409', async () => {
    const { taskId } = await createTask();
    await tasks.idle();
    const response = await post(taskPath(taskId, 'approve'));
    expect(response.status).toBe(200);
    expect(tasks.task(taskId).status).toBe('done');
    expect(repo.git('show', 'main:src/cart.ts')).toBe('export const total = 2;');

    const again = await post(taskPath(taskId, 'approve'));
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'Cannot approve a task that is done' });
  });

  it('requests changes and discards', async () => {
    const { taskId } = await createTask();
    await tasks.idle();

    expect((await post(taskPath(taskId, 'request-changes'), { message: '' })).status).toBe(400);
    expect((await post(taskPath(taskId, 'request-changes'), { message: 'Triple it instead' })).status).toBe(200);
    await tasks.idle();
    expect(tasks.task(taskId)).toMatchObject({ status: 'needs_review', runs: 2 });

    expect((await post(taskPath(taskId, 'discard'))).status).toBe(200);
    expect(tasks.task(taskId).status).toBe('discarded');
  });
});

describe('steering and audit over HTTP', () => {
  it('pauses on an approval request, takes a decision, and records who made it', async () => {
    script = [
      { type: 'attempt', action: { kind: 'shell', command: 'npm publish' }, then: [{ type: 'command', command: 'npm publish' }] },
      { type: 'result', text: report() },
    ];
    const { taskId } = await createTask('Publish');
    await waitFor(() => tasks.task(taskId).status === 'awaiting_approval', 'approval request');
    const { requestId } = tasks.task(taskId).pendingApprovals[0]!;

    expect((await post(taskPath(taskId, 'decide'), { requestId, decision: 'maybe' })).status).toBe(400);
    const decided = await post(taskPath(taskId, 'decide'), { requestId, decision: 'allow' });
    expect(decided.status).toBe(200);
    await tasks.idle();
    expect(tasks.task(taskId).status).toBe('needs_review');
    expect((await post(taskPath(taskId, 'decide'), { requestId, decision: 'allow' })).status).toBe(409);

    const page = AuditPageSchema.parse(await (await fetch(url(`${AUDIT_PATH}?taskId=${taskId}&actor=${identity.current.id}&type=ApprovalDecided`))).json());
    expect(page.events.map((event) => event.type)).toEqual(['ApprovalDecided']);
    expect(page.actors).toContain(identity.current.id);
    expect((await fetch(url(`${AUDIT_PATH}?limit=0`))).status).toBe(400);
  });

  it('messages and interrupts a running agent', async () => {
    script = [{ type: 'wait', for: new Promise(() => {}) }, { type: 'result', text: report() }];
    const { taskId } = await createTask('Long job');
    await waitFor(() => tasks.task(taskId).sessionId !== null, 'agent start');

    expect((await post(taskPath(taskId, 'message'), { text: '' })).status).toBe(400);
    expect((await post(taskPath(taskId, 'message'), { text: 'Use the logger' })).status).toBe(200);
    expect((await post(taskPath(taskId, 'interrupt'))).status).toBe(200);
    await tasks.idle();

    expect(store.read(taskId).filter((e) => e.type === 'UserMessageSent' || e.type === 'AgentInterrupted').map((e) => e.type)).toEqual([
      'UserMessageSent',
      'AgentInterrupted',
    ]);
    expect(tasks.task(taskId).status).toBe('needs_review');
    expect((await post(taskPath(taskId, 'interrupt'))).status).toBe(409);
  });
});

describe('identity and exposure over HTTP', () => {
  it('reports the local person with a stable id, and renames without changing it', async () => {
    const before = IdentitySchema.parse(await (await fetch(url(IDENTITY_PATH))).json());
    expect(before).toEqual({ actor: identity.current, githubLogin: null });
    expect(before.actor.id).toMatch(/^user:/);

    const renamed = IdentitySchema.parse(await (await post(IDENTITY_PATH, { displayName: 'Matt W' })).json());
    expect(renamed.actor).toEqual({ id: before.actor.id, displayName: 'Matt W' });
    expect((await post(IDENTITY_PATH, { displayName: ' ' })).status).toBe(400);

    // Later commands carry the new name and the same id.
    const { taskId } = await createTask();
    expect(store.read(taskId)[0]!.actor).toEqual({ id: before.actor.id, displayName: 'Matt W' });
  });

  it('records an exposure against a change, attributed to the local person', async () => {
    const { taskId } = await createTask();
    await tasks.idle();
    const changeId = changeOf(taskId);
    const headSha = tasks.state.changes[changeId]!.headSha;

    const sent = await post(changePath(changeId, 'exposure'), { kind: 'file_diff', target: 'src/cart.ts', headSha, durationMs: 4200 });
    expect(sent.status).toBe(200);
    expect(store.read(changeId).at(-1)).toMatchObject({
      type: 'ReviewExposure',
      changeId,
      kind: 'file_diff',
      target: 'src/cart.ts',
      headSha,
      durationMs: 4200,
      actor: identity.current,
    });

    expect((await post(changePath(changeId, 'exposure'), { kind: 'glance', target: 'x', headSha, durationMs: 1 })).status).toBe(400);
    expect((await post(changePath('nope', 'exposure'), { kind: 'summary', target: 'summary', headSha, durationMs: 1 })).status).toBe(404);
  });
});

describe('only this machine may command the daemon', () => {
  it('refuses requests addressed to a non-loopback host name', async () => {
    // As after a DNS rebind: the request reaches us, but names another host.
    const status = await new Promise<number | undefined>((resolve, reject) => {
      request({ port: server.port, host: '127.0.0.1', path: TASKS_PATH, headers: { host: 'evil.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode);
      })
        .on('error', reject)
        .end();
    });
    expect(status).toBe(403);
  });

  it('refuses browser requests from other origins, and form-encoded commands', async () => {
    const crossOrigin = await post(TASKS_PATH, { repoPath: repo.path, prompt: 'x' }, { origin: 'https://evil.example' });
    expect(crossOrigin.status).toBe(403);
    const form = await post(TASKS_PATH, JSON.stringify({ repoPath: repo.path, prompt: 'x' }), { 'content-type': 'text/plain' });
    expect(form.status).toBe(400);
    expect(store.read()).toEqual([]);

    const local = await post(TASKS_PATH, { repoPath: repo.path, prompt: 'x' }, { origin: 'http://localhost:5173' });
    expect(local.status).toBe(201);
  });

  it('refuses event stream connections from other origins', async () => {
    append('a');
    const stream = openStream('', { origin: 'https://evil.example' });
    await waitFor(() => stream.refused(), 'refusal');
    expect(stream.messages).toEqual([]);
  });
});

describe('WebSocket', () => {
  it('replays from the start, marks caught-up, then streams live events', async () => {
    append('a');
    store.append({ type: 'TaskStatusChanged', taskId: 'a', status: 'running' });

    const { messages } = openStream();
    await waitFor(() => messages.length === 3, 'replay');
    expect(messages.map((m) => (m.type === 'event' ? m.event.seq : m.type))).toEqual([1, 2, 'caughtUp']);
    expect(messages[2]).toEqual({ type: 'caughtUp', lastSeq: 2 });

    const live = store.append({ type: 'AgentOutput', taskId: 'a', stream: 'stdout', text: 'hi' });
    await waitFor(() => messages.length === 4, 'live event');
    expect(messages[3]).toEqual({ type: 'event', event: live });
  });

  it('replays only events after the requested sequence number', async () => {
    for (let i = 0; i < 5; i++) append(`t${i}`);

    const { messages } = openStream('?afterSeq=3');
    await waitFor(() => messages.some((m) => m.type === 'caughtUp'), 'replay');
    expect(messages).toEqual([
      { type: 'event', event: store.read()[3] },
      { type: 'event', event: store.read()[4] },
      { type: 'caughtUp', lastSeq: 5 },
    ]);
  });

  it('delivers every event exactly once, in order, when appends race the connection', async () => {
    const total = 200;
    const { messages } = openStream();
    for (let i = 0; i < total; i++) {
      append(`t${i}`);
      if (i % 20 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    const seqs = () => messages.flatMap((m) => (m.type === 'event' ? [m.event.seq] : []));
    await waitFor(() => seqs().length >= total, 'all events');
    expect(seqs()).toEqual(Array.from({ length: total }, (_, i) => i + 1));
  });

  it('streams a whole task run to a connected client', async () => {
    const { messages } = openStream();
    await waitFor(() => messages.length === 1, 'caughtUp');
    const { taskId } = await createTask();
    await tasks.idle();
    const streamed = () => messages.flatMap((m) => (m.type === 'event' ? [m.event] : []));
    await waitFor(() => streamed().length === store.read().length, 'all events');
    expect(streamed()).toEqual(store.read());
    expect(fold(streamed()).tasks[taskId]?.status).toBe('needs_review');
  });

  it('closes connections that send a malformed afterSeq', async () => {
    const stream = openStream('?afterSeq=abc');
    await waitFor(() => stream.closeCode() !== undefined, 'close');
    expect(stream.closeCode()).toBe(1008);
    expect(stream.messages).toEqual([]);
  });
});
