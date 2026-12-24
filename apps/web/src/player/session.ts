import {
  mediaRoutes,
  type MusicEntry,
  type PlaybackPlan,
  type PlaybackQuality,
} from '@musiclatte/contracts';
import type { ListeningSample } from '../listening/tracker';
import type { SongActivation } from '../music/activation';
import {
  initialQualityState,
  offsetTarget,
  type QualitySelection,
  type QualityState,
} from './quality';
import {
  advanceQueue,
  appendQueue,
  createQueue,
  currentSong,
  nextRepeatMode,
  placeNext,
  refreshQueue,
  replaceWithRandom,
  setRepeat,
  setShuffle,
  type PlayerQueue,
} from './queue';
import {
  initialPlayerState,
  reducePlayerState,
  type PlayerAction,
  type PlayerState,
} from './state';

export interface PlayerAudio extends EventTarget {
  src: string;
  currentTime: number;
  readonly duration: number;
  readonly playbackRate?: number;
  readonly seeking?: boolean;
  volume: number;
  readonly paused: boolean;
  readonly ended: boolean;
  readonly error: MediaError | null;
  load(): void;
  play(): Promise<void>;
  pause(): void;
}

export interface PlaybackAdapters {
  audio: PlayerAudio;
  mediaUrl(route: string): string;
  fetchPlan(songId: string, quality: PlaybackQuality, signal: AbortSignal): Promise<PlaybackPlan>;
  fetchRandom(signal: AbortSignal): Promise<readonly MusicEntry[]>;
  listening: {
    start(songId: string, duration?: number): void;
    follow(songId: string): void;
    observe(type: string, sample: ListeningSample): void;
  };
}

export type SongSelection = Parameters<SongActivation>[0];

export interface PlaybackSnapshot {
  state: PlayerState;
  quality: QualityState;
}

type QualityNotice = Omit<QualityState, 'active'>;

/** What the audio element holds. An offset source starts `offset` seconds into the song. */
interface Source {
  /** The ID the stream was opened with. The current song has another one after it moved. */
  songId: string | null;
  plan: PlaybackPlan | null;
  offset: number;
  ready: boolean;
  /** Native position to apply once the media metadata is known. */
  restore: number | null;
  /** The listener wants this source to play. */
  play: boolean;
  notice: QualityNotice;
}

/**
 * A chosen song whose playback plan is loading or was refused. It names an item of the playing
 * queue, or brings the queue that will replace it.
 */
interface Choice {
  target: { item: number } | { queue: PlayerQueue };
  /** The same listening occurrence goes on from its present position. */
  continues: boolean;
  play: boolean;
}
interface WaitingChoice extends Choice {
  quality: PlaybackQuality;
  request: AbortController;
  notice: QualityNotice;
}

/** A choice whose song is not known yet, such as random songs. */
interface Search {
  request: AbortController;
  play: boolean;
  edits: ((queue: PlayerQueue) => PlayerQueue)[];
}

const quiet: QualityNotice = {
  resolving: false,
  reason: null,
  error: false,
  canRetryOriginal: false,
};
const resolving: QualityNotice = { ...quiet, resolving: true };
const emptySource = (): Source => ({
  songId: null,
  plan: null,
  offset: 0,
  ready: true,
  restore: null,
  play: false,
  notice: quiet,
});

const observedEvents = new Set([
  'playing',
  'pause',
  'waiting',
  'stalled',
  'seeking',
  'seeked',
  'timeupdate',
  'durationchange',
  'error',
  'loadstart',
  'emptied',
  'ratechange',
  'ended',
]);

export type PlaybackSession = ReturnType<typeof createPlaybackSession>;

/**
 * Owns the queue, the choice that is still loading, play/pause intent and the source position.
 *
 * Two rules hold for every command. The newer choice wins: `pick` and `search` drop whatever was
 * waiting before them. Changes made while a song is loading survive: `edit` and `intend` reach
 * everything that is waiting, not only what is heard.
 */
