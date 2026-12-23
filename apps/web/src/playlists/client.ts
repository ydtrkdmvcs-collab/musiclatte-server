import type {
  ApiErrorCode,
  PlaylistDeleteResponse,
  PlaylistArtworkResponse,
  PlaylistDetail,
  PlaylistMutationOutcome,
  PlaylistMutationResponse,
  PlaylistOccurrence,
  PlaylistSummary,
} from '@musiclatte/contracts';
import { ApiError, requestJson, type ApiRequest } from '../api/request';
import { isMusicEntry } from '../music/entry';
import type { PlaylistRoute } from './routes';

export type PlaylistData =
  { kind: 'list'; playlists: PlaylistSummary[] } | { kind: 'detail'; playlist: PlaylistDetail };

export class PlaylistMutationError extends ApiError {
  constructor(
    code: ApiErrorCode,
    public readonly current?: PlaylistDetail,
  ) {
    super(code);
  }
}

export type PlaylistMutationOptions = {
  csrfToken: string;
  operationId: string;
  signal: AbortSignal;
};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function finiteNonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function playlistSummary(value: unknown): value is PlaylistSummary {
  return (
    record(value) &&
    ['id', 'name', 'owner', 'created', 'changed', 'revision'].every(
      (key) => typeof value[key] === 'string',
    ) &&
    finiteNonnegative(value.songCount) &&
    Number.isSafeInteger(value.songCount) &&
    finiteNonnegative(value.duration) &&
    typeof value.public === 'boolean' &&
    typeof value.editable === 'boolean' &&
    value.coverState === 'fallback'
  );
}

function occurrence(value: unknown): value is PlaylistOccurrence {
  return (
    record(value) &&
    Number.isSafeInteger(value.position) &&
    Number(value.position) >= 0 &&
    isMusicEntry(value.song)
  );
}

function playlistDetail(value: unknown): value is PlaylistDetail {
  if (!record(value)) return false;
  const summary = { ...value, coverState: 'fallback' };
  return (
    playlistSummary(summary) &&
    (value.coverState === 'fallback' || value.coverState === 'available') &&
    (value.coverArt === undefined || typeof value.coverArt === 'string') &&
    Array.isArray(value.entries) &&
    value.entries.every(occurrence) &&
    value.entries.every((entry, index) => entry.position === index)
  );
}

export function decodePlaylistResponse(value: unknown, route: PlaylistRoute): PlaylistData {
  if (!record(value) || value.schemaVersion !== 1) throw new ApiError('internal_error');
  if (
    route.kind === 'list' &&
    Array.isArray(value.playlists) &&
    value.playlists.every(playlistSummary)
  )
    return { kind: 'list', playlists: value.playlists };
  if (route.kind === 'detail' && playlistDetail(value.playlist))
    return { kind: 'detail', playlist: value.playlist };
  throw new ApiError('internal_error');
}

function mutationOutcome(value: unknown): value is PlaylistMutationOutcome {
  return value === 'applied' || value === 'already_applied';
}

function decodeMutationResponse(value: unknown): PlaylistMutationResponse {
  if (
    !record(value) ||
    value.schemaVersion !== 1 ||
    !mutationOutcome(value.outcome) ||
    !playlistDetail(value.playlist)
  )
    throw new ApiError('internal_error');
  return value as unknown as PlaylistMutationResponse;
}

function decodeDeleteResponse(value: unknown): PlaylistDeleteResponse {
  if (
    !record(value) ||
    value.schemaVersion !== 1 ||
    !mutationOutcome(value.outcome) ||
    typeof value.playlistId !== 'string' ||
    !value.playlistId ||
    value.deleted !== true
  )
    throw new ApiError('internal_error');
  return value as unknown as PlaylistDeleteResponse;
}

