import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_ACTOR, DAEMON_ACTOR, AuditQuerySchema, type AuditQueryInput, type EventInput } from '@proofdeck/shared';
import { queryAudit } from './audit';
import { EventStore } from './eventStore';

const MATT = { id: 'user:matt', displayName: 'matt' };

const inputs: EventInput[] = [
  // Written before `actor` existed.
  { type: 'TaskCreated', taskId: 'a', title: 'Fix login' },
  { type: 'TaskCreated', taskId: 'b', title: 'Add audit view', actor: MATT },
  { type: 'TaskStatusChanged', taskId: 'a', status: 'running', actor: DAEMON_ACTOR },
  { type: 'CommandRan', taskId: 'a', command: 'pnpm test', exitCode: 1, durationMs: 1200, actor: AGENT_ACTOR },
  { type: 'FileEdited', taskId: 'a', path: 'src/cart.ts', kind: 'modify', actor: AGENT_ACTOR },
  { type: 'CommandRan', taskId: 'b', command: 'pnpm lint', exitCode: 0, durationMs: 900, actor: AGENT_ACTOR },
  { type: 'CommandRan', taskId: 'a', command: 'pnpm test', exitCode: 0, durationMs: 1100, actor: AGENT_ACTOR },
  { type: 'TaskStatusChanged', taskId: 'a', status: 'needs_review', actor: DAEMON_ACTOR },
  { type: 'ChangesRequested', taskId: 'a', message: 'Add a test', actor: { id: 'user:ana', displayName: 'ana' } },
  { type: 'TaskStatusChanged', taskId: 'b', status: 'discarded' },
  { type: 'ReviewApproved', taskId: 'a', actor: MATT },
];

let store: EventStore;

beforeEach(() => {
  store = new EventStore(':memory:');
  for (const input of inputs) store.append(input);
});

afterEach(() => {
  store.close();
});

/** Queries arrive as parsed query strings, so go through the schema as the route will. */
const query = (input: AuditQueryInput = {}) => queryAudit(store, AuditQuerySchema.parse(input));
const seqs = (input: AuditQueryInput = {}) => query(input).events.map((e) => e.seq);

describe('queryAudit', () => {
  it('returns the whole log newest first by default', () => {
    const page = query();
    expect(page.events.map((e) => e.seq)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    expect(page.hasMore).toBe(false);
  });

  it('filters by task', () => {
    expect(seqs({ taskId: 'b' })).toEqual([10, 6, 2]);
    expect(seqs({ taskId: 'nope' })).toEqual([]);
  });

  it('filters by actor, exactly', () => {
    expect(seqs({ actor: 'agent' })).toEqual([7, 6, 5, 4]);
    expect(seqs({ actor: 'user:matt' })).toEqual([11, 2]);
    expect(seqs({ actor: 'user' })).toEqual([]);
  });

  it("selects events without an actor with 'unknown'", () => {
    expect(seqs({ actor: 'unknown' })).toEqual([10, 1]);
  });

  it('filters by type', () => {
    expect(seqs({ type: 'CommandRan' })).toEqual([7, 6, 4]);
    expect(seqs({ type: 'TaskMerged' })).toEqual([]);
  });

  it('combines filters with AND', () => {
    expect(seqs({ taskId: 'a', type: 'CommandRan' })).toEqual([7, 4]);
    expect(seqs({ taskId: 'a', actor: 'agent', type: 'FileEdited' })).toEqual([5]);
    expect(seqs({ taskId: 'b', actor: 'unknown' })).toEqual([10]);
    expect(seqs({ taskId: 'b', actor: 'user:ana' })).toEqual([]);
  });

  it('pages with limit, hasMore and beforeSeq', () => {
    const first = query({ limit: 4 });
    expect(first.events.map((e) => e.seq)).toEqual([11, 10, 9, 8]);
    expect(first.hasMore).toBe(true);

    const exact = query({ limit: 3, beforeSeq: 4 });
    expect(exact.events.map((e) => e.seq)).toEqual([3, 2, 1]);
    expect(exact.hasMore).toBe(false);
  });

  it.each<[string, AuditQueryInput]>([
    ['the whole log', {}],
    ['a task', { taskId: 'a' }],
    ['an actor', { actor: 'agent' }],
  ])('walks %s in pages without gaps or repeats', (_, filters) => {
    const expected = seqs(filters);
    for (const limit of [1, 2, 3, 500]) {
      const walked: number[] = [];
      let beforeSeq: number | undefined;
      for (let pages = 0; pages < 50; pages++) {
        const page = query({ ...filters, limit, beforeSeq });
        walked.push(...page.events.map((e) => e.seq));
        if (!page.hasMore) break;
        beforeSeq = page.events.at(-1)!.seq;
      }
      expect(walked).toEqual(expected);
    }
  });

  it('lists every actor in the whole log, sorted, regardless of filters', () => {
    const all = ['agent', 'daemon', 'unknown', 'user:ana', 'user:matt'];
    expect(query().actors).toEqual(all);
    expect(query({ taskId: 'b', type: 'CommandRan', limit: 1 }).actors).toEqual(all);
  });

  it("omits 'unknown' when every event has an actor", () => {
    const fresh = new EventStore(':memory:');
    fresh.append({ type: 'TaskCreated', taskId: 'x', title: 'X', actor: MATT });
    fresh.append({ type: 'AgentInterrupted', taskId: 'x', actor: MATT });
    expect(queryAudit(fresh, AuditQuerySchema.parse({})).actors).toEqual(['user:matt']);
    fresh.close();
  });

  it('handles an empty log', () => {
    const empty = new EventStore(':memory:');
    expect(queryAudit(empty, AuditQuerySchema.parse({}))).toEqual({ events: [], hasMore: false, actors: [] });
    empty.close();
  });
});
