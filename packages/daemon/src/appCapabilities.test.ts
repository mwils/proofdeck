import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { APPS_PATH, TASKS_PATH, appPath, type AppFetchRequest } from '@proofdeck/shared';
import { AppCapabilities } from './appCapabilities';
import { appFetch, isRefusedAddress } from './appFetch';
import { AppManager } from './appManager';
import { AppStorage } from './appStorage';
import { BundleStore } from './bundleStore';
import { EventStore } from './eventStore';
import { FakeRunner } from './fakeRunner';
import { Identity } from './identity';
import { ClaudeCodeModelClient, FakeModelClient, type ModelClient } from './modelClient';
import { startServer, type DaemonServer } from './server';
import { TaskManager } from './taskManager';
import { makeRepo, report, waitFor, type TempRepo } from './testing';

describe('isRefusedAddress', () => {
  it.each(['127.0.0.1', '127.8.9.10', '::1', '[::1]', '0.0.0.0', '::', '169.254.169.254', 'fe80::1', '::ffff:127.0.0.1'])('refuses %s', (address) => {
    expect(isRefusedAddress(address)).toBe(true);
  });
  it.each(['8.8.8.8', '10.0.0.5', '192.168.1.20', '172.16.0.1', '2606:4700::1111', 'example.com'])('allows %s', (address) => {
    expect(isRefusedAddress(address)).toBe(false);
  });
});

