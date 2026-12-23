import type { MusicEntry } from '@musiclatte/contracts';

export type RepeatMode = 'off' | 'all' | 'one';

export interface PlayerQueue {
  items: readonly MusicEntry[];
  order: readonly number[];
  position: number;
  source: string;
  repeat: RepeatMode;
  shuffled: boolean;
}

export function createQueue(
  items: readonly MusicEntry[],
  currentId: string,
  source: string,
  position?: number,
): PlayerQueue {
  const playable = items.filter((item) => !item.isDir);
  const selected = position ?? playable.findIndex((item) => item.id === currentId);
  if (
    selected < 0 ||
    !Number.isInteger(selected) ||
    selected >= playable.length ||
    playable[selected]?.id !== currentId
  )
    throw new RangeError('Selected song position is not in the queue');
  return {
    items: playable,
    order: playable.map((_, index) => index),
    position: selected,
    source,
    repeat: 'off',
    shuffled: false,
  };
}

export function currentSong(queue: PlayerQueue | null): MusicEntry | null {
  if (!queue) return null;
  const itemIndex = queue.order[queue.position];
  return itemIndex === undefined ? null : (queue.items[itemIndex] ?? null);
}

export function advanceQueue(
  queue: PlayerQueue,
  direction: 'next' | 'previous',
  ended = false,
): PlayerQueue | null {
  if (ended && queue.repeat === 'one') return queue;
  const delta = direction === 'next' ? 1 : -1;
  const next = queue.position + delta;
  if (next >= 0 && next < queue.order.length) return { ...queue, position: next };
  if (queue.repeat === 'all' && queue.order.length > 0)
    return { ...queue, position: direction === 'next' ? 0 : queue.order.length - 1 };
  return null;
}

export function setRepeat(queue: PlayerQueue, repeat: RepeatMode): PlayerQueue {
  return { ...queue, repeat };
}

export function nextRepeatMode(mode: RepeatMode): RepeatMode {
  return mode === 'off' ? 'one' : mode === 'one' ? 'all' : 'off';
}

export function setShuffle(
  queue: PlayerQueue,
  enabled: boolean,
  random: () => number = Math.random,
): PlayerQueue {
  if (enabled === queue.shuffled) return queue;
  const currentIndex = queue.order[queue.position];
  if (currentIndex === undefined) return queue;
  if (!enabled)
    return {
      ...queue,
      order: queue.items.map((_, index) => index),
      position: currentIndex,
      shuffled: false,
    };
  const remaining = queue.items.map((_, index) => index).filter((index) => index !== currentIndex);
  for (let index = remaining.length - 1; index > 0; index--) {
    const target = Math.min(index, Math.max(0, Math.floor(random() * (index + 1))));
    [remaining[index], remaining[target]] = [remaining[target]!, remaining[index]!];
  }
  return { ...queue, order: [currentIndex, ...remaining], position: 0, shuffled: true };
}

export function replaceWithRandom(queue: PlayerQueue, songs: readonly MusicEntry[]): PlayerQueue;
export function replaceWithRandom(
  queue: PlayerQueue | null,
  songs: readonly MusicEntry[],
): PlayerQueue | null;
export function replaceWithRandom(
  queue: PlayerQueue | null,
  songs: readonly MusicEntry[],
): PlayerQueue | null {
  const playable = songs.filter((song) => !song.isDir);
  return playable.length === 0 ? queue : createQueue(playable, playable[0]!.id, 'random');
}
/** Appended songs are new occurrences, including IDs already present in the queue. */
export function appendQueue(
  queue: PlayerQueue | null,
  songs: readonly MusicEntry[],
): PlayerQueue | null {
  const items = songs.filter((song) => !song.isDir);
  if (!items.length) return queue;
  if (!queue) return createQueue(items, items[0]!.id, 'mix');
  return {
    ...queue,
    items: [...queue.items, ...items],
    order: [...queue.order, ...items.map((_, index) => queue.items.length + index)],
  };
}

/** Moves an item right behind the current one, so that starting it skips no other song. */
export function placeNext(queue: PlayerQueue, item: number): PlayerQueue {
  const current = queue.order[queue.position];
  if (current === undefined || current === item) return queue;
  const others = queue.order.filter((entry) => entry !== item);
  const position = others.indexOf(current);
  return {
    ...queue,
    order: [...others.slice(0, position + 1), item, ...others.slice(position + 1)],
    position,
  };
}

/** Updates descriptive fields only; the same queue is returned when nothing changed. */
export function refreshQueue(queue: PlayerQueue, songs: readonly MusicEntry[]): PlayerQueue {
  const updated = new Map(songs.filter((song) => !song.isDir).map((song) => [song.id, song]));
  let changed = false;
  const items = queue.items.map((song) => {
    const fresh = updated.get(song.id);
    if (!fresh) return song;
    const next = { ...song };
    for (const key of [
      'title',
      'artist',
      'album',
      'artistId',
      'albumId',
      'coverArt',
      'genre',
      'track',
      'year',
    ] as const) {
      if (fresh[key] === undefined) delete next[key];
      else Object.assign(next, { [key]: fresh[key] });
    }
    if (JSON.stringify(next) === JSON.stringify(song)) return song;
    changed = true;
    return next;
  });
  return changed ? { ...queue, items } : queue;
}
