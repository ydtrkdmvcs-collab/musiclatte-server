import { MetadataAction } from '../../metadata/components/MetadataAction';
import { useEffect } from 'react';
import { Action } from '../../design/components/Action';
import { StatusSurface } from '../../design/components/StatusSurface';
import { FavoriteAction } from '../../favorites/components/FavoriteAction';
import { useFavorites } from '../../favorites/FavoritesProvider';
import { formatCount, messages, type Locale } from '../../i18n';
import { SongRow } from '../../music/components/SongRow';
import {
  SongList,
  SongViewHeading,
  songLayout,
  useSongView,
} from '../../music/components/SongView';
import { usePlayer } from '../../player/PlayerProvider';
import { useListSelection } from '../../selection/list-selection';
import { SelectionBar } from '../../selection/components/SelectionBar';
import { selectionScopeKey } from '../../selection/model';
import styles from './FavoritesPage.module.css';
import { MusicSectionNav, type MusicSectionAvailability } from './MusicSectionNav';

export function FavoritesPage({
  base,
  locale,
  fetcher,
  apiOrigin,
  canStream,
  canWritePlaylists,
  csrfToken,
  sections,
}: {
  base: string;
  locale: Locale;
  fetcher: typeof fetch;
  apiOrigin: string;
  canStream: boolean;
  canWritePlaylists: boolean;
  csrfToken: string;
  sections: MusicSectionAvailability;
}) {
  const { store, state } = useFavorites();
  const player = usePlayer();
  const copy = messages[locale];
  const [view, setView] = useSongView();
  const source = 'favorites:songs';
  const selection = useListSelection({
    scope: selectionScopeKey({ kind: 'favorites' }),
    songs: state.songs,
    reading: {
      key: source,
      data: state.songs,
      ready: state.loaded && !state.loading && !state.error,
    },
  });

  const selectionBar =
    state.songs.length > 0 || selection.active ? (
      <SelectionBar
        locale={locale}
        scopeLabel={copy['selection.scope.favorites']}
        pageItems={selection.pageItems}
        fetcher={fetcher}
        apiOrigin={apiOrigin}
        csrfToken={csrfToken}
        canWrite={canWritePlaylists}
      />
    ) : undefined;

  return (
    <div className={styles.page}>
      <div className={styles.topline}>
        <header className={styles.heading}>
          <h1 tabIndex={-1} data-page-heading>
            {copy['favorites.title']}
          </h1>
          <p>{copy['favorites.description']}</p>
        </header>
      </div>
      <MusicSectionNav base={base} locale={locale} current="favorites" available={sections} />
      <section className={styles.headingActions} aria-label={copy['favorites.actions']}>
        {state.songs.length > 0 && canStream && (
          <Action
            onClick={() =>
              player.activate({ song: state.songs[0]!, songs: state.songs, source, position: 0 })
            }
          >
            {copy['favorites.play']}
          </Action>
        )}
        <Action variant="secondary" busy={state.loading} onClick={() => void store.refresh()}>
          {copy['favorites.refresh']}
        </Action>
      </section>
      {state.loading && !state.loaded && (
        <StatusSurface
          state="loading"
          title={copy['favorites.loading']}
          description={copy['favorites.loadingHelp']}
        />
      )}
      {state.error && (
        <StatusSurface
          state="error"
          title={copy['favorites.error']}
          description={copy[`error.${state.error}`]}
          action={
            <Action variant="secondary" onClick={() => void store.refresh()}>
              {copy['status.retry']}
            </Action>
          }
        />
      )}
      {state.loaded && !state.error && state.songs.length === 0 && (
        <StatusSurface
          state="empty"
          title={copy['favorites.empty']}
          description={copy['favorites.emptyHelp']}
          action={
            <a className={styles.recoveryLink} href={`${base}music`}>
              {copy['favorites.browse']}
            </a>
          }
        />
      )}
      {state.songs.length > 0 && (
        <section className={styles.section}>
          <SongViewHeading locale={locale} view={view} onChange={setView} actions={selectionBar}>
            {copy['favorites.songs']}{' '}
            <span className={styles.count}>{formatCount(state.songs.length, locale)}</span>
          </SongViewHeading>
          <SongList className={styles.list} aria-label={copy['favorites.songs']} view={view}>
            {state.songs.map((song) => (
              <SongRow
                key={song.id}
                layout={songLayout(view)}
                song={song}
                songs={state.songs}
                locale={locale}
                base={base}
                source={source}
                canStream={canStream}
                selectionOrder={selection.orderOf(song)}
                actions={
                  <>
                    <MetadataAction song={song} />
                    <FavoriteAction song={song} locale={locale} />
                  </>
                }
              />
            ))}
          </SongList>
        </section>
      )}
    </div>
  );
}