describe('appFetch', () => {
  let server: Server;
  let base: string;
  const seen: { method: string; url: string; headers: Record<string, unknown>; body: string }[] = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: Buffer) => (body += chunk.toString()));
      req.on('end', () => {
        seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
        if (req.url === '/redirect') return res.writeHead(302, { location: '/landed' }).end();
        if (req.url === '/to-metadata') return res.writeHead(302, { location: 'http://169.254.169.254/latest' }).end();
        if (req.url === '/big') return res.end('x'.repeat(2000));
        if (req.url === '/slow') return void setTimeout(() => res.end('late'), 500);
        res.writeHead(201, { 'x-thing': 'yes', 'set-cookie': ['a=1', 'b=2'] }).end(`you sent ${req.method} ${body}`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
  beforeEach(() => {
    seen.length = 0;
  });

  // The test server is on loopback, which the proxy refuses; these tests loosen that to reach it.
  const local = { refuse: (address: string) => address.startsWith('169.254.') };
  const decode = (base64: string) => Buffer.from(base64, 'base64').toString();

  it('returns the status, headers and body, without forwarding connection headers', async () => {
    const response = await appFetch({ url: `${base}/x`, method: 'POST', headers: { Host: 'evil.example', 'X-Mine': '1' }, body: 'hi' }, local);
    expect(response).toMatchObject({ status: 201, url: `${base}/x`, headers: { 'x-thing': 'yes', 'set-cookie': 'a=1, b=2' } });
    expect(decode(response.bodyBase64)).toBe('you sent POST hi');
    expect(seen[0]!.headers).toMatchObject({ 'x-mine': '1', host: base.slice('http://'.length) });
  });

  it('follows redirects, turning a POST into a GET on 302', async () => {
    const response = await appFetch({ url: `${base}/redirect`, method: 'POST', body: 'x' }, local);
    expect(response.url).toBe(`${base}/landed`);
    expect(seen.map((r) => [r.method, r.url])).toEqual([
      ['POST', '/redirect'],
      ['GET', '/landed'],
    ]);
  });

  it('checks every redirect like the first request', async () => {
    await expect(appFetch({ url: `${base}/to-metadata` }, local)).rejects.toThrow('169.254.169.254 is an address apps may not reach');
  });

  it('refuses this machine by address and by name, and anything but http', async () => {
    await expect(appFetch({ url: `${base}/x` })).rejects.toThrow('127.0.0.1 is an address apps may not reach');
    await expect(appFetch({ url: 'http://[::1]:9/' })).rejects.toThrow('may not reach');
    const toLoopback = ((_host: string, _options: unknown, callback: (e: null, a: { address: string; family: number }[]) => void) =>
      callback(null, [{ address: '127.0.0.1', family: 4 }])) as never;
    await expect(appFetch({ url: 'http://sneaky.example/' }, { lookup: toLoopback })).rejects.toThrow(
      'sneaky.example resolves to 127.0.0.1, which apps may not reach',
    );
    await expect(appFetch({ url: 'file:///etc/passwd' })).rejects.toThrow('Only http and https');
  });

  it('gives up on responses that are too large or too slow', async () => {
    await expect(appFetch({ url: `${base}/big` }, { ...local, maxBytes: 1000 })).rejects.toThrow('larger than 1000 bytes');
    await expect(appFetch({ url: `${base}/slow` }, { ...local, timeoutMs: 100 })).rejects.toThrow('No response within 0.1 seconds');
  });
});

describe('AppStorage', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'proofdeck-kv-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('keeps JSON per app, durably, and apart from other apps', () => {
    const path = join(dir, 'events.db');
    const storage = new AppStorage(path);
    storage.run('a', { op: 'set', key: 'filters', value: { area: 'auth', open: true } });
    storage.run('a', { op: 'set', key: 'token:jira', value: 'secret' });
    storage.run('b', { op: 'set', key: 'filters', value: [1, 2] });
    storage.close();

    const again = new AppStorage(path);
    expect(again.run('a', { op: 'get', key: 'filters' })).toEqual({ area: 'auth', open: true });
    expect(again.run('b', { op: 'get', key: 'filters' })).toEqual([1, 2]);
    expect(again.run('a', { op: 'get', key: 'missing' })).toBeNull();
    expect(again.run('a', { op: 'keys' })).toEqual(['filters', 'token:jira']);
    expect(again.run('a', { op: 'keys', prefix: 'token:' })).toEqual(['token:jira']);
    again.run('a', { op: 'delete', key: 'filters' });
    expect(again.run('a', { op: 'keys' })).toEqual(['token:jira']);
    again.close();
  });

  it('limits each value and each app’s total', () => {
    const storage = new AppStorage(':memory:');
    expect(() => storage.run('a', { op: 'set', key: 'big', value: 'x'.repeat(300 * 1024) })).toThrow('at most 262144 are allowed');
    for (let i = 0; i < 20; i++) storage.run('a', { op: 'set', key: `k${i}`, value: 'x'.repeat(250 * 1024) });
    expect(() => storage.run('a', { op: 'set', key: 'one-more', value: 'x'.repeat(250 * 1024) })).toThrow('would exceed');
    // Overwriting a key does not count it twice, and another app has its own allowance.
    expect(() => storage.run('a', { op: 'set', key: 'k0', value: 'y'.repeat(250 * 1024) })).not.toThrow();
    expect(() => storage.run('b', { op: 'set', key: 'k', value: 'x'.repeat(250 * 1024) })).not.toThrow();
    storage.close();
  });
});

