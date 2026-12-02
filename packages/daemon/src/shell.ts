import { spawn } from 'node:child_process';
import type { TestCounts } from '@proofdeck/shared';

export interface ShellResult {
  exitCode: number;
  durationMs: number;
  outputTail: string;
}

const TAIL_CHARS = 6000;
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export const tail = (text: string, max = TAIL_CHARS) =>
  text.length > max ? `…${text.slice(text.length - max)}` : text;

/** Run a shell command in `cwd`, capturing the end of its combined output. Never throws. */
export function runShell(command: string, cwd: string, timeoutMs: number): Promise<ShellResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    let output = '';
    let timedOut = false;
    const child = spawn(command, {
      cwd,
      shell: true,
      detached: true, // own process group, so a timeout can stop the whole tree
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' },
    });
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-TAIL_CHARS * 4);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, timeoutMs);

    const finish = (exitCode: number, extra = '') => {
      clearTimeout(timer);
      resolve({
        exitCode,
        durationMs: Date.now() - started,
        outputTail: tail(output.replace(ANSI, '') + extra).trim(),
      });
    };
    child.on('error', (error) => finish(127, `\n${error.message}`));
    child.on('close', (code) => {
      if (timedOut) finish(124, `\nTimed out after ${Math.round(timeoutMs / 1000)}s`);
      else finish(code ?? 1);
    });
  });
}

/**
 * Best-effort passed/failed test counts from a runner's output.
 *
 * Vitest and Jest print a `Tests ...` summary line per package, so those are
 * summed (a workspace run prints several). Otherwise the last line carrying
 * a passed or failed count is used, which is where pytest, mocha and most
 * others put their summary. Returns undefined when nothing is recognised.
 */
export function parseTestCounts(output: string): TestCounts | undefined {
  const lines = output.replace(ANSI, '').split('\n');
  const passedIn = (line: string) => /(\d+)\s+(?:passed|passing)\b/.exec(line);
  const failedIn = (line: string) => /(\d+)\s+(?:failed|failing)\b/.exec(line);
  const read = (line: string) => ({
    passed: Number(passedIn(line)?.[1] ?? 0),
    failed: Number(failedIn(line)?.[1] ?? 0),
  });

  const summaries = lines.filter((line) => /(^|\s)Tests:?\s/.test(line) && (passedIn(line) || failedIn(line)));
  if (summaries.length > 0) {
    return summaries.map(read).reduce((sum, next) => ({
      passed: sum.passed + next.passed,
      failed: sum.failed + next.failed,
    }));
  }
  const last = lines.findLast((line) => passedIn(line) || failedIn(line));
  return last ? read(last) : undefined;
}
