import type {
  createMediaFence,
  createMediaPublicationLedger,
  HeldMediaFence,
} from '../metadata/media-fence.js';
import { createRegistrationService, type RegistrationOptions } from './registration-service.js';
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ManagementDatabase } from '../storage/database.js';
import { createDownloader, type Engine } from './downloader.js';
import { createWorkerLedger } from './worker-state.js';
import { createLibraryFileOccupancy } from '../storage/library-file-occupancy.js';
import {
  deferOnContention,
  retryOnContention,
  transientSqliteContention,
} from '../storage/sqlite-contention.js';
import {
  prepareMediaFileKey,
  publishMediaFile,
  resolveFileKey,
  syncMediaDirectory,
} from './file-keys.js';

export interface ImportPublicationProtection {
  fence: ReturnType<typeof createMediaFence>;
  publications: ReturnType<typeof createMediaPublicationLedger>;
  fileIdentity(libraryId: string, key: string): string;
  inspect(key: string): Promise<{ digest: string }>;
}
export interface WorkerOptions {
  mediaProtection?: ImportPublicationProtection;

  database: ManagementDatabase;
  registration?: Omit<RegistrationOptions, 'database' | 'clock'>;
  idleTask?: {
    runOnce(signal: AbortSignal): Promise<boolean>;
    close(): void | Promise<void>;
  };
  clock: () => number;
  musicRoot: string;
  stagingRoot: string;
  libraryRoot: (libraryId: string) => string;
  acquireEngine: (sourceId: string, signal?: AbortSignal) => Promise<Engine>;
  ffprobe: string;
  leaseDurationMs: number;
  timeoutMs: number;
  /** Optional boundary observer; a thrown error suspends work for durable recovery. */
  checkpoint?: (stage: string) => void;
  logger?: (event: Record<string, string>) => void;
}
const failures = new Set([
  'invalid_metadata',
  'invalid_media',
  'file_conflict',
  'invalid_file_key',
  'download_failed',
  'process_aborted',
  'process_output_limit',
  'process_spawn_failed',
  'process_cleanup_failed',
  'publish_failed',
  'publish_uncertain',
  'worker_interrupted',
  'invalid_engine',
]);
/** Ledger writes of the running item; losing one to another process's lock would fail the download. */
const persist = retryOnContention;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