describe('ClaudeCodeModelClient', () => {
  let dir: string;
  let stub: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'proofdeck-model-'));
    stub = join(dir, 'claude.mjs');
    // Echoes its arguments and stdin back as the CLI's JSON result, or fails when the prompt says so.
    writeFileSync(
      stub,
      `let input = '';
process.stdin.on('data', (c) => (input += c));
process.stdin.on('end', () => {
  if (input === 'fail') { console.log(JSON.stringify({ result: 'rate limited', is_error: true })); process.exit(1); }
  console.log(JSON.stringify({ type: 'result', result: JSON.stringify({ args: process.argv.slice(2), input, cwd: process.cwd() }), is_error: false }));
});`,
    );
    chmodSync(stub, 0o755);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const client = (extra = {}) => new ClaudeCodeModelClient({ command: process.execPath, commandArgs: [stub], ...extra });

  it('asks for one text completion with every tool and MCP server off, in a throwaway directory', async () => {
    const { text } = await client({ model: 'claude-haiku-5-5' }).complete({ prompt: 'Summarise this', system: 'Be brief' });
    const ran = JSON.parse(text) as { args: string[]; input: string; cwd: string };
    expect(ran.input).toBe('Summarise this');
    expect(ran.args).toEqual([
      '-p', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence',
      '--system-prompt', 'Be brief', '--model', 'claude-haiku-5-5',
    ]);
    // The directory is removed afterwards, so only its name can be checked.
    expect(ran.cwd).toContain('proofdeck-complete-');
  });

  it('reports a failed call with what the CLI said', async () => {
    await expect(client().complete({ prompt: 'fail' })).rejects.toThrow('The model call failed: rate limited');
    await expect(new ClaudeCodeModelClient({ command: join(dir, 'missing') }).complete({ prompt: 'x' })).rejects.toThrow('Could not start');
  });
});

