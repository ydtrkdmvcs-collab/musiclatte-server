import { useEffect, useState, useSyncExternalStore } from 'react';
import { AccountSummaryProvider } from '../account/AccountSummaryProvider';
import { createSessionClient } from '../auth/client';
import { safeReturnPath } from '../auth/guards';
import { createSessionStore } from '../auth/session-store';
import { availableEntries, featureState } from '../capabilities/client-features';
import { Action } from '../design/components/Action';
import { StatusSurface } from '../design/components/StatusSurface';
import { FavoritesProvider } from '../favorites/FavoritesProvider';
import { messages } from '../i18n';
import { useLocale } from '../i18n/locale';
import { MetadataSyncProvider } from '../metadata/MetadataSyncProvider';
import { MetadataUIProvider } from '../metadata/MetadataUIProvider';
import { navigateMusic } from '../music/navigation';
import { LoginPage } from '../pages/LoginPage';
import { PlayerProvider, type PlayerAudio } from '../player/PlayerProvider';
import { PlayerSurface } from '../player/PlayerSurface';
import { QualityFeedback } from '../player/QualityFeedback';
import { usePlaybackQuality } from '../player/use-playback-quality';
import { SelectionProvider } from '../selection/SelectionProvider';
import { useAccountScope } from './account-scope';
import { AppShell } from './AppShell';
import { PreferencesBar } from './PreferencesBar';
import { screenViews } from './screen-views';
import { ScreenHost } from './ScreenHost';
import { findScreen, screenState } from './screens';
import styles from './Shell.module.css';
import '../design/global.css';
export function Router({
  fetcher = fetch,
  base = '/',
  apiOrigin = '',
  audioFactory,
}: {
  fetcher?: typeof fetch;
  base?: string;
  apiOrigin?: string;
  audioFactory?: () => PlayerAudio;
}) {
  const [store] = useState(() =>
    createSessionStore(createSessionClient({ fetcher, apiOrigin }), fetcher),
  );
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const accountScope = useAccountScope(state);
  const playbackPreference = usePlaybackQuality(
    apiOrigin,
    state.capabilities?.instanceId,
    state.session?.username,
  );
  const [locale, onLocale] = useLocale();
  const [location, setLocation] = useState(window.location.pathname + window.location.search);
  const path = location.split('?')[0]!;
  const entries = availableEntries(state.capabilities);
  const canBrowse = entries.includes('music.browse');
  const canReadPlaylists = entries.includes('playlists.read');
  const canFavorites = entries.includes('favorites.songs');
  const metadataCapability = state.capabilities?.features['metadata.write'];
  const copy = messages[locale];
  // Signing in or opening the root shows settings until the first screen of the account is known.
  const place = findScreen(
    path === `${base}login` || path === base || path === base.slice(0, -1)
      ? `${base}settings`
      : location,
    base,
  );
  useEffect(() => {
    void store.restore();
    const refresh = () => {
      if (document.visibilityState === 'visible') void store.restore({ background: true });
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
      store.dispose();
    };
  }, [store]);
  useEffect(() => {
    const changed = () => setLocation(window.location.pathname + window.location.search);
    const clicked = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const anchor = event.target instanceof Element ? event.target.closest('a') : null;
      if (
        !anchor ||
        anchor.target ||
        anchor.hasAttribute('download') ||
        anchor.getAttribute('href')?.startsWith('#')
      )
        return;
      const url = new URL(anchor.href);
      if (url.origin !== window.location.origin || !url.pathname.startsWith(base)) return;
      event.preventDefault();
      navigateMusic(url.pathname + url.search + url.hash);
    };
    window.addEventListener('popstate', changed);
    document.addEventListener('click', clicked);
    return () => {
      window.removeEventListener('popstate', changed);
      document.removeEventListener('click', clicked);
    };
  }, [base]);
  useEffect(() => {
    let next: string | undefined;
    if (state.status === 'signed-out' && path !== `${base}login`)
      next = `${base}login?returnTo=${encodeURIComponent(safeReturnPath(location, base))}`;
    if (
      state.status === 'signed-in' &&
      (path === `${base}login` || path === base || path === base.slice(0, -1))
    )
      if (state.capabilities || state.capabilityUnavailable)
        next = safeReturnPath(
          new URLSearchParams(window.location.search).get('returnTo'),
          base,
          canBrowse ? 'music' : canReadPlaylists ? 'playlists' : 'settings',
        );
    if (next) {
      window.history.replaceState(null, '', next);
      setLocation(window.location.pathname + window.location.search);
    }
  }, [
    state.status,
    location,
    base,
    state.capabilities,
    state.capabilityUnavailable,
    canBrowse,
    canReadPlaylists,
  ]);
  useEffect(() => {
    // Every signed-in screen sets its own title from its declaration.
    if (state.status !== 'signed-in') document.title = `${copy['login.title']} · Musiclatte`;
  }, [state.status, copy]);
  useEffect(() => {
    const root = document.documentElement;
    const previous = root.getAttribute('data-page-heading-input');
    const pointer = () => {
      root.dataset.pageHeadingInput = 'pointer';
    };
    const keyboard = (event: KeyboardEvent) => {
      if (
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        ['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)
      )
        return;
      root.dataset.pageHeadingInput = 'keyboard';
    };
    // Initial programmatic heading focus is not a keyboard interaction.
    pointer();
    document.addEventListener('pointerdown', pointer, true);
    document.addEventListener('keydown', keyboard, true);
    return () => {
      document.removeEventListener('pointerdown', pointer, true);
      document.removeEventListener('keydown', keyboard, true);
      if (previous === null) root.removeAttribute('data-page-heading-input');
      else root.setAttribute('data-page-heading-input', previous);
    };
  }, []);
  useEffect(() => {
    const heading = document.querySelector<HTMLElement>('[data-page-heading]');
    if (heading) heading.focus({ preventScroll: true });
    else if (state.status === 'signed-out')
      document.querySelector<HTMLInputElement>('[name="username"]')?.focus();
  }, [state.status, path]);
  if (state.status === 'loading' || state.status === 'error')
    return (
      <main className={styles.boot}>
        <PreferencesBar locale={locale} onLocale={onLocale} />
        <StatusSurface
          state={state.status === 'loading' ? 'loading' : 'error'}
          title={
            copy[
              state.error === 'forbidden'
                ? 'status.denied'
                : state.status === 'loading'
                  ? 'status.loading'
                  : 'status.error'
            ]
          }
          description={state.error ? copy[`error.${state.error}`] : copy['status.loadingHelp']}
          action={
            state.status === 'error' ? (
              <Action onClick={() => void store.restore()}>{copy['status.retry']}</Action>
            ) : undefined
          }
        />
      </main>
    );
  const session = state.session;
  if (!session)
    return (
      <LoginPage
        base={base}
        state={state}
        locale={locale}
        onLocale={onLocale}
        onLogin={store.login}
      />
    );
  const retry = () => void store.restore();
  return (
    <AccountSummaryProvider
      scope={accountScope}
      enabled={canFavorites || canReadPlaylists}
      fetcher={store.fetcher}
      apiOrigin={apiOrigin}
    >
      <MetadataSyncProvider
        key={accountScope}
        scope={accountScope}
        enabled={metadataCapability?.supported === true}
        available={metadataCapability?.availability !== 'temporarily_unavailable'}
        fetcher={store.fetcher}
        apiOrigin={apiOrigin}
        csrfToken={session.csrfToken}
      >
        <FavoritesProvider
          accountId={session.username}
          csrfToken={session.csrfToken}
          enabled={canFavorites}
          fetcher={store.fetcher}
          apiOrigin={apiOrigin}
        >
          <PlayerProvider
            {...(playbackPreference.value
              ? {
                  quality: {
                    enabled: entries.includes('music.streamQuality'),
                    value: playbackPreference.value,
                    scope: playbackPreference.scope,
                  },
                }
              : {})}
            listening={{
              enabled:
                featureState(state.capabilities?.features['listening.history']) === 'available',
              scope: JSON.stringify([
                state.capabilities?.instanceId,
                session.username,
                session.csrfToken,
              ]),
              csrfToken: session.csrfToken,
            }}
            fetcher={store.fetcher}
            apiOrigin={apiOrigin}
            {...(audioFactory ? { audioFactory } : {})}
          >
            <SelectionProvider>
              <MetadataUIProvider
                locale={locale}
                base={base}
                apiOrigin={apiOrigin}
                csrfToken={session.csrfToken}
                bulkFields={metadataCapability?.bulkFields ?? []}
                canEdit={entries.includes('metadata.write')}
                editUnavailable={
                  screenState({ feature: 'metadata.write' }, state) === 'unavailable'
                }
                canLyrics={
                  // Hiding the field of an open edit would look like losing it.
                  ['open', 'unavailable'].includes(
                    screenState({ feature: 'metadata.lyrics.write' }, state),
                  )
                }
                canCuration={entries.includes('metadata.curation')}
                canHistory={
                  metadataCapability?.supported === true &&
                  metadataCapability.permission === 'allowed'
                }
              >
                <AppShell
                  locale={locale}
                  onLocale={onLocale}
                  base={base}
                  capabilities={state.capabilities}
                  account={{
                    username: session.username,
                    busy: state.busy,
                    error: state.error ?? null,
                    onLogout: () => void store.logout(),
                  }}
                  player={
                    <PlayerSurface
                      locale={locale}
                      fetcher={store.fetcher}
                      apiOrigin={apiOrigin}
                      scope={JSON.stringify([
                        location,
                        session.username,
                        state.capabilities?.instanceId,
                      ])}
                    />
                  }
                >
                  <QualityFeedback locale={locale} />
                  <ScreenHost
                    place={place}
                    session={state}
                    accountScope={accountScope}
                    locale={locale}
                    base={base}
                    onRetry={retry}
                  >
                    {({ name, id = '' }, unavailable) =>
                      screenViews[name](
                        {
                          base,
                          location,
                          locale,
                          fetcher: store.fetcher,
                          apiOrigin,
                          csrfToken: session.csrfToken,
                          accountScope,
                          state,
                          playbackPreference,
                          entries,
                          unavailable,
                          onRetry: retry,
                        },
                        id,
                      )
                    }
                  </ScreenHost>
                </AppShell>
              </MetadataUIProvider>
            </SelectionProvider>
          </PlayerProvider>
        </FavoritesProvider>
      </MetadataSyncProvider>
    </AccountSummaryProvider>
  );
}
