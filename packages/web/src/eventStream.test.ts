import { describe, expect, it, vi } from 'vitest';
import { fold, type Event, type ServerMessage } from '@proofdeck/shared';
import { EventStreamClient, type Connect, type SocketHandlers } from './eventStream';

const ts = '2026-12-01T10:00:00.000Z';
const log: Event[] = [
  { seq: 1, ts, type: 'TaskCreated', taskId: 'a', title: 'Fix login' },
  { seq: 2, ts, type: 'AgentOutput', taskId: 'a', stream: 'stdout', text: 'one' },
  { seq: 3, ts, type: 'AgentOutput', taskId: 'a', stream: 'stdout', text: 'two' },
  { seq: 4, ts, type: 'TaskStatusChanged', taskId: 'a', status: 'needs_review' },
];

/** A scripted transport: records each connection so the test can play the server. */
function fakeTransport() {
  const connections: { url: string; handlers: SocketHandlers; closed: boolean }[] = [];
  const connect: Connect = (url, handlers) => {
    const connection = { url, handlers, closed: false };
    connections.push(connection);
    return {
      close: () => {
        connection.closed = true;
      },
    };
  };
  const send = (index: number, message: ServerMessage) =>
    connections[index]!.handlers.onMessage(JSON.stringify(message));
  const sendEvents = (index: number, events: Event[]) => {
    for (const event of events) send(index, { type: 'event', event });
  };
  return { connections, connect, send, sendEvents };
}

function setup() {
  vi.useFakeTimers();
  const transport = fakeTransport();
  const client = new EventStreamClient({
    url: 'ws://daemon/events',
    connect: transport.connect,
    reconnectDelayMs: () => 100,
  });
  client.start();
  return { client, ...transport };
}

describe('EventStreamClient', () => {
  it('passes each newly folded event to event listeners once, and never a replayed one', () => {
    const { client, sendEvents } = setup();
    const seen: number[] = [];
    const stop = client.onEvent((event) => seen.push(event.seq));
    sendEvents(0, log.slice(0, 2));
    sendEvents(0, log.slice(0, 3));
    stop();
    sendEvents(0, log.slice(3));
    expect(seen).toEqual([1, 2, 3]);
  });

  it('starts from seq 0 and folds what the stream delivers', () => {
    const { client, connections, send, sendEvents } = setup();
    expect(connections[0]!.url).toBe('ws://daemon/events?afterSeq=0');
    expect(client.getSnapshot().connection).toBe('connecting');

    sendEvents(0, log);
    send(0, { type: 'caughtUp', lastSeq: 4 });

    expect(client.getSnapshot()).toEqual({ state: fold(log), connection: 'live' });
  });

  it('resumes after the last seq it folded when the connection drops', () => {
    const { client, connections, send, sendEvents } = setup();
    sendEvents(0, log.slice(0, 2));
    connections[0]!.handlers.onClose();
    expect(client.getSnapshot().connection).toBe('reconnecting');
    expect(connections).toHaveLength(1);

    vi.advanceTimersByTime(100);
    expect(connections[1]!.url).toBe('ws://daemon/events?afterSeq=2');

    sendEvents(1, log.slice(2));
    send(1, { type: 'caughtUp', lastSeq: 4 });
    expect(client.getSnapshot()).toEqual({ state: fold(log), connection: 'live' });
  });

  it('does not double-count events the server delivers again', () => {
    const { client, connections, sendEvents } = setup();
    sendEvents(0, log.slice(0, 3));
    connections[0]!.handlers.onClose();
    vi.advanceTimersByTime(100);

    // A server that ignores afterSeq and replays everything.
    sendEvents(1, log);

    expect(client.getSnapshot().state).toEqual(fold(log));
    expect(client.getSnapshot().state.tasks.a?.outputChunks).toBe(2);
  });

  it('ignores messages from a socket it has already replaced', () => {
    const { client, connections, sendEvents } = setup();
    sendEvents(0, log.slice(0, 1));
    connections[0]!.handlers.onClose();
    vi.advanceTimersByTime(100);

    sendEvents(0, log.slice(1));
    connections[0]!.handlers.onClose();
    vi.advanceTimersByTime(1000);

    expect(client.getSnapshot().state.lastSeq).toBe(1);
    expect(connections).toHaveLength(2);
  });

  it('keeps retrying while the daemon is down', () => {
    const { connections } = setup();
    for (let i = 0; i < 3; i++) {
      connections[i]!.handlers.onClose();
      vi.advanceTimersByTime(100);
    }
    expect(connections).toHaveLength(4);
  });

  it('notifies subscribers only when something changed', () => {
    const { client, sendEvents } = setup();
    const listener = vi.fn();
    client.subscribe(listener);

    sendEvents(0, log.slice(0, 2));
    expect(listener).toHaveBeenCalledTimes(2);
    sendEvents(0, log.slice(0, 2));
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('survives malformed messages', () => {
    const { client, connections, sendEvents } = setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    connections[0]!.handlers.onMessage('not json');
    connections[0]!.handlers.onMessage(JSON.stringify({ type: 'event', event: { seq: 'x' } }));
    sendEvents(0, log);
    expect(client.getSnapshot().state).toEqual(fold(log));
    warn.mockRestore();
  });

  it('stops reconnecting once stopped', () => {
    const { client, connections } = setup();
    connections[0]!.handlers.onClose();
    client.stop();
    vi.advanceTimersByTime(1000);
    expect(connections).toHaveLength(1);
  });
});
