import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { EventStore, FakeRunner, TaskManager, startServer, type DaemonServer } from '@proofdeck/daemon';
import { EVENTS_PATH, fold } from '@proofdeck/shared';
import { EventStreamClient, type Connect } from './eventStream';

/** The same client the browser uses, over a real socket to a real daemon. */
const nodeConnect: Connect = (url, handlers) => {
  const socket = new WebSocket(url);
  socket.on('open', () => handlers.onOpen());
  socket.on('message', (data: Buffer) => handlers.onMessage(data.toString('utf8')));
  socket.on('close', () => handlers.onClose());
  socket.on('error', () => {});
  return { close: () => socket.terminate() };
};

async function waitFor(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

describe('web client against a real daemon', () => {
  it('ends with exactly the daemon state after the daemon goes away and comes back', async () => {
    const store = new EventStore(':memory:');
    cleanup.push(() => store.close());
    const tasks = new TaskManager({ store, worktreeRoot: '/nonexistent', createRunner: () => new FakeRunner([]) });
    let server: DaemonServer | undefined = await startServer({ store, tasks });
    cleanup.push(() => server?.close());
    const port = server.port;

    const client = new EventStreamClient({
      url: `ws://127.0.0.1:${port}${EVENTS_PATH}`,
      connect: nodeConnect,
      reconnectDelayMs: () => 20,
    });
    let notifications = 0;
    client.subscribe(() => notifications++);
    client.start();
    cleanup.push(() => client.stop());

    store.append({ type: 'TaskCreated', taskId: 'a', title: 'Fix login' });
    store.append({ type: 'AgentOutput', taskId: 'a', stream: 'stdout', text: 'one' });
    await waitFor(() => client.getSnapshot().state.lastSeq === 2, 'initial events');
    await waitFor(() => client.getSnapshot().connection === 'live', 'live');

    // Daemon goes down; work continues while the client is disconnected.
    await server.close();
    server = undefined;
    await waitFor(() => client.getSnapshot().connection === 'reconnecting', 'disconnect');
    store.append({ type: 'AgentOutput', taskId: 'a', stream: 'stdout', text: 'two' });
    store.append({ type: 'CommandRan', taskId: 'a', command: 'pnpm test', exitCode: 0, durationMs: 5 });
    store.append({ type: 'TaskCreated', taskId: 'b', title: 'Missed while offline' });
    expect(client.getSnapshot().state.lastSeq).toBe(2);

    // Daemon comes back on the same port; the client catches up by itself.
    server = await startServer({ store, tasks, port });
    await waitFor(() => client.getSnapshot().connection === 'live', 'reconnect');
    store.append({ type: 'TaskStatusChanged', taskId: 'a', status: 'needs_review' });
    await waitFor(() => client.getSnapshot().state.lastSeq === 6, 'live event after reconnect');

    const expected = fold(store.read());
    expect(client.getSnapshot().state).toEqual(expected);
    // Counters would be inflated by a duplicate and short after a loss.
    expect(expected.tasks.a).toMatchObject({ outputChunks: 2, commandsRun: 1, status: 'needs_review' });
    expect(Object.keys(expected.tasks)).toEqual(['a', 'b']);
  });
});
