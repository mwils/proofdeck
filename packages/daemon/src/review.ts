import {
  buildEvidence,
  fold,
  scoreFiles,
  type FileChange,
  type FileDiff,
  type Review,
  type ScoredFile,
} from '@proofdeck/shared';
import type { EventStore } from './eventStore';
import { git, gitTry } from './git';
import { TaskError } from './taskManager';

const MAX_DIFF_BYTES = 2 * 1024 * 1024;

const STATUS: Record<string, FileChange['status']> = { A: 'added', D: 'deleted' };

/** Changed files between two commits. Renames are reported as a delete plus an add. */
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

/** Everything the review view shows, derived from the task's events and its commits. */
export async function buildReview(store: EventStore, taskId: string): Promise<Review> {
  const events = store.read(taskId);
  const task = fold(events).tasks[taskId];
  if (!task) throw new TaskError(404, `no task ${taskId}`);

  let files: ScoredFile[] = [];
  let filesError: string | null = null;
  const { repoPath, baseCommit, headCommit } = task;
  if (repoPath && baseCommit && headCommit) {
    try {
      const [changes, tree] = await Promise.all([
        changedFiles(repoPath, baseCommit, headCommit),
        git(repoPath, ['ls-tree', '-r', '--name-only', '-z', headCommit]),
      ]);
      files = scoreFiles(changes, tree.split('\0').filter(Boolean));
    } catch (error) {
      filesError = error instanceof Error ? error.message : String(error);
    }
  }

  return {
    taskId,
    report: task.report,
    runCompleted: task.runs > 0,
    evidence: buildEvidence(events),
    files,
    filesError,
  };
}

/** Both sides of one changed file, for the diff editor. */
export async function readDiff(store: EventStore, taskId: string, path: string): Promise<FileDiff> {
  const task = fold(store.read(taskId)).tasks[taskId];
  if (!task) throw new TaskError(404, `no task ${taskId}`);
  const { repoPath, baseCommit, headCommit } = task;
  if (!repoPath || !baseCommit || !headCommit) throw new TaskError(409, 'This task has no changes yet');

  // Only files that are part of the change can be read through this endpoint.
  const change = (await changedFiles(repoPath, baseCommit, headCommit)).find((file) => file.path === path);
  if (!change) throw new TaskError(404, `${path} is not part of this change`);

  const side = async (commit: string, exists: boolean) => {
    if (!exists) return '';
    const shown = await gitTry(repoPath, ['show', `${commit}:${path}`]);
    return shown.code === 0 ? shown.stdout : '';
  };
  const [original, modified] = await Promise.all([
    side(baseCommit, change.status !== 'added'),
    side(headCommit, change.status !== 'deleted'),
  ]);
  const unreadable = change.binary || original.length + modified.length > MAX_DIFF_BYTES;
  return unreadable
    ? { path, original: '', modified: '', unreadable: true }
    : { path, original, modified, unreadable: false };
}