describe('app capabilities over HTTP', () => {
  let repo: TempRepo;
  let store: EventStore;
  let bundles: BundleStore;
  let storage: AppStorage;
  let tasks: TaskManager;
  let server: DaemonServer;
  let model: ModelClient;
  let fetched: AppFetchRequest[];
  let appId: string;
  /** Holds every scripted agent open after its approval, until the test ends. */
  let release: () => void;

  beforeEach(async () => {
    repo = makeRepo({ 'a.ts': 'export const a = 1;\n' });
    store = new EventStore(':memory:');
    bundles = new BundleStore(':memory:');
    storage = new AppStorage(':memory:');
    const hold = new Promise<void>((resolve) => (release = resolve));
    // The agent asks to run a command, so there is an approval for an app to decide.
    tasks = new TaskManager({
      store,
      worktreeRoot: repo.worktreeRoot,
      createRunner: () =>
        new FakeRunner([
          { type: 'attempt', action: { kind: 'shell', command: 'make deploy' }, then: [{ type: 'command', command: 'make deploy' }] },
          { type: 'wait', for: hold },
          { type: 'result', text: report() },
        ]),
    });
    model = new FakeModelClient();
    fetched = [];
    const apps = new AppManager({ store, bundles, state: () => tasks.state });
    const capabilities = new AppCapabilities({
      state: () => tasks.state,
      tasks,
      storage,
      model: { complete: (request) => model.complete(request) },
      fetch: (request) => {
        fetched.push(request);
        return Promise.resolve({ url: request.url, status: 200, statusText: 'OK', headers: {}, bodyBase64: Buffer.from('ok').toString('base64') });
      },
    });
    server = await startServer({ store, tasks, apps, capabilities, identity: new Identity(null) });
    appId = apps.createApp({ name: 'Triage', files: { 'index.html': '' } }, { id: 'user:me', displayName: 'Me' }).appId;
  });

  afterEach(async () => {
    // An agent blocked on an approval cannot be interrupted; answer it so shutdown can finish.
    for (const task of Object.values(tasks.state.tasks)) {
      for (const pending of task.pendingApprovals) tasks.decideApproval(task.id, { requestId: pending.requestId, decision: 'deny' }, { id: 'user:me', displayName: 'Me' });
    }
    release();
    await server.close();
    await tasks.shutdown();
    storage.close();
    bundles.close();
    store.close();
    repo.cleanup();
  });

  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${server.port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const command = (body: unknown) => post(appPath(appId, 'command'), body);
  const appActor = () => ({ id: `app:${appId}`, displayName: 'Triage (app)' });

  async function humanTask() {
    const response = await post(TASKS_PATH, { repoPath: repo.path, prompt: 'Deploy it' });
    return ((await response.json()) as { taskId: string }).taskId;
  }

  it('starts a task as the app, only in a repository proofdeck has worked in', async () => {
    expect((await command({ kind: 'createTask', repoPath: repo.path, prompt: 'x' })).status).toBe(400);
    await humanTask();
    const response = await command({ kind: 'createTask', repoPath: repo.path, prompt: 'Add a test' });
    expect(response.status).toBe(200);
    const { taskId } = (await response.json()) as { taskId: string };
    expect(store.read(taskId)[0]).toMatchObject({ type: 'TaskCreated', prompt: 'Add a test', actor: appActor() });
    // Let both scripted agents reach their approval request, so teardown can answer them.
    await waitFor(() => Object.values(tasks.state.tasks).every((task) => task.pendingApprovals.length === 1), 'both approval requests');
  });

  it('decides an approval and messages a running agent as the app', async () => {
    const taskId = await humanTask();
    await waitFor(() => tasks.task(taskId).pendingApprovals.length === 1, 'the approval request');
    const requestId = tasks.task(taskId).pendingApprovals[0]!.requestId;
    expect((await command({ kind: 'decideApproval', taskId, requestId, decision: 'allow', note: 'fine' })).status).toBe(200);
    expect(store.read(taskId).find((event) => event.type === 'ApprovalDecided')).toMatchObject({ decision: 'allow', actor: appActor() });

    await waitFor(() => tasks.task(taskId).status === 'running', 'the agent to resume');
    expect((await command({ kind: 'sendMessage', taskId, text: 'Use staging' })).status).toBe(200);
    expect(store.read(taskId).find((event) => event.type === 'UserMessageSent')).toMatchObject({ text: 'Use staging', actor: appActor() });
  });

  it('keeps storage, proxies fetches and asks the model for the app', async () => {
    expect(await (await post(appPath(appId, 'storage'), { op: 'set', key: 'k', value: { a: 1 } })).json()).toEqual({ result: null });
    expect(await (await post(appPath(appId, 'storage'), { op: 'get', key: 'k' })).json()).toEqual({ result: { a: 1 } });
    // Storage writes are the app's own data, not events.
    expect(store.read(appId).map((event) => event.type)).toEqual(['AppCreated', 'AppVersionPublished']);

    const response = await post(appPath(appId, 'fetch'), { url: 'https://jira.example/rest/api/2/issue/X-1', headers: { authorization: 'Bearer t' } });
    expect(await response.json()).toMatchObject({ status: 200, bodyBase64: Buffer.from('ok').toString('base64') });
    expect(fetched).toEqual([{ url: 'https://jira.example/rest/api/2/issue/X-1', method: 'GET', headers: { authorization: 'Bearer t' } }]);

    expect(await (await post(appPath(appId, 'complete'), { prompt: 'Hello' })).json()).toEqual({ text: '(fake model) You asked: Hello' });
  });

  it('refuses the app frame itself, unknown apps, and bad requests', async () => {
    for (const action of ['command', 'storage', 'fetch', 'complete'] as const) {
      expect((await post(appPath(appId, action), {}, { origin: 'null' })).status).toBe(403);
      expect((await post(appPath('nope', action), { op: 'keys', prompt: 'x', url: 'https://x.example', kind: 'sendMessage', taskId: 't', text: 'x' })).status).toBe(404);
    }
    expect((await command({ kind: 'approve', taskId: 'x' })).status).toBe(400);
    expect((await post(appPath(appId, 'fetch'), { url: 'not a url' })).status).toBe(400);
    expect((await post(APPS_PATH, {}, { origin: 'null' })).status).toBe(403);
  });

  it('runs at most two model calls at once', async () => {
    let active = 0;
    let peak = 0;
    model = {
      complete: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 30));
        active -= 1;
        return { text: 'ok' };
      },
    };
    const answers = await Promise.all([1, 2, 3, 4, 5].map(() => post(appPath(appId, 'complete'), { prompt: 'x' })));
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200, 200]);
    expect(peak).toBe(2);
  });
});
