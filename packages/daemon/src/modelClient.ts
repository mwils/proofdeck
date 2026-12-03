import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface CompletionRequest {
  prompt: string;
  /** Replaces the default system prompt. */
  system?: string;
}

/**
 * The only way the daemon asks a model for a plain completion (for apps,
 * say). Like AgentRunner, vendor specifics live in implementations of this
 * interface and nowhere else. A completion has no tools and no memory.
 */
export interface ModelClient {
  complete(request: CompletionRequest): Promise<{ text: string }>;
}

export interface ClaudeCodeModelClientOptions {
  command?: string;
  /** Put before the CLI's own arguments; tests run a stub script this way. */
  commandArgs?: string[];
  model?: string;
  timeoutMs?: number;
}

const DEFAULT_SYSTEM = 'You are a helpful assistant inside a small tool. Answer directly and concisely.';

/**
 * Completions from the Claude Code CLI, so they use the same sign-in as the
 * agents and need no API key. Every built-in tool and MCP server is turned
 * off, the session is not saved, and it runs in an empty directory, so a
 * completion can only produce text.
 */
export class ClaudeCodeModelClient implements ModelClient {
  constructor(private readonly options: ClaudeCodeModelClientOptions = {}) {}

  complete({ prompt, system }: CompletionRequest): Promise<{ text: string }> {
    const { command = 'claude', commandArgs = [], model, timeoutMs = 120_000 } = this.options;
    const args = [
      ...commandArgs,
      '-p',
      '--output-format', 'json',
      '--tools', '',
      '--strict-mcp-config',
      '--no-session-persistence',
      '--system-prompt', system ?? DEFAULT_SYSTEM,
      ...(model ? ['--model', model] : []),
    ];
    const cwd = mkdtempSync(join(tmpdir(), 'proofdeck-complete-'));

    return new Promise<{ text: string }>((resolve, reject) => {
      const child = spawn(command, args, { cwd });
      let stdout = '';
      let stderr = '';
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`The model did not answer within ${timeoutMs / 1000} seconds`));
      }, timeoutMs);
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
      child.stderr.on('data', (chunk: Buffer) => (stderr = (stderr + chunk.toString('utf8')).slice(-2000)));
      child.stdin.on('error', () => {});
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(new Error(`Could not start ${command}: ${error.message}`));
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        let result: { result?: unknown; is_error?: unknown } | undefined;
        try {
          result = JSON.parse(stdout) as typeof result;
        } catch {
          result = undefined;
        }
        if (code === 0 && result && typeof result.result === 'string' && result.is_error !== true) {
          resolve({ text: result.result });
        } else {
          const detail = (result && typeof result.result === 'string' && result.result) || stderr.trim() || `exit ${code}`;
          reject(new Error(`The model call failed: ${detail}`));
        }
      });
      child.stdin.end(prompt);
    }).finally(() => rmSync(cwd, { recursive: true, force: true }));
  }
}

/** For PROOFDECK_RUNNER=fake and tests: answers without any model. */
export class FakeModelClient implements ModelClient {
  readonly requests: CompletionRequest[] = [];

  complete(request: CompletionRequest): Promise<{ text: string }> {
    this.requests.push(request);
    return Promise.resolve({ text: `(fake model) You asked: ${request.prompt.slice(0, 200)}` });
  }
}
