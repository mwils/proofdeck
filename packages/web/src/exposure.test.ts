import { describe, expect, it } from 'vitest';
import type { RecordExposureCommand } from '@proofdeck/shared';
import { ExposureTracker } from './exposure';

function setup(send?: (command: RecordExposureCommand) => Promise<unknown>) {
  let now = 1000;
  const sent: RecordExposureCommand[] = [];
  const tracker = new ExposureTracker(
    send ??
      ((command) => {
        sent.push(command);
      }),
    () => now,
  );
  return { tracker, sent, advance: (ms: number) => (now += ms) };
}

describe('ExposureTracker', () => {
  it('reports an exposure when it ends, with how long it lasted', () => {
    const { tracker, sent, advance } = setup();
    const end = tracker.begin('file_diff', 'src/a.ts', 'sha1');
    advance(2500);
    expect(sent).toEqual([]);
    end();
    expect(sent).toEqual([{ kind: 'file_diff', target: 'src/a.ts', headSha: 'sha1', durationMs: 2500 }]);
  });

  it('reports every exposure, however brief: it measures and does not judge', () => {
    const { tracker, sent } = setup();
    tracker.begin('decision', 'd1', 'sha1')();
    expect(sent).toEqual([{ kind: 'decision', target: 'd1', headSha: 'sha1', durationMs: 0 }]);
  });

  it('ending twice reports once', () => {
    const { tracker, sent } = setup();
    const end = tracker.begin('summary', 'summary', 'sha1');
    end();
    end();
    expect(sent).toHaveLength(1);
  });

  it('times the same file at different heads separately', () => {
    const { tracker, sent, advance } = setup();
    const first = tracker.begin('file_diff', 'src/a.ts', 'sha1');
    advance(100);
    const second = tracker.begin('file_diff', 'src/a.ts', 'sha2');
    advance(50);
    first();
    second();
    expect(sent).toEqual([
      { kind: 'file_diff', target: 'src/a.ts', headSha: 'sha1', durationMs: 150 },
      { kind: 'file_diff', target: 'src/a.ts', headSha: 'sha2', durationMs: 50 },
    ]);
  });

  it('flush reports what is open now and keeps timing it, without double counting', async () => {
    const { tracker, sent, advance } = setup();
    const end = tracker.begin('file_diff', 'src/a.ts', 'sha1');
    advance(3000);
    await tracker.flush();
    expect(sent).toEqual([{ kind: 'file_diff', target: 'src/a.ts', headSha: 'sha1', durationMs: 3000 }]);

    advance(700);
    end();
    expect(sent[1]).toEqual({ kind: 'file_diff', target: 'src/a.ts', headSha: 'sha1', durationMs: 700 });
  });

  it('flush waits for the reports to be delivered', async () => {
    let delivered = 0;
    const { tracker } = setup(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      delivered++;
    });
    tracker.begin('summary', 'summary', 'sha1');
    tracker.begin('file_diff', 'a.ts', 'sha1');
    await tracker.flush();
    expect(delivered).toBe(2);
  });

  it('end reports and stops everything', () => {
    const { tracker, sent, advance } = setup();
    tracker.begin('summary', 'summary', 'sha1');
    tracker.begin('file_diff', 'a.ts', 'sha1');
    advance(10);
    tracker.end();
    tracker.end();
    expect(sent.map((s) => [s.kind, s.durationMs])).toEqual([
      ['summary', 10],
      ['file_diff', 10],
    ]);
  });

  it('never throws at the reviewer when a report cannot be delivered', async () => {
    const { tracker } = setup(() => Promise.reject(new Error('daemon is down')));
    tracker.begin('summary', 'summary', 'sha1')();
    tracker.begin('file_diff', 'a.ts', 'sha1');
    await expect(tracker.flush()).resolves.toBeUndefined();
  });
});
