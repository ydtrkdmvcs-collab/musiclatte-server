import { randomUUID } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { ManagementDatabase } from '../storage/database.js';
import { createExternalWatchRepository } from '../storage/external-watch-repository.js';
import { externalFileFingerprint, sameExternalFile } from './external-file-fingerprint.js';
import { resolveFileKey } from './file-keys.js';
import { createMp3Inspector } from './mp3-inspector.js';
import { validateRelativeKey } from './policy.js';

interface ExpectedOwner {
  libraryId: string;
  accountDirectory: string;
  username: string;
}

function supportedKey(key: string): boolean {
  try {
    validateRelativeKey(key);
    return true;
  } catch {
    return false;
  }
}

export function createExternalWatchService(options: {
  database: ManagementDatabase;
  musicRoot: string;
  ffprobe: string;
  timeoutMs: number;
  clock: () => number;
  workerId: string;
  instanceId: string;
  policyRevision: number;
  expectedOwners: readonly ExpectedOwner[];
  settleMs?: number;
  leaseDurationMs?: number;
  checkpoint?: (stage: string, path: string) => void;
}) {
  const repository = createExternalWatchRepository({
    database: options.database,
    clock: options.clock,
  });
  const inspector = createMp3Inspector({
    ffprobe: options.ffprobe,
    cwd: options.musicRoot,
    timeoutMs: options.timeoutMs,
  });
  const settleMs = options.settleMs ?? 10_000;
  const leaseDurationMs = options.leaseDurationMs ?? 30_000;
  const finish = (
    observation: ReturnType<typeof repository.getObservation> & {},
    failureCode: string | null,
    delay: number,
    state: 'settling' | 'rejected' = 'settling',
  ) =>
    repository.finishClaim({
      libraryId: observation.libraryId,
      relativeFileKey: observation.relativeFileKey,
      workerId: options.workerId,
      generation: observation.generation,
      state,
      failureCode,
      nextAttemptAt: options.clock() + delay,
    });
  return {
    async runOnce(signal = new AbortController().signal) {
      const owners = repository.readOwners({
        instanceId: options.instanceId,
        policyRevision: options.policyRevision,
        expected: options.expectedOwners,
      });
      if (owners.status !== 'ready') return 'config_mismatch' as const;
      const observation = repository.claimObservations({
        workerId: options.workerId,
        leaseDurationMs,
        states: ['settling'],
        limit: 1,
      })[0];
      if (!observation) return 'idle' as const;
      // The scan ledger accepts names the library cannot address; only a rename makes them usable.
      if (!supportedKey(observation.relativeFileKey)) {
        finish(observation, 'unsupported_path', 0, 'rejected');
        return 'rejected' as const;
      }
      const stableSince = observation.stableSinceAt;
      // The opened file below supplies the second fingerprint observation;
      // unchanged inventory snapshots deliberately leave lastSeenAt untouched.
      if (stableSince === null || options.clock() - stableSince < settleMs) {
        finish(observation, null, 5_000);
        return 'deferred' as const;
      }
      let path: string | undefined;
      let file;
      try {
        path = resolveFileKey(options.musicRoot, observation.relativeFileKey);
        const before = lstatSync(path, { bigint: true });
        file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const opened = await file.stat({ bigint: true });
        if (
          !opened.isFile() ||
          opened.size === 0n ||
          opened.size > 1_099_511_627_776n ||
          opened.nlink !== 1n ||
          before.dev !== opened.dev ||
          before.ino !== opened.ino ||
          !sameExternalFile(externalFileFingerprint(opened), observation.fingerprint)
        )
          throw new Error('file_changed');
        const audio = await inspector.inspect(file, signal);
        if (!audio.valid) throw new Error('invalid_media');
        options.checkpoint?.('before-admission', path);
        const after = await file.stat({ bigint: true });
        const visible = lstatSync(resolveFileKey(options.musicRoot, observation.relativeFileKey), {
          bigint: true,
        });
        if (
          !sameExternalFile(externalFileFingerprint(after), observation.fingerprint) ||
          !sameExternalFile(externalFileFingerprint(visible), observation.fingerprint) ||
          opened.dev !== after.dev ||
          opened.ino !== after.ino ||
          opened.dev !== visible.dev ||
          opened.ino !== visible.ino
        )
          throw new Error('file_changed');
        const admitted = repository.admitExternal({
          libraryId: observation.libraryId,
          relativeFileKey: observation.relativeFileKey,
          accountDirectory: observation.accountDirectory,
          identityKey: observation.identityKey,
          instanceId: options.instanceId,
          policyRevision: options.policyRevision,
          workerId: options.workerId,
          generation: observation.generation,
          fingerprint: observation.fingerprint!,
          eventId: randomUUID(),
          mediaLinkId: randomUUID(),
        });
        return admitted.status;
      } catch (error) {
        if (signal.aborted) throw error;
        const failureCode =
          error instanceof Error && error.message === 'file_changed'
            ? 'file_changed'
            : 'invalid_media';
        finish(observation, failureCode, failureCode === 'file_changed' ? 5_000 : 30_000);
        return failureCode === 'file_changed' ? ('changed' as const) : ('rejected' as const);
      } finally {
        await file?.close();
      }
    },
  };
}
