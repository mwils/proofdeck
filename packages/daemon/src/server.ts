import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import type { z } from 'zod';
import {
  AUDIT_PATH,
  AuditQuerySchema,
  CreateTaskCommandSchema,
  DecideApprovalCommandSchema,
  EVENTS_PATH,
  IDENTITY_PATH,
  RecordExposureCommandSchema,
  RequestChangesCommandSchema,
  SendMessageCommandSchema,
  SetIdentityCommandSchema,
  TASKS_PATH,
  type Event,
  type Identity as IdentityResponse,
  type ServerMessage,
} from '@proofdeck/shared';
import { queryAudit } from './audit';
import type { EventStore } from './eventStore';
import { Identity } from './identity';
import { buildReview, readDiff } from './review';
import { TaskError, type TaskManager } from './taskManager';

export interface ServerOptions {
  store: EventStore;
  tasks: TaskManager;
  /** Who commands are attributed to. Defaults to an identity that is not saved anywhere. */
  identity?: Identity;
  /** The GitHub login config maps the local person to, if any. */
  githubLogin?: () => string | null;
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

export async function startServer(options: ServerOptions): Promise<DaemonServer> {
  const { store, tasks, port = 0, host = '127.0.0.1', identity = new Identity(null), githubLogin = () => null } = options;

  const http = createServer((req, res) => {
    handleHttp({ store, tasks, identity, githubLogin }, req, res).catch((error: unknown) => {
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
const CHANGE_ROUTE = /^\/changes\/([^/]+)\/([a-z-]+)$/;

async function handleHttp(
  { store, tasks, identity, githubLogin }: Required<Pick<ServerOptions, 'store' | 'tasks' | 'identity' | 'githubLogin'>>,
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
  // Every command is attributed to the one local person. There is no login.
  const actor = identity.current;
  const ok = () => sendJson(res, 200, { ok: true });

  if (method === 'GET' && pathname === '/health') return ok();
  if (method === 'GET' && pathname === TASKS_PATH) return sendJson(res, 200, tasks.state);
  if (method === 'POST' && pathname === TASKS_PATH) {
    const command = await readCommand(req, CreateTaskCommandSchema);
    return sendJson(res, 201, await tasks.createTask(command, actor));
  }
  const me = (): IdentityResponse => ({ actor: identity.current, githubLogin: githubLogin() });
  if (method === 'GET' && pathname === IDENTITY_PATH) return sendJson(res, 200, me());
  if (method === 'POST' && pathname === IDENTITY_PATH) {
    const command = await readCommand(req, SetIdentityCommandSchema);
    identity.rename(command.displayName);
    return sendJson(res, 200, me());
  }
  if (method === 'GET' && pathname === AUDIT_PATH) {
    const query = AuditQuerySchema.safeParse(Object.fromEntries(url.searchParams));
    if (!query.success) throw new TaskError(400, `invalid audit query: ${query.error.issues.map((i) => i.message).join('; ')}`);
    return sendJson(res, 200, queryAudit(store, query.data));
  }

  const change = CHANGE_ROUTE.exec(pathname);
  if (change) {
    const changeId = decodeURIComponent(change[1]!);
    switch (`${method} ${change[2]!}`) {
      case 'GET review':
        return sendJson(res, 200, await buildReview(tasks.state, store, changeId));
      case 'GET diff': {
        const path = url.searchParams.get('path');
        if (!path) throw new TaskError(400, 'path is required');
        return sendJson(res, 200, await readDiff(tasks.state, changeId, path));
      }
      case 'POST exposure':
        tasks.recordExposure(changeId, await readCommand(req, RecordExposureCommandSchema), actor);
        return ok();
    }
  }

  const task = TASK_ROUTE.exec(pathname);
  if (task) {
    const taskId = decodeURIComponent(task[1]!);
    switch (`${method} ${task[2]!}`) {
      case 'POST approve':
        requireJson(req);
        await tasks.approve(taskId, actor);
        return ok();
      case 'POST request-changes':
        tasks.requestChanges(taskId, (await readCommand(req, RequestChangesCommandSchema)).message, actor);
        return ok();
      case 'POST discard':
        requireJson(req);
        await tasks.discard(taskId, actor);
        return ok();
      case 'POST interrupt':
        requireJson(req);
        await tasks.interrupt(taskId, actor);
        return ok();
      case 'POST message':
        await tasks.sendMessage(taskId, (await readCommand(req, SendMessageCommandSchema)).text, actor);
        return ok();
      case 'POST decide':
        tasks.decideApproval(taskId, await readCommand(req, DecideApprovalCommandSchema), actor);
        return ok();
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
