import type { EventInput, State } from '@proofdeck/shared';

/** A read-only source of events from outside Proofdeck. */
export interface Connector {
  readonly name: string;
  /**
   * Look at the outside world and return the events that are new relative to
   * `known` (the current folded state). Must be idempotent: if nothing
   * changed outside and `known` already reflects it, return [].
   */
  poll(known: State): Promise<EventInput[]>;
}
