import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { AgentAction } from '@proofdeck/shared';
import type { AgentEvent, AgentRunner, StartOptions } from './agentRunner';
import { hookSettings, startHookServer, toAgentAction, type HookServer } from './claudeHook';
import { tail } from './shell';

/*
 * AgentRunner over Claude Code's headless mode:
 *
 *   claude -p --output-format stream-json --input-format stream-json --verbose
 *
 * The CLI is driven as a subprocess; no vendor SDK is imported. Prompts and
 * mid-turn messages go in as JSON lines on stdin, and everything the agent
 * does comes back as JSON lines on stdout, which ClaudeStreamParser maps to
 * AgentEvents. Each turn is one process; later turns use --resume.
 *
 * With StartOptions.authorize, every shell command, file access and web
 * request goes through a PreToolUse hook that waits for authorize (see
 * claudeHook.ts), and the CLI's own permissions are set so that anything the
 * hook did not approve is refused rather than run.
 *
 * With StartOptions.mayDefer the CLI runs in its auto mode instead. The hook
 * still approves and refuses what authorize decides, but where authorize
 * answers `deferToRunner` the hook stays silent and the CLI's classifier
 * judges the call: it runs if the classifier passes it and is refused if not
 * (there is still nobody to prompt). Refusals are read from the turn's result
 * and reported as `action_refused`.
 */

export interface ClaudeCodeRunnerOptions {
  /** Executable to run. Default: `claude`. */
  command?: string;
  /** Arguments placed before the ones this runner adds (used by tests to run a stub). */
  commandArgs?: string[];
  /**
   * How the agent's tool use is authorised. Default `acceptEdits`: it may edit
   * files in the worktree, but shell commands are refused unless listed in
   * `allowedTools`. Ignored when a turn has `authorize`.
   */
  permissionMode?: string;
  /** Extra tools to allow without asking, e.g. `Bash(pnpm test:*)`. Ignored when a turn has `authorize`. */
  allowedTools?: string[];
  extraArgs?: string[];
  /** How long interrupt() waits after SIGINT before killing the process. */
  killAfterMs?: number;
}

const EDIT_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null;
const text = (value: unknown) => (typeof value === 'string' ? value : '');

/** Tool results carry either a string or a list of content blocks. */
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block: unknown) => (isObject(block) && block.type === 'text' ? text(block.text) : ''))
    .join('');
}

export interface ToolCall {
  id: string;
  name: string;
  input: Json;
  failed: boolean;
}

/** Maps Claude Code stream-json lines to AgentEvents. Stateful: pairs each tool call with its result. */
export class ClaudeStreamParser {
  private readonly pending = new Map<string, { name: string; input: Json; startedAt: number }>();

  constructor(
    private readonly now: () => number = Date.now,
    /** Told about every completed tool call, whatever its kind. */
    private readonly onToolResult?: (call: ToolCall) => void,
    /** Calls that were left to the CLI's classifier, by tool_use_id. */
    private readonly deferred?: ReadonlyMap<string, AgentAction>,
  ) {}

  parse(line: string): AgentEvent[] {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return [];
    }
    if (!isObject(message)) return [];

    switch (message.type) {
      case 'system':
        return message.subtype === 'init' && typeof message.session_id === 'string'
          ? [{ type: 'session', sessionId: message.session_id }]
          : [];
      case 'assistant':
        return this.assistant(message);
      case 'user':
        return this.user(message);
      case 'result':
        return [...this.refusals(message), { type: 'result', text: text(message.result), isError: message.is_error === true }];
      default:
        return [];
    }
  }

  /** The result lists every call the CLI's permission flow turned down; ours are the ones we deferred to it. */
  private refusals(message: Json): AgentEvent[] {
    const denials = Array.isArray(message.permission_denials) ? message.permission_denials.filter(isObject) : [];
    const events: AgentEvent[] = [];
    for (const denial of denials) {
      const action = typeof denial.tool_use_id === 'string' ? this.deferred?.get(denial.tool_use_id) : undefined;
      if (action) events.push({ type: 'action_refused', action });
    }
    return events;
  }

  private blocks(message: Json): Json[] {
    const content = isObject(message.message) ? message.message.content : undefined;
    return Array.isArray(content) ? content.filter(isObject) : [];
  }

  private assistant(message: Json): AgentEvent[] {
    const events: AgentEvent[] = [];
    for (const block of this.blocks(message)) {
      if (block.type === 'text' && text(block.text).trim() !== '') {
        events.push({ type: 'message', text: text(block.text) });
      } else if (block.type === 'tool_use' && typeof block.id === 'string') {
        this.pending.set(block.id, {
          name: text(block.name),
          input: isObject(block.input) ? block.input : {},
          startedAt: this.now(),
        });
      }
    }
    return events;
  }

  private user(message: Json): AgentEvent[] {
    const events: AgentEvent[] = [];
    for (const block of this.blocks(message)) {
      if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
      const call = this.pending.get(block.tool_use_id);
      if (!call) continue;
      this.pending.delete(block.tool_use_id);
      const failed = block.is_error === true;
      const output = resultText(block.content);
      this.onToolResult?.({ id: block.tool_use_id, name: call.name, input: call.input, failed });

      if (call.name === 'Bash') {
        // The CLI reports a failed command as an error result starting "Exit code N".
        const exitCode = failed ? Number(/^Exit code (\d+)/.exec(output)?.[1] ?? 1) : 0;
        events.push({
          type: 'command',
          command: text(call.input.command),
          exitCode,
          durationMs: this.now() - call.startedAt,
          output: tail(output),
        });
      } else if (EDIT_TOOLS.has(call.name) && !failed) {
        const path = text(call.input.file_path) || text(call.input.notebook_path);
        const detail = message.tool_use_result;
        const created = isObject(detail) && detail.type === 'create';
        if (path) events.push({ type: 'file_edit', path, kind: created ? 'create' : 'modify' });
      }
    }
    return events;
  }
}

