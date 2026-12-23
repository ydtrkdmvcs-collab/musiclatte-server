import { lstatSync } from 'node:fs';
import {
  externalFileFingerprint,
  type ExternalFileFingerprint,
} from '../../apps/api/src/imports/external-file-fingerprint.js';
import type { createExternalWatchRepository } from '../../apps/api/src/storage/external-watch-repository.js';

type Repository = ReturnType<typeof createExternalWatchRepository>;

export function fingerprintOf(path: string): ExternalFileFingerprint {
  return externalFileFingerprint(lstatSync(path, { bigint: true }));
}

/**
 * Commits one completed scan, the only way files enter the ledger. The entries are the whole
 * account directory: a waiting file left out of them becomes absent.
 */
export function observeScan(
  repository: Repository,
  account: { libraryId: string; accountDirectory: string; identityKey: string },
  entries: { relativeFileKey: string; fingerprint: ExternalFileFingerprint }[],
) {
  const root = { rootDevice: '1', rootInode: '1' };
  repository.ensureRoot(account);
  const { generation } = repository.startRootScan({
    ...account,
    ...root,
    continuation: { version: 1, directories: [{ key: '', offset: 0 }] },
  });
  repository.commitScanSnapshot({
    ...account,
    ...root,
    rootGeneration: generation,
    baseline: false,
    entries,
    nextReconcileAt: 0,
  });
}
