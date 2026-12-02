import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initialState, type EventInput, type State } from '@proofdeck/shared';
import type { Connector } from './connector';
import { MAX_BACKOFF_MS, Poller } from './poller';
import { gate } from '../testing';

const closed = (changeId: string): EventInput => ({ type: 'PullRequestClosed', changeId });

/** A connector driven by a function; records the state it was given on each call. */
class ScriptedConnector implements Connector {
  readonly seen: State[] = [];
  constructor(
    readonly name: string,
    private readonly script: (call: number) => Promise<EventInput[]>,
  ) {}
  poll(known: State): Promise<EventInput[]> {
    this.seen.push(known);
    return this.script(this.seen.length);
  }
}

let appended: EventInput[];
let logs: string[];
/** A stand-in for folded state: lastSeq counts appended events. */
const state = (): State => ({ ...initialState, lastSeq: appended.length });

function poller(connectors: Connector[], intervalMs = 1000): Poller {
  return new Poller({ connectors, state, append: (event) => appended.push(event), intervalMs, log: (line) => logs.push(line) });
}

beforeEach(() => {
  appended = [];
  logs = [];
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Poller', () => {
  it('appends every connector’s events in order and re-reads state between connectors', async () => {
    const a = new ScriptedConnector('a', () => Promise.resolve([closed('x'), closed('y')]));
    const b = new ScriptedConnector('b', () => Promise.resolve([closed('z')]));
    expect(await poller([a, b]).pollOnce()).toBe(3);
    expect(appended).toEqual([closed('x'), closed('y'), closed('z')]);
    expect(a.seen[0]?.lastSeq).toBe(0);
    expect(b.seen[0]?.lastSeq).toBe(2);
  });

  it('polls every interval once started, and not before', async () => {
    const a = new ScriptedConnector('a', () => Promise.resolve([]));
    const p = poller([a]);
    p.start();
    await vi.advanceTimersByTimeAsync(999);
    expect(a.seen).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(a.seen).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(a.seen).toHaveLength(4);
    await p.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(a.seen).toHaveLength(4);
  });

  it('survives a throwing connector, backs it off exponentially, and resets on success', async () => {
    let failing = true;
    const bad = new ScriptedConnector('bad', () => (failing ? Promise.reject(new Error('boom')) : Promise.resolve([])));
    const good = new ScriptedConnector('good', () => Promise.resolve([closed('g')]));
    const p = poller([bad, good]);
    p.start();

    // Rounds at 1s intervals. Failures at 1s, 2s, 4s, 8s (waits of 1, 2, 4 intervals).
    const callsAt: number[] = [];
    for (let second = 1; second <= 12; second += 1) {
      const before = bad.seen.length;
      await vi.advanceTimersByTimeAsync(1000);
      if (bad.seen.length > before) callsAt.push(second);
      if (second === 8) failing = false;
    }
    expect(callsAt).toEqual([1, 2, 4, 8, 16].filter((s) => s <= 12));
    expect(good.seen).toHaveLength(12);
    expect(logs).toHaveLength(4);
    expect(logs[0]).toMatch(/connector bad failed \(1 in a row, next try in 1s\): boom/);

    // Now succeeding at 16s; afterwards it is polled every round again.
    await vi.advanceTimersByTimeAsync(4000);
    const at16 = bad.seen.length;
    await vi.advanceTimersByTimeAsync(2000);
    expect(bad.seen.length).toBe(at16 + 2);
    await p.stop();
  });

  it('caps the backoff at a few minutes', async () => {
    const bad = new ScriptedConnector('bad', () => Promise.reject(new Error('down')));
    const p = poller([bad], 60_000);
    for (let i = 0; i < 6; i += 1) {
      await p.pollOnce();
      vi.setSystemTime(Date.now() + MAX_BACKOFF_MS);
    }
    expect(logs.at(-1)).toMatch(/next try in 300s/);
    expect(MAX_BACKOFF_MS).toBe(300_000);
  });

  it('never overlaps rounds, and stop() waits for the one in flight', async () => {
    const hold = gate();
    let active = 0;
    let maxActive = 0;
    const slow = new ScriptedConnector('slow', async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await hold.promise;
      active -= 1;
      return [closed('s')];
    });
    const p = poller([slow]);
    p.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(slow.seen).toHaveLength(1);
    // A manual round queues behind the scheduled one; more time passing starts nothing new.
    const manual = p.pollOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(slow.seen).toHaveLength(1);

    let stopped = false;
    const stopping = p.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped).toBe(false);

    hold.open();
    await stopping;
    expect(await manual).toBe(1);
    expect(maxActive).toBe(1);
    expect(appended).toHaveLength(2);
  });

  it('treats an append that throws as a connector failure', async () => {
    const a = new ScriptedConnector('a', () => Promise.resolve([closed('x')]));
    const p = new Poller({
      connectors: [a],
      state,
      append: () => {
        throw new Error('invalid event');
      },
      log: (line) => logs.push(line),
    });
    expect(await p.pollOnce()).toBe(0);
    expect(logs[0]).toMatch(/invalid event/);
  });
});
