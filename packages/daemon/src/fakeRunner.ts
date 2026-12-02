import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { AgentEvent, AgentRunner, StartOptions } from './agentRunner';

export type FakeStep =
  | { type: 'message'; text: string }
  /** Really writes (or, with content null, deletes) the file in the worktree. */
  | { type: 'edit'; path: string; content: string | null }
  /** Reports a command as run without running anything. */
  | { type: 'command'; command: string; exitCode?: number; output?: string; durationMs?: number }
  /** Holds the turn open until the promise settles or the runner is interrupted. */
  | { type: 'wait'; for: Promise<unknown> }
  /** Ends the turn with this final message. */
  | { type: 'result'; text: string }
  | { type: 'error'; message: string };

export interface FakeTurn {
  prompt: string;
  /** 0 for the first turn. */
  turn: number;
  worktreePath: string;
}

export type FakeScript = FakeStep[] | ((turn: FakeTurn) => FakeStep[]);

let nextSession = 1;

/** A scripted agent for tests and demos: performs the listed edits and reports the listed output. */
export class FakeRunner implements AgentRunner {
  readonly sessionId = `fake-session-${nextSession++}`;
  /** Every prompt passed to start, in order. */
  readonly prompts: string[] = [];
  /** Every message passed to sendMessage. */
  readonly messages: string[] = [];
  /** The resumeSessionId of each start call. */
  readonly resumed: (string | undefined)[] = [];
  interrupts = 0;

  private running = false;
  private stop: (() => void) | undefined;

  constructor(private readonly script: FakeScript) {}

  async *start(worktreePath: string, prompt: string, options: StartOptions = {}): AsyncIterable<AgentEvent> {
    const { resumeSessionId } = options;
    const turn = this.prompts.length;
    this.prompts.push(prompt);
    this.resumed.push(resumeSessionId);
    const steps = typeof this.script === 'function' ? this.script({ prompt, turn, worktreePath }) : this.script;

    let interrupted = false;
    const interruption = new Promise<void>((resolve) => {
      this.stop = () => {
        interrupted = true;
        resolve();
      };
    });
    this.running = true;

    try {
      yield { type: 'session', sessionId: resumeSessionId ?? this.sessionId };
      for (const step of steps) {
        if (interrupted) return;
        switch (step.type) {
          case 'message':
            yield { type: 'message', text: step.text };
            break;
          case 'edit': {
            const target = join(worktreePath, step.path);
            const existed = await stat(target).then(
              () => true,
              () => false,
            );
            if (step.content === null) {
              await rm(target, { force: true });
              yield { type: 'file_edit', path: step.path, kind: 'delete' };
            } else {
              await mkdir(dirname(target), { recursive: true });
              await writeFile(target, step.content);
              yield { type: 'file_edit', path: target, kind: existed ? 'modify' : 'create' };
            }
            break;
          }
          case 'command':
            yield {
              type: 'command',
              command: step.command,
              exitCode: step.exitCode ?? 0,
              durationMs: step.durationMs ?? 1,
              output: step.output ?? '',
            };
            break;
          case 'wait':
            await Promise.race([step.for, interruption]);
            break;
          case 'result':
            yield { type: 'message', text: step.text };
            yield { type: 'result', text: step.text, isError: false };
            return;
          case 'error':
            yield { type: 'error', message: step.message };
            return;
        }
      }
    } finally {
      this.running = false;
      this.stop = undefined;
    }
  }

  interrupt(): Promise<void> {
    this.interrupts++;
    this.stop?.();
    return Promise.resolve();
  }

  sendMessage(text: string): Promise<void> {
    if (!this.running) return Promise.reject(new Error('no turn is running'));
    this.messages.push(text);
    return Promise.resolve();
  }
}
