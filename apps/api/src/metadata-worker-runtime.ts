import { createLibraryFileDeletionWorker } from './metadata/library-file-deletion-worker.js';
import { readAutomationConfig } from './automation/config.js';
import { configuredMediaFence, createCurationScheduler } from './curation/runtime.js';
import { createMediaPublicationLedger } from './metadata/media-fence.js';
import { createBackupPreviewIndexer } from './metadata/backup-preview.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { loadKey } from './security/key-store.js';
import { createCredentialVault } from './security/credential-vault.js';
import { openDatabase, validateSchema } from './storage/database.js';
import { createSessionRepository } from './storage/session-repository.js';
import { createMetadataRepository } from './storage/metadata-repository.js';
import { createMetadataFileStore } from './metadata/file-store.js';
import { createMetadataHelper } from './metadata/helper-client.js';
import { createMetadataWorker, type MetadataWork } from './metadata/worker.js';
import { createMetadataReflector } from './metadata/reflection.js';
import { createGonicCoverCache } from './metadata/gonic-cover-cache.js';
import { createMetadataRevision } from './metadata/revision.js';
import { metadataVerifiedProfile } from './metadata/api-config.js';
import { createMetadataCoverVerifier } from './metadata/cover-verifier.js';
import { metadataSelfTest } from './metadata/self-test.js';
import {
  metadataDirectory,
  readMetadataWorkerConfig,
  type MetadataEnvironment,
} from './metadata/runtime-config.js';
import { createSubsonicClient } from './subsonic/client.js';
import { createAuthSigner } from './auth/session-service.js';
import { createAcceptedWorkAccess } from './metadata/accepted-work-access.js';
import { createMetadataJobAuthorizer } from './auth/metadata-job-authorizer.js';
import { createOrganizationRepository } from './storage/organization-repository.js';
import {
  deferOnContention,
  retryOnContention,
  transientSqliteContention,
} from './storage/sqlite-contention.js';
import { createOrganizationFileStore } from './metadata/organization-file-store.js';
import { createOrganizationRun } from './metadata/organization-run.js';
import { createOrganizationWorker } from './metadata/organization-worker.js';
import { captureMetadataReferences } from './metadata/reference-check.js';
import { createMetadataFileAccess } from './metadata/file-access.js';
import { createOrganizationRegistration } from './metadata/organization-registration.js';
import { createReferenceMigration } from './metadata/reference-migration.js';
import { createCurationRepository } from './storage/curation-repository.js';
import { curationSnapshot, reconcileVerifiedSnapshot } from './curation/reconciliation.js';
import type { MetadataPatch } from '@musiclatte/contracts';

export { readMetadataWorkerConfig } from './metadata/runtime-config.js';

export function metadataWorkerCoverUploadId(patch: MetadataPatch): string | undefined {
  return patch.cover?.op === 'set' || patch.cover?.op === 'replaceAll'
    ? patch.cover.uploadId
    : undefined;
}

export function createMetadataScheduler(tasks: {
  recover(signal: AbortSignal): Promise<boolean>;
  organize?(signal: AbortSignal): Promise<boolean>;
  file(signal: AbortSignal): Promise<boolean>;
  reflect(signal: AbortSignal): Promise<boolean>;
  inventory?(signal: AbortSignal): Promise<boolean>;
}) {
  let running = false;
  return {
    async cycle(signal: AbortSignal): Promise<boolean> {
      if (running || signal.aborted) return false;
      running = true;
      let worked = false;
      try {
        for (const work of [
          tasks.recover,
          ...(tasks.organize ? [tasks.organize] : []),
          tasks.file,
          tasks.reflect,
          ...(tasks.inventory ? [tasks.inventory] : []),
        ]) {
          if (signal.aborted) break;
          worked = (await deferOnContention(() => work(signal))) || worked;
        }
        return worked;
      } finally {
        running = false;
      }
    },
  };
}

