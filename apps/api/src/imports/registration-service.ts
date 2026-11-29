import type { ImportPublicationProtection } from './worker-runner.js';
import {
  createRegistrationCycle,
  RegistrationFailure,
  type RegistrationCycleOptions,
  type RegistrationWorkSource,
} from './registration-cycle.js';

export interface RegistrationOptions extends RegistrationCycleOptions {
  mediaProtection?: ImportPublicationProtection;
}
interface PendingItem {
  id: string;
  mediaId: string;
  libraryId: string;
  relativeFileKey: string;
  attempt: number;
}

export function createRegistrationService(options: RegistrationOptions) {
  const { database } = options;
  const db = database.connection;
  const cycle = createRegistrationCycle(options, 'registration');
  const work: RegistrationWorkSource<PendingItem> = {
    claim({ at, acquire, initialRetryAt }) {
      return database.transaction(() => {
        const job = db
          .prepare(
            "SELECT i.job_id FROM import_items i JOIN import_jobs j ON j.id=i.job_id LEFT JOIN registration_attempts r ON r.item_id=i.id WHERE i.stage='registering' AND (i.lease_owner IS NULL OR i.lease_expires_at<=?) AND COALESCE(r.next_attempt_at,0)<=? ORDER BY j.created_at,i.item_order LIMIT 1",
          )
          .get(at, at);
        if (!job) return [];
        const rows = db
          .prepare(
            "SELECT i.id,i.media_link_id,j.library_id,m.relative_file_key FROM import_items i JOIN import_jobs j ON j.id=i.job_id JOIN media_links m ON m.id=i.media_link_id AND m.library_id=j.library_id LEFT JOIN registration_attempts r ON r.item_id=i.id WHERE i.job_id=? AND i.stage='registering' AND (i.lease_owner IS NULL OR i.lease_expires_at<=?) AND COALESCE(r.next_attempt_at,0)<=? ORDER BY i.item_order",
          )
          .all(job.job_id!, at, at);
        if (!rows.length) return [];
        if (!acquire()) return [];
        return rows.map((row) => {
          const id = String(row.id);
          const item = {
            id,
            mediaId: String(row.media_link_id),
            libraryId: String(row.library_id),
            relativeFileKey: String(row.relative_file_key),
          };
          const result = db
            .prepare(
              "INSERT INTO registration_attempts(item_id,attempt,next_attempt_at,failure_code) VALUES(?,1,?,'registration_pending') ON CONFLICT(item_id) DO UPDATE SET attempt=attempt+1,next_attempt_at=excluded.next_attempt_at,failure_code=excluded.failure_code RETURNING attempt",
            )
            .get(id, initialRetryAt)!;
          return { ...item, attempt: Number(result.attempt) };
        });
      });
    },
    async complete(item, songId, _owner, owned) {
      const commit = () =>
        database.transaction(() => {
          owned();
          const current = db
            .prepare(
              "SELECT 1 FROM import_items i JOIN media_links m ON m.id=i.media_link_id JOIN import_jobs j ON j.id=i.job_id WHERE i.id=? AND i.stage='registering' AND m.id=? AND m.relative_file_key=? AND m.library_id=? AND j.library_id=m.library_id",
            )
            .get(item.id, item.mediaId, item.relativeFileKey, item.libraryId);
          if (!current) throw new RegistrationFailure('registration_conflict');
          const at = cycle.now();
          db.prepare(
            "UPDATE media_links SET gonic_song_id=?,availability='available',revision=revision+1,validated_at=? WHERE id=?",
          ).run(songId, at, item.mediaId);
          const event = db
            .prepare(
              'UPDATE download_events SET registered_at=? WHERE import_item_id=? AND registered_at IS NULL',
            )
            .run(at, item.id);
          if (event.changes !== 1) throw new RegistrationFailure('registration_conflict');
          db.prepare(
            "UPDATE import_items SET stage='ready',ready_at=?,stage_changed_at=?,lease_owner=NULL,lease_expires_at=NULL WHERE id=?",
          ).run(at, at, item.id);
          db.prepare('DELETE FROM registration_attempts WHERE item_id=?').run(item.id);
        });
      if (options.mediaProtection) {
        const protection = options.mediaProtection;
        await protection.fence.withMediaFence(
          protection.fileIdentity(item.libraryId, item.relativeFileKey),
          'verify',
          async (held) => {
            await held.validate();
            held.assertHeld();
            commit();
          },
        );
      } else commit();
    },
    retry(item, owner, failure, nextAt) {
      db.prepare(
        'UPDATE registration_attempts SET failure_code=?,next_attempt_at=? WHERE item_id=? AND EXISTS (SELECT 1 FROM registration_cycle WHERE singleton=1 AND owner=?)',
      ).run(failure, nextAt, item.id, owner);
    },
  };
  const registerPending = async (
    external?: AbortSignal,
  ): Promise<Array<{ itemId: string; status: 'ready' | 'registration_pending' }>> => {
    const items = await cycle.run(work, external);
    return items.map((item) => ({
      itemId: item.id,
      status:
        db.prepare('SELECT stage FROM import_items WHERE id=?').get(item.id)?.stage === 'ready'
          ? 'ready'
          : 'registration_pending',
    }));
  };
  return {
    registerPending,
    runOnce: async (signal?: AbortSignal) => (await registerPending(signal)).length > 0,
  };
}
