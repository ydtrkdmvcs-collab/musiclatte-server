import { useEffect, useRef } from 'react';
import type { MusicEntry } from '@musiclatte/contracts';
import { useMetadataSync } from './MetadataSyncProvider';
import type { MetadataSyncState } from './state';

const maxReads = 4;
/** A moved song keeps an ID that gonic no longer knows until it was read, so a failure is retried. */
const retryDelaysMs = [5_000, 30_000, 120_000];

/** The newest change of a song, also when it moved on under another ID. 0 when nothing changed. */
function changeOf(state: MetadataSyncState, id: string): number {
  const moved = state.movedTracks.get(id);
  return Math.max(
    state.trackVersions.get(id) ?? 0,
    (moved === undefined ? undefined : state.trackVersions.get(moved)) ?? 0,
  );
}

/**
 * What the feed had reported when this consumer opened. The feed reports a change only after gonic
 * shows it, so whatever the consumer reads from then on already contains those changes.
 */
function useOpenedAt(): number {
  const { state, client } = useMetadataSync();
  const opened = useRef({ client, version: state.version });
  if (opened.current.client !== client) opened.current = { client, version: state.version };
  return opened.current.version;
}

/**
 * For a list that is read as a whole. The number grows when one of the shown songs changes after
 * the list opened, and is 0 until then; read the list again whenever it is new.
 */
export function useSongChanges(ids: readonly string[]): number {
  const { state, client } = useMetadataSync();
  const openedAt = useOpenedAt();
  const newest = useRef({ client, change: 0 });
  if (newest.current.client !== client) newest.current = { client, change: 0 };
  for (const id of ids) {
    const change = changeOf(state, id);
    if (change > openedAt && change > newest.current.change) newest.current.change = change;
  }
  return newest.current.change;
}

type Due = readonly [id: string, readAs: string, change: number];

interface Asked {
  change: number;
  failures: number;
  retry: boolean;
}

/** Reads songs a few at a time. Only the answer to a song's newest change counts. */
function createSongReads(
  read: (id: string, signal: AbortSignal) => Promise<MusicEntry>,
  apply: (id: string, song: MusicEntry) => void,
) {
  const controller = new AbortController();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  /** What each shown song was last asked for. */
  const asked = new Map<string, Asked>();
  let due: readonly Due[] = [];
  let waiting: Due[] = [];
  let active = 0;

  async function run([id, readAs, change]: Due) {
    const before = asked.get(id);
    const own: Asked = {
      change,
      failures: before?.change === change ? before.failures : 0,
      retry: false,
    };
    asked.set(id, own);
    active++;
    const song = await read(readAs, controller.signal).catch(() => null);
    active--;
    next();
    if (controller.signal.aborted || asked.get(id) !== own) return;
    if (song) {
      // The list shows the song under this ID from now on, and it is already fresh.
      if (song.id !== id) asked.set(song.id, own);
      apply(id, song);
      return;
    }
    // What is shown stays until the read succeeds or the song changes again.
    const delay = retryDelaysMs[own.failures++];
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      own.retry = true;
      want(due);
    }, delay);
    timers.add(timer);
  }
  function next() {
    while (active < maxReads && waiting.length && !controller.signal.aborted)
      void run(waiting.shift()!);
  }
  /** Takes every shown song that changed, and reads those that are not fresh yet. */
  function want(songs: readonly Due[]) {
    due = songs;
    // A song that left may come back as an older copy.
    const shown = new Set(due.map(([id]) => id));
    for (const id of asked.keys()) if (!shown.has(id)) asked.delete(id);
    waiting = due.filter(([id, , change]) => {
      const last = asked.get(id);
      return !last || last.change < change || last.retry;
    });
    next();
  }
  return {
    want,
    stop() {
      controller.abort();
      timers.forEach(clearTimeout);
    },
  };
}

/**
 * For songs that are read one by one. Each shown song that changes after this opened is read again
 * and handed over under the ID it is shown with; after a move the fresh song carries the new ID.
 */
export function useFreshSongs({
  ids,
  music,
  apply,
}: {
  ids: readonly string[];
  music: { song(id: string, signal: AbortSignal): Promise<MusicEntry> };
  apply(id: string, song: MusicEntry): void;
}): void {
  const { state, client } = useMetadataSync();
  const openedAt = useOpenedAt();
  const applyRef = useRef(apply);
  applyRef.current = apply;
  const reads = useRef<ReturnType<typeof createSongReads> | null>(null);
  useEffect(() => {
    const own = createSongReads(
      (id, signal) => music.song(id, signal),
      (id, song) => applyRef.current(id, song),
    );
    reads.current = own;
    return own.stop;
  }, [client, music]);
  const due = JSON.stringify(
    [...new Set(ids)].flatMap((id) => {
      const change = changeOf(state, id);
      return change > openedAt ? [[id, state.movedTracks.get(id) ?? id, change]] : [];
    }),
  );
  useEffect(() => reads.current?.want(JSON.parse(due) as Due[]), [due, client, music]);
}