/** Read-only health inspection cannot initialize keys, execute tools, or refresh its own receipt. */
export function metadataWorkerHealth(env: MetadataEnvironment, now = Date.now()): boolean {
  let db: DatabaseSync | undefined;
  try {
    if (env.METADATA_ENABLED !== 'true') return false;
    const management = metadataDirectory(env.MANAGEMENT_DIRECTORY, true, false);
    metadataDirectory(env.METADATA_DATA_ROOT, true);
    metadataDirectory(env.METADATA_UPLOAD_ROOT, true);
    const path = join(management, 'management.sqlite');
    if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) return false;
    db = new DatabaseSync(path, { readOnly: true, timeout: 100 });
    validateSchema(db);
    const row = db
      .prepare('SELECT status,heartbeat_at FROM metadata_worker_state WHERE singleton=1')
      .get();
    const age = typeof row?.heartbeat_at === 'number' ? now - row.heartbeat_at : -1;
    return !!row && ['idle', 'working'].includes(String(row.status)) && age >= 0 && age < 30000;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/** Organization health is published only when the shared worker and organization policy are live. */
export function metadataOrganizationWorkerHealth(
  env: MetadataEnvironment,
  now = Date.now(),
): boolean {
  try {
    const automation = readAutomationConfig(env);
    return automation.enabled && !!automation.organization && metadataWorkerHealth(env, now);
  } catch {
    return false;
  }
}

export async function runMetadataWorker(env: MetadataEnvironment, external: AbortSignal) {
  const config = readMetadataWorkerConfig(env);
  if (!config.enabled) return;
  if (process.versions.node !== '24.20.0' || env.METADATA_WRITE_PROFILE !== metadataVerifiedProfile)
    throw new Error('unsupported_metadata_profile');
  const automation = readAutomationConfig(env);
  const fence =
    automation.enabled && (automation.curation || automation.organization)
      ? configuredMediaFence(env, { ...config, timeoutMs: config.policy.limits.timeoutMs }, [
          config.privateRoot,
          config.uploadRoot,
        ])
      : undefined;
  const key = loadKey(config.keyPath);
  const database = openDatabase(config.management);
  const db = database.connection;
  const stop = new AbortController();
  const signal = AbortSignal.any([external, stop.signal]);
  const workerId = randomUUID();
  let timer: ReturnType<typeof setInterval> | undefined;
  let healthy = false;
  let owns = false;
  const heartbeat = () => {
    const active = db
      .prepare('SELECT item_id FROM metadata_file_locks WHERE owner=? AND expires_at>? LIMIT 1')
      .get(workerId, Date.now());
    const result = db
      .prepare(
        'UPDATE metadata_worker_state SET status=?,heartbeat_at=?,active_item_id=? WHERE singleton=1 AND worker_id=?',
      )
      .run(
        healthy ? (active ? 'working' : 'idle') : 'unhealthy',
        Date.now(),
        healthy && active ? String(active.item_id) : null,
        workerId,
      );
    if (Number(result.changes) !== 1) {
      stop.abort();
      throw new Error('worker_interrupted');
    }
  };
  try {
    database.transaction(() => {
      const row = db
        .prepare('SELECT worker_id,heartbeat_at FROM metadata_worker_state WHERE singleton=1')
        .get()!;
      if (row.worker_id !== null && Number(row.heartbeat_at) > Date.now() - 30000)
        throw new Error('metadata_worker_busy');
      db.prepare(
        "UPDATE metadata_worker_state SET worker_id=?,status='unhealthy',heartbeat_at=?,active_item_id=NULL WHERE singleton=1",
      ).run(workerId, Date.now());
      owns = true;
    });
    timer = setInterval(() => {
      try {
        heartbeat();
      } catch (error) {
        if (!transientSqliteContention(error)) stop.abort();
      }
    }, 1000);
    const helper = createMetadataHelper({
      musicRoot: config.musicRoot,
      python: config.python,
      helperPath: join(dirname(config.helperPath), 'metadata.py'),
      ffmpeg: config.ffmpeg,
      ffprobe: config.ffprobe,
      maxFileBytes: config.policy.limits.maxFileBytes,
      timeoutMs: config.policy.limits.timeoutMs,
    });
    const fileStore = createMetadataFileStore({
      ...(fence
        ? {
            lockRoot: env.MEDIA_FENCE_ROOT!,
            publications: createMediaPublicationLedger(database, Date.now),
          }
        : {}),
      ...config,
      helperPath: config.transactionHelper,
      timeoutMs: config.policy.limits.timeoutMs,
      maxFileBytes: config.policy.limits.maxFileBytes,
    });
    await metadataSelfTest(config, signal);
    const salt = randomBytes(16).toString('hex');
    const scanClient = createSubsonicClient({
      upstream: config.upstream,
      timeoutMs: 5000,
      proof: {
        username: config.credential.username,
        s: salt,
        t: createHash('md5')
          .update(config.credential.password + salt)
          .digest('hex'),
      },
    });
    const ping = await scanClient.ping({ signal });
    if (
      ping.serverType !== 'gonic' ||
      ping.serverVersion?.replace(/^v/, '') !== '0.22.0' ||
      !(await scanClient.currentUser({ signal })).adminRole
    )
      throw new Error('unsupported_metadata_profile');
    const sessions = createSessionRepository({
      database,
      vault: createCredentialVault(key),
      maxAgeMs: 1,
      clock: Date.now,
    });
    const repository = createMetadataRepository({ database, clock: Date.now });
    const revisions = createMetadataRevision(key);
    const grants = createMetadataJobAuthorizer({ database, vault: createCredentialVault(key) });
    const publications = createMediaPublicationLedger(database, Date.now);
    const fileAccess = createMetadataFileAccess({
      musicRoot: config.musicRoot,
      python: config.python,
      helperPath: join(dirname(config.helperPath), 'file_access.py'),
      timeoutMs: config.policy.limits.timeoutMs,
      maxFileBytes: config.policy.limits.maxFileBytes,
    });
    const organizationPolicy = automation.enabled ? automation.organization : undefined;
    const sign = createAuthSigner(key);
    const access = createAcceptedWorkAccess({
      database,
      policy: config.policy,
      organizationAccounts: organizationPolicy?.accounts,
      sessions,
      grants,
      connect: (proof) =>
        createSubsonicClient({ upstream: config.upstream, timeoutMs: 5000, proof }),
      identityKey: (instanceId, username) =>
        Buffer.from(
          sign('metadata-identity', JSON.stringify([instanceId, username])),
          'base64url',
        ).toString('hex'),
      fileIdentity: (libraryId, relativeFileKey) =>
        revisions.fileIdentity({ libraryId, relativeFileKey }),
      signal,
    });
    const deleteLibraryFile = createLibraryFileDeletionWorker({
      database,
      clock: Date.now,
      policy: config.policy,
      scanClient,
      fileAccess,
      fence,
      fileIdentity: (libraryId, relativeFileKey) =>
        revisions.fileIdentity({ libraryId, relativeFileKey }),
      authorize: access.deletion,
    });
    const authorize = async (work: MetadataWork) => {
      const { library } = await access.writeEdit(work);
      let cover;
      const coverUploadId = metadataWorkerCoverUploadId(work.patch);
      if (coverUploadId) {
        const row = db
          .prepare(
            'SELECT relative_key,digest FROM metadata_cover_uploads WHERE id=? AND identity_key=? AND library_id=? AND actor_token_id IS ?',
          )
          .get(coverUploadId, work.identityKey, work.libraryId, work.actorTokenId);
        if (!row || !/^[a-f0-9-]{36}\.upload$/.test(String(row.relative_key)))
          throw new Error('invalid_cover');
        const root = lstatSync(config.uploadRoot, { bigint: true });
        cover = {
          root: config.uploadRoot,
          key: String(row.relative_key),
          expectedDigest: String(row.digest),
          rootIdentity: { device: String(root.dev), inode: String(root.ino) },
        };
      }
      return { preserveOwnership: library.preserveOwnership, ...(cover ? { cover } : {}) };
    };
    const reflector = createMetadataReflector({
      database,
      repository,
      scanClient,
      libraries: config.policy.libraries,
      clock: Date.now,
      accountClient: async (work) => (await access.observeEdit(work)).client,
      fileSnapshot: (work) => helper.read({ key: work.key, signal }),
      ...(config.coverCacheRoot
        ? { refreshCoverCache: createGonicCoverCache(config.coverCacheRoot) }
        : {}),
      coverMatches: createMetadataCoverVerifier({
        database,
        privateRoot: config.privateRoot,
        projector: config.projector,
        helper,
        signal,
      }),
      reportFailure: ({ phase, code }) =>
        process.stderr.write(`metadata_reflection_failed phase=${phase} code=${code}\n`),
    });
    const worker = createMetadataWorker({
      repository,
      fileStore,
      workerId,
      leaseDurationMs: 30000,
      authorize,
      revision: (work, digest) =>
        revisions.fileRevision({ libraryId: work.libraryId, relativeFileKey: work.key, digest }),
      beforeWrite: reflector.beforeWrite,
      reflect: (claim, work) => reflector.reflect(claim, work, signal),
    });
    const curation =
      automation.enabled && automation.curation && fence
        ? createCurationScheduler({
            database,
            clock: Date.now,
            signingKey: key,
            policy: automation.curation,
            libraries: config.policy.libraries,
            source: scanClient,
            helper,
            fence,
            runtime: {
              ...config,
              timeoutMs: config.policy.limits.timeoutMs,
              maxFileBytes: config.policy.limits.maxFileBytes,
            },
          })
        : undefined;
    const organizationRepository = createOrganizationRepository({ database, clock: Date.now });
    const organizationWorker =
      organizationPolicy && fence
        ? createOrganizationWorker({
            repository: organizationRepository,
            fileStore: createOrganizationFileStore({
              musicRoot: config.musicRoot,
              python: config.python,
              helperPath: join(dirname(config.helperPath), 'organization_move.py'),
              accessHelperPath: join(dirname(config.helperPath), 'file_access.py'),
              timeoutMs: config.policy.limits.timeoutMs,
              maxFileBytes: config.policy.limits.maxFileBytes,
              fence,
              fileIdentity: (libraryId, relativeFileKey) =>
                revisions.fileIdentity({ libraryId, relativeFileKey }),
              inspectAudio: async (relativeFileKey) =>
                curationSnapshot(await helper.read({ key: relativeFileKey, signal })).audioIdentity,
              assertAvailable: (fileIdentity, availability) =>
                publications.assertAvailable(fileIdentity, undefined, availability),
            }),
            fileIdentity: (libraryId, relativeFileKey) =>
              revisions.fileIdentity({ libraryId, relativeFileKey }),
            authorize: access.organization,
            revision: (libraryId, relativeFileKey, digest) =>
              revisions.fileRevision({ libraryId, relativeFileKey, digest }),
            captureReferences: (client, trackId) =>
              captureMetadataReferences(
                client as ReturnType<typeof createSubsonicClient>,
                trackId,
                signal,
              ),
          })
        : undefined;
    const organizationCurationRepository =
      organizationPolicy && automation.enabled && automation.curation
        ? createCurationRepository({
            database,
            clock: Date.now,
            cursorKey: key,
            limits: automation.curation.limits,
          })
        : undefined;
    const organizationRegistration =
      organizationPolicy && organizationCurationRepository
        ? createOrganizationRegistration({
            database,
            clock: Date.now,
            timeoutMs: config.policy.limits.timeoutMs,
            pollMs: 1000,
            retryMs: 30000,
            scanClient,
            libraries: config.policy.libraries,
            repository: organizationRepository,
            inspect: async (relativeFileKey) => {
              const snapshot = await helper.read({ key: relativeFileKey, signal });
              return { snapshot, audioIdentity: curationSnapshot(snapshot).audioIdentity };
            },
            sourceAbsent: async (relativeFileKey) => {
              try {
                await fileAccess.inspect(relativeFileKey, signal);
                return false;
              } catch (error) {
                return error instanceof Error && error.message === 'file_unavailable';
              }
            },
            fileIdentity: (libraryId, relativeFileKey) =>
              revisions.fileIdentity({ libraryId, relativeFileKey }),
            revision: (libraryId, relativeFileKey, digest) =>
              revisions.fileRevision({ libraryId, relativeFileKey, digest }),
            reconcile: (trackRef, snapshot, revision) =>
              reconcileVerifiedSnapshot(
                organizationCurationRepository,
                trackRef,
                snapshot,
                revision,
                [],
              ),
          })
        : undefined;
    const organizationReferences = organizationPolicy
      ? createReferenceMigration({
          repository: organizationRepository,
          authorize: access.organization,
        })
      : undefined;
    const organization = organizationWorker
      ? createOrganizationRun({
          repository: organizationRepository,
          workerId,
          leaseDurationMs: 30000,
          steps: {
            recover: organizationWorker.recover,
            move: organizationWorker.move,
            ...(organizationRegistration ? { register: organizationRegistration.process } : {}),
            ...(organizationReferences ? { references: organizationReferences.process } : {}),
          },
          ready: (work) => work !== 'register' || !!organizationRegistration?.available(),
        })
      : undefined;
    const scheduler = createMetadataScheduler({
      ...(curation ? { inventory: (abort: AbortSignal) => curation.cycle(abort) } : {}),
      ...(organization
        ? {
            organize: (abort: AbortSignal) => organization.advance(abort),
          }
        : {}),
      recover: async (abort) => (await worker.recoverPending(abort)).processed > 0,
      file: (abort) => worker.runOnce(abort, 'file'),
      reflect: (abort) => reflector.runOnce(abort),
    });
    const backupHelper = createMetadataHelper({
      ...config,
      musicRoot: config.privateRoot,
      helperPath: join(dirname(config.helperPath), 'metadata.py'),
      maxFileBytes: config.policy.limits.maxFileBytes,
      timeoutMs: config.policy.limits.timeoutMs,
    });
    const indexBackup = createBackupPreviewIndexer({
      database,
      clock: Date.now,
      read: (key) => backupHelper.read({ key, signal }),
    });
    healthy = true;
    heartbeat();
    while (!signal.aborted) {
      await deferOnContention(async () => {
        await deleteLibraryFile(signal);
        await scheduler.cycle(signal);
        if (!signal.aborted) await indexBackup();
      });
      await delay(500, undefined, { signal }).catch(() => {});
    }
  } finally {
    stop.abort();
    if (timer) clearInterval(timer);
    if (owns)
      await retryOnContention(() =>
        db
          .prepare(
            "UPDATE metadata_worker_state SET status='stopped',worker_id=NULL,heartbeat_at=NULL,active_item_id=NULL WHERE singleton=1 AND worker_id=?",
          )
          .run(workerId),
      );
    database.close();
  }
}
