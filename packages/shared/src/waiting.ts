import type { Actor } from './events';
import { filesChangedSinceViewed, isFileViewed } from './comprehension';
import type { ChangeState, State } from './fold';

/*
 * What is waiting on one person, organised by system area. Pure counting over
 * folded state. The order is by risk x unviewed change; there is deliberately
 * no ordering by age, so nothing rises just by having been left.
 */

export interface Me {
  /** The local person's stable Proofdeck actor id (what exposure events carry in actor.id). */
  actorId: string;
  /** Their GitHub login, from config; null when not configured. */
  githubLogin: string | null;
}

export type WaitingKind = 'review_requested' | 'my_pull_request' | 'my_task';

export interface WaitingItem {
  changeId: string;
  kind: WaitingKind;
  title: string;
  /** Within THIS area: lines (additions + deletions) in files of this change that I have not viewed at their current version. */
  unviewedLines: number;
  /** Within THIS area: paths of files I viewed at an earlier version that have changed since. */
  changedSinceViewed: string[];
}

export interface WaitingArea {
  area: string;
  items: WaitingItem[];
  /** Sum of the items' unviewedLines. */
  unviewedLines: number;
  /** Count of files changed since I last viewed them, across the items. */
  changedSinceViewed: number;
  /** Line-weighted mean risk (0-100) of the unviewed files in this area; 0 when nothing is unviewed. */
  risk: number;
  /** The sort key: sum over unviewed files of (file risk x file lines). Equals risk x unviewedLines before rounding. */
  score: number;
}

/** Why a Change is waiting on me, or null when it is not. */
function classify(state: State, change: ChangeState, me: Me): { kind: WaitingKind; title: string } | null {
  if (change.status !== 'open') return null;
  if (change.origin.kind === 'pull_request') {
    const pr = state.pullRequests[change.id];
    // The forge's closed or merged state lives on the pull request record, not the Change.
    if (!pr || pr.status !== 'open' || me.githubLogin === null) return null;
    if (pr.reviewRequested.includes(me.githubLogin)) return { kind: 'review_requested', title: pr.title };
    if (pr.author === me.githubLogin) return { kind: 'my_pull_request', title: pr.title };
    return null;
  }
  const task = state.tasks[change.origin.ref];
  if (!task || task.status === 'done' || task.status === 'discarded') return null;
  return { kind: 'my_task', title: task.title };
}

interface Bucket {
  items: { item: WaitingItem; weighted: number }[];
  unviewedLines: number;
  weighted: number;
  changedSinceViewed: number;
}

export function waitingOnMe(state: State, me: Me): WaitingArea[] {
  const byMe = (actor: Actor | null) => actor?.id === me.actorId;
  const buckets = new Map<string, Bucket>();

  for (const change of Object.values(state.changes)) {
    const why = classify(state, change, me);
    if (!why) continue;
    const changed = new Set(filesChangedSinceViewed(change, me.actorId).map((f) => f.path));
    // One item per area the change touches, carrying only that area's share.
    const perArea = new Map<string, { item: WaitingItem; weighted: number }>();
    for (const file of change.files) {
      let entry = perArea.get(file.area);
      if (!entry) {
        entry = { item: { changeId: change.id, kind: why.kind, title: why.title, unviewedLines: 0, changedSinceViewed: [] }, weighted: 0 };
        perArea.set(file.area, entry);
      }
      if (isFileViewed(change, file, byMe)) continue;
      const lines = file.additions + file.deletions;
      entry.item.unviewedLines += lines;
      entry.weighted += (file.risk ?? 0) * lines;
      if (changed.has(file.path)) entry.item.changedSinceViewed.push(file.path);
    }
    for (const [area, entry] of perArea) {
      const bucket = buckets.get(area) ?? { items: [], unviewedLines: 0, weighted: 0, changedSinceViewed: 0 };
      bucket.items.push(entry);
      bucket.unviewedLines += entry.item.unviewedLines;
      bucket.weighted += entry.weighted;
      bucket.changedSinceViewed += entry.item.changedSinceViewed.length;
      buckets.set(area, bucket);
    }
  }

  return [...buckets]
    .map(([area, b]): WaitingArea => ({
      area,
      items: b.items
        .sort((x, y) => y.weighted - x.weighted || x.item.title.localeCompare(y.item.title))
        .map((e) => e.item),
      unviewedLines: b.unviewedLines,
      changedSinceViewed: b.changedSinceViewed,
      risk: b.unviewedLines === 0 ? 0 : Math.round(b.weighted / b.unviewedLines),
      score: b.weighted,
    }))
    .sort((a, b) => b.score - a.score || b.unviewedLines - a.unviewedLines || (a.area < b.area ? -1 : a.area > b.area ? 1 : 0));
}