function decodeArtwork(value: unknown, id: string): PlaylistArtworkResponse {
  if (!record(value) || value.schemaVersion !== 1 || value.playlistId !== id)
    throw new ApiError('internal_error');
  const keys = Object.keys(value).sort().join(',');
  if (value.coverState === 'fallback' && keys === 'coverState,playlistId,schemaVersion')
    return { schemaVersion: 1, playlistId: id, coverState: 'fallback' };
  if (
    value.coverState === 'available' &&
    keys === 'coverArt,coverState,playlistId,schemaVersion' &&
    typeof value.coverArt === 'string' &&
    value.coverArt.trim()
  )
    return {
      schemaVersion: 1,
      playlistId: id,
      coverState: 'available',
      coverArt: value.coverArt,
    };
  throw new ApiError('internal_error');
}

/** A conflicting edit carries the playlist as it is now, so the page can offer it. */
function mutationRefusal(status: number, body: unknown): PlaylistMutationError | undefined {
  if (
    status === 409 &&
    record(body) &&
    body.schemaVersion === 1 &&
    record(body.error) &&
    (body.error.code === 'conflict' || body.error.code === 'outcome_unknown') &&
    body.error.retryable === false &&
    (body.current === undefined || playlistDetail(body.current))
  )
    return new PlaylistMutationError(body.error.code, body.current);
  return undefined;
}

export function createPlaylistClient({
  fetcher = fetch,
  apiOrigin = '',
}: { fetcher?: typeof fetch; apiOrigin?: string } = {}) {
  const request = <T>(path: string, decode: (value: unknown) => T, options: ApiRequest) =>
    requestJson(fetcher, `${apiOrigin}/api/v1/playlists${path}`, decode, {
      ...options,
      statusCodes: { 422: 'invalid_request' },
      refusal: mutationRefusal,
    });
  const edit = (
    id: string,
    expectedRevision: string,
    change: object,
    { csrfToken, operationId, signal }: PlaylistMutationOptions,
  ): Promise<PlaylistMutationResponse> =>
    request(`/${encodeURIComponent(id)}`, decodeMutationResponse, {
      method: 'PATCH',
      body: { operationId, expectedRevision, ...change },
      csrfToken,
      signal,
    });

  return {
    artwork: (id: string, signal: AbortSignal): Promise<PlaylistArtworkResponse> =>
      request(`/${encodeURIComponent(id)}/artwork`, (value) => decodeArtwork(value, id), {
        signal,
      }),
    read: (route: PlaylistRoute, signal: AbortSignal): Promise<PlaylistData> =>
      request(
        route.kind === 'list' ? '' : `/${encodeURIComponent(route.id)}`,
        (value) => decodePlaylistResponse(value, route),
        { signal },
      ),
    create: (
      name: string,
      { csrfToken, operationId, signal }: PlaylistMutationOptions,
    ): Promise<PlaylistMutationResponse> =>
      request('', decodeMutationResponse, {
        method: 'POST',
        body: { operationId, name },
        csrfToken,
        signal,
      }),
    rename: (id: string, revision: string, name: string, options: PlaylistMutationOptions) =>
      edit(id, revision, { action: 'rename', name }, options),
    append: (
      id: string,
      revision: string,
      songIds: readonly string[],
      options: PlaylistMutationOptions,
    ) => edit(id, revision, { action: 'append', songIds }, options),
    remove: (
      id: string,
      revision: string,
      occurrence: { position: number; songId: string },
      options: PlaylistMutationOptions,
    ) => edit(id, revision, { action: 'remove', occurrence }, options),
    reorder: (
      id: string,
      revision: string,
      order: readonly number[],
      options: PlaylistMutationOptions,
    ) => edit(id, revision, { action: 'reorder', order }, options),
    delete: (
      id: string,
      expectedRevision: string,
      { csrfToken, operationId, signal }: PlaylistMutationOptions,
    ): Promise<PlaylistDeleteResponse> =>
      request(`/${encodeURIComponent(id)}`, decodeDeleteResponse, {
        method: 'DELETE',
        body: { operationId, expectedRevision },
        csrfToken,
        signal,
      }),
  };
}
