import { z } from 'zod';
import { ReportSchema, TestCountsSchema, type Event } from './events';
import { ScoredFileSchema } from './risk';

/*
 * The evidence model: what actually ran, as opposed to what the agent says.
 *
 * Two sources, kept apart because they deserve different trust:
 *  - checks:   commands from the repo's config that the daemon ran itself,
 *              before the agent started and again after it finished.
 *  - commands: what the agent chose to run during its turn.
 */

export const RanSchema = z.object({
  command: z.string(),
  exitCode: z.number().int(),
  durationMs: z.number(),
  outputTail: z.string(),
});

export const CheckResultSchema = RanSchema.extend({ counts: TestCountsSchema.nullable() });
export type CheckResult = z.infer<typeof CheckResultSchema>;

export const CheckVerdictSchema = z.enum([
  'fixed', // failed before, passes after
  'regressed', // passed before and fails after, or fails with more failing tests than before
  'still_passing',
  'still_failing',
  'passing', // no baseline to compare with
  'failing', // no baseline to compare with
  'pending', // baseline only: not yet re-run after the agent
]);
export type CheckVerdict = z.infer<typeof CheckVerdictSchema>;

export const CheckComparisonSchema = z.object({
  command: z.string(),
  before: CheckResultSchema.nullable(),
  after: CheckResultSchema.nullable(),
  verdict: CheckVerdictSchema,
});
export type CheckComparison = z.infer<typeof CheckComparisonSchema>;

export const EvidenceNoteSchema = z.object({
  level: z.enum(['warn', 'info']),
  text: z.string(),
});
export type EvidenceNote = z.infer<typeof EvidenceNoteSchema>;

export const EvidenceSchema = z.object({
  checks: z.array(CheckComparisonSchema),
  setup: z.array(RanSchema),
  commands: z.array(RanSchema.extend({ seq: z.number().int() })),
  notes: z.array(EvidenceNoteSchema),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

/** Everything the review surface shows for one Change, whatever produced it. */
export const ReviewSchema = z.object({
  changeId: z.string(),
  headSha: z.string(),
  /** The author's report; null if there is none (for a task: the agent gave none). */
  report: ReportSchema.nullable(),
  evidence: EvidenceSchema,
  /** Highest risk first. Each file carries the system area it maps to. */
  files: z.array(ScoredFileSchema.extend({ area: z.string() })),
  /** Schema, dependency or config changes that no recorded decision explains. */
  decisionGaps: z.array(z.object({ path: z.string(), kind: z.string() })),
  /** Set when the changed files could not be read from git. */
  filesError: z.string().nullable(),
});
export type Review = z.infer<typeof ReviewSchema>;

export const FileDiffSchema = z.object({
  path: z.string(),
  original: z.string(),
  modified: z.string(),
  /** Binary or too large to show; original and modified are empty. */
  unreadable: z.boolean(),
});
export type FileDiff = z.infer<typeof FileDiffSchema>;

export function verdictFor(before: CheckResult | null, after: CheckResult | null): CheckVerdict {
  if (!after) return 'pending';
  const passes = after.exitCode === 0;
  if (!before) return passes ? 'passing' : 'failing';
  const passed = before.exitCode === 0;
  if (passes) return passed ? 'still_passing' : 'fixed';
  if (passed) return 'regressed';
  const moreFailures =
    before.counts !== null && after.counts !== null && after.counts.failed > before.counts.failed;
  return moreFailures ? 'regressed' : 'still_failing';
}

/**
 * Derive the evidence for one subject from its events (in seq order).
 * For a task that is the checks Proofdeck ran and the commands the agent
 * ran. For a pull request it is what the forge's own checks reported.
 */
export function buildEvidence(events: readonly Event[], origin: 'task' | 'pull_request' = 'task'): Evidence {
  if (origin === 'pull_request') {
    const latest = events.findLast((event) => event.type === 'CheckStatusChanged');
    const notes: EvidenceNote[] =
      latest?.type === 'CheckStatusChanged'
        ? [
            {
              level: latest.status === 'passing' ? 'info' : 'warn',
              text: `Checks on the forge are ${latest.status} at ${latest.headSha.slice(0, 8)}: ${latest.failed} of ${latest.total} failed. Proofdeck did not run them.`,
            },
          ]
        : [{ level: 'warn', text: 'No check results have been observed for this pull request.' }];
    return { checks: [], setup: [], commands: [], notes };
  }

  const before = new Map<string, CheckResult>();
  const after = new Map<string, CheckResult>();
  const order: string[] = [];
  const setup: Evidence['setup'] = [];
  const commands: Evidence['commands'] = [];

  for (const event of events) {
    if (event.type === 'CommandRan') {
      commands.push({
        seq: event.seq,
        command: event.command,
        exitCode: event.exitCode,
        durationMs: event.durationMs,
        outputTail: event.outputTail ?? '',
      });
    } else if (event.type === 'CheckRan') {
      const result: CheckResult = {
        command: event.command,
        exitCode: event.exitCode,
        durationMs: event.durationMs,
        outputTail: event.outputTail ?? '',
        counts: event.counts ?? null,
      };
      if (event.phase === 'setup') {
        setup.push(result);
        continue;
      }
      if (!order.includes(event.command)) order.push(event.command);
      // Baseline is the state before any agent work: keep the first. After is the latest.
      if (event.phase === 'before') {
        if (!before.has(event.command)) before.set(event.command, result);
      } else {
        after.set(event.command, result);
      }
    }
  }

  const checks = order.map((command): CheckComparison => {
    const b = before.get(command) ?? null;
    const a = after.get(command) ?? null;
    return { command, before: b, after: a, verdict: verdictFor(b, a) };
  });

  const notes: EvidenceNote[] = [];
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

  const regressed = checks.filter((check) => check.verdict === 'regressed');
  if (regressed.length > 0) {
    notes.push({
      level: 'warn',
      text: `${count(regressed.length, 'check')} got worse during this task: ${regressed.map((c) => c.command).join(', ')}.`,
    });
  }
  const failedSetup = setup.filter((step) => step.exitCode !== 0);
  if (failedSetup.length > 0) {
    notes.push({
      level: 'warn',
      text: `Setup failed (${failedSetup.map((s) => s.command).join(', ')}), so check results may reflect a broken environment rather than the change.`,
    });
  }
  if (checks.length === 0) {
    notes.push({
      level: 'warn',
      text: 'No checks are configured for this repo, so nothing here was verified independently of the agent. Add them to .proofdeck/config.json.',
    });
  }
  const failedCommands = commands.filter((command) => command.exitCode !== 0);
  if (commands.length === 0) {
    notes.push({ level: 'info', text: 'The agent did not run any commands.' });
  } else if (failedCommands.length > 0) {
    notes.push({
      level: 'info',
      text: `${failedCommands.length} of ${count(commands.length, 'command')} the agent ran exited non-zero.`,
    });
  }

  return { checks, setup, commands, notes };
}
