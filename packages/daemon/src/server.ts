import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { userInfo } from 'node:os';
import { WebSocketServer } from 'ws';
import type { z } from 'zod';
import {
  CreateTaskCommandSchema,
  EVENTS_PATH,
  RequestChangesCommandSchema,
  TASKS_PATH,
  type Event,
  type ServerMessage,
} from '@proofdeck/shared';
import type { EventStore } from './eventStore';
import { buildReview, readDiff } from './review';
import { TaskError, type TaskManager } from './taskManager';

export interface ServerOptions {
  store: EventStore;
  tasks: TaskManager;
  /** 0 picks a free port. */
  port?: number;
  host?: string;
}

export interface DaemonServer {
  port: number;
  /** Drops every open connection and stops listening. Does not close the store or stop tasks. */
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 1024 * 1024;
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * The daemon runs agents on this machine, so it must not take orders from
 * arbitrary web pages. Requests must address it by a loopback name (which
 * defeats DNS rebinding), and browsers must be on a loopback origin.
 */
function isLocal(req: IncomingMessage): boolean {
  const hostname = (value: string) => value.replace(/:\d+$/, '').toLowerCase();
  if (!LOCAL_HOSTS.has(hostname(req.headers.host ?? ''))) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true; // not a browser
  try {
    return LOCAL_HOSTS.has(new URL(origin).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Who is issuing a command. There is no login yet: the client states a name, defaulting to the OS user. */
function actorOf(req: IncomingMessage): string {
  const header = req.headers['x-proofdeck-actor'];
  const stated = (Array.isArray(header) ? header[0] : header)?.trim().slice(0, 64);
  return `user:${stated || userInfo().username}`;
}

export async function startServer(options: ServerOptions): Promise<DaemonServer> {
  const { store, tasks, port = 0, host = '127.0.0.1' } = options;

  const http = createServer((req, res) => {
    handleHttp(store, tasks, req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
      } else if (error instanceof TaskError) {
        sendJson(res, error.status, { error: error.message });
      } else {
        console.error('request failed', error);
        sendJson(res, 500, { error: 'internal error' });
      }
    });
  });

  const wss = new WebSocketServer({
    server: http,
    path: EVENTS_PATH,
    verifyClient: ({ req }: { req: IncomingMessage }) => isLocal(req),
  });
  // ws re-emits the http server's errors; listen() failures are handled below.
  wss.on('error', () => {});

  wss.on('connection', (socket, req) => {
    const afterSeq = parseAfterSeq(req.url);
    if (afterSeq === null) {
      socket.close(1008, 'afterSeq must be a non-negative integer');
      return;
    }

    let lastSent = afterSeq;
    const send = (message: ServerMessage) => socket.send(JSON.stringify(message));
    const sendEvent = (event: Event) => {
      if (event.seq <= lastSent) return;
      lastSent = event.seq;
      send({ type: 'event', event });
    };

    // Replay and subscribe happen in one synchronous turn (the store is
    // synchronous too), so no append can land between them and be missed.
    for (const event of store.read(undefined, afterSeq)) sendEvent(event);
    send({ type: 'caughtUp', lastSeq: lastSent });
    const unsubscribe = store.subscribe(sendEvent);

    socket.on('close', unsubscribe);
    socket.on('error', () => socket.terminate());
  });

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, host, () => {
      http.off('error', reject);
      resolve();
    });
  });

  return {
    port: (http.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const client of wss.clients) client.terminate();
        wss.close();
        http.close((error) => (error ? reject(error) : resolve()));
        http.closeAllConnections();
      }),
  };
}

const TASK_ROUTE = /^\/tasks\/([^/]+)\/([a-z-]+)$/;

async function handleHttp(
  store: EventStore,
  tasks: TaskManager,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!isLocal(req)) {
    sendJson(res, 403, { error: 'the daemon only accepts requests from this machine' });
    return;
  }
  const url = new URL(req.url ?? '/', 'http://localhost');
  const { pathname } = url;
  const method = req.method ?? 'GET';

  if (method === 'GET' && pathname === '/health') {
    sendJson(res, 200, { ok: true });
    return;
  }
  if (method === 'GET' && pathname === TASKS_PATH) {
    sendJson(res, 200, tasks.state);
    return;
  }
  if (method === 'POST' && pathname === TASKS_PATH) {
    const command = await readCommand(req, CreateTaskCommandSchema);
    sendJson(res, 201, await tasks.createTask(command, actorOf(req)));
    return;
  }

  const route = TASK_ROUTE.exec(pathname);
  if (route) {
    const taskId = decodeURIComponent(route[1]!);
    const action = `${method} ${route[2]!}`;
    switch (action) {
      case 'GET review':
        sendJson(res, 200, await buildReview(store, taskId));
        return;
      case 'GET diff': {
        const path = url.searchParams.get('path');
        if (!path) throw new TaskError(400, 'path is required');
        sendJson(res, 200, await readDiff(store, taskId, path));
        return;
      }
      case 'POST approve':
        requireJson(req);
        await tasks.approve(taskId, actorOf(req));
        sendJson(res, 200, { ok: true });
        return;
      case 'POST request-changes': {
        const command = await readCommand(req, RequestChangesCommandSchema);
        tasks.requestChanges(taskId, command.message, actorOf(req));
        sendJson(res, 200, { ok: true });
        return;
      }
      case 'POST discard':
        requireJson(req);
        await tasks.discard(taskId, actorOf(req));
        sendJson(res, 200, { ok: true });
        return;
    }
  }

  sendJson(res, 404, { error: 'not found' });
}

/**
 * Commands must be sent as application/json. A cross-site form cannot set
 * that content type, so this also closes off form-based request forgery.
 */
function requireJson(req: IncomingMessage): void {
  if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
    throw new TaskError(400, 'commands must be sent as application/json');
  }
}

async function readCommand<S extends z.ZodType>(req: IncomingMessage, schema: S): Promise<z.infer<S>> {
  requireJson(req);
  let json: unknown;
  try {
    json = JSON.parse(await readBody(req));
  } catch {
    throw new TaskError(400, 'body must be JSON under 1 MB');
  }
  const command = schema.safeParse(json);
  if (!command.success) {
    const detail = command.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new TaskError(400, `invalid command: ${detail}`);
  }
  return command.data;
}

function parseAfterSeq(url: string | undefined): number | null {
  const raw = new URL(url ?? '/', 'http://localhost').searchParams.get('afterSeq') ?? '0';
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
