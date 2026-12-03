import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE_CONNECT, BRIDGE_HELLO, fold, type AppCommand, type AppContext, type AppFetchRequest, type Event, type State } from '@proofdeck/shared';
import { AppBridgeHost, type BridgeDeps, type FrameWindow } from './appBridge';

const ts = '2026-12-01T10:00:00.000Z';
const state: State = fold([{ seq: 1, ts, type: 'TaskCreated', taskId: 't1', title: 'Fix login', repoPath: '/repo' }]);

/** The app's end: the frame window the host posts to, and the port it is handed. */
class FakeFrame implements FrameWindow {
  port: MessagePort | null = null;
  connects = 0;
  readonly received: unknown[] = [];
  private nextId = 1;
  private readonly waiting = new Map<number, (message: unknown) => void>();

  postMessage(message: unknown, _origin: string, transfer: Transferable[]): void {
    expect(message).toEqual({ type: BRIDGE_CONNECT });
    this.connects += 1;
    this.port = transfer[0] as MessagePort;
    this.port.onmessage = (event: MessageEvent) => {
      const data = event.data as { type: string; id?: number };
      this.received.push(data);
      if (data.type === 'response' && data.id !== undefined) this.waiting.get(data.id)?.(data);
    };
  }

  call(method: string, params: unknown = {}): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.port!.postMessage({ id, method, params });
    });
  }
}

const hosts: AppBridgeHost[] = [];
const frames: FakeFrame[] = [];
afterEach(() => {
  for (const host of hosts.splice(0)) host.close();
  for (const frame of frames.splice(0)) frame.port?.close();
});

