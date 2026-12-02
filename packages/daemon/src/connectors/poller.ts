import type { EventInput, State } from '@proofdeck/shared';
import type { Connector } from './connector';

export interface PollerOptions {
  connectors: Connector[];
  /** Current folded state. */
  state: () => State;
  /** Appends one event to the log. */
  append: (event: EventInput) => void;
  intervalMs?: number;
  log?: (line: string) => void;
}

/** The longest a failing connector is left alone before it is tried again. */
export const MAX_BACKOFF_MS = 5 * 60_000;

interface Backoff {
  failures: number;
  /** Epoch ms before which the connector is skipped. */
  until: number;
}

/**
 * Polls every connector on an interval and appends what they return, in order.
 * Rounds never overlap; a connector that throws is logged and backed off
 * exponentially (interval, 2x, 4x, ... up to MAX_BACKOFF_MS) until it succeeds.
 * `start()` schedules the first round one interval out; call `pollOnce()` for an immediate one.
 */
export class Poller {
  private readonly connectors: Connector[];
  private readonly state: () => State;
  private readonly append: (event: EventInput) => void;
  private readonly intervalMs: number;
  private readonly log: (line: string) => void;
  private readonly backoff = new Map<Connector, Backoff>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;
  /** The latest round, in flight or queued; later rounds chain after it. */
  private round: Promise<number> = Promise.resolve(0);

  constructor(options: PollerOptions) {
    this.connectors = [...options.connectors];
    this.state = options.state;
    this.append = options.append;
    this.intervalMs = options.intervalMs ?? 60_000;
    this.log = options.log ?? ((line) => console.warn(line));
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule();
  }

  /** Stops scheduling and waits for an in-flight round to finish. */
  async stop(): Promise<void> {
    this.running = false;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    await this.round;
  }

  /** One round, for tests and for an immediate first poll. Resolves to the number of events appended. */
  pollOnce(): Promise<number> {
    // Queue behind any round in flight so two never run at once. runRound never rejects.
    const next = this.round.then(() => this.runRound());
    this.round = next;
    return next;
  }

  private schedule(): void {
    if (!this.running || this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.pollOnce().then(() => this.schedule());
    }, this.intervalMs);
  }

  private async runRound(): Promise<number> {
    let appended = 0;
    for (const connector of this.connectors) {
      const backoff = this.backoff.get(connector);
      if (backoff && Date.now() < backoff.until) continue;
      try {
        // Re-read state per connector so each sees what the previous one appended.
        const events = await connector.poll(this.state());
        for (const event of events) {
          this.append(event);
          appended += 1;
        }
        this.backoff.delete(connector);
      } catch (error) {
        const failures = (backoff?.failures ?? 0) + 1;
        const delay = Math.min(this.intervalMs * 2 ** (failures - 1), MAX_BACKOFF_MS);
        this.backoff.set(connector, { failures, until: Date.now() + delay });
        // Only the message: an error object can carry request config with credentials in it.
        const message = error instanceof Error ? error.message : 'unknown error';
        this.log(`poller: connector ${connector.name} failed (${failures} in a row, next try in ${Math.round(delay / 1000)}s): ${message}`);
      }
    }
    return appended;
  }
}
