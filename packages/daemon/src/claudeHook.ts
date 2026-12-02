import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AgentAction } from '@proofdeck/shared';
import type { Authorization } from './agentRunner';

/*
 * Routes Claude Code's tool calls through StartOptions.authorize.
 *
 * The CLI runs a PreToolUse hook (a command) before every tool call and waits
 * for its verdict. Our hook is a tiny Node script that forwards the call to an
 * HTTP server the runner starts on 127.0.0.1 for the turn, waits for the
 * answer however long a person takes, and prints the decision. The port and a
 * bearer secret reach the hook through the CLI's environment, never argv.
 *
 * Fail closed: a hook that exits 2 blocks the call, but any other failure
 * (exit 1, a crash, a timeout) lets the call fall through to the CLI's own
 * permission flow. So the script turns every failure it can see into exit 2,
 * and gives up with a refusal before the CLI's own timeout would kill it.
 */

/** The CLI's own limit for our hook. Its default (600 s) is far shorter than a person may take. */
export const HOOK_TIMEOUT_SECONDS = 7 * 24 * 60 * 60;
/** The script refuses on its own this long before the CLI would kill it and fall through. */
const HOOK_GRACE_SECONDS = 60;

export const HOOK_ENV = {
  port: 'PROOFDECK_HOOK_PORT',
  secret: 'PROOFDECK_HOOK_SECRET',
  deadline: 'PROOFDECK_HOOK_DEADLINE_MS',
} as const;

/**
 * The hook, as an ES module run with `node --input-type=module -e`. Inline
 * rather than a file so there is nothing on disk for the agent to rewrite and
 * nothing to clean up. It must not contain single quotes (it is shell-quoted)
 * and uses node:http rather than fetch, whose 300 s header timeout would cut
 * a long wait short.
 */
export const HOOK_SCRIPT = `
import { request } from "node:http";
let done = false;
const deny = (reason) => {
  if (done) return;
  done = true;
  process.stderr.write("Blocked: " + reason, () => process.exit(2));
};
process.on("uncaughtException", (error) => deny("the approval hook failed: " + String(error && error.message)));
process.on("unhandledRejection", (error) => deny("the approval hook failed: " + String(error && error.message)));
const port = Number(process.env.${HOOK_ENV.port});
const secret = process.env.${HOOK_ENV.secret} ?? "";
const deadline = Number(process.env.${HOOK_ENV.deadline});
if (!port || !secret) deny("the approval service is not configured");
else {
  if (deadline > 0) setTimeout(() => deny("no decision was made in time"), deadline);
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const req = request(
    { host: "127.0.0.1", port, method: "POST", path: "/decide",
      headers: { authorization: "Bearer " + secret, "content-type": "application/json", "content-length": body.length } },
    (res) => {
      const reply = [];
      res.on("data", (chunk) => reply.push(chunk));
      res.on("error", (error) => deny("the approval service failed: " + error.message));
      res.on("close", () => {
        if (!res.complete) return deny("the approval service went away before deciding");
        if (res.statusCode === 204) { done = true; return process.exit(0); }
        if (res.statusCode !== 200) return deny("the approval service refused the request (" + res.statusCode + ")");
        const text = Buffer.concat(reply).toString("utf8");
        try { JSON.parse(text); } catch { return deny("the approval service sent an unreadable answer"); }
        done = true;
        process.stdout.write(text, () => process.exit(0));
      });
    },
  );
  req.on("error", (error) => deny("could not reach the approval service: " + error.message));
  req.end(body);
}
`;

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** The --settings JSON that installs the hook for every tool. */
export function hookSettings(nodePath: string = process.execPath, timeoutSeconds = HOOK_TIMEOUT_SECONDS): string {
  const command = `${shellQuote(nodePath)} --input-type=module -e ${shellQuote(HOOK_SCRIPT)}`;
  return JSON.stringify({
    // Settings from --settings outrank user and project settings; a user's
    // disableAllHooks would otherwise silently switch the gate off.
    disableAllHooks: false,
    hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command, timeout: timeoutSeconds }] }] },
  });
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const str = (value: unknown) => (typeof value === 'string' ? value : '');

/**
 * What a Claude Code tool call asks to do, or undefined for tools that do not
 * touch the shell, files or network on their own (TodoWrite, Task, ...).
 * Those are left to the CLI's own permission rules; a subagent's tool calls
 * pass through this hook themselves.
 */
