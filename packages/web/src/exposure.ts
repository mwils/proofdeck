import { useEffect } from 'react';
import type { ExposureKind, RecordExposureCommand } from '@proofdeck/shared';

type Send = (command: RecordExposureCommand) => Promise<unknown> | void;

interface Open {
  kind: ExposureKind;
  target: string;
  headSha: string;
  since: number;
}

/**
 * Reports what a person has open in a review, and for how long. It only
 * measures: there is no threshold below which a view "does not count".
 *
 * An exposure is sent when the thing is closed. `flush` sends everything
 * still open (and keeps timing it), which is what makes an approval able to
 * see a diff that is on screen at the moment the button is pressed.
 */
export class ExposureTracker {
  private readonly open = new Map<string, Open>();

  constructor(
    private readonly send: Send,
    private readonly now: () => number = () => performance.now(),
  ) {}

  private key = (kind: ExposureKind, target: string, headSha: string) => `${kind}\n${target}\n${headSha}`;

  /** Start timing. Returns the function that stops it and reports the exposure. */
  begin(kind: ExposureKind, target: string, headSha: string): () => void {
    const key = this.key(kind, target, headSha);
    if (!this.open.has(key)) this.open.set(key, { kind, target, headSha, since: this.now() });
    return () => {
      const entry = this.open.get(key);
      if (!entry) return;
      this.open.delete(key);
      void this.report(entry);
    };
  }

  /** Report everything currently open, as of now, and carry on timing it. */
  async flush(): Promise<void> {
    const now = this.now();
    const sending = [...this.open.values()].map((entry) => {
      const sent = this.report(entry, now);
      entry.since = now;
      return sent;
    });
    await Promise.allSettled(sending);
  }

  /** Report and stop everything, e.g. when the page is going away. */
  end(): void {
    for (const entry of this.open.values()) void this.report(entry);
    this.open.clear();
  }

  private async report(entry: Open, now = this.now()): Promise<void> {
    const { kind, target, headSha, since } = entry;
    try {
      await this.send({ kind, target, headSha, durationMs: Math.max(0, Math.round(now - since)) });
    } catch {
      // A lost exposure under-counts what was seen, which is the safe direction. Never interrupt the reviewer for it.
    }
  }
}

/** Time `target` for as long as the calling component is mounted with `active` true. */
export function useExposure(
  tracker: ExposureTracker | undefined,
  kind: ExposureKind,
  target: string,
  headSha: string,
  active = true,
): void {
  useEffect(() => {
    if (!tracker || !active) return;
    return tracker.begin(kind, target, headSha);
  }, [tracker, kind, target, headSha, active]);
}
