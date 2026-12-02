import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fold, type Event, type EventInput } from '@proofdeck/shared';
import { EventStore } from './eventStore';

const inputs: EventInput[] = [
  { type: 'TaskCreated', taskId: 'a', title: 'Fix login' },
  { type: 'TaskCreated', taskId: 'b', title: 'Add audit view' },
  { type: 'TaskStatusChanged', taskId: 'a', status: 'running' },
  { type: 'AgentOutput', taskId: 'a', stream: 'stdout', text: 'reading auth.ts' },
  { type: 'CommandRan', taskId: 'a', command: 'pnpm test', exitCode: 1, durationMs: 1200 },
  { type: 'CommandRan', taskId: 'a', command: 'pnpm test', exitCode: 0, durationMs: 1100 },
  { type: 'TaskStatusChanged', taskId: 'a', status: 'needs_review' },
  { type: 'TaskStatusChanged', taskId: 'b', status: 'discarded' },
];

let dir: string;
let dbPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'proofdeck-store-'));
  dbPath = join(dir, 'events.db');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('EventStore', () => {
  it('folds to identical state after a restart', () => {
    const first = new EventStore(dbPath);
    for (const input of inputs) first.append(input);
    const eventsBefore = first.read();
    const stateBefore = fold(eventsBefore);
    first.close();

    const second = new EventStore(dbPath);
    const eventsAfter = second.read();
    const stateAfter = fold(eventsAfter);
    second.close();

    expect(eventsAfter).toEqual(eventsBefore);
    expect(stateAfter).toEqual(stateBefore);
    // Guard against the comparison passing on two empty states.
    expect(stateAfter.lastSeq).toBe(inputs.length);
    expect(stateAfter.tasks.a).toMatchObject({
      status: 'needs_review',
      outputChunks: 1,
      commandsRun: 2,
      commandsFailed: 1,
    });
    expect(stateAfter.tasks.b?.status).toBe('discarded');
  });

  it('continues the sequence after a restart instead of reusing numbers', () => {
    const first = new EventStore(dbPath);
    first.append(inputs[0]!);
    first.append(inputs[1]!);
    first.close();

    const second = new EventStore(dbPath);
    const next = second.append(inputs[2]!);
    expect(next.seq).toBe(3);
    expect(second.read().map((event) => event.seq)).toEqual([1, 2, 3]);
    second.close();
  });

  it('reads by task and after a sequence number', () => {
    const store = new EventStore(dbPath);
    for (const input of inputs) store.append(input);

    expect(store.read('b').map((event) => event.seq)).toEqual([2, 8]);
    expect(store.read(undefined, 6).map((event) => event.seq)).toEqual([7, 8]);
    expect(store.read('a', 4).map((event) => event.seq)).toEqual([5, 6, 7]);
    expect(store.read(undefined, 8)).toEqual([]);
    store.close();
  });

  it('assigns seq and ts on append and notifies subscribers', () => {
    const store = new EventStore(dbPath, () => new Date('2026-12-01T10:00:00.000Z'));
    const seen: Event[] = [];
    const unsubscribe = store.subscribe((event) => seen.push(event));

    const stored = store.append(inputs[0]!);
    expect(stored).toEqual({ ...inputs[0], seq: 1, ts: '2026-12-01T10:00:00.000Z' });
    expect(seen).toEqual([stored]);

    unsubscribe();
    store.append(inputs[1]!);
    expect(seen).toHaveLength(1);
    store.close();
  });

  it('rejects invalid events without writing them', () => {
    const store = new EventStore(dbPath);
    expect(() => store.append({ type: 'TaskCreated', taskId: 'a' } as unknown as EventInput)).toThrow();
    expect(store.read()).toEqual([]);
    store.close();
  });

  it('refuses to mutate or delete events, even through raw SQL', () => {
    const store = new EventStore(dbPath);
    store.append(inputs[0]!);
    store.close();

    const raw = new Database(dbPath);
    expect(() => raw.exec("UPDATE events SET payload = '{}'")).toThrow(/append-only/);
    expect(() => raw.exec('DELETE FROM events')).toThrow(/append-only/);
    raw.close();

    const reopened = new EventStore(dbPath);
    expect(reopened.read()).toHaveLength(1);
    reopened.close();
  });
});