/** Describes a gated tool call that completed without the hook having been asked about it. */
function ungated(gate: HookServer, call: ToolCall): string | undefined {
  if (call.failed || gate.seen.has(call.id)) return undefined;
  const action = toAgentAction(call.name, call.input);
  return action ? `${call.name} (${action.kind})` : undefined;
}

const userLine = (content: string) =>
  JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n';

export class ClaudeCodeRunner implements AgentRunner {
  readonly judgesActions = true;
  private child: ChildProcessWithoutNullStreams | undefined;
  private sessionId: string | undefined;

  constructor(private readonly options: ClaudeCodeRunnerOptions = {}) {}

  async *start(worktreePath: string, prompt: string, options: StartOptions = {}): AsyncIterable<AgentEvent> {
    if (this.child) throw new Error('a turn is already running');
    const resume = this.sessionId ?? options.resumeSessionId;
    const { allowedTools = [] } = this.options;
    const auto = options.mayDefer === true;
    const gate = options.authorize ? await startHookServer(options.authorize, undefined, auto) : undefined;
    if (this.child) {
      await gate?.close(); // another turn started while the server was coming up
      throw new Error('a turn is already running');
    }
    const permissions = gate
      ? // The hook's "allow" is the only approval: with nobody to answer a
        // prompt, anything it did not approve (say, if the hook failed or
        // never ran) is refused instead of falling back to looser defaults.
        // In auto mode the CLI's classifier also approves, but only the calls
        // the hook passed on to it.
        ['--permission-mode', auto ? 'auto' : 'manual', '--permission-prompts', 'none', '--settings', hookSettings()]
      : [
          '--permission-mode', this.options.permissionMode ?? 'acceptEdits',
          ...(allowedTools.length > 0 ? ['--allowedTools', ...allowedTools] : []),
        ];
    const args = [
      ...(this.options.commandArgs ?? []),
      '-p',
      '--output-format', 'stream-json',
      '--input-format', 'stream-json',
      '--verbose',
      ...permissions,
      ...(resume ? ['--resume', resume] : []),
      ...(this.options.extraArgs ?? []),
    ];

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.options.command ?? 'claude', args, {
        cwd: worktreePath,
        ...(gate ? { env: { ...process.env, ...gate.env } } : {}),
      });
    } catch (error) {
      await gate?.close();
      throw error;
    }
    this.child = child;
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-4000);
    });
    child.stdin.on('error', () => {}); // the process may exit before reading everything
    const exited = new Promise<{ code: number | null; error?: Error }>((resolve) => {
      child.once('error', (error) => resolve({ code: null, error }));
      child.once('close', (code) => resolve({ code }));
    });

    let bypassed: string | undefined;
    const parser = new ClaudeStreamParser(Date.now, gate ? (call) => (bypassed ??= ungated(gate, call)) : undefined, gate?.deferred);
    let finished = false;
    try {
      child.stdin.write(userLine(prompt));
      for await (const line of createInterface({ input: child.stdout })) {
        for (const event of parser.parse(line)) {
          if (event.type === 'session') this.sessionId = event.sessionId;
          if (event.type === 'result') {
            finished = true;
            child.stdin.end(); // one turn per process: closing stdin lets it exit
          }
          yield event;
        }
        if (bypassed) {
          // The hook is not in force (e.g. hooks disabled by managed policy): stop before anything else runs.
          yield { type: 'error', message: `${bypassed} ran without being authorized; the turn was stopped` };
          return;
        }
      }
      const { code, error } = await exited;
      if (error) {
        yield { type: 'error', message: `could not start the agent: ${error.message}` };
      } else if (!finished && code !== 0 && child.signalCode === null) {
        yield { type: 'error', message: `agent exited with code ${code}: ${stderr.trim() || 'no output'}` };
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      this.child = undefined;
      await gate?.close();
    }
  }

  async interrupt(): Promise<void> {
    const child = this.child;
    if (!child) return;
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    child.kill('SIGINT');
    const timer = setTimeout(() => child.kill('SIGKILL'), this.options.killAfterMs ?? 2000);
    await closed;
    clearTimeout(timer);
  }

  sendMessage(message: string): Promise<void> {
    const child = this.child;
    if (!child || !child.stdin.writable) return Promise.reject(new Error('no turn is running'));
    return new Promise((resolve, reject) => {
      child.stdin.write(userLine(message), (error) => (error ? reject(error) : resolve()));
    });
  }
}
