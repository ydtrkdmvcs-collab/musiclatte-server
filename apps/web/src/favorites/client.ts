import type { FavoriteSongResponse, FavoriteSongsResponse } from '@musiclatte/contracts';
import { ApiError, requestJson } from '../api/request';
import { isSong } from '../music/entry';

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function decodeList(value: unknown): FavoriteSongsResponse {
  if (
    !record(value) ||
    value.schemaVersion !== 1 ||
    !Array.isArray(value.songs) ||
    !value.songs.every(isSong)
  )
    throw new ApiError('internal_error');
  return { schemaVersion: 1, songs: value.songs };
}

function decodeSet(value: unknown, id: string): FavoriteSongResponse {
  if (
    !record(value) ||
    value.schemaVersion !== 1 ||
    value.id !== id ||
    typeof value.starred !== 'boolean'
  )
    throw new ApiError('internal_error');
  if (value.starred === true && isSong(value.song))
    return { schemaVersion: 1, id, starred: true, song: value.song };
  if (value.starred === false && !('song' in value))
    return { schemaVersion: 1, id, starred: false };
  throw new ApiError('internal_error');
}

export function createFavoritesClient({
  fetcher = fetch,
  apiOrigin = '',
}: { fetcher?: typeof fetch; apiOrigin?: string } = {}) {
  const url = `${apiOrigin}/api/v1/favorites/songs`;
  return {
    read: (signal: AbortSignal): Promise<FavoriteSongsResponse> =>
      requestJson(fetcher, url, decodeList, { signal }),
    set: (
      id: string,
      starred: boolean,
      { csrfToken, signal }: { csrfToken: string; signal: AbortSignal },
    ): Promise<FavoriteSongResponse> =>
      requestJson(fetcher, `${url}/${encodeURIComponent(id)}`, (value) => decodeSet(value, id), {
        method: 'PUT',
        body: { starred },
        csrfToken,
        signal,
        statusCodes: { 409: 'outcome_unknown' },
      }),
  };
}

export type FavoritesClient = ReturnType<typeof createFavoritesClient>;
