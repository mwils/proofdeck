import type { TaskState, TaskStatus } from '@proofdeck/shared';

const STATUS_LABEL: Record<TaskStatus, string> = {
  queued: 'Queued',
  running: 'Running',
  awaiting_approval: 'Needs approval',
  needs_review: 'Needs review',
  done: 'Merged',
  failed: 'Failed',
  discarded: 'Discarded',
};

/** The status to show for a task. An approved task whose merge is still under way reads as merging, not as waiting for review. */
export function taskStatus(task: Pick<TaskState, 'status' | 'merging'>): { className: string; label: string } {
  if (task.merging) return { className: 'merging', label: 'Merging' };
  return { className: task.status, label: STATUS_LABEL[task.status] };
}

export function duration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}

export function ago(iso: string, now = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (seconds < 60) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;
  return `${Math.floor(seconds / 86_400)} d ago`;
}

export const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
