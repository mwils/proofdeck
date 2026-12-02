import { describe, expect, it } from 'vitest';
import { buildEvidence, verdictFor, type CheckResult, type Event } from './index';

const ts = '2026-12-01T10:00:00.000Z';
const result = (exitCode: number, counts: CheckResult['counts'] = null): CheckResult => ({
  command: 'pnpm test',
  exitCode,
  durationMs: 1,
  outputTail: '',
  counts,
});

let seq = 0;
const check = (phase: 'setup' | 'before' | 'after', command: string, exitCode: number, counts?: { passed: number; failed: number }): Event => ({
  seq: ++seq,
  ts,
  type: 'CheckRan',
  taskId: 'a',
  phase,
  command,
  exitCode,
  durationMs: 10,
  outputTail: `${command} output`,
  ...(counts ? { counts } : {}),
});
const command = (cmd: string, exitCode: number): Event => ({
  seq: ++seq,
  ts,
  type: 'CommandRan',
  taskId: 'a',
  command: cmd,
  exitCode,
  durationMs: 5,
});

describe('verdictFor', () => {
  it('compares before with after', () => {
    expect(verdictFor(result(1), result(0))).toBe('fixed');
    expect(verdictFor(result(0), result(1))).toBe('regressed');
    expect(verdictFor(result(0), result(0))).toBe('still_passing');
    expect(verdictFor(result(1), result(1))).toBe('still_failing');
  });

  it('calls a failing check regressed when more tests fail than before', () => {
    expect(verdictFor(result(1, { passed: 9, failed: 1 }), result(1, { passed: 7, failed: 3 }))).toBe('regressed');
    expect(verdictFor(result(1, { passed: 7, failed: 3 }), result(1, { passed: 9, failed: 1 }))).toBe('still_failing');
  });

  it('does not claim a comparison it cannot make', () => {
    expect(verdictFor(null, result(0))).toBe('passing');
    expect(verdictFor(null, result(1))).toBe('failing');
    expect(verdictFor(result(0), null)).toBe('pending');
  });
});

describe('buildEvidence', () => {
  it('pairs each check before and after, in configured order', () => {
    const evidence = buildEvidence([
      check('setup', 'pnpm install', 0),
      check('before', 'pnpm test', 1, { passed: 4, failed: 2 }),
      check('before', 'pnpm lint', 0),
      command('pnpm test', 1),
      command('pnpm test', 0),
      check('after', 'pnpm test', 0, { passed: 7, failed: 0 }),
      check('after', 'pnpm lint', 1),
    ]);

    expect(evidence.checks.map((c) => [c.command, c.verdict])).toEqual([
      ['pnpm test', 'fixed'],
      ['pnpm lint', 'regressed'],
    ]);
    expect(evidence.checks[0]).toMatchObject({
      before: { exitCode: 1, counts: { passed: 4, failed: 2 } },
      after: { exitCode: 0, counts: { passed: 7, failed: 0 }, outputTail: 'pnpm test output' },
    });
    expect(evidence.setup.map((s) => s.command)).toEqual(['pnpm install']);
    expect(evidence.commands.map((c) => [c.command, c.exitCode])).toEqual([
      ['pnpm test', 1],
      ['pnpm test', 0],
    ]);
    expect(evidence.notes).toEqual([
      { level: 'warn', text: '1 check got worse during this task: pnpm lint.' },
      { level: 'info', text: '1 of 2 commands the agent ran exited non-zero.' },
    ]);
  });

  it('keeps the original baseline and the latest result across request-changes rounds', () => {
    const evidence = buildEvidence([
      check('before', 'pnpm test', 0),
      check('after', 'pnpm test', 1),
      check('after', 'pnpm test', 0),
    ]);
    expect(evidence.checks).toHaveLength(1);
    expect(evidence.checks[0]!.verdict).toBe('still_passing');
  });

  it('shows a baseline as pending until the check is re-run', () => {
    expect(buildEvidence([check('before', 'pnpm test', 0)]).checks[0]!.verdict).toBe('pending');
  });

  it('says so when nothing was verified independently', () => {
    const notes = buildEvidence([]).notes;
    expect(notes[0]).toMatchObject({ level: 'warn' });
    expect(notes[0]!.text).toMatch(/No checks are configured/);
    expect(notes[1]).toEqual({ level: 'info', text: 'The agent did not run any commands.' });
  });

  it('warns when setup failed', () => {
    const notes = buildEvidence([check('setup', 'pnpm install', 1), check('before', 'pnpm test', 1), check('after', 'pnpm test', 1), command('ls', 0)]).notes;
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text).toMatch(/^Setup failed \(pnpm install\)/);
  });
});
