import { lstatSync } from 'node:fs';
import {
  createExternalWatchRepository,
  type ExternalFileFingerprint,
} from '../storage/external-watch-repository.js';
import { resolveFileKey } from './file-keys.js';
import {
  createRegistrationCycle,
  RegistrationFailure,
  type RegistrationCycleOptions,
  type RegistrationWorkSource,
} from './registration-cycle.js';

function fingerprint(path: string): ExternalFileFingerprint {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink())
    throw new RegistrationFailure('registration_conflict');
  return {
    device: stat.dev.toString(),
    inode: stat.ino.toString(),
    size: stat.size.toString(),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    linkCount: Number(stat.nlink),
  };
}

export interface ExternalRegistrationOptions extends RegistrationCycleOptions {
  musicRoot: string;
}
export function createExternalRegistrationService(options: ExternalRegistrationOptions) {
  const { database } = options;
  const db = database.connection;
  const cycle = createRegistrationCycle(options, 'external_registration');
  const repository = createExternalWatchRepository({ database, clock: cycle.now });
  type Observation = ReturnType<typeof repository.claimObservations>[number];
  const work: RegistrationWorkSource<Observation> = {
    claim({ owner, at, durationMs, acquire }) {
      const acquired = database.transaction(() => {
        const importPending = db
          .prepare(
            `SELECT 1 FROM import_items i
           LEFT JOIN registration_attempts r ON r.item_id=i.id
           WHERE i.stage='registering'
             AND (i.lease_owner IS NULL OR i.lease_expires_at<=?)
             AND coalesce(r.next_attempt_at,0)<=?
           LIMIT 1`,
          )
          .get(at, at);
        return !importPending && acquire();
      });
      if (!acquired) return [];
      return repository.claimObservations({
        workerId: owner,
        leaseDurationMs: durationMs,
        states: ['registering'],
        limit: 50,
      });
    },
    complete(observation, songId, owner, owned) {
      const verifyFile = () => {
        owned();
        try {
          const path = resolveFileKey(options.musicRoot, observation.relativeFileKey);
          if (JSON.stringify(fingerprint(path)) !== JSON.stringify(observation.fingerprint))
            throw new Error();
        } catch {
          throw new RegistrationFailure('registration_conflict');
        }
      };
      verifyFile();
      try {
        repository.completeRegistration({
          libraryId: observation.libraryId,
          relativeFileKey: observation.relativeFileKey,
          workerId: owner,
          generation: observation.generation,
          fingerprint: observation.fingerprint!,
          eventId: observation.eventId!,
          mediaLinkId: observation.mediaLinkId!,
          songId,
          verifyFile,
        });
      } catch (error) {
        if (error instanceof Error && error.message === 'External registration conflict')
          throw new RegistrationFailure('registration_conflict');
        throw error;
      }
    },
    retry(observation, owner, failureCode, nextAttemptAt) {
      try {
        repository.retryRegistration({
          libraryId: observation.libraryId,
          relativeFileKey: observation.relativeFileKey,
          workerId: owner,
          generation: observation.generation,
          failureCode,
          nextAttemptAt,
        });
      } catch (error) {
        if (!(error instanceof Error && error.message === 'External observation lease lost'))
          throw error;
      }
    },
  };
  const runOnce = async (external?: AbortSignal) => {
    const items = await cycle.run(work, external);
    return items.length > 0;
  };
  return { runOnce };
}
