import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { mediaRoutes, type MusicEntry } from '@musiclatte/contracts';
import {
  createListeningSender,
  initialListeningObserver,
  type ListeningObserverState,
} from '../listening/client';
import { createListeningTracker } from '../listening/tracker';
import { useMetadataSync } from '../metadata/MetadataSyncProvider';
import type { SongActivation } from '../music/activation';
import { createMusicClient } from '../music/client';
import { connectMediaSession } from './media-session';
import { fetchPlaybackPlan } from './playback-plan';
import type { QualitySelection, QualityState } from './quality';
import { fetchRandomSongs } from './random';
import { createPlaybackSession, type PlaybackSession, type PlayerAudio } from './session';
import type { PlayerState } from './state';

export type { PlayerAudio } from './session';

interface PlayerContextValue {
  state: PlayerState;
  quality: QualityState;
  retryOriginal: () => void;
  listening: ListeningObserverState;
  activate: SongActivation;
  appendSongs: (songs: readonly MusicEntry[]) => void;
  pause: () => void;
  resume: () => void;
  previous: () => void;
  next: () => void;
  seek: (seconds: number) => void;
  setVolume: (volume: number) => void;
  toggleShuffle: () => void;
  cycleRepeat: () => void;
  selectQueueSong: (position: number) => void;
  playRandom: () => Promise<void>;
  coverUrl: (id: string) => string;
}

const PlayerContext = createContext<PlayerContextValue | null>(null);
const PlayFromContext = createContext<PlaybackSession['playFrom'] | null>(null);

export function PlayerProvider({
  children,
  fetcher,
  apiOrigin,
  audioFactory = () => new Audio(),
  listening,
  quality,
}: {
  quality?: QualitySelection;
  listening?: { enabled: boolean; scope: string; csrfToken: string };
  children: ReactNode;
  fetcher: typeof fetch;
  apiOrigin: string;
  audioFactory?: () => PlayerAudio;
}) {
  const connection = useRef({ fetcher, apiOrigin });
  connection.current = { fetcher, apiOrigin };
  const sender = useRef<ReturnType<typeof createListeningSender> | null>(null);
  const [tracker] = useState(() =>
    createListeningTracker({ emit: (event) => sender.current?.enqueue(event) }),
  );
  const [audio] = useState(audioFactory);
  const [session] = useState(() =>
    createPlaybackSession({
      audio,
      mediaUrl: (route) => connection.current.apiOrigin + route,
      fetchPlan: (songId, value, signal) =>
        fetchPlaybackPlan(
          connection.current.fetcher,
          connection.current.apiOrigin,
          songId,
          value,
          signal,
        ),
      fetchRandom: (signal) => fetchRandomSongs({ ...connection.current, signal }),
      listening: {
        start: (songId, duration) => {
          if (sender.current) tracker.start(songId, duration);
        },
        observe: tracker.observe,
      },
    }),
  );
  const { state, quality: qualityState } = useSyncExternalStore(
    session.subscribe,
    session.getSnapshot,
  );
  useLayoutEffect(
    () => session.setQuality(quality),
    [session, quality?.enabled, quality?.value, quality?.scope],
  );
  useEffect(() => session.connect(), [session]);

  const [listeningState, setListeningState] = useState(initialListeningObserver);
  useEffect(() => {
    tracker.clear();
    setListeningState(initialListeningObserver);
    if (!listening?.enabled) return;
    const owned = createListeningSender({
      fetcher,
      apiOrigin,
      csrfToken: listening.csrfToken,
      onChange: setListeningState,
      onRecorded: () => window.dispatchEvent(new Event('musiclatte:listening-recorded')),
    });
    sender.current = owned;
    return () => {
      owned.dispose();
      if (sender.current === owned) sender.current = null;
      tracker.clear();
    };
  }, [listening?.enabled, listening?.scope, listening?.csrfToken, fetcher, apiOrigin, tracker]);

  const metadata = useMetadataSync();
  const musicClient = useMemo(
    () => createMusicClient({ fetcher, apiOrigin }),
    [fetcher, apiOrigin],
  );
  const refreshKey = JSON.stringify(
    [...new Set(state.queue?.items.map((song) => song.id) ?? [])].flatMap((id) =>
      metadata.state.trackVersions.has(id) ? [[id, metadata.state.trackVersions.get(id)]] : [],
    ),
  );
  useEffect(() => {
    const ids = (JSON.parse(refreshKey) as [string, number][]).map(([id]) => id);
    if (!ids.length) return;
    const controller = new AbortController();
    let next = 0;
    const refresh = async () => {
      while (next < ids.length && !controller.signal.aborted) {
        const id = ids[next++]!;
        try {
          const song = await musicClient.song(id, controller.signal);
          if (!controller.signal.aborted) session.refreshMetadata([song]);
        } catch {
          // A missing/conflicting song never replaces the active queue occurrence.
        }
      }
    };
    void Promise.all(Array.from({ length: Math.min(4, ids.length) }, refresh));
    return () => controller.abort();
  }, [refreshKey, musicClient, session, metadata.client]);

  const coverUrl = useCallback(
    (id: string) => {
      if (metadata.client) return metadata.coverUrl(id);
      return `${apiOrigin}${mediaRoutes.cover(id)}`;
    },
    [apiOrigin, metadata.client, metadata.coverUrl],
  );
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    try {
      navigator.mediaSession.setPositionState(
        state.duration > 0
          ? {
              duration: state.duration,
              position: Math.min(state.currentTime, state.duration),
              playbackRate: audio.playbackRate ?? 1,
            }
          : undefined,
      );
    } catch {
      /* Partial browser implementation. */
    }
  }, [state.currentTime, state.duration, audio]);
  useEffect(
    () =>
      connectMediaSession(
        state.current,
        {
          play: session.resume,
          pause: session.pause,
          previous: session.previous,
          next: session.next,
          seek: session.seek,
          currentTime: () => session.getSnapshot().state.currentTime,
        },
        coverUrl,
      ),
    [state.current, session, coverUrl],
  );

  const value = useMemo<PlayerContextValue>(
    () => ({
      state,
      quality: qualityState,
      retryOriginal: session.retryOriginal,
      listening: listeningState,
      activate: session.activate,
      appendSongs: session.appendSongs,
      pause: session.pause,
      resume: session.resume,
      previous: session.previous,
      next: session.next,
      seek: session.seek,
      setVolume: session.setVolume,
      toggleShuffle: session.toggleShuffle,
      cycleRepeat: session.cycleRepeat,
      selectQueueSong: session.selectQueueSong,
      playRandom: session.playRandom,
      coverUrl,
    }),
    [state, qualityState, listeningState, session, coverUrl],
  );
  return (
    <PlayFromContext.Provider value={session.playFrom}>
      <PlayerContext.Provider value={value}>{children}</PlayerContext.Provider>
    </PlayFromContext.Provider>
  );
}

export function usePlayer(): PlayerContextValue {
  const player = useContext(PlayerContext);
  if (!player) throw new Error('PlayerProvider is missing');
  return player;
}

/**
 * For a page that must fetch a song before playing it. The press counts as the choice, so a song
 * picked anywhere else in the meantime stays.
 */
export function usePlayFrom(): PlaybackSession['playFrom'] {
  const playFrom = useContext(PlayFromContext);
  if (!playFrom) throw new Error('PlayerProvider is missing');
  return playFrom;
}
