import type { ArtistInfoResponse } from '@musiclatte/contracts';
import { ApiError, requestJson } from '../api/request';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function decode(value: unknown, artistId: string): ArtistInfoResponse {
  if (!record(value)) throw new ApiError('internal_error');
  const allowed = new Set([
    'schemaVersion',
    'artistId',
    'state',
    'biography',
    'musicBrainzId',
    'coverArtId',
    'similarArtists',
  ]);
  if (
    Object.keys(value).some((key) => !allowed.has(key)) ||
    value.schemaVersion !== 1 ||
    value.artistId !== artistId ||
    !['available', 'empty'].includes(String(value.state)) ||
    !Array.isArray(value.similarArtists) ||
    value.similarArtists.length > 20 ||
    !value.similarArtists.every(
      (item) =>
        record(item) &&
        Object.keys(item).sort().join(',') === 'id,name' &&
        typeof item.id === 'string' &&
        Boolean(item.id) &&
        typeof item.name === 'string' &&
        Boolean(item.name),
    ) ||
    ['biography', 'musicBrainzId', 'coverArtId'].some(
      (key) => value[key] !== undefined && (typeof value[key] !== 'string' || !value[key]),
    )
  )
    throw new ApiError('internal_error');
  return value as unknown as ArtistInfoResponse;
}

export function createArtistInfoClient(fetcher: typeof fetch, apiOrigin = '') {
  return {
    read: (artistId: string, signal: AbortSignal): Promise<ArtistInfoResponse> =>
      requestJson(
        fetcher,
        `${apiOrigin}/api/v1/music/artists/${encodeURIComponent(artistId)}/info`,
        (value) => decode(value, artistId),
        { signal },
      ),
  };
}
