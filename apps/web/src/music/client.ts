import {
  isLibraryFileDeletion,
  type LibraryFileDeletion,
  type MusicAlbum,
  type MusicArtist,
  type MusicDirectory,
  type MusicEntry,
  type MusicFolder,
  type MusicIndexes,
  type MusicSearchResult,
} from '@musiclatte/contracts';
import { ApiError, requestJson } from '../api/request';
import { hasOnlyEntryFields, isMusicEntry } from './entry';
import { pageOffset, type MusicRoute } from './queries';
export type LibraryData =
  | { kind: 'folders'; folders: MusicFolder[] }
  | { kind: 'indexes'; indexes: MusicIndexes }
  | { kind: 'folder'; directory: MusicDirectory }
  | { kind: 'search'; result: MusicSearchResult }
  | { kind: 'artist'; artist: MusicArtist }
  | { kind: 'album'; album: MusicAlbum };
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
function strings(value: Record<string, unknown>, keys: string[]) {
  return keys.every((key) => typeof value[key] === 'string');
}
function list<T>(value: unknown, check: (item: unknown) => item is T): value is T[] {
  return Array.isArray(value) && value.every(check);
}
function folder(value: unknown): value is MusicFolder {
  return record(value) && strings(value, ['id', 'name']);
}
function album(value: unknown): value is MusicAlbum {
  return (
    folder(value) &&
    record(value) &&
    list(value.song, isMusicEntry) &&
    ['artist', 'artistId'].every(
      (key) => value[key] === undefined || typeof value[key] === 'string',
    )
  );
}
function artist(value: unknown): value is MusicArtist {
  return folder(value) && record(value) && list(value.album, album);
}
function decode(value: unknown, kind: MusicRoute['kind']): LibraryData {
  if (record(value) && value.schemaVersion === 1) {
    if (kind === 'folders') {
      if (list(value.folders, folder)) return { kind: 'folders', folders: value.folders };
      const indexes = value.indexes;
      if (
        record(indexes) &&
        Array.isArray(indexes.index) &&
        indexes.index.every(
          (group) => record(group) && typeof group.name === 'string' && list(group.artist, artist),
        )
      )
        return {
          kind: 'indexes',
          indexes: {
            index: indexes.index.map((group) => ({
              name: String(group.name),
              artist: group.artist.filter(artist),
            })),
          },
        };
    }
    if (
      kind === 'folder' &&
      folder(value.directory) &&
      record(value.directory) &&
      list(value.directory.child, isMusicEntry) &&
      (value.directory.parent === undefined || typeof value.directory.parent === 'string')
    )
      return {
        kind: 'folder',
        directory: {
          id: value.directory.id,
          name: value.directory.name,
          child: value.directory.child,
          ...(typeof value.directory.parent === 'string' ? { parent: value.directory.parent } : {}),
        },
      };
    if (kind === 'artist' && artist(value.artist)) return { kind: 'artist', artist: value.artist };
    if (kind === 'album' && album(value.album)) return { kind: 'album', album: value.album };
    const result = value.result;
    if (
      kind === 'search' &&
      record(result) &&
      list(result.song, isMusicEntry) &&
      list(result.artist, artist) &&
      list(result.album, album)
    )
      return {
        kind: 'search',
        result: { song: result.song, artist: result.artist, album: result.album },
      };
  }
  throw new ApiError('internal_error');
}
export type { LibraryFileDeletion } from '@musiclatte/contracts';
function deletion(value: unknown): LibraryFileDeletion {
  if (!isLibraryFileDeletion(value)) throw new ApiError('internal_error');
  return { id: value.id, state: value.state };
}
export function createMusicClient({
  fetcher = fetch,
  apiOrigin = '',
}: { fetcher?: typeof fetch; apiOrigin?: string } = {}) {
  const get = (path: string, signal: AbortSignal): Promise<unknown> =>
    requestJson(fetcher, `${apiOrigin}/api/v1/${path}`, (value) => value, { signal });
  return {
    async deletionPreview(id: string, signal: AbortSignal) {
      const v = await get(`tracks/${encodeURIComponent(id)}/deletion-preview`, signal);
      if (
        !record(v) ||
        v.schemaVersion !== 1 ||
        v.trackId !== id ||
        typeof v.title !== 'string' ||
        typeof v.filename !== 'string' ||
        typeof v.revision !== 'string' ||
        !v.filename ||
        !v.revision
      )
        throw new ApiError('internal_error');
      return { title: v.title, filename: v.filename, revision: v.revision };
    },
    async deleteFile(id: string, revision: string, csrf: string, signal: AbortSignal) {
      return requestJson(
        fetcher,
        `${apiOrigin}/api/v1/tracks/${encodeURIComponent(id)}/file-deletion`,
        deletion,
        { method: 'POST', body: { revision }, csrfToken: csrf, signal },
      );
    },
    async deletionStatus(id: string, signal: AbortSignal) {
      const job = deletion(await get(`file-deletions/${encodeURIComponent(id)}`, signal));
      if (job.id !== id) throw new ApiError('internal_error');
      return job;
    },
    async song(id: string, signal: AbortSignal): Promise<MusicEntry> {
      const value = await get(`music/songs/${encodeURIComponent(id)}`, signal);
      if (
        !record(value) ||
        Object.keys(value).sort().join(',') !== 'schemaVersion,song' ||
        value.schemaVersion !== 1 ||
        !isMusicEntry(value.song) ||
        value.song.id !== id ||
        value.song.isDir ||
        !hasOnlyEntryFields(value.song)
      )
        throw new ApiError('internal_error');
      return value.song;
    },
    async read(route: MusicRoute, signal: AbortSignal): Promise<LibraryData> {
      const params = new URLSearchParams();
      let path = 'folders';
      if (route.kind === 'folders') {
        const id = route.query.get('musicFolderId');
        if (id) params.set('musicFolderId', id);
      } else if (route.kind === 'search') {
        path = 'search';
        params.set('q', route.query.get('q') ?? '');
        const scope = route.query.get('musicFolderId');
        if (scope) params.set('musicFolderId', scope);
        for (const kind of ['artist', 'album', 'song'] as const) {
          params.set(`${kind}Count`, '20');
          params.set(`${kind}Offset`, String(pageOffset(route.query, kind)));
        }
      } else
        path = `${{ folder: 'folders', artist: 'artists', album: 'albums' }[route.kind]}/${encodeURIComponent(route.id!)}`;
      return decode(
        await get(`music/${path}${params.size ? `?${params}` : ''}`, signal),
        route.kind,
      );
    },
  };
}
export type MusicClient = ReturnType<typeof createMusicClient>;
