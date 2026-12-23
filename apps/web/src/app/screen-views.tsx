import type { ReactNode } from 'react';
import type { FeatureKey } from '@musiclatte/contracts';
import type { SessionState } from '../auth/session-store';
import type { Locale } from '../i18n';
import { ImportPage } from '../pages/imports/ImportPage';
import { MetadataJobPage } from '../pages/metadata/MetadataJobPage';
import { MetadataJobsPage } from '../pages/metadata/MetadataJobsPage';
import { CurationPage } from '../pages/music/CurationPage';
import { FavoritesPage } from '../pages/music/FavoritesPage';
import { ListeningHistoryPage } from '../pages/music/ListeningHistoryPage';
import { MixesPage } from '../pages/music/MixesPage';
import { MusicPage } from '../pages/music/MusicPage';
import { RecentDownloadsPage } from '../pages/music/RecentDownloadsPage';
import { PlaylistDetailPage } from '../pages/playlists/PlaylistDetailPage';
import { PlaylistsPage } from '../pages/playlists/PlaylistsPage';
import { SettingsPage } from '../pages/SettingsPage';
import type { PlaybackPreference } from '../player/use-playback-quality';
import type { ScreenName } from './screens';

export interface ViewContext {
  base: string;
  /** The current address, for the screen that keeps its state in the query. */
  location: string;
  locale: Locale;
  fetcher: typeof fetch;
  apiOrigin: string;
  csrfToken: string;
  accountScope: string;
  state: SessionState;
  playbackPreference: PlaybackPreference;
  entries: readonly FeatureKey[];
  /** An outage stopped this screen's actions; see the declaration's `outage`. */
  unavailable: boolean;
  onRetry: () => void;
}
type View = (context: ViewContext, id: string) => ReactNode;

/** What every page needs to reach the server and speak the user's language. */
const page = ({ base, locale, fetcher, apiOrigin }: ViewContext) => ({
  base,
  locale,
  fetcher,
  apiOrigin,
});
const musicPage = (context: ViewContext) => ({
  ...page(context),
  canStream: context.entries.includes('music.stream'),
  sections: context.entries,
});
const canWritePlaylists = ({ entries }: ViewContext) => entries.includes('playlists.write');

const mixes: View = (context, id) => (
  <MixesPage
    {...musicPage(context)}
    {...(id ? { id } : {})}
    csrfToken={context.csrfToken}
    unavailable={context.unavailable}
  />
);

/** The page behind each declared screen. The type fails until a new declaration has its page. */
export const screenViews: Record<ScreenName, View> = {
  settings: ({ locale, fetcher, apiOrigin, accountScope, state, ...context }) => (
    <SettingsPage
      locale={locale}
      fetcher={fetcher}
      apiOrigin={apiOrigin}
      accountScope={accountScope}
      state={state}
      playbackQuality={{
        enabled: context.entries.includes('music.streamQuality'),
        preference: context.playbackPreference,
      }}
      onRetryCapabilities={context.onRetry}
    />
  ),
  music: (context) => {
    const { capabilities, session } = context.state;
    return (
      <MusicPage
        {...musicPage(context)}
        location={context.location}
        csrfToken={context.csrfToken}
        canRandom={context.entries.includes('library.randomSongs')}
        canArtistInfo={context.entries.includes('music.artistInfo')}
        canWritePlaylists={canWritePlaylists(context)}
        canFavorites={context.entries.includes('favorites.songs')}
        canDeleteFiles={context.entries.includes('library.deleteFile')}
        // A pending deletion outlives the session, so it belongs to the account, not to a sign-in.
        deletionScope={
          capabilities?.features['library.deleteFile']?.permission === 'allowed'
            ? JSON.stringify([capabilities.instanceId, session?.username])
            : undefined
        }
      />
    );
  },
  history: (context) => <ListeningHistoryPage {...musicPage(context)} kind="history" />,
  top: (context) => <ListeningHistoryPage {...musicPage(context)} kind="top" />,
  mixes,
  mix: mixes,
  curation: (context) => <CurationPage {...musicPage(context)} unavailable={context.unavailable} />,
  recent: (context) => (
    <RecentDownloadsPage
      {...musicPage(context)}
      csrfToken={context.csrfToken}
      canWritePlaylists={canWritePlaylists(context)}
      unavailable={context.unavailable}
      onCapabilityRetry={context.onRetry}
    />
  ),
  favorites: (context) => (
    <FavoritesPage
      {...musicPage(context)}
      csrfToken={context.csrfToken}
      canWritePlaylists={canWritePlaylists(context)}
    />
  ),
  playlists: (context) => (
    <PlaylistsPage
      {...page(context)}
      csrfToken={context.csrfToken}
      canWrite={canWritePlaylists(context)}
    />
  ),
  playlist: (context, id) => (
    <PlaylistDetailPage
      {...page(context)}
      id={id}
      csrfToken={context.csrfToken}
      canStream={context.entries.includes('music.stream')}
      canWrite={canWritePlaylists(context)}
      canFavorites={context.entries.includes('favorites.songs')}
    />
  ),
  imports: ({ locale, fetcher, apiOrigin, csrfToken, unavailable }) => (
    <ImportPage {...{ locale, fetcher, apiOrigin, csrfToken, unavailable }} />
  ),
  metadataJobs: () => <MetadataJobsPage />,
  metadataJob: (_, id) => <MetadataJobPage jobId={id} />,
};
