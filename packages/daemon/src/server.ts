import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import type { z } from 'zod';
import {
  APP_STARTERS_PATH,
  APPS_BUILD_PATH,
  APPS_PATH,
  BuildAppCommandSchema,
  RefineAppCommandSchema,
  APP_SDK_PATH,
  APP_SDK_SOURCE,
  ActivateAppVersionCommandSchema,
  AppFilePathSchema,
  CreateAppCommandSchema,
  InstallStarterCommandSchema,
  PublishAppVersionCommandSchema,
  REPO_FILE_PATH,
  RenameAppCommandSchema,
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
import type { AppCapabilities } from './appCapabilities';
import type { AppManager } from './appManager';
import type { AppStarters } from './appStarters';
import { queryAudit } from './audit';
import type { EventStore } from './eventStore';
import { Identity } from './identity';
import { buildReview, readDiff } from './review';
import { TaskError, type TaskManager } from './taskManager';

export interface ServerOptions {
  store: EventStore;
  tasks: TaskManager;
  /** Generated mini-apps. Without it the app routes answer 404. */
  apps?: AppManager;
  /** What apps can do beyond reading. Without it those routes answer 404. */
  capabilities?: AppCapabilities;
  /** Ready-made apps that can be installed without a build. */
  starters?: AppStarters;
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
function isLocal(req: IncomingMessage, allowOpaqueOrigin = false): boolean {
  const hostname = (value: string) => value.replace(/:\d+$/, '').toLowerCase();
  if (!LOCAL_HOSTS.has(hostname(req.headers.host ?? ''))) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true; // not a browser
  // A sandboxed app frame has an opaque origin and sends "null". It may load
  // its own files and the SDK, and nothing else.
  if (origin === 'null') return allowOpaqueOrigin;
  try {
    return LOCAL_HOSTS.has(new URL(origin).hostname.toLowerCase());
  } catch {
    return false;
  }
}

export async function startServer(options: ServerOptions): Promise<DaemonServer> {
  const { store, tasks, apps, capabilities, starters, port = 0, host = '127.0.0.1', identity = new Identity(null), githubLogin = () => null } = options;

  const http = createServer((req, res) => {
    handleHttp({ store, tasks, apps, capabilities, starters, identity, githubLogin }, req, res).catch((error: unknown) => {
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
const APP_ROUTE = /^\/apps\/([^/]+)\/([a-z-]+)$/;
const APP_FILE_ROUTE = /^\/apps\/([^/]+)\/v\/(\d+)\/(.*)$/;

type Handlers = Required<Pick<ServerOptions, 'store' | 'tasks' | 'identity' | 'githubLogin'>> & Pick<ServerOptions, 'apps' | 'capabilities' | 'starters'>;

async function handleHttp({ store, tasks, apps, capabilities, starters, identity, githubLogin }: Handlers, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const { pathname } = url;
  const method = req.method ?? 'GET';
  const appAsset = method === 'GET' && (pathname === APP_SDK_PATH || APP_FILE_ROUTE.test(pathname));
  if (!isLocal(req, appAsset)) {
    sendJson(res, 403, { error: 'the daemon only accepts requests from this machine' });
    return;
  }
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

  if (method === 'GET' && pathname === APP_SDK_PATH) {
    return sendAppAsset(res, 'sdk.js', Buffer.from(APP_SDK_SOURCE, 'utf8'), 'no-cache');
  }
  const appFile = APP_FILE_ROUTE.exec(pathname);
  if (apps && appFile && method === 'GET') {
    const path = appAssetPath(appFile[3]!);
    const found = path === null ? null : apps.file(decodeURIComponent(appFile[1]!), Number(appFile[2]!), path);
    if (!found) return sendJson(res, 404, { error: 'not found' });
    // A version's files never change, so the browser may keep them.
    return sendAppAsset(res, found.path, found.content, 'public, max-age=31536000, immutable');
  }
  if (apps && method === 'POST' && pathname === APPS_BUILD_PATH) {
    return sendJson(res, 201, await apps.buildApp(await readCommand(req, BuildAppCommandSchema), actor));
  }
  if (starters && method === 'GET' && pathname === APP_STARTERS_PATH) return sendJson(res, 200, starters.list());
  if (apps && starters && method === 'POST' && pathname === APP_STARTERS_PATH) {
    const found = starters.get((await readCommand(req, InstallStarterCommandSchema)).starter);
    if (!found) throw new TaskError(404, 'No such starter app');
    const { starter, files } = found;
    return sendJson(res, 201, apps.createApp({ name: starter.name, prompt: starter.description, files, entry: 'index.html' }, actor));
  }
  if (apps && method === 'POST' && pathname === APPS_PATH) {
    return sendJson(res, 201, apps.createApp(await readCommand(req, CreateAppCommandSchema), actor));
  }
  if (apps && method === 'GET' && pathname === REPO_FILE_PATH) {
    return sendJson(res, 200, await apps.readFile(Object.fromEntries(url.searchParams)));
  }
  const app = APP_ROUTE.exec(pathname);
  if (capabilities && app && method === 'POST') {
    // Called by the proofdeck page for the app frame it hosts. The frame itself is refused above (opaque origin).
    const appId = decodeURIComponent(app[1]!);
    switch (app[2]!) {
      case 'command':
        return sendJson(res, 200, await capabilities.command(appId, await readJson(req)));
      case 'storage':
        return sendJson(res, 200, capabilities.storage(appId, await readJson(req)));
      case 'fetch':
        return sendJson(res, 200, await capabilities.fetch(appId, await readJson(req)));
      case 'complete':
        return sendJson(res, 200, await capabilities.complete(appId, await readJson(req)));
    }
  }
  if (apps && app && method === 'POST') {
    const appId = decodeURIComponent(app[1]!);
    switch (app[2]!) {
      case 'versions':
        return sendJson(res, 201, { version: apps.publish(appId, await readCommand(req, PublishAppVersionCommandSchema), actor) });
      case 'refine':
        return sendJson(res, 201, { taskId: await apps.refine(appId, await readCommand(req, RefineAppCommandSchema), actor) });
      case 'activate':
        apps.activate(appId, (await readCommand(req, ActivateAppVersionCommandSchema)).version, actor);
        return ok();
      case 'rename':
        apps.rename(appId, (await readCommand(req, RenameAppCommandSchema)).name, actor);
        return ok();
      case 'archive':
        requireJson(req);
        apps.archive(appId, actor);
        return ok();
      case 'restore':
        requireJson(req);
        apps.restore(appId, actor);
        return ok();
    }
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
        // An app build that could not be published is refused before anything is merged.
        await apps?.checkApproval(taskId);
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

/** A JSON body, validated by whoever receives it. */
async function readJson(req: IncomingMessage): Promise<unknown> {
  requireJson(req);
  try {
    return JSON.parse(await readBody(req)) as unknown;
  } catch {
    throw new TaskError(400, 'body must be JSON under 1 MB');
  }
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

const CONTENT_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
};

/**
 * The path inside a bundle a request names: '' for the root, a directory
 * ending in '/', or a file. null when it is not a safe bundle path.
 */
function appAssetPath(raw: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (path === '') return '';
  const bare = path.endsWith('/') ? path.slice(0, -1) : path;
  return AppFilePathSchema.safeParse(bare).success ? path : null;
}

/**
 * An app's files run in an opaque origin even when opened on their own in a
 * tab: the CSP sandbox puts them there, so an app can never act as the
 * proofdeck page itself and call the daemon with its origin.
 */
function sendAppAsset(res: ServerResponse, path: string, content: Buffer, cacheControl: string): void {
  const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase() ?? '';
  res.writeHead(200, {
    'content-type': CONTENT_TYPES[extension] ?? 'application/octet-stream',
    'content-security-policy': 'sandbox allow-scripts allow-forms',
    'access-control-allow-origin': '*',
    'x-content-type-options': 'nosniff',
    'cache-control': cacheControl,
  });
  res.end(content);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
