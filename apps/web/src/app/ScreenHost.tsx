import { Fragment, useEffect, useRef, type ReactNode } from 'react';
import type { SessionState } from '../auth/session-store';
import { Action } from '../design/components/Action';
import { StatusSurface } from '../design/components/StatusSurface';
import { featureState } from '../capabilities/client-features';
import { messages, type Locale, type MessageKey } from '../i18n';
import { screenState, type ScreenPlace, type ScreenState } from './screens';
import styles from './Shell.module.css';

/**
 * Decides what an account sees at a place: the page, or why it is not open. Pages render only
 * while they may be used, and `unavailable` tells them that an outage stopped their actions.
 */
export function ScreenHost({
  place,
  session,
  accountScope,
  locale,
  base,
  onRetry,
  children,
}: {
  place: ScreenPlace | null;
  session: Pick<SessionState, 'capabilities' | 'capabilityUnavailable'>;
  accountScope: string;
  locale: Locale;
  base: string;
  onRetry: () => void;
  children: (place: ScreenPlace, unavailable: boolean) => ReactNode;
}) {
  const copy = messages[locale];
  const key = place && JSON.stringify([accountScope, place.name, place.id]);
  const state = place ? screenState(place.screen, session) : 'unsupported';
  // The last screen this account opened here. Leaving it, losing permission or changing the
  // account forgets it, so an outage can only keep what was already on screen.
  const opened = useRef<string | null>(null);
  if (state === 'open') opened.current = key;
  else if (state !== 'unavailable' || opened.current !== key) opened.current = null;
  const kept = state === 'unavailable' && place?.screen.outage === 'keep' && opened.current === key;
  const shown = state === 'unavailable' && place?.screen.outage === 'show';
  const open = state === 'open' || kept || shown;

  const title = copy[place?.screen.title ?? 'status.unavailable'];
  const pageOwnsTitle = open && place?.screen.ownTitle === true;
  useEffect(() => {
    if (!pageOwnsTitle) document.title = `${title} · Musiclatte`;
  }, [title, pageOwnsTitle]);

  const retry = <Action onClick={onRetry}>{copy['status.retry']}</Action>;
  if (place && open)
    return (
      <>
        {kept && (
          <div className={`${styles.settings} ${styles.notice}`}>
            <StatusSurface
              state="error"
              title={copy[place.screen.copy?.unavailable ?? 'status.unavailable']}
              description={copy['status.keptHelp']}
              action={retry}
            />
          </div>
        )}
        <Fragment key={key}>{children(place, state === 'unavailable')}</Fragment>
      </>
    );

  const closed = place?.screen.copy;
  if (state === 'loading')
    return (
      <div className={styles.settings}>
        <h1 tabIndex={-1} data-page-heading>
          {title}
        </h1>
        <StatusSurface
          state="loading"
          title={copy[closed?.loading ?? 'status.loading']}
          description={copy['status.loadingHelp']}
        />
      </div>
    );
  const [heading, help] = {
    denied: [closed?.denied ?? 'status.denied', closed?.deniedHelp ?? 'error.forbidden'],
    unavailable: [
      closed?.unavailable ?? 'status.unavailable',
      closed?.unavailableHelp ?? 'error.upstream_unavailable',
    ],
    unsupported: [
      closed?.unsupported ?? 'status.unavailable',
      closed?.unsupportedHelp ?? closed?.unavailableHelp ?? 'status.unavailableHelp',
    ],
  }[state as Exclude<ScreenState, 'open' | 'loading'>] as [MessageKey, MessageKey];
  const canBrowse = featureState(session.capabilities?.features['music.browse']) === 'available';
  return (
    <div className={styles.settings}>
      <h1 tabIndex={-1} data-page-heading>
        {copy[heading]}
      </h1>
      <p>{copy[help]}</p>
      {state === 'unavailable' && retry}
      {place && canBrowse ? (
        <a href={`${base}music`}>{copy[closed?.back ?? 'favorites.back']}</a>
      ) : (
        <a href={`${base}settings`}>{copy['status.back']}</a>
      )}
    </div>
  );
}
