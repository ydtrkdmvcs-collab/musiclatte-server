import type {
  FavoriteSongResponse,
  FavoriteSongSetRequest,
  FavoriteSongsResponse,
} from '@musiclatte/contracts';
import type { VerifiedSession } from '../auth/authenticated-request.js';
import { ApiError, libraryError, type SessionService } from '../auth/session-service.js';

export function createFavoritesService(service: SessionService) {
  async function read(
    verified: VerifiedSession,
    signal: AbortSignal,
  ): Promise<FavoriteSongsResponse> {
    try {
      return {
        schemaVersion: 1,
        songs: await verified.upstream.getStarred2({ signal }),
      };
    } catch (error) {
      return service.rejectUpstream(libraryError(error), verified.session.raw);
    }
  }

  async function set(
    verified: VerifiedSession,
    id: string,
    request: FavoriteSongSetRequest,
    signal: AbortSignal,
  ): Promise<FavoriteSongResponse> {
    try {
      if (request.starred) await verified.upstream.starSong(id, { signal });
      else await verified.upstream.unstarSong(id, { signal });

      const song = (await verified.upstream.getStarred2({ signal })).find(
        (entry) => !entry.isDir && entry.id === id,
      );
      if (request.starred) {
        if (!song) throw new ApiError(404, 'not_found');
        return { schemaVersion: 1, id, starred: true, song };
      }
      if (song) throw new ApiError(409, 'outcome_unknown');
      return { schemaVersion: 1, id, starred: false };
    } catch (error) {
      return service.rejectUpstream(libraryError(error), verified.session.raw);
    }
  }

  return { read, set };
}
