import { useCallback, useEffect, useRef, useState } from 'react';
import {
  libraryFileDeletionOutcome,
  type LibraryFileDeletionOutcome,
  type ApiErrorCode,
} from '@musiclatte/contracts';
import { errorCode } from '../../auth/client';
import { Action } from '../../design/components/Action';
import { messages, type Locale } from '../../i18n';
import type { MusicClient } from '../../music/client';
import { useModalFocus } from '../../playlists/components/modal-focus';
import styles from '../../playlists/components/PlaylistOverlay.module.css';

interface Controls {
  client: MusicClient;
  locale: Locale;
  target: string | null;
  csrf: string;
  scope: string;
  onDismiss(): void;
  onComplete(trackId: string): void;
  onUnauthenticated(): void;
  onBusyChange(busy: boolean): void;
}
function Confirmation({
  client,
  locale,
  target,
  onDismiss,
  onUnauthenticated,
  onConfirm,
}: Pick<Controls, 'client' | 'locale' | 'onDismiss' | 'onUnauthenticated'> & {
  target: string;
  onConfirm(trackId: string, revision: string): void;
}) {
  const copy = messages[locale];
  const panel = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<Awaited<ReturnType<MusicClient['deletionPreview']>>>();
  const [error, setError] = useState<ApiErrorCode>();
  const [attempt, retry] = useState(0);
  useModalFocus(panel, onDismiss, false);
  useEffect(() => {
    const controller = new AbortController();
    setPreview(undefined);
    setError(undefined);
    client
      .deletionPreview(target, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setPreview(value);
      })
      .catch((reason) => {
        if (controller.signal.aborted) return;
        if (errorCode(reason) === 'unauthenticated') onUnauthenticated();
        else setError(errorCode(reason));
      });
    return () => controller.abort();
  }, [client, target, attempt, onUnauthenticated]);
  return (
    <div className={styles.backdrop}>
      <div
        ref={panel}
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby="file-deletion-title"
        aria-describedby="file-deletion-impact"
      >
        <h2 id="file-deletion-title">{copy['music.deleteTitle']}</h2>
        {preview && (
          <div className={styles.target}>
            <strong>{preview.title}</strong>
            <div>{preview.filename}</div>
          </div>
        )}
        <p id="file-deletion-impact" className={styles.impact}>
          {copy['music.deleteImpact']}
        </p>
        {!preview && !error && <p role="status">{copy['music.deleteChecking']}</p>}
        {error && (
          <p role="alert" className={styles.error}>
            {error === 'conflict' ? copy['music.deleteConflict'] : copy[`error.${error}`]}
          </p>
        )}
        <div className={styles.actions}>
          <Action variant="quiet" onClick={onDismiss}>
            {copy['playlists.cancel']}
          </Action>
          {error && !preview && (
            <Action variant="secondary" onClick={() => retry((n) => n + 1)}>
              {copy['music.deleteRetry']}
            </Action>
          )}
          <Action
            variant="destructive"
            disabled={!preview}
            onClick={() => preview && onConfirm(target, preview.revision)}
          >
            {copy['music.deleteConfirm']}
          </Action>
        </div>
      </div>
    </div>
  );
}
type PendingDeletion = { id: string; trackId: string } | { trackId: string; revision: string };
function previouslyConfirmed(key: string): PendingDeletion | null {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (value && typeof value === 'object') {
      if (
        'id' in value &&
        typeof value.id === 'string' &&
        value.id &&
        'trackId' in value &&
        typeof value.trackId === 'string'
      )
        return { id: value.id, trackId: value.trackId };
      if (
        'trackId' in value &&
        typeof value.trackId === 'string' &&
        'revision' in value &&
        typeof value.revision === 'string' &&
        /^[a-zA-Z0-9_-]{32,128}$/.test(value.revision)
      )
        return { trackId: value.trackId, revision: value.revision };
    }
  } catch {}
  return null;
}
export function LibraryFileDeletionControls({
  client,
  locale,
  target,
  csrf,
  scope,
  onDismiss,
  onComplete,
  onUnauthenticated,
  onBusyChange,
}: Controls) {
  const copy = messages[locale];
  const storageKey = 'musiclatte.fileDeletion.' + scope;
  const [job, setJob] = useState<PendingDeletion | null>(() => previouslyConfirmed(storageKey));
  const remember = useCallback(
    (value: PendingDeletion | null) => {
      try {
        if (value) sessionStorage.setItem(storageKey, JSON.stringify(value));
        else sessionStorage.removeItem(storageKey);
      } catch {}
      setJob(value);
    },
    [storageKey],
  );
  const [status, setStatus] = useState<LibraryFileDeletionOutcome | null>(job ? 'pending' : null);
  const [error, setError] = useState<ApiErrorCode>();
  const [attempt, retry] = useState(0);
  useEffect(() => {
    onBusyChange(!!job);
  }, [job, onBusyChange]);
  useEffect(() => {
    if (!job) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    setError(undefined);
    const poll = async () => {
      try {
        if (!('id' in job)) {
          const accepted = await client.deleteFile(
            job.trackId,
            job.revision,
            csrf,
            controller.signal,
          );
          if (!controller.signal.aborted) remember({ id: accepted.id, trackId: job.trackId });
          return;
        }
        const result = await client.deletionStatus(job.id, controller.signal);
        if (controller.signal.aborted) return;
        const outcome = libraryFileDeletionOutcome(result);
        if (outcome !== 'pending') {
          remember(null);
          setStatus(outcome);
          if (outcome === 'complete') onComplete(job.trackId);
        } else timer = setTimeout(() => void poll(), 1500);
      } catch (reason) {
        if (controller.signal.aborted) return;
        const code = errorCode(reason);
        if (code === 'unauthenticated') onUnauthenticated();
        else {
          setError(code);
          if (code === 'not_found' || code === 'forbidden' || code === 'conflict') {
            remember(null);
            setStatus(code === 'conflict' ? 'conflict' : null);
            if (code === 'conflict') setError(undefined);
          }
        }
      }
    };
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [job, client, attempt, csrf, remember, onComplete, onUnauthenticated]);
  return (
    <>
      {target && !job && (
        <Confirmation
          key={target}
          {...{ client, locale, target, onDismiss, onUnauthenticated }}
          onConfirm={(trackId, revision) => {
            remember({ trackId, revision });
            setError(undefined);
            setStatus('pending');
            onDismiss();
          }}
        />
      )}
      {error ? (
        <p role="alert">
          {copy[`error.${error}`]}{' '}
          {job && (
            <Action variant="quiet" onClick={() => retry((n) => n + 1)}>
              {copy['music.deleteRetry']}
            </Action>
          )}
        </p>
      ) : (
        status && (
          <p role="status">
            {
              copy[
                status === 'pending'
                  ? 'music.deletePending'
                  : status === 'complete'
                    ? 'music.deleteComplete'
                    : 'music.deleteConflict'
              ]
            }
          </p>
        )
      )}
    </>
  );
}