/** One serial worker. Construction is inert; deployment owns engine provision and process activation. */
export function createWorkerRunner(options: WorkerOptions) {
  for (const value of [options.leaseDurationMs, options.timeoutMs])
    if (!Number.isSafeInteger(value) || value < 50 || value > 86_400_000)
      throw new Error('invalid_worker_config');
  resolveFileKey(options.musicRoot, '.worker-root-probe');
  resolveFileKey(options.stagingRoot, '.worker-root-probe');
  if (
    options.musicRoot === options.stagingRoot ||
    options.musicRoot.startsWith(options.stagingRoot + sep) ||
    options.stagingRoot.startsWith(options.musicRoot + sep)
  )
    throw new Error('invalid_worker_config');
  const owner = randomUUID();
  const ledger = createWorkerLedger(
    options.database,
    options.clock,
    owner,
    options.leaseDurationMs,
  );
  const occupancy = createLibraryFileOccupancy(options.database.connection, options.clock);
  const downloader = createDownloader(options);
  const registration = options.registration
    ? createRegistrationService({
        ...options.registration,
        database: options.database,
        clock: options.clock,
        ...(options.mediaProtection ? { mediaProtection: options.mediaProtection } : {}),
      })
    : undefined;
  let busy = false;
  let stopping = false;
  let active: AbortController | undefined;
  const cleanup = async (keys: string[]) => {
    for (const key of keys) {
      // Never enumerate/delete arbitrary root contents or follow a persisted symlink.
      if (!uuid.test(key)) throw new Error('worker_cleanup_failed');
      resolveFileKey(options.stagingRoot, '.worker-root-probe');
      const path = join(options.stagingRoot, key);
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (!stat) {
        await persist(() => ledger.cleaned(key));
        continue;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path)
        throw new Error('worker_cleanup_failed');
      rmSync(path, { recursive: true });
      await persist(() => ledger.cleaned(key));
    }
  };
  const cleanupCompleted = async () => {
    const rows = options.database.connection
      .prepare(
        "SELECT a.staging_key FROM import_attempts a JOIN import_items i ON i.id=a.item_id WHERE a.cleaned_at IS NULL AND i.stage IN ('registering','ready','duplicate','failed','cancelled') AND i.lease_owner IS NULL",
      )
      .all();
    await cleanup(rows.map((row) => String(row.staging_key)));
  };
  const runOnce = async (): Promise<boolean> => {
    if (busy || stopping) return false;
    busy = true;
    let timer: NodeJS.Timeout | undefined;
    let engineLease: Engine | undefined;
    let crashed = false;
    let itemId: string | undefined;
    let finalized = false;
    let publication = false;
    let jobId: string | undefined;
    const checkpoint = (stage: string) => {
      const event: Record<string, string> = { stage };
      if (itemId && uuid.test(itemId)) event.itemId = itemId;
      if (jobId && uuid.test(jobId)) event.jobId = jobId;
      try {
        options.logger?.(event);
      } catch {
        /* Logging cannot change worker state. */
      }
      try {
        options.checkpoint?.(stage);
      } catch (error) {
        crashed = true;
        throw error;
      }
    };
    try {
      await cleanupCompleted();
      // A stop can arrive during that wait; the next download has not started yet.
      if (stopping) return false;
      const claim = ledger.claim();
      if (!claim) {
        active = new AbortController();
        ledger.idle();
        timer = setInterval(
          () => {
            try {
              ledger.idle();
            } catch (error) {
              if (!transientSqliteContention(error)) active?.abort();
            }
          },
          Math.max(10, Math.floor(options.leaseDurationMs / 3)),
        );
        if (registration && (await registration.runOnce(active.signal))) return true;
        return (await options.idleTask?.runOnce(active.signal)) ?? false;
      }
      const { job, item, recovering } = claim;
      itemId = item.id;
      jobId = job.id;
      publication = item.stage === 'publishing';
      active = new AbortController();
      const signal = active.signal;
      const check = () => {
        try {
          ledger.heartbeat(item.id);
        } catch (error) {
          // The lease outlives several heartbeats; the next one renews it.
          if (!transientSqliteContention(error)) throw error;
        }
        if (!publication && (stopping || ledger.imports.getJob(job.id)?.cancelRequestedAt !== null))
          active?.abort();
      };
      check();
      timer = setInterval(
        () => {
          try {
            check();
          } catch {
            active?.abort();
          }
        },
        Math.max(10, Math.min(100, Math.floor(options.leaseDurationMs / 3))),
      );
      checkpoint('claimed');
      if (recovering && !publication) {
        await cleanup(ledger.stagingKeys(item.id));
        await persist(() =>
          ledger.finish(item.id, job.cancelRequestedAt !== null, 'worker_interrupted'),
        );
        finalized = true;
        return true;
      }
      if (!publication && signal.aborted) {
        await cleanup(ledger.stagingKeys(item.id));
        await persist(() =>
          ledger.finish(item.id, job.cancelRequestedAt !== null, 'worker_interrupted'),
        );
        finalized = true;
        return true;
      }
      let intent = ledger.intent(item.id);
      if (!intent) {
        const managed = ledger.findManagedSource(job.libraryId, item.sourceId);
        const existing =
          managed ??
          (job.accountDirectory === undefined
            ? ledger.findSource(job.libraryId, item.sourceId)
            : null);
        if (existing) {
          try {
            await downloader.validateFile(
              options.musicRoot,
              existing.fileKey,
              item.sourceId,
              signal,
            );
          } catch (error) {
            if (managed) ledger.markManagedUnavailable(managed.id);
            throw error;
          }
          ledger.assertOwned(item.id);
          const saved = ledger.newIntent(existing.fileKey, `${randomUUID()}/audio.mp3`, true);
          intent = saved;
          await persist(() => ledger.saveIntent(item.id, saved));
          publication = true;
        } else {
          const stagingKey = randomUUID();
          await persist(() => ledger.startAttempt(item.id, stagingKey));
          mkdirSync(join(options.stagingRoot, stagingKey), { mode: 0o700 });
          const acquisitionTimeout = new AbortController();
          const acquired = await new Promise<Engine>((resolve, reject) => {
            let settled = false;
            const finish = (result: { engine: Engine } | { error: unknown }) => {
              if (settled) {
                if ('engine' in result) result.engine.release?.();
                return;
              }
              settled = true;
              clearTimeout(timeout);
              signal.removeEventListener('abort', abort);
              if ('engine' in result) resolve(result.engine);
              else reject(result.error);
            };
            const abort = () => finish({ error: new Error('worker_interrupted') });
            const timeout = setTimeout(() => {
              acquisitionTimeout.abort();
              abort();
            }, options.timeoutMs);
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted) abort();
            else
              Promise.resolve()
                .then(() =>
                  options.acquireEngine(
                    item.sourceId,
                    AbortSignal.any([signal, acquisitionTimeout.signal]),
                  ),
                )
                .then(
                  (engine) => finish({ engine }),
                  (error) => finish({ error }),
                );
          });
          engineLease = acquired;
          const engine = Object.freeze({
            version: acquired.version,
            executable: acquired.executable,
          });
          await persist(() => ledger.engine(item.id, engine.version));
          signal.throwIfAborted();
          const artifact = await downloader.run(
            item.sourceId,
            engine,
            stagingKey,
            signal,
            async (stage, metadata) => {
              check();
              signal.throwIfAborted();
              await persist(() => ledger.advance(item.id, stage, metadata));
              checkpoint(stage);
            },
          );
          check();
          signal.throwIfAborted();
          const fileKey = prepareMediaFileKey(options.musicRoot, {
            relativeRoot: options.libraryRoot(job.libraryId),
            ...(job.accountDirectory === undefined
              ? {}
              : { accountDirectory: job.accountDirectory }),
            channelName: artifact.metadata.channel,
            channelId: artifact.metadata.channelId,
            title: artifact.metadata.title,
            videoId: item.sourceId,
          });
          // Existing exact files are verified before recording whether this is a duplicate.
          const target = resolveFileKey(options.musicRoot, fileKey);
          const exists =
            job.accountDirectory === undefined &&
            Boolean(lstatSync(target, { throwIfNoEntry: false }));
          if (exists)
            await downloader.validateFile(options.musicRoot, fileKey, item.sourceId, signal);
          check();
          signal.throwIfAborted();
          const saved = ledger.newIntent(fileKey, artifact.fileKey, exists);
          intent = saved;
          await persist(() => ledger.saveIntent(item.id, saved));
          publication = true;
        }
        checkpoint('intent');
      }
      const finalIntent = intent;
      const publishAndRecord = async (held?: HeldMediaFence) => {
        const protection = options.mediaProtection;
        const publicationFence =
          held && protection
            ? protection.publications.begin(held.fileIdentity, held.nonce)
            : undefined;
        if (publicationFence && protection)
          protection.publications.assertAvailable(publicationFence.fileIdentity);
        ledger.assertOwned(item.id);
        const existingTarget = lstatSync(resolveFileKey(options.musicRoot, finalIntent.fileKey), {
          throwIfNoEntry: false,
          bigint: true,
        });
        const recovered =
          job.accountDirectory !== undefined &&
          existingTarget &&
          ledger.ownsPublishedFile(item.id, existingTarget);
        if (recovered) {
          await downloader.validateFile(
            options.musicRoot,
            finalIntent.fileKey,
            item.sourceId,
            signal,
          );
          syncMediaDirectory(options.musicRoot, finalIntent.fileKey);
        }
        let result: 'published' | 'duplicate_candidate';
        if (finalIntent.disposition === 'duplicate') {
          await downloader.validateFile(
            options.musicRoot,
            finalIntent.fileKey,
            item.sourceId,
            signal,
          );
          result = 'duplicate_candidate';
        } else if (recovered) result = 'published';
        else
          result = await publishMediaFile({
            replaceExisting: job.accountDirectory !== undefined,
            commit: (publish) => {
              if (held && publicationFence && options.mediaProtection) {
                held.assertHeld();
                options.database.transaction(() => {
                  options.mediaProtection!.publications.validate(publicationFence!);
                  options.mediaProtection!.publications.assertAvailable(
                    publicationFence!.fileIdentity,
                  );
                  options.mediaProtection!.publications.dirty(publicationFence!, item.id);
                });
                publish();
                return;
              }
              options.database.transaction(() => {
                if (occupancy.metadataWorkAt(job.libraryId, finalIntent.fileKey).length)
                  throw new Error('file_busy');
                publish();
              });
            },
            musicRoot: options.musicRoot,
            stagingRoot: options.stagingRoot,
            stagedFileKey: finalIntent.stagingKey,
            pendingToken: finalIntent.eventId,
            commitIdentity: (identity) => ledger.recordIdentity(item.id, identity),
            checkpoint,
            fileKey: finalIntent.fileKey,
            videoId: item.sourceId,
            inspectAudio: (file) => downloader.inspectAudio(file, signal),
            beforeCommit: () => {
              ledger.assertOwned(item.id);
              signal.throwIfAborted();
            },
          });
        if (held && publicationFence && options.mediaProtection) {
          const observed = await options.mediaProtection.inspect(finalIntent.fileKey);
          await held.validate();
          const { publications } = options.mediaProtection;
          await persist(() =>
            publications.recordMediaPublication(publicationFence, observed.digest),
          );
        }
        checkpoint('published');
        ledger.assertOwned(item.id);
        // New durable intent + verified exact file on recovery is the same publication receipt.
        const identity = lstatSync(resolveFileKey(options.musicRoot, finalIntent.fileKey), {
          bigint: true,
        });
        const duplicate =
          finalIntent.disposition === 'duplicate' ||
          (result === 'duplicate_candidate' && !ledger.ownsPublishedFile(item.id, identity));
        await persist(() => ledger.complete(item.id, duplicate));
        finalized = true;
        checkpoint('recorded');
      };
      if (options.mediaProtection) {
        await options.mediaProtection.fence.withMediaFence(
          options.mediaProtection.fileIdentity(job.libraryId, finalIntent.fileKey),
          recovering ? 'recover' : 'publish',
          publishAndRecord,
        );
      } else await publishAndRecord();
      return true;
    } catch (error) {
      if (crashed) throw error;
      const failure =
        error instanceof Error && failures.has(error.message) ? error.message : 'download_failed';
      const mustWait =
        publication &&
        ((error instanceof Error && error.message === 'file_busy') ||
          transientSqliteContention(error));
      const report = (event: Record<string, string>) => {
        try {
          options.logger?.(event);
        } catch {
          /* Logger isolation. */
        }
      };
      if (itemId) {
        ledger.assertOwned(itemId);
        const cancelled =
          jobId !== undefined && ledger.imports.getJob(jobId)?.cancelRequestedAt !== null;
        // Any uncertainty after intent remains recoverable; never delete a possibly published file.
        const intent = ledger.intent(itemId);
        const definitelyUnpublished =
          publication &&
          intent !== null &&
          !lstatSync(resolveFileKey(options.musicRoot, intent.fileKey), {
            throwIfNoEntry: false,
          }) &&
          failure !== 'publish_uncertain';
        if (!publication || (definitelyUnpublished && (!mustWait || cancelled))) {
          const id = itemId;
          await cleanup(ledger.stagingKeys(id));
          await persist(() => ledger.finish(id, cancelled, failure));
          finalized = true;
          report({ stage: 'failed', failureCode: failure });
        } else {
          const id = itemId;
          await persist(() => ledger.wait(id));
          report({ stage: 'waiting' });
        }
      } else report({ stage: 'failed', failureCode: failure });
      return itemId !== undefined;
    } finally {
      if (timer) clearInterval(timer);
      active = undefined;
      try {
        if (!crashed && finalized && itemId) await cleanup(ledger.stagingKeys(itemId));
      } finally {
        try {
          engineLease?.release?.();
        } finally {
          busy = false;
          await persist(() => ledger.stop());
        }
      }
    }
  };
  return {
    runOnce,
    async run(signal: AbortSignal) {
      const stop = () => {
        stopping = true;
        active?.abort();
      };
      // Only the explicitly started worker loop owns this temporary listener.
      process.on('SIGTERM', stop);
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      try {
        while (!stopping) {
          const worked = await deferOnContention(async () => {
            if (await runOnce()) return true;
            ledger.idle();
            return false;
          });
          if (!worked) await delay(50, undefined, { signal }).catch(() => {});
        }
      } finally {
        process.off('SIGTERM', stop);
        signal.removeEventListener('abort', stop);
        await options.idleTask?.close();
        await persist(() => ledger.stop());
      }
    },
  };
}