export function toAgentAction(toolName: string, toolInput: unknown): AgentAction | undefined {
  const input = isObject(toolInput) ? toolInput : {};
  switch (toolName) {
    case 'Bash':
    case 'PowerShell':
      return { kind: 'shell', command: str(input.command) };
    case 'Monitor':
      // Runs a command in the background; only gate it when it actually names one.
      return typeof input.command === 'string' ? { kind: 'shell', command: input.command } : undefined;
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return { kind: 'file', path: str(input.file_path) || str(input.notebook_path), access: 'write' };
    case 'Read':
      return { kind: 'file', path: str(input.file_path), access: 'read' };
    case 'Glob':
    case 'Grep':
      return { kind: 'file', path: str(input.path) || '.', access: 'read' };
    case 'WebFetch':
      return { kind: 'network', url: str(input.url) };
    case 'WebSearch':
      // The search runs at the model provider, not at a URL we could name, so
      // this is an opaque URI that reads plainly in the audit log rather than a
      // made-up search-engine address a host rule might wrongly match.
      return { kind: 'network', url: `websearch:${str(input.query)}` };
    default:
      return undefined;
  }
}

/**
 * Tools from MCP servers (mail, documents, ...) act outside the worktree and
 * no policy rule can name them. Without auto mode the CLI refuses them for
 * want of anyone to prompt; in auto mode its classifier could let them run,
 * so the hook refuses them itself to keep that unchanged.
 */
const isUncoveredTool = (toolName: string) => toolName.startsWith('mcp__');

/** The hook output for a decision, in the shape the CLI expects on stdout. */
export function hookDecision(verdict: Authorization): Json {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: verdict.allow ? 'allow' : 'deny',
      permissionDecisionReason: verdict.allow ? 'Approved.' : verdict.reason || 'Refused by the operator.',
    },
  };
}

export interface HookServer {
  /** Environment for the CLI process, which hands it to the hook. */
  env: Record<string, string>;
  /** tool_use_ids the hook has asked about, so the runner can tell if a call bypassed it. */
  seen: Set<string>;
  /** Calls left to the CLI's own safety check (`deferToRunner`), by tool_use_id. */
  deferred: Map<string, AgentAction>;
  close(): Promise<void>;
}

const MAX_BODY = 64 * 1024 * 1024; // a Write carries the whole file

/** Starts the per-turn approval endpoint the hook script talks to. */
export async function startHookServer(
  authorize: (action: AgentAction) => Promise<Authorization>,
  timeoutSeconds = HOOK_TIMEOUT_SECONDS,
  /** The CLI runs in auto mode: `deferToRunner` is honoured, and tools no policy covers are refused. */
  auto = false,
): Promise<HookServer> {
  const secret = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${secret}`);
  const seen = new Set<string>();
  const deferred = new Map<string, AgentAction>();

  const authorized = (req: IncomingMessage) => {
    const given = Buffer.from(req.headers.authorization ?? '');
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  const readBody = (req: IncomingMessage) =>
    new Promise<string | undefined>((resolve) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size <= MAX_BODY) chunks.push(chunk);
      });
      req.on('end', () => resolve(size <= MAX_BODY ? Buffer.concat(chunks).toString('utf8') : undefined));
      req.on('error', () => resolve(undefined));
    });

  const decide = async (body: string): Promise<{ status: number; reply?: Json }> => {
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      return { status: 400 };
    }
    if (!isObject(payload)) return { status: 400 };
    if (typeof payload.tool_use_id === 'string') seen.add(payload.tool_use_id);
    const action = toAgentAction(str(payload.tool_name), payload.tool_input);
    if (!action) {
      if (auto && isUncoveredTool(str(payload.tool_name))) {
        return { status: 200, reply: hookDecision({ allow: false, reason: 'Tools from MCP servers are not available in a task.' }) };
      }
      return { status: 204 };
    }
    let verdict: Authorization;
    try {
      verdict = await authorize(action);
    } catch (error) {
      verdict = { allow: false, reason: `Could not get a decision: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (!verdict.allow && verdict.deferToRunner && auto) {
      // No decision from the hook: the call goes on to the CLI's classifier.
      if (typeof payload.tool_use_id === 'string') deferred.set(payload.tool_use_id, action);
      return { status: 204 };
    }
    return { status: 200, reply: hookDecision(verdict) };
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (req.method !== 'POST' || req.url !== '/decide') return void res.writeHead(404).end();
    if (!authorized(req)) return void res.writeHead(401).end();
    const body = await readBody(req);
    const { status, reply } = body === undefined ? { status: 413 } : await decide(body);
    if (res.destroyed) return; // the hook (or the turn) is gone; nobody is waiting
    res.writeHead(status, reply ? { 'content-type': 'application/json' } : {}).end(reply ? JSON.stringify(reply) : undefined);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.destroyed) res.writeHead(500).end();
    });
  });
  // A decision may take hours: Node's default 5-minute request timeout would cut it off.
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;

  return {
    env: {
      [HOOK_ENV.port]: String(port),
      [HOOK_ENV.secret]: secret,
      [HOOK_ENV.deadline]: String(Math.max(timeoutSeconds - HOOK_GRACE_SECONDS, 1) * 1000),
    },
    seen,
    deferred,
    close: () =>
      new Promise<void>((resolve) => {
        // Dropping waiting hooks makes each of them refuse its call.
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
