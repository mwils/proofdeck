import { isHuman, type Actor, type ApprovalDepth, type ChangeFile } from './events';
import { versionOf, type ChangeState, type DecisionRecord, type State } from './fold';
import { PATH_RULES } from './risk';

/*
 * Comprehension debt: what has been merged that no person has looked at.
 * Everything here is derived from folded state, and all of it is counting.
 * Nothing is scored and nothing is a gate.
 *
 * It runs over Changes, whatever produced them. A task is one origin of a
 * Change; it is not what comprehension is tracked against.
 */

/**
 * A file counts as viewed when someone had the diff of its current content
 * open. A view is tied to the head it was made at: if later commits touch
 * the file, its content version changes and the earlier view stops counting.
 * A view at an older head still counts for a file those commits left alone.
 */
export function isFileViewed(change: ChangeState, file: ChangeFile, by: (actor: Actor | null) => boolean): boolean {
  const current = versionOf(file);
  return change.exposures.some(
    (e) => e.kind === 'file_diff' && e.target === file.path && e.version === current && by(e.actor),
  );
}

/** Files of the Change that `actorId` viewed at some head, and that have changed since. */
export function filesChangedSinceViewed(change: ChangeState, actorId: string): ChangeFile[] {
  const by = (actor: Actor | null) => actor?.id === actorId;
  return change.files.filter(
    (file) =>
      !isFileViewed(change, file, by) &&
      change.exposures.some((e) => e.kind === 'file_diff' && e.target === file.path && by(e.actor)),
  );
}

/**
 * What `actorId` has and has not opened in this Change, as things stand.
 *
 * `approvedIn` says where the approval is happening. In Proofdeck, a file
 * with no view is simply not viewed. Elsewhere (for example on the forge
 * that hosts a pull request) Proofdeck cannot know, so such a file is
 * recorded as "viewed elsewhere or not at all": a different fact.
 */
export function approvalDepth(
  change: ChangeState,
  actorId: string,
  approvedIn: 'proofdeck' | 'elsewhere' = 'proofdeck',
): ApprovalDepth {
  const by = (actor: Actor | null) => actor?.id === actorId;
  const unseen = approvedIn === 'proofdeck' ? 'not_viewed' : 'viewed_elsewhere_or_not_at_all';
  return {
    summaryViewed: change.exposures.some((e) => e.kind === 'summary' && by(e.actor)),
    files: change.files.map((file) => ({
      path: file.path,
      state: isFileViewed(change, file, by) ? 'viewed' : unseen,
    })),
    decisions: change.decisions.map((decision) => ({
      decisionId: decision.id,
      viewed: change.exposures.some((e) => e.kind === 'decision' && e.target === decision.id && by(e.actor)),
    })),
  };
}

export interface AreaDebt {
  /** Lines (added plus deleted) merged in this area. */
  mergedLines: number;
  /**
   * Of those, lines in files nobody opened in Proofdeck, on a Change that
   * was approved in Proofdeck or not approved at all: nobody viewed them.
   */
  unviewedLines: number;
  /**
   * Of those, lines in files nobody opened in Proofdeck, on a Change that
   * was approved somewhere Proofdeck cannot see. They may have been read
   * there; Proofdeck does not know. Kept apart from unviewedLines.
   */
  viewedElsewhereOrNotAtAllLines: number;
}

const add = (into: Record<string, AreaDebt>, area: string, debt: AreaDebt) => {
  const entry = (into[area] ??= { mergedLines: 0, unviewedLines: 0, viewedElsewhereOrNotAtAllLines: 0 });
  entry.mergedLines += debt.mergedLines;
  entry.unviewedLines += debt.unviewedLines;
  entry.viewedElsewhereOrNotAtAllLines += debt.viewedElsewhereOrNotAtAllLines;
};

/** Whether someone approved this Change outside Proofdeck, where its files may have been read. */
const approvedElsewhere = (change: ChangeState): boolean =>
  change.approvals.some((approval) => approval.depth.files.some((file) => file.state === 'viewed_elsewhere_or_not_at_all'));

/**
 * Per area, the lines one merged Change put on its target branch and how
 * many of them no human has viewed. Empty for a Change that is not merged.
 * Viewing a file after the merge counts: the debt can be paid down later.
 */
export function changeDebtByArea(change: ChangeState): Record<string, AreaDebt> {
  const debt: Record<string, AreaDebt> = {};
  if (change.status !== 'merged') return debt;
  const elsewhere = approvedElsewhere(change);
  for (const file of change.files) {
    const lines = file.additions + file.deletions;
    const unseen = isFileViewed(change, file, isHuman) ? 0 : lines;
    add(debt, file.area, {
      mergedLines: lines,
      unviewedLines: elsewhere ? 0 : unseen,
      viewedElsewhereOrNotAtAllLines: elsewhere ? unseen : 0,
    });
  }
  return debt;
}

/** The same, summed over every merged Change, regardless of what produced it. */
export function debtByArea(state: State): Record<string, AreaDebt> {
  const total: Record<string, AreaDebt> = {};
  for (const change of Object.values(state.changes)) {
    for (const [area, debt] of Object.entries(changeDebtByArea(change))) add(total, area, debt);
  }
  return total;
}

/** Kinds of file whose change must come with a recorded decision. */
const DECISION_REQUIRED: Record<string, string> = {
  migration: 'schema',
  deps: 'dependency',
  config: 'config',
};

export interface DecisionGap {
  path: string;
  /** Why a decision is required: "schema", "dependency" or "config". */
  kind: string;
}

/**
 * Changed files that need a decision behind them (schema, dependency,
 * config) and that no recorded decision names. Changes to a public interface
 * need one too, but cannot be recognised from a path, so that part of the
 * requirement rests on the author's instructions alone.
 */
export function decisionGaps(
  files: readonly ChangeFile[],
  decisions: readonly Pick<DecisionRecord, 'files'>[],
): DecisionGap[] {
  const covered = new Set(decisions.flatMap((decision) => decision.files));
  const lockfile = PATH_RULES.find((rule) => rule.id === 'lockfile');
  const gaps: DecisionGap[] = [];
  for (const file of files) {
    if (covered.has(file.path)) continue;
    // A lockfile also matches the config rule (it is YAML or JSON); it is generated, not decided.
    if (lockfile?.pattern.test(file.path)) continue;
    const rule = PATH_RULES.find((r) => r.id in DECISION_REQUIRED && r.pattern.test(file.path));
    if (rule) gaps.push({ path: file.path, kind: DECISION_REQUIRED[rule.id]! });
  }
  return gaps;
}
