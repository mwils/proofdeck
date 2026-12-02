import type { AgentAction } from '@proofdeck/shared';

/**
 * The only way the daemon reaches a coding agent. Vendor specifics (CLIs,
 * SDKs, wire formats) live in implementations of this interface and nowhere
 * else.
 *
 * One runner instance serves one task for its whole life, so follow-up turns
 * land in the same agent session.
 */
export interface AgentRunner {
  /**
   * Run one turn in `worktreePath` and stream what the agent does. The stream
   * ends when the turn does: normally after a `result` event. Calling start
   * again continues the same session.
   */
  start(worktreePath: string, prompt: string, options?: StartOptions): AsyncIterable<AgentEvent>;
  /** Stop the turn in progress. The stream then ends without a `result`. */
  interrupt(): Promise<void>;
  /** Deliver a message to the turn in progress. Rejects if no turn is running. */
  sendMessage(text: string): Promise<void>;
}

export interface Authorization {
  allow: boolean;
  /** Shown to the agent when the action is refused. */
  reason?: string;
}

export interface StartOptions {
  /** Lets a fresh runner pick up a session started by an earlier one (e.g. after a daemon restart). */
  resumeSessionId?: string;
  /**
   * Asked before the agent runs a shell command, reads or writes a file, or
   * makes a network request. The runner must wait for the answer (which can
   * take as long as a person takes to decide) and must not let the action
   * happen unless `allow` is true. When omitted, the runner applies its own
   * defaults.
   */
  authorize?: (action: AgentAction) => Promise<Authorization>;
}

export type AgentEvent =
  /** The agent's own session identifier, needed to resume. */
  | { type: 'session'; sessionId: string }
  /** Something the agent said. */
  | { type: 'message'; text: string }
  /** `path` may be absolute or relative to the worktree. */
  | { type: 'file_edit'; path: string; kind: 'create' | 'modify' | 'delete' }
  | { type: 'command'; command: string; exitCode: number; durationMs: number; output: string }
  /** The turn is over. `text` is the agent's final message. */
  | { type: 'result'; text: string; isError: boolean }
  /** The agent process itself failed. */
  | { type: 'error'; message: string };

export type CreateRunner = () => AgentRunner;