export function createPlaybackSession({
  audio,
  mediaUrl,
  fetchPlan,
  fetchRandom,
  listening,
}: PlaybackAdapters) {
  const listeners = new Set<() => void>();
  let snapshot: PlaybackSnapshot = { state: initialPlayerState, quality: initialQualityState };
  let selection: QualitySelection | undefined;
  let source = emptySource();
  let waiting: WaitingChoice | null = null;
  let searching: Search | null = null;
  let streamProbe: AbortController | null = null;
  let playAttempt = 0;
  let closed = false;

  function publish(state = snapshot.state) {
    const notice = waiting?.notice ?? source.notice;
    snapshot = { state, quality: { active: source.plan, ...notice } };
    for (const listener of [...listeners]) listener();
  }
  function commit(action: PlayerAction) {
    const next = reducePlayerState(snapshot.state, action);
    if (next !== snapshot.state) publish(next);
  }

  function songTime() {
    return source.offset + audio.currentTime;
  }
  function songDuration() {
    return source.plan?.durationSeconds ?? audio.duration;
  }
  function observe(type: string) {
    listening.observe(type, {
      time: songTime(),
      rate: audio.playbackRate ?? 1,
      paused: audio.paused,
      seeking: audio.seeking ?? false,
    });
  }

  function play() {
    const attempt = ++playAttempt;
    void audio.play().catch(() => {
      if (attempt === playAttempt) commit({ type: 'play-rejected', error: 'play_not_allowed' });
    });
  }

  function load(
    song: MusicEntry,
    plan: PlaybackPlan | null,
    position: number,
    options: { play: boolean; occurrence?: PlayerQueue },
  ) {
    observe('seeking');
    streamProbe?.abort();
    playAttempt++;
    audio.pause();
    const usesOffset = plan?.seekMode === 'offset';
    const offset = usesOffset ? offsetTarget(position, plan.durationSeconds!) : 0;
    source = {
      songId: song.id,
      plan,
      offset,
      ready: false,
      restore: usesOffset ? null : position,
      play: options.play,
      notice: { ...quiet, reason: plan?.reason ?? null },
    };
    if (options.occurrence) {
      commit({ type: 'queue', queue: options.occurrence, status: 'loading' });
      // The plan was read from the catalog just now; the queue may hold an older length.
      listening.start(song.id, plan?.durationSeconds ?? song.duration);
    }
    // A plan names the stream of the ID it was made for, and the song may have moved since.
    const route = mediaRoutes.songStream(
      song.id,
      plan?.effectiveQuality,
      usesOffset && position > 0 ? offset : undefined,
    );
    audio.src = mediaUrl(route);
    audio.load();
    try {
      audio.currentTime = usesOffset ? 0 : position;
    } catch {
      /* Restore after metadata. */
    }
    commit({
      type: 'time',
      currentTime: usesOffset ? offset : position,
      duration: plan?.durationSeconds ?? song.duration ?? 0,
    });
    commit({ type: options.play ? 'loading' : 'pause' });
    if (options.play) play();
  }

  function queueOf(choice: Choice): PlayerQueue {
    if ('queue' in choice.target) return choice.target.queue;
    const queue = snapshot.state.queue!;
    return { ...queue, position: queue.order.indexOf(choice.target.item) };
  }
  /** The song that takes over as soon as it has loaded. A refused choice takes over nothing. */
  function upcoming(): WaitingChoice | null {
    return waiting?.notice.resolving && !waiting.continues ? waiting : null;
  }

  function start(choice: Choice, plan: PlaybackPlan | null) {
    waiting = null;
    const queue = queueOf(choice);
    const song = currentSong(queue)!;
    if (choice.continues) load(song, plan, snapshot.state.currentTime, { play: choice.play });
    else load(song, plan, 0, { play: choice.play, occurrence: queue });
  }

  /** The heard song goes on until the choice can start. Without a quality choice it starts now. */
  function begin(choice: Choice, forced?: PlaybackQuality) {
    waiting?.request.abort();
    const quality = forced ?? (selection?.enabled ? selection.value : null);
    if (!quality) {
      start(choice, null);
      return;
    }
    const own: WaitingChoice = {
      ...choice,
      quality,
      request: new AbortController(),
      notice: resolving,
    };
    waiting = own;
    publish();
    const refuse = (notice: Partial<QualityNotice>) => {
      const refused = { ...quiet, ...notice };
      if (own.continues) {
        // The song goes on, so its next source or failure must be able to replace this notice.
        waiting = null;
        source.notice = refused;
      } else own.notice = refused;
      publish();
    };
    fetchPlan(currentSong(queueOf(own))!.id, quality, own.request.signal).then(
      (plan) => {
        if (waiting !== own) return;
        if (plan.reason && plan.reason !== 'already_small')
          refuse({ reason: plan.reason, canRetryOriginal: true });
        else start(own, plan);
      },
      () => {
        if (waiting === own) refuse({ error: true, canRetryOriginal: quality === 'economy' });
      },
    );
  }

  function endSearch() {
    searching?.request.abort();
    searching = null;
    if (snapshot.state.randomStatus === 'loading') commit({ type: 'random', status: 'idle' });
  }
  function cancelChoice() {
    waiting?.request.abort();
    waiting = null;
  }

  /** A song chosen by the listener. The queue moving on by itself uses `begin` directly. */
  function pick(target: Choice['target']) {
    if (closed) return;
    endSearch();
    begin({ target, continues: false, play: true });
  }

  /**
   * Finds the queue to play as the newest choice. The changes made meanwhile are applied to it.
   * A result or failure that a newer choice has overtaken counts for nothing.
   */
  async function search(
    find: (signal: AbortSignal) => Promise<PlayerQueue | null>,
    status: 'idle' | 'loading',
    owner?: AbortSignal,
  ): Promise<'started' | 'empty' | 'overtaken'> {
    if (closed || owner?.aborted) return 'overtaken';
    endSearch();
    const own: Search = { request: new AbortController(), play: true, edits: [] };
    searching = own;
    commit({ type: 'random', status });
    const withdraw = () => {
      if (searching === own) endSearch();
    };
    owner?.addEventListener('abort', withdraw, { once: true });
    try {
      const found = await find(own.request.signal);
      if (searching !== own) return 'overtaken';
      endSearch();
      if (!found) return 'empty';
      const queue = own.edits.reduce((current, change) => change(current), found);
      begin({ target: { queue }, continues: false, play: own.play });
      return 'started';
    } catch (error) {
      if (searching !== own) return 'overtaken';
      endSearch();
      throw error;
    } finally {
      owner?.removeEventListener('abort', withdraw);
    }
  }

  /** Play or pause for whatever is still loading. */
  function intend(wanted: boolean) {
    if (waiting) waiting.play = wanted;
    if (searching) searching.play = wanted;
  }

  /** The queue on screen, or the one about to appear when nothing has played yet. */
  function shownQueue(): PlayerQueue | null {
    if (snapshot.state.queue) return snapshot.state.queue;
    return waiting ? queueOf(waiting) : null;
  }
  function edit(change: (queue: PlayerQueue) => PlayerQueue) {
    searching?.edits.push(change);
    if (waiting && 'queue' in waiting.target)
      waiting.target = { queue: change(waiting.target.queue) };
    const { queue } = snapshot.state;
    if (queue) commit({ type: 'queue', queue: change(queue) });
  }

  function seek(seconds: number) {
    const { current } = snapshot.state;
    if (!Number.isFinite(seconds) || !current) return;
    if (source.plan?.seekMode === 'offset') {
      load(current, source.plan, seconds, { play: source.play });
      return;
    }
    observe('seeking');
    moveNative(seconds);
    commit({ type: 'seeking' });
  }
  function moveNative(seconds: number) {
    const known = songDuration();
    const duration = Number.isFinite(known) ? known : snapshot.state.duration;
    const target = Math.min(Math.max(0, seconds), duration || Number.MAX_SAFE_INTEGER);
    audio.currentTime = target;
    if (source.restore !== null) source.restore = target;
    commit({ type: 'time', currentTime: audio.currentTime, duration });
  }

  function move(direction: 'next' | 'previous') {
    const next = upcoming();
    const from = next ? queueOf(next) : snapshot.state.queue;
    if (!from) return;
    const moved = advanceQueue(from, direction);
    if (moved) {
      pick(
        next && 'queue' in next.target ? { queue: moved } : { item: moved.order[moved.position]! },
      );
      return;
    }
    // Past either end playback stops at the start of the song that was reached.
    source.play = false;
    if (next) {
      next.play = false;
      audio.pause();
    } else if (source.plan?.seekMode === 'offset') {
      const { notice } = source;
      load(snapshot.state.current!, source.plan, 0, { play: false });
      if (snapshot.state.error) {
        source.notice = notice;
        publish();
      }
    } else {
      audio.pause();
      moveNative(0);
    }
  }

  function ended() {
    if (upcoming()) return;
    const { queue } = snapshot.state;
    if (!queue) return;
    const moved = advanceQueue(queue, 'next', true);
    if (moved) {
      begin({ target: { item: moved.order[moved.position]! }, continues: false, play: true });
      return;
    }
    audio.pause();
    commit({ type: 'ended' });
  }

  /** The old stream ends with the old ID; the same listening occurrence goes on from here. */
  function followMove() {
    const { current, currentTime } = snapshot.state;
    load(current!, source.plan, currentTime, { play: source.play });
  }
  const streamMoved = () =>
    source.songId !== null &&
    snapshot.state.current !== null &&
    source.songId !== snapshot.state.current.id;

  /** A failed stream may have lost its economy source; a fresh plan says why. */
  function failed() {
    if (streamMoved()) {
      followMove();
      return;
    }
    const failedSource = source;
    const { plan } = failedSource;
    if (plan?.effectiveQuality === 'economy')
      failedSource.notice = { ...failedSource.notice, error: true, canRetryOriginal: true };
    // A refused choice that offers nothing must not hide the way to recover this song.
    if (waiting && !waiting.notice.resolving && !waiting.notice.canRetryOriginal) cancelChoice();
    commit({ type: 'media-error', error: 'media_unavailable' });
    const { current } = snapshot.state;
    if (!current || !plan) return;
    streamProbe?.abort();
    const probe = new AbortController();
    streamProbe = probe;
    const attempt = playAttempt;
    fetchPlan(current.id, plan.effectiveQuality, probe.signal).then(
      (fresh) => {
        if (probe.signal.aborted || attempt !== playAttempt || !fresh.reason) return;
        failedSource.notice = {
          ...quiet,
          reason: fresh.reason,
          error: true,
          canRetryOriginal: true,
        };
        publish();
      },
      () => {
        // The stream error above already offers a retry; an expired session ends itself.
      },
    );
  }

  function reportTime() {
    if (source.ready) commit({ type: 'time', currentTime: songTime(), duration: songDuration() });
  }
  const reactions: Record<string, () => void> = {
    loadedmetadata() {
      if (source.restore !== null) {
        try {
          audio.currentTime = source.restore;
          source.restore = null;
        } catch {
          /* Native seek unavailable. */
        }
      }
      source.ready = true;
    },
    playing() {
      source.ready = true;
      if (source.notice.error) source.notice = { ...quiet, reason: source.plan?.reason ?? null };
      commit({ type: 'playing' });
    },
    pause: () => commit({ type: 'pause' }),
    waiting: () => commit({ type: 'loading' }),
    stalled: () => commit({ type: 'loading' }),
    seeking: () => commit({ type: 'seeking' }),
    seeked: () => commit({ type: 'seeked', paused: audio.paused }),
    timeupdate: reportTime,
    durationchange: reportTime,
    volumechange: () => commit({ type: 'volume', volume: audio.volume }),
    ended,
    error: failed,
  };
  const mediaEvents = new Set([...observedEvents, ...Object.keys(reactions)]);
  function onMediaEvent({ type }: Event) {
    if (observedEvents.has(type)) observe(type);
    reactions[type]?.();
  }

  return {
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: (): PlaybackSnapshot => snapshot,

    /** Follows the audio element until the returned function stops it and forgets everything. */
    connect(): () => void {
      closed = false;
      for (const type of mediaEvents) audio.addEventListener(type, onMediaEvent);
      return () => {
        for (const type of mediaEvents) audio.removeEventListener(type, onMediaEvent);
        closed = true;
        endSearch();
        cancelChoice();
        streamProbe?.abort();
        playAttempt++;
        audio.pause();
        audio.src = '';
        audio.load();
        source = emptySource();
        publish(initialPlayerState);
      };
    },

    /** A new quality applies to the next song. Another account's quality drops what still waits. */
    setQuality(next: QualitySelection | undefined): void {
      const accountChanged = selection !== undefined && selection.scope !== next?.scope;
      selection = next;
      if (!accountChanged) return;
      endSearch();
      cancelChoice();
      publish();
    },

    activate({ song, songs, source: origin, position }: SongSelection): void {
      const queue = createQueue(songs, song.id, origin, position);
      pick({ queue });
      if (snapshot.state.randomStatus !== 'idle') commit({ type: 'random', status: 'idle' });
    },

    /**
     * Plays a song that must be fetched first, as one choice made now. Rejects only when `find`
     * fails while it is still the newest choice. Aborting `owner` takes the choice back.
     */
    async playFrom(
      find: (signal: AbortSignal) => Promise<SongSelection>,
      owner?: AbortSignal,
    ): Promise<void> {
      await search(
        async (signal) => {
          const { song, songs, source: origin, position } = await find(signal);
          return createQueue(songs, song.id, origin, position);
        },
        'idle',
        owner,
      );
    },

    async playRandom(): Promise<void> {
      try {
        const outcome = await search(
          async (signal) => replaceWithRandom(null, await fetchRandom(signal)),
          'loading',
        );
        if (outcome === 'empty') commit({ type: 'random', status: 'empty' });
      } catch {
        commit({ type: 'random', status: 'error' });
      }
    },

    selectQueueSong(position: number): void {
      const item = snapshot.state.queue?.order[position];
      if (item !== undefined) pick({ item });
    },
    next: () => move('next'),
    previous(): void {
      if (!upcoming() && snapshot.state.currentTime > 3) seek(0);
      else move('previous');
    },

    pause(): void {
      intend(false);
      source.play = false;
      audio.pause();
    },
    resume(): void {
      const { current, status, currentTime } = snapshot.state;
      const finished = !audio.src || audio.ended || status === 'ended';
      intend(true);
      if (!current) return;
      // Nothing is left to hear of the old song, so the chosen one is worth waiting for.
      if (upcoming() && (finished || status === 'error')) return;
      if (finished) {
        const queue = snapshot.state.queue!;
        begin({ target: { item: queue.order[queue.position]! }, continues: false, play: true });
        return;
      }
      source.play = true;
      if (streamMoved()) {
        followMove();
        return;
      }
      commit({ type: 'loading' });
      if (status === 'error' && source.plan) {
        load(current, source.plan, currentTime, { play: true });
        return;
      }
      if (status === 'error') audio.load();
      play();
    },
    seek,
    setVolume(volume: number): void {
      audio.volume = Math.min(1, Math.max(0, volume));
      commit({ type: 'volume', volume: audio.volume });
    },

    /** Plays the refused choice, or else the current song, without conversion. */
    retryOriginal(): void {
      const { queue } = snapshot.state;
      if (!waiting && !queue) return;
      endSearch();
      if (waiting) begin({ ...waiting, play: true }, 'original');
      else
        begin(
          { target: { item: queue!.order[queue!.position]! }, continues: true, play: true },
          'original',
        );
    },

    appendSongs(songs: readonly MusicEntry[]): void {
      if (!songs.some((song) => !song.isDir)) return;
      const wasEmpty = !snapshot.state.queue;
      edit((queue) => appendQueue(queue, songs)!);
      if (wasEmpty) commit({ type: 'queue', queue: appendQueue(null, songs)!, status: 'paused' });
    },
    toggleShuffle(): void {
      const shown = shownQueue();
      if (!shown) return;
      const shuffled = !shown.shuffled;
      edit((queue) => setShuffle(queue, shuffled));
      const { queue } = snapshot.state;
      if (shuffled && queue && waiting && 'item' in waiting.target)
        commit({ type: 'queue', queue: placeNext(queue, waiting.target.item) });
    },
    cycleRepeat(): void {
      const shown = shownQueue();
      if (!shown) return;
      const repeat = nextRepeatMode(shown.repeat);
      edit((queue) => setRepeat(queue, repeat));
    },

    /** `id` is the one the queue holds; a song that moved arrives with its new ID. */
    refreshSong(id: string, song: MusicEntry): void {
      const chosen = waiting ? currentSong(queueOf(waiting))?.id : undefined;
      if (waiting && 'queue' in waiting.target)
        waiting.target = { queue: refreshQueue(waiting.target.queue, id, song) };
      const heard = snapshot.state.current?.id;
      commit({ type: 'refreshSong', id, song });
      if (song.id === id) return;
      if (heard === id) listening.follow(song.id);
      if (waiting?.notice.resolving && chosen === id) begin(waiting, waiting.quality);
    },
  };
}
