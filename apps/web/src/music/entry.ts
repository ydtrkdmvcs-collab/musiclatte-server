import type { MusicEntry } from '@musiclatte/contracts';

const texts = [
  'parent',
  'albumId',
  'artistId',
  'coverArt',
  'album',
  'artist',
  'genre',
  'contentType',
  'suffix',
  'starred',
] as const;
const numbers = ['duration', 'bitRate', 'size', 'track', 'year'] as const;
const fields: ReadonlySet<string> = new Set(['id', 'title', 'isDir', ...texts, ...numbers]);

/** A library entry, song or folder, whose known fields all have usable values. */
export function isMusicEntry(value: unknown): value is MusicEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.id === 'string' &&
    typeof entry.title === 'string' &&
    typeof entry.isDir === 'boolean' &&
    texts.every((key) => entry[key] === undefined || typeof entry[key] === 'string') &&
    numbers.every((key) => {
      const field = entry[key];
      return (
        field === undefined || (typeof field === 'number' && Number.isFinite(field) && field >= 0)
      );
    })
  );
}

/** An entry that can be played and named. */
export function isSong(value: unknown): value is MusicEntry {
  return isMusicEntry(value) && !value.isDir && value.id !== '' && value.title !== '';
}

/** For responses whose contract allows no field beyond the published entry. */
export function hasOnlyEntryFields(entry: MusicEntry): boolean {
  return Object.keys(entry).every((key) => fields.has(key));
}
