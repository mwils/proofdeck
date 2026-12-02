import {
  UNMAPPED_AREA,
  areaFor,
  buildEvidence,
  decisionGaps,
  scoreFiles,
  type AreaMap,
  type ChangeFile,
  type FileChange,
  type FileDiff,
  type Review,
  type State,
} from '@proofdeck/shared';
import type { EventStore } from './eventStore';
import { git, gitTry } from './git';
import { TaskError } from './taskManager';

const MAX_DIFF_BYTES = 2 * 1024 * 1024;

const STATUS: Record<string, FileChange['status']> = { A: 'added', D: 'deleted' };

/** Changed files between two commits. Renames are reported as a delete plus an add. */
/** Git blob id of every file at `commit`, by path. */
export async function blobsAt(repoPath: string, commit: string): Promise<Map<string, string>> {
  const tree = await git(repoPath, ['ls-tree', '-r', '-z', commit]);
  const blobs = new Map<string, string>();
  for (const entry of tree.split('\0').filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const oid = entry.slice(0, tab).split(' ')[2];
    if (oid) blobs.set(entry.slice(tab + 1), oid);
  }
  return blobs;
}

/**
 * Every file a range of commits changes, with its area, size, content
 * version and risk score. This is what a Change's events carry, and it is
 * computed the same way whatever produced the commits.
 */
export async function describeChange(repo: string, baseSha: string, headSha: string, areas: AreaMap): Promise<ChangeFile[]> {
  const [files, blobs] = await Promise.all([changedFiles(repo, baseSha, headSha), blobsAt(repo, headSha)]);
  const risk = new Map(scoreFiles(files, [...blobs.keys()]).map((file) => [file.path, file.score]));
  return files.map((file) => ({
    path: file.path,
    area: areaFor(file.path, areas),
    status: file.status,
    additions: file.additions,
    deletions: file.deletions,
    blob: blobs.get(file.path) ?? null,
    risk: risk.get(file.path) ?? 0,
  }));
}

export async function changedFiles(repoPath: string, base: string, head: string): Promise<FileChange[]> {
  const range = [base, head];
  const [numstat, nameStatus] = await Promise.all([
    git(repoPath, ['diff', '--numstat', '--no-renames', '-z', ...range]),
    git(repoPath, ['diff', '--name-status', '--no-renames', '-z', ...range]),
  ]);

  const statuses = new Map<string, FileChange['status']>();
  const parts = nameStatus.split('\0').filter(Boolean);
  for (let i = 0; i + 1 < parts.length; i += 2) {
    statuses.set(parts[i + 1]!, STATUS[parts[i]!] ?? 'modified');
  }

  return parseNumstat(numstat, statuses);
}

function parseNumstat(numstat: string, statuses: Map<string, FileChange['status']>): FileChange[] {
  return numstat
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const [added = '0', deleted = '0', ...pathParts] = entry.split('\t');
      const path = pathParts.join('\t');
      const binary = added === '-';
      return {
        path,
        status: statuses.get(path) ?? 'modified',
        additions: binary ? 0 : Number(added),
        deletions: binary ? 0 : Number(deleted),
        binary,
      };
    });
}

/**
 * Everything the review surface shows for one Change. The files, their risk
 * and their diffs come from the Change's commits alone, so this works the
 * same whatever produced it. The report and the evidence come from the
 * origin: for a task, its latest run and what ran during it.
 */
export async function buildReview(state: State, store: EventStore, changeId: string): Promise<Review> {
  const change = state.changes[changeId];
  if (!change) throw new TaskError(404, `no change ${changeId}`);
  const task = change.origin.kind === 'task' ? state.tasks[change.origin.ref] : undefined;

  let files: Review['files'] = [];
  let filesError: string | null = null;
  try {
    const [changes, tree] = await Promise.all([
      changedFiles(change.repo, change.baseSha, change.headSha),
      git(change.repo, ['ls-tree', '-r', '--name-only', '-z', change.headSha]),
    ]);
    const areas = new Map(change.files.map((file) => [file.path, file.area]));
    files = scoreFiles(changes, tree.split('\0').filter(Boolean)).map((file) => ({
      ...file,
      area: areas.get(file.path) ?? UNMAPPED_AREA,
    }));
  } catch (error) {
    filesError = error instanceof Error ? error.message : String(error);
  }

  return {
    changeId,
    headSha: change.headSha,
    report: task?.report ?? null,
    // A task's evidence is what ran during it; a pull request's is what its forge's checks reported.
    evidence: task ? buildEvidence(store.read(task.id)) : buildEvidence(store.read(changeId), change.origin.kind),
    files,
    decisionGaps: decisionGaps(change.files, change.decisions),
    filesError,
  };
}

/** Both sides of one changed file, for the diff editor. */
export async function readDiff(state: State, changeId: string, path: string): Promise<FileDiff> {
  const change = state.changes[changeId];
  if (!change) throw new TaskError(404, `no change ${changeId}`);
  const { repo, baseSha, headSha } = change;

  // Only files that are part of the change can be read through this endpoint.
  const file = (await changedFiles(repo, baseSha, headSha)).find((candidate) => candidate.path === path);
  if (!file) throw new TaskError(404, `${path} is not part of this change`);

  const side = async (commit: string, exists: boolean) => {
    if (!exists) return '';
    const shown = await gitTry(repo, ['show', `${commit}:${path}`]);
    return shown.code === 0 ? shown.stdout : '';
  };
  const [original, modified] = await Promise.all([
    side(baseSha, file.status !== 'added'),
    side(headSha, file.status !== 'deleted'),
  ]);
  const unreadable = file.binary || original.length + modified.length > MAX_DIFF_BYTES;
  return unreadable
    ? { path, original: '', modified: '', unreadable: true }
    : { path, original, modified, unreadable: false };
}
