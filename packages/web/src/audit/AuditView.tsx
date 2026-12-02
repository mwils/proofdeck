import { useCallback, useEffect, useId, useRef, useState, type JSX } from 'react';
import type { z } from 'zod';
import {
  EVENT_TYPES,
  describeEvent,
  type AuditPage,
  type AuditQuerySchema,
  type Event,
  type EventType,
  type TaskState,
} from '@proofdeck/shared';
import './audit.css';

const PAGE_SIZE = 100;
/** The schema's ceiling on limit. */
const MAX_LIMIT = 500;
const REFRESH_DELAY_MS = 300;

type Query = z.input<typeof AuditQuerySchema>;

interface Filters {
  taskId: string;
  actor: string;
  type: EventType | '';
}

const ALL: Filters = { taskId: '', actor: '', type: '' };

function toQuery(filters: Filters, extra: Pick<Query, 'beforeSeq' | 'limit'>): Query {
  return {
    ...(filters.taskId && { taskId: filters.taskId }),
    ...(filters.actor && { actor: filters.actor }),
    ...(filters.type && { type: filters.type }),
    ...extra,
  };
}

const pad = (n: number) => String(n).padStart(2, '0');
function formatTime(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function AuditView(props: {
  /** Folded tasks, for titles and the task filter. */
  tasks: Record<string, TaskState>;
  /** seq of the newest event the client has seen; a change refreshes the first page. */
  lastSeq: number;
  load: (query: Query) => Promise<AuditPage>;
}): JSX.Element {
  const { tasks, lastSeq, load } = props;
  const [filters, setFilters] = useState<Filters>(ALL);
  const [events, setEvents] = useState<Event[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [actors, setActors] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Refs let the effects below read current values without re-running when the parent re-renders.
  const loadRef = useRef(load);
  const filtersRef = useRef(filters);
  const countRef = useRef(events.length);
  useEffect(() => {
    loadRef.current = load;
    filtersRef.current = filters;
    countRef.current = events.length;
  });

  // Only the most recent request may write state, so a slow earlier response cannot overwrite a newer one.
  const latest = useRef(0);
  const fetchPage = useCallback(async (query: Query, append: boolean) => {
    const id = ++latest.current;
    setLoading(true);
    try {
      const page = await loadRef.current(query);
      if (id !== latest.current) return;
      setEvents((prev) => (append ? [...prev, ...page.events] : page.events));
      setHasMore(page.hasMore);
      setActors(page.actors);
      setError(null);
      setLoaded(true);
    } catch (err) {
      if (id !== latest.current) return;
      setError(message(err));
    } finally {
      if (id === latest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchPage(toQuery(filters, { limit: PAGE_SIZE }), false);
  }, [filters, fetchPage]);

  // Live: refetch the first page shortly after new events arrive. Pages already
  // loaded are refetched too (up to the limit) so new events do not truncate the list.
  const seenSeq = useRef(lastSeq);
  useEffect(() => {
    if (lastSeq === seenSeq.current) return;
    const timer = setTimeout(() => {
      seenSeq.current = lastSeq;
      const limit = Math.min(MAX_LIMIT, Math.max(PAGE_SIZE, countRef.current));
      void fetchPage(toQuery(filtersRef.current, { limit }), false);
    }, REFRESH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [lastSeq, fetchPage]);

  const loadOlder = () => {
    const oldest = events.at(-1);
    if (!oldest) return;
    void fetchPage(toQuery(filters, { beforeSeq: oldest.seq, limit: PAGE_SIZE }), true);
  };

  // Rows from the previous filters are dropped at once rather than left looking like answers to the new ones.
  const changeFilters = (next: Filters) => {
    setEvents([]);
    setHasMore(false);
    setLoaded(false);
    setFilters(next);
  };
  const setFilter = (key: keyof Filters, value: string) => {
    changeFilters(
      key === 'type'
        ? { ...filters, type: EVENT_TYPES.find((t) => t === value) ?? '' }
        : { ...filters, [key]: value },
    );
  };
  const filtered = filters.taskId !== '' || filters.actor !== '' || filters.type !== '';

  const taskList = Object.values(tasks).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  // Keep the chosen actor selectable even if a refresh no longer lists it.
  const actorOptions = filters.actor && !actors.includes(filters.actor) ? [...actors, filters.actor] : actors;

  const ids = { task: useId(), actor: useId(), type: useId() };

  return (
    <article className="audit">
      <h1>Events</h1>
      <p className="hint">Every recorded event, newest first.</p>

      <div className="audit-filters">
        <div>
          <label htmlFor={ids.task}>Task</label>
          <select id={ids.task} value={filters.taskId} onChange={(e) => setFilter('taskId', e.target.value)}>
            <option value="">All</option>
            {taskList.map((task) => (
              <option key={task.id} value={task.id}>
                {task.title}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor={ids.actor}>Actor</label>
          <select id={ids.actor} value={filters.actor} onChange={(e) => setFilter('actor', e.target.value)}>
            <option value="">All</option>
            {actorOptions.map((actor) => (
              <option key={actor} value={actor}>
                {actor}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label htmlFor={ids.type}>Action type</label>
          <select id={ids.type} value={filters.type} onChange={(e) => setFilter('type', e.target.value)}>
            <option value="">All</option>
            {EVENT_TYPES.map((type) => (
              <option key={type} value={type}>
                {type}
              </option>
            ))}
          </select>
        </div>
        {filtered && (
          <button type="button" className="link" onClick={() => changeFilters(ALL)}>
            Clear filters
          </button>
        )}
      </div>

      {error && (
        <p className="note warn" role="alert">
          Could not load the audit log: {error}
        </p>
      )}

      {events.length > 0 ? (
        <table className="audit-table" aria-busy={loading}>
          <thead>
            <tr>
              <th scope="col">Time</th>
              <th scope="col">Task</th>
              <th scope="col">Actor</th>
              <th scope="col">Action</th>
              <th scope="col">What happened</th>
            </tr>
          </thead>
          <tbody>
            {events.map((event) => (
              <tr key={event.seq}>
                <td className="audit-time">
                  <time dateTime={event.ts} title={`${event.ts} · seq ${event.seq}`}>
                    {formatTime(event.ts)}
                  </time>
                </td>
                <td className="audit-task">
                  {'taskId' in event ? (
                    <a href={`#/task/${event.taskId}`}>{tasks[event.taskId]?.title ?? event.taskId}</a>
                  ) : 'appId' in event ? (
                    <a href={`#/app/${event.appId}`}>app {event.appId.slice(0, 8)}</a>
                  ) : (
                    <span className="muted">change {event.changeId.slice(0, 8)}</span>
                  )}
                </td>
                <td className={event.actor ? 'audit-actor' : 'audit-actor muted'}>{event.actor?.displayName ?? 'unknown'}</td>
                <td className="audit-type">{event.type}</td>
                <td>{describeEvent(event)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        loaded && !error && <p className="muted">No events match these filters.</p>
      )}

      {!loaded && loading && <p className="muted">Loading…</p>}

      {hasMore && events.length > 0 && (
        <p className="audit-more">
          <button type="button" onClick={loadOlder} disabled={loading}>
            Load older
          </button>
        </p>
      )}
    </article>
  );
}
