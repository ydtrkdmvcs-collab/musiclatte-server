import type { MusicEntry, MusicRandomResponse } from '@musiclatte/contracts';
import { ApiError, requestJson } from '../api/request';
import { isSong } from '../music/entry';

function decodeRandom(value: unknown): MusicEntry[] {
  const random = value as Partial<MusicRandomResponse>;
  if (random.schemaVersion !== 1 || !Array.isArray(random.songs) || !random.songs.every(isSong))
    throw new ApiError('internal_error');
  return random.songs;
}

export function fetchRandomSongs({
  fetcher,
  apiOrigin,
  signal,
  size = 50,
}: {
  fetcher: typeof fetch;
  apiOrigin: string;
  signal: AbortSignal;
  size?: number;
}): Promise<MusicEntry[]> {
  return requestJson(fetcher, `${apiOrigin}/api/v1/music/random?size=${size}`, decodeRandom, {
    signal,
  });
}
