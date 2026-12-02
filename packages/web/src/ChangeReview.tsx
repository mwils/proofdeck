import { useEffect, useMemo, useState } from 'react';
import type { ChangeState, Review } from '@proofdeck/shared';
import { api } from './api';
import { ExposureTracker } from './exposure';
import { ReviewView } from './review/ReviewView';

/** Fetches the derived review for a Change, again whenever its head moves or `version` changes. */
function useReview(change: ChangeState, version: string): { review?: Review; error?: string } {
  const [result, setResult] = useState<{ key: string; review?: Review; error?: string }>({ key: '' });
  const key = `${change.id}:${change.headSha}:${version}`;

  useEffect(() => {
    let cancelled = false;
    api.review(change.id).then(
      (review) => !cancelled && setResult({ key, review }),
      (cause: unknown) => !cancelled && setResult({ key, error: cause instanceof Error ? cause.message : 'Could not load the review' }),
    );
    return () => {
      cancelled = true;
    };
  }, [change.id, key]);

  return result.key === key ? result : {};
}

/** One tracker per Change on screen. Whatever is still open is reported when the view goes away. */
export function useExposureTracker(changeId: string | undefined): ExposureTracker | undefined {
  const tracker = useMemo(
    () => (changeId ? new ExposureTracker((command) => api.exposure(changeId, command)) : undefined),
    [changeId],
  );
  useEffect(() => {
    if (!tracker) return;
    const end = () => tracker.end();
    window.addEventListener('pagehide', end);
    return () => {
      window.removeEventListener('pagehide', end);
      tracker.end();
    };
  }, [tracker]);
  return tracker;
}

/**
 * The review surface for one Change. This is the single path for every
 * origin: a task's page and a pull request's page both render this.
 */
export function ChangeReview(props: {
  change: ChangeState;
  /** Changes when something outside the Change's commits affects the review (e.g. a task's run finishing). */
  version?: string;
  /** Report what the reader opens. False while what is on screen is about to be superseded. */
  recordExposure?: boolean;
  exposure: ExposureTracker | undefined;
}) {
  const { change, version = '', recordExposure = true, exposure } = props;
  const { review, error } = useReview(change, version);
  if (error) return <p className="note warn">{error}</p>;
  if (!review) return <p className="muted">Loading review…</p>;
  return <ReviewView change={change} review={review} exposure={recordExposure ? exposure : undefined} />;
}
