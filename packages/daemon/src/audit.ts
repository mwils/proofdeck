import { UNKNOWN_ACTOR, subjectOf, type AuditPage, type AuditQuery, type Event } from '@proofdeck/shared';
import type { EventStore } from './eventStore';

const actorOf = (event: Event) => event.actor?.id ?? UNKNOWN_ACTOR;

/**
 * One page of the audit trail, newest first. Filters in memory over the
 * whole log: the actor list needs every event anyway, so a single read is
 * cheaper than a task-scoped read plus a full one. Move this into SQL when
 * logs grow large enough to matter.
 */
export function queryAudit(store: EventStore, query: AuditQuery): AuditPage {
  const all = store.read();

  const matches = (event: Event) =>
    (query.taskId === undefined || subjectOf(event) === query.taskId) &&
    (query.actor === undefined || actorOf(event) === query.actor) &&
    (query.type === undefined || event.type === query.type) &&
    (query.beforeSeq === undefined || event.seq < query.beforeSeq);

  // One extra match beyond the limit is enough to know whether older events exist.
  const events: Event[] = [];
  for (let i = all.length - 1; i >= 0 && events.length <= query.limit; i--) {
    const event = all[i]!;
    if (matches(event)) events.push(event);
  }
  const hasMore = events.length > query.limit;
  if (hasMore) events.pop();

  const actors = [...new Set(all.map(actorOf))].sort();
  return { events, hasMore, actors };
}
