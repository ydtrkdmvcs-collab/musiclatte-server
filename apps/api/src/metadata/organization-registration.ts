import { posix } from 'node:path';
import { checkGonicProjection } from './gonic-projection.js';
import type { MetadataTagSnapshot } from './helper-client.js';
import type { ManagementDatabase } from '../storage/database.js';
import type { OrganizationClaim } from '../storage/organization-repository.js';
import type { SubsonicClient } from '../subsonic/client.js';
import { createLibraryVisibility, type FindSong } from '../subsonic/library-visibility.js';

interface RegistrationRepositoryPort {
  transition(
    input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
      stage: 'scanning';
    },
  ): unknown;
  resumeRecovery(
    input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
      stage: 'scanning';
    },
  ): unknown;
  rebindCurrent(
    input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
      newTrackId: string;
      targetFileIdentity: string;
      albumId?: string;
      artistId?: string;
    },
  ): { trackRef: string | null };
  completeRegistration(
    input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
      newTrackId: string;
    },
  ): unknown;
}

export function createOrganizationRegistration(options: {
  database: ManagementDatabase;
  clock(): number;
  timeoutMs: number;
  pollMs: number;
  retryMs: number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
  scanClient: Pick<
    SubsonicClient,
    'getScanStatus' | 'startScan' | 'indexes' | 'registrationDirectory' | 'recentSong'
  >;
  libraries: readonly { id: string; musicFolderId: string; relativeRoot: string }[];
  repository: RegistrationRepositoryPort;
  inspect(
    key: string,
    signal?: AbortSignal,
  ): Promise<{ snapshot: MetadataTagSnapshot; audioIdentity: string }>;
  sourceAbsent(key: string, signal?: AbortSignal): Promise<boolean>;
  fileIdentity(libraryId: string, key: string): string;
  revision(libraryId: string, key: string, digest: string): string;
  reconcile(trackRef: string, snapshot: MetadataTagSnapshot, revision: string): unknown;
}) {
  const visibility = createLibraryVisibility(options);
  const fence = (claim: OrganizationClaim) => ({
    itemId: claim.itemId,
    workerId: claim.workerId,
    generation: claim.generation,
  });
  return {
    /** A scan is possible now. Without one a moved file cannot become visible. */
    available: visibility.available,
    async process(claim: OrganizationClaim, external?: AbortSignal) {
      const recovering = claim.stage === 'recovery_required';
      if (!recovering && claim.stage !== 'moved') throw new Error('invalid_transition');
      if (recovering) options.repository.resumeRecovery({ ...fence(claim), stage: 'scanning' });
      else options.repository.transition({ ...fence(claim), stage: 'scanning' });
      const library = options.libraries.find((entry) => entry.id === claim.libraryId);
      if (!library) throw new Error('registration_path');
      const turn = visibility.turn({ expired: 'registration_timeout', signal: external });
      const { signal } = turn;
      const register = async (find: FindSong) => {
        const newTrackId = await find(library, claim.targetKey);
        if (newTrackId === undefined) return false;
        const current = await options.scanClient.recentSong(newTrackId, { signal });
        if (
          current.song.id !== newTrackId ||
          current.song.isDir ||
          current.path !== claim.targetKey ||
          !(await options.sourceAbsent(claim.sourceKey, signal))
        )
          throw new Error('registration_path');
        const inspected = await options.inspect(claim.targetKey, signal);
        if (inspected.audioIdentity !== claim.audioIdentity) throw new Error('audio_mismatch');
        // The path plan chose the folder and gonic may prefer an original release year.
        const { mismatched } = checkGonicProjection(inspected.snapshot, current.song, {
          fields: ['title', 'artist', 'album', 'trackNumber', 'genre'],
          filename: posix.basename(claim.targetKey),
          album: 'same_folder',
        });
        if (mismatched.length) throw new Error('projection_mismatch');
        turn.assertOwned();
        const targetFileIdentity = options.fileIdentity(claim.libraryId, claim.targetKey);
        const revision = options.revision(
          claim.libraryId,
          claim.targetKey,
          inspected.snapshot.fullDigest,
        );
        const rebound = options.repository.rebindCurrent({
          ...fence(claim),
          newTrackId,
          targetFileIdentity,
          ...(current.song.albumId ? { albumId: current.song.albumId } : {}),
          ...(current.song.artistId ? { artistId: current.song.artistId } : {}),
        });
        if (rebound.trackRef) options.reconcile(rebound.trackRef, inspected.snapshot, revision);
        options.repository.completeRegistration({ ...fence(claim), newTrackId });
        return true;
      };
      try {
        // An earlier attempt may have scanned already.
        if (!recovering || !(await turn.look(register))) {
          if (!turn.acquire()) throw new Error('registration_pending');
          await turn.scanUntil(register);
        }
        turn.release(false);
      } catch (cause) {
        turn.release(true);
        throw cause;
      }
    },
  };
}