function setup(overrides: Partial<BridgeDeps> = {}) {
  const listeners = new Set<(event: Event) => void>();
  let context: AppContext = { appId: 'a1', appName: 'Board', version: 1, repo: '/repo', repos: ['/repo'] };
  const deps: BridgeDeps = {
    getState: () => state,
    context: () => context,
    onEvent: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    review: (changeId) => Promise.resolve({ changeId }),
    diff: (changeId, path) => Promise.resolve({ changeId, path }),
    readRepoFile: (query) => Promise.resolve({ ...query, content: 'x' }),
    open: vi.fn(),
    command: vi.fn((command: AppCommand) => Promise.resolve(command.kind === 'createTask' ? { taskId: 't9', seq: 9 } : { ok: true })),
    storage: vi.fn(() => Promise.resolve({ area: 'auth' })),
    fetch: vi.fn((request: AppFetchRequest) => Promise.resolve({ url: request.url, status: 200 })),
    complete: vi.fn(() => Promise.resolve({ text: 'Summary.' })),
    ...overrides,
  };
  const frame = new FakeFrame();
  frames.push(frame);
  const host = new AppBridgeHost(() => frame, deps);
  hosts.push(host);
  const hello = () => host.handleWindowMessage({ source: frame, data: { type: BRIDGE_HELLO } });
  const emit = (event: Event) => listeners.forEach((listener) => listener(event));
  const setContext = (next: Partial<AppContext>) => {
    context = { ...context, ...next };
  };
  return { host, frame, deps, hello, emit, listeners, setContext };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('AppBridgeHost', () => {
  it('hands the frame a port when it says hello, and pushes its context', async () => {
    const { host, frame, hello } = setup();
    expect(host.status).toBe('waiting');
    hello();
    expect(host.status).toBe('connected');
    await flush();
    expect(frame.received).toMatchObject([{ type: 'context', context: { appId: 'a1', repo: '/repo' } }]);
  });

  it('ignores hellos from other windows, other messages, and a second hello', () => {
    const { host, frame, hello } = setup();
    host.handleWindowMessage({ source: {}, data: { type: BRIDGE_HELLO } });
    host.handleWindowMessage({ source: frame, data: { type: 'something else' } });
    host.handleWindowMessage({ source: frame, data: null });
    expect(host.status).toBe('waiting');
    hello();
    hello();
    expect(frame.connects).toBe(1);
  });

  it('answers reads', async () => {
    const { frame, hello } = setup();
    hello();
    expect(await frame.call('getState')).toEqual({ type: 'response', id: 1, ok: true, result: state });
    expect(await frame.call('getReview', { changeId: 'c1' })).toMatchObject({ ok: true, result: { changeId: 'c1' } });
    expect(await frame.call('getDiff', { changeId: 'c1', path: 'a.ts' })).toMatchObject({ result: { changeId: 'c1', path: 'a.ts' } });
  });

  it('reads files from the picked repository unless the app names one', async () => {
    const { frame, hello, setContext } = setup();
    hello();
    expect(await frame.call('readFile', { path: 'a.ts' })).toMatchObject({ result: { repo: '/repo', path: 'a.ts', ref: 'HEAD' } });
    expect(await frame.call('readFile', { path: 'a.ts', repo: '/other' })).toMatchObject({ result: { repo: '/other' } });
    setContext({ repo: null });
    expect(await frame.call('readFile', { path: 'a.ts' })).toMatchObject({ ok: false, error: 'No repository is picked for this app' });
  });

  it('refuses methods it does not offer and reports failures', async () => {
    const { frame, hello } = setup({ review: () => Promise.reject(new Error('No such change')) });
    hello();
    // Approving and merging stays with people: the bridge has no such method.
    expect(await frame.call('approve', { taskId: 't1' })).toEqual({
      type: 'response',
      id: 1,
      ok: false,
      error: 'The bridge does not offer approve',
    });
    expect(await frame.call('getReview', { changeId: 'c1' })).toMatchObject({ ok: false, error: 'No such change' });
  });

  it('pushes events only while subscribed, and subscribes once', async () => {
    const { frame, hello, emit, listeners } = setup();
    hello();
    const event = { ...state.tasks.t1, seq: 2, ts, type: 'TaskCreated', taskId: 't2', title: 'x' } as unknown as Event;
    emit(event);
    await frame.call('subscribe');
    await frame.call('subscribe');
    expect(listeners.size).toBe(1);
    emit(event);
    await frame.call('unsubscribe');
    emit(event);
    await flush();
    expect(frame.received.filter((m) => (m as { type: string }).type === 'event')).toEqual([{ type: 'event', event }]);
    expect(listeners.size).toBe(0);
  });

  it('opens a task or change in proofdeck', async () => {
    const open = vi.fn();
    const { frame, hello } = setup({ open });
    hello();
    await frame.call('open', { changeId: 'c1' });
    expect(open).toHaveBeenCalledWith({ changeId: 'c1' });
  });

  it('closes for good when the frame navigates away, so the next page gets nothing', async () => {
    const { host, frame, hello, listeners } = setup();
    hello();
    await frame.call('subscribe');
    host.frameLoaded();
    expect(host.status).toBe('connected');
    host.frameLoaded();
    expect(host.status).toBe('closed');
    expect(listeners.size).toBe(0);
    hello();
    expect(frame.connects).toBe(1);
  });

  it('turns commands into daemon commands for this app, starting tasks in the picked repository', async () => {
    const command = vi.fn(() => Promise.resolve({ ok: true }));
    const { frame, hello, setContext } = setup({ command });
    hello();
    await frame.call('createTask', { prompt: 'Add a test', autonomy: 'auto' });
    await frame.call('createTask', { prompt: 'Elsewhere', repo: '/other' });
    await frame.call('decideApproval', { taskId: 't1', requestId: 'r1', decision: 'deny', note: 'no' });
    await frame.call('sendMessage', { taskId: 't1', text: 'Use staging' });
    expect(command.mock.calls).toEqual([
      [{ kind: 'createTask', repoPath: '/repo', prompt: 'Add a test', autonomy: 'auto' }],
      [{ kind: 'createTask', repoPath: '/other', prompt: 'Elsewhere' }],
      [{ kind: 'decideApproval', taskId: 't1', requestId: 'r1', decision: 'deny', note: 'no' }],
      [{ kind: 'sendMessage', taskId: 't1', text: 'Use staging' }],
    ]);
    setContext({ repo: null });
    expect(await frame.call('createTask', { prompt: 'x' })).toMatchObject({ ok: false, error: 'No repository is picked for this app' });
  });

  it('passes storage, fetches and model calls through, after validating them', async () => {
    const storage = vi.fn(() => Promise.resolve({ area: 'auth' }));
    const fetch = vi.fn((request: AppFetchRequest) => Promise.resolve({ url: request.url, status: 200 }));
    const { frame, hello } = setup({ storage, fetch });
    hello();
    expect(await frame.call('storage', { op: 'get', key: 'filters' })).toMatchObject({ ok: true, result: { area: 'auth' } });
    expect(await frame.call('fetch', { url: 'https://api.example/x' })).toMatchObject({ result: { status: 200 } });
    expect(fetch).toHaveBeenCalledWith({ url: 'https://api.example/x', method: 'GET', headers: {} });
    expect(await frame.call('complete', { prompt: 'Summarise' })).toMatchObject({ result: { text: 'Summary.' } });
    expect(await frame.call('storage', { op: 'drop' })).toMatchObject({ ok: false });
    expect(await frame.call('fetch', { url: 'not a url' })).toMatchObject({ ok: false });
    expect(storage).toHaveBeenCalledTimes(1);
  });

  it('pushes a changed context', async () => {
    const { host, frame, hello, setContext } = setup();
    hello();
    setContext({ repo: '/elsewhere' });
    host.pushContext();
    await flush();
    expect(frame.received.at(-1)).toMatchObject({ type: 'context', context: { repo: '/elsewhere' } });
  });
});
