import { createLibraryFileDeletions } from './library-file-deletions.js';
import type { ManagementDatabase } from '../storage/database.js';
import type { SubsonicClient } from '../subsonic/client.js';
import { SubsonicError } from '../subsonic/errors.js';
import { createScanCoordinator } from '../subsonic/scan-coordinator.js';
import { createExactPathLookup } from '../subsonic/exact-path-lookup.js';
import type { MetadataPolicy } from './policy.js';
import type { createMediaFence } from './media-fence.js';
import type { createMetadataFileAccess } from './file-access.js';

export function createLibraryFileDeletionWorker(options: {
  database: ManagementDatabase;
  clock(): number;
  policy: MetadataPolicy;
  scanClient: Pick<SubsonicClient, 'getSong' | 'startScan' | 'getScanStatus'>;
  account(sessionId: string): SubsonicClient | null;
  fileAccess: Pick<ReturnType<typeof createMetadataFileAccess>, 'deleteFile' | 'identify'>;
  fileIdentity(libraryId: string, key: string): string;
  fence?: ReturnType<typeof createMediaFence> | undefined;
}) {
  const jobs = createLibraryFileDeletions(options);
  const scan = createScanCoordinator({ ...options, timeoutMs: 10000, retryMs: 3000 });
  return async function cycle(signal: AbortSignal) {
    const job = jobs.next();
    if (!job || signal.aborted) return false;
    const library = options.policy.libraries.find((l) => l.id === job.library_id);
    let currentJob = job;
    try {
      if (
        !library ||
        library.writeProfile !== 'exclusive' ||
        !job.file_key.startsWith(library.relativeRoot + '/')
      )
        throw new Error('revision_conflict');
      const authorize = async () => {
        const client = options.account(job.session_id);
        if (
          !client ||
          !(await client.currentUser({ signal })).adminRole ||
          !(await client.folders({ signal })).some((f) => f.id === library.musicFolderId)
        )
          throw new Error('revision_conflict');
        const found = await createExactPathLookup(client, {
          signal,
          assertOwned: () => signal.throwIfAborted(),
        })(library, job.file_key);
        if (found !== job.track_id) throw new Error('revision_conflict');
      };
      if (job.state === 'queued') {
        await authorize();
        jobs.beginCapture(job);
      } else if (job.state === 'capturing' || job.state === 'moving' || job.state === 'captured') {
        const identity = options.fileIdentity(job.library_id, job.file_key);
        const work = async () => {
          const expected = JSON.parse(job.identity_json);
          if (job.state === 'capturing' || job.state === 'moving') {
            if (
              job.state === 'capturing' ||
              !(await options.fileAccess.deleteFile(
                'captured',
                job.file_key,
                job.id,
                expected,
                signal,
              ))
            ) {
              jobs.assertIdle(job, identity);
              await authorize();
              currentJob = jobs.reserveCapture(job, identity);
              await options.fileAccess.deleteFile(
                'capture',
                job.file_key,
                job.id,
                expected,
                signal,
              );
            }
            jobs.finishCapture(currentJob);
          } else {
            await options.fileAccess.deleteFile('discard', job.file_key, job.id, expected, signal);
            jobs.beginScan(job);
          }
        };
        if (options.fence) await options.fence.withMediaFence(identity, 'publish', work);
        else await work();
      } else {
        if (!scan.acquire(job.id)) throw new Error('scan_pending');
        try {
          if ((await options.scanClient.getScanStatus({ signal })).scanning)
            throw new Error('scan_pending');
          if (job.scan_requested) {
            try {
              await options.scanClient.getSong(job.track_id, { signal });
            } catch (error) {
              if (!(error instanceof SubsonicError && error.kind === 'not_found')) throw error;
              jobs.observeIndex(job, { found: false });
              return true;
            }
            // Gonic can keep a track ID when another inode appears before its scan.
            // Close the original generation and check timestamped stars as each owner returns.
            let current: string[] | undefined;
            try {
              current = await options.fileAccess.identify(job.file_key, signal);
            } catch (error) {
              if (!(error instanceof Error && error.message === 'file_unavailable')) throw error;
            }
            if (jobs.observeIndex(job, { found: true, identity: current })) return true;
          }
          await options.scanClient.startScan({ signal });
          jobs.scanRequested(job);
        } finally {
          scan.release(job.id, false);
        }
      }
    } catch (error) {
      if (signal.aborted) return false;
      jobs.failed(currentJob, error);
    }
    return true;
  };
}
