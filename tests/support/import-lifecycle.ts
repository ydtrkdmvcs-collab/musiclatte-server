import {
  commitImportRegistration,
  createWorkerLedger,
} from '../../apps/api/src/imports/worker-state.js';
import type { ManagementDatabase } from '../../apps/api/src/storage/database.js';

/** Drives import items through the transitions the running worker performs. */
export function importLifecycle(
  database: ManagementDatabase,
  clock: () => number,
  options: { owner?: string; leaseMs?: number } = {},
) {
  const ledger = createWorkerLedger(
    database,
    clock,
    options.owner ?? 'worker',
    options.leaseMs ?? 1000,
  );
  const claim = () => {
    const claimed = ledger.claim();
    if (!claimed) throw new Error('no_runnable_import');
    return claimed.item;
  };
  const prepare = (itemId: string) => {
    ledger.advance(itemId, 'downloading', {
      title: 'Synthetic title',
      channel: 'Synthetic channel',
      channelId: 'channel-1',
    });
    ledger.advance(itemId, 'postprocessing');
  };
  return {
    ledger,
    claim,
    fail(failureCode: string) {
      const item = claim();
      ledger.finish(item.id, false, failureCode);
      return item;
    },
    /** Leaves the item in publishing, where cancellation no longer applies. */
    startPublishing(itemId: string, fileKey: string) {
      prepare(itemId);
      ledger.saveIntent(itemId, ledger.newIntent(fileKey, `${itemId}/audio.mp3`));
    },
    markDuplicate(itemId: string, fileKey: string) {
      ledger.saveIntent(itemId, ledger.newIntent(fileKey, `${itemId}/audio.mp3`, true));
      ledger.complete(itemId, true);
    },
    register(itemId: string, songId: string) {
      const row = database.connection
        .prepare(
          'SELECT m.id,m.library_id,m.relative_file_key FROM import_items i JOIN media_links m ON m.id=i.media_link_id WHERE i.id=?',
        )
        .get(itemId);
      database.transaction(() =>
        commitImportRegistration(
          database.connection,
          {
            id: itemId,
            mediaId: String(row?.id),
            libraryId: String(row?.library_id),
            relativeFileKey: String(row?.relative_file_key),
          },
          songId,
          clock(),
        ),
      );
    },
  };
}
