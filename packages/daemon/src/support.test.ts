import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatReport, parseReport } from './report';
import { parseTestCounts, runShell } from './shell';

describe('parseReport', () => {
  const value = { summary: 'Fixed it.', assumptions: ['a'], uncertainties: ['u'] };

  it('reads the report block from the end of a message', () => {
    expect(parseReport(`All done.\n\n${formatReport(value)}\n`)).toEqual({ ...value, decisions: [] });
  });

  it('takes the last valid block when there are several', () => {
    const text = `${formatReport({ ...value, summary: 'draft' })}\nmore work\n${formatReport(value)}\n\`\`\`proofdeck-report\n{broken\n\`\`\``;
    expect(parseReport(text)?.summary).toBe('Fixed it.');
  });

  it('returns null for missing, malformed or incomplete reports', () => {
    expect(parseReport('Done!')).toBeNull();
    expect(parseReport('```proofdeck-report\nnot json\n```')).toBeNull();
    expect(parseReport('```proofdeck-report\n{"summary": "x"}\n```')).toBeNull();
    expect(parseReport('```json\n{"summary":"x","assumptions":[],"uncertainties":[]}\n```')).toBeNull();
  });
});

describe('parseTestCounts', () => {
  it.each([
    ['vitest', ' Test Files  2 passed (2)\n      Tests  14 passed (14)\n', { passed: 14, failed: 0 }],
    ['vitest with failures', ' Test Files  1 failed | 1 passed (2)\n      Tests  2 failed | 5 passed (7)\n', { passed: 5, failed: 2 }],
    ['jest', 'Test Suites: 1 failed, 3 passed, 4 total\nTests:       1 failed, 20 passed, 21 total\n', { passed: 20, failed: 1 }],
    ['a workspace of several packages', 'a test:       Tests  7 passed (7)\nb test:       Tests  1 failed | 3 passed (4)\n', { passed: 10, failed: 1 }],
    ['pytest', 'collected 6 items\n==== 1 failed, 5 passed in 0.12s ====\n', { passed: 5, failed: 1 }],
    ['mocha', '  12 passing (40ms)\n  2 failing\n', { passed: 0, failed: 2 }],
    ['coloured output', '\u001b[32m Tests \u001b[39m \u001b[1m3 passed\u001b[22m (3)', { passed: 3, failed: 0 }],
  ])('reads %s output', (_name, output, counts) => {
    expect(parseTestCounts(output)).toEqual(counts);
  });

  it('returns undefined when nothing looks like a test summary', () => {
    expect(parseTestCounts('Compiled successfully.\n')).toBeUndefined();
  });
});

describe('runShell', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proofdeck-shell-'));

  it('captures the exit code and combined output', async () => {
    const result = await runShell('echo out; echo err 1>&2; exit 3', dir, 5000);
    expect(result.exitCode).toBe(3);
    expect(result.outputTail).toBe('out\nerr');
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('runs in the given directory with CI set', async () => {
    const result = await runShell('pwd -P; echo "ci=$CI"', dir, 5000);
    expect(result.outputTail).toMatch(new RegExp(`proofdeck-shell-.*\\nci=1$`));
  });

  it('stops a command that runs past its time limit', async () => {
    const result = await runShell('sleep 30', dir, 100);
    expect(result.exitCode).toBe(124);
    expect(result.outputTail).toMatch(/Timed out/);
    expect(result.durationMs).toBeLessThan(5000);
    rmSync(dir, { recursive: true, force: true });
  });
});
