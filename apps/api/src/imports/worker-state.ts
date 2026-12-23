import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ManagementDatabase } from '../storage/database.js';
import { createImportRepository } from '../storage/import-repository.js';
import { createMediaLinkChanges } from '../storage/media-link-repository.js';
import { validateRelativeKey } from './policy.js';
import { RegistrationFailure } from './registration-cycle.js';

/**
 * Holds the lease columns of a publication that waits for its file. No process works on it, so
 * other downloads may run; the expiry is the time of the next attempt.
 */
const waitingOwner = 'waiting-for-file';

export interface PublishIntent {
  fileKey: string;
  stagingKey: string;
  eventId: string;
  mediaLinkId: string;
  disposition: 'new' | 'duplicate';
}

/** Ends registering as ready. The caller owns the registration lease and the transaction. */
export function commitImportRegistration(
  db: DatabaseSync,
  item: { id: string; mediaId: string; libraryId: string; relativeFileKey: string },
  songId: string,
  at: number,
) {
  const current = db
    .prepare(
      "SELECT 1 FROM import_items i JOIN media_links m ON m.id=i.media_link_id JOIN import_jobs j ON j.id=i.job_id WHERE i.id=? AND i.stage='registering' AND m.id=? AND m.relative_file_key=? AND m.library_id=? AND j.library_id=m.library_id",
    )
    .get(item.id, item.mediaId, item.relativeFileKey, item.libraryId);
  if (!current) throw new RegistrationFailure('registration_conflict');
  createMediaLinkChanges(db).register({ id: item.mediaId, songId, at, replaceSong: true });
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
}

/**
 * The import item state machine: every stage change after creation except cancelling queued work.
 * Synchronous lease-fenced transactions; no process or filesystem work is performed here. */
export function createWorkerLedger(
  database: ManagementDatabase,
  clock: () => number,
  owner: string,
  leaseMs: number,
) {
  const db = database.connection;
  const imports = createImportRepository({ database, clock });
  const links = createMediaLinkChanges(db);
  const now = () => {
    const value = clock();
    if (!Number.isSafeInteger(value) || value < 0 || !Number.isSafeInteger(value + leaseMs))
      throw new Error('worker_clock_invalid');
    return value;
  };
  const assertOwned = (id: string) => {
    const row = db
      .prepare('SELECT * FROM import_items WHERE id=? AND lease_owner=? AND lease_expires_at>?')
      .get(id, owner, now());
    if (!row) throw new Error('worker_lease_lost');
    return row;
  };
  const intent = (id: string): PublishIntent | null => {
    const row = db
      .prepare(
        'SELECT relative_file_key,staging_key,event_id,media_link_id,disposition FROM import_publish_intents WHERE item_id=?',
      )
      .get(id);
    if (!row) return null;
    for (const key of ['relative_file_key', 'staging_key', 'event_id', 'media_link_id'])
      if (typeof row[key] !== 'string' || !row[key]) throw new Error('worker_storage_invalid');
    const fileKey = validateRelativeKey(String(row.relative_file_key));
    const stagingKey = validateRelativeKey(String(row.staging_key));
    if (row.disposition !== 'new' && row.disposition !== 'duplicate')
      throw new Error('worker_storage_invalid');
    return {
      fileKey,
      stagingKey,
      eventId: String(row.event_id),
      mediaLinkId: String(row.media_link_id),
      disposition: row.disposition,
    };
  };
  return {
    imports,
    assertOwned,
    intent,
    claim() {
      return database.transaction(() => {
        const at = now();
        // v1 serializes all download work, not just claims for the same item.
        if (
          db
            .prepare(
              "SELECT 1 FROM import_items WHERE stage IN ('resolving','downloading','postprocessing','publishing') AND lease_owner<>? AND lease_expires_at>? LIMIT 1",
            )
            .get(waitingOwner, at)
        )
          return null;
        const row = db
          .prepare(
            "SELECT i.id,i.job_id,i.stage,i.attempt FROM import_items i JOIN import_jobs j ON j.id=i.job_id WHERE i.stage IN ('queued','resolving','downloading','postprocessing','publishing') AND (i.lease_owner IS NULL OR i.lease_expires_at<=?) ORDER BY CASE WHEN i.stage='publishing' THEN 0 ELSE 1 END,j.created_at,i.item_order LIMIT 1",
          )
          .get(at);
        if (
          !row ||
          typeof row.id !== 'string' ||
          typeof row.job_id !== 'string' ||
          typeof row.attempt !== 'number'
        )
          return null;
        const stage = row.stage === 'queued' ? 'resolving' : String(row.stage);
        db.prepare(
          "UPDATE import_items SET stage=?,attempt=attempt+1,lease_owner=?,lease_expires_at=?,stage_changed_at=?,resolving_at=CASE WHEN ?='resolving' THEN COALESCE(resolving_at,?) ELSE resolving_at END WHERE id=?",
        ).run(stage, owner, at + leaseMs, at, stage, at, row.id);
        const job = imports.getJob(row.job_id)!;
        return {
          job,
          item: job.items.find((item) => item.id === row.id)!,
          recovering: row.attempt > 0,
        };
      });
    },
    heartbeat(id: string) {
      database.transaction(() => {
        assertOwned(id);
        db.prepare('UPDATE import_items SET lease_expires_at=? WHERE id=?').run(
          now() + leaseMs,
          id,
        );
        db.prepare(
          "UPDATE worker_state SET worker_id=?,status='working',heartbeat_at=?,active_item_id=? WHERE singleton=1",
        ).run(owner, now(), id);
      });
    },
    startAttempt(id: string, stagingKey: string) {
      validateRelativeKey(stagingKey);
      database.transaction(() => {
        const row = assertOwned(id);
        db.prepare(
          'INSERT INTO import_attempts(item_id,attempt,staging_key,started_at) VALUES(?,?,?,?)',
        ).run(id, row.attempt!, stagingKey, now());
      });
    },
    engine(id: string, version: string) {
      if (!version || version.length > 128 || /[\x00-\x1f]/.test(version))
        throw new Error('invalid_engine');
      database.transaction(() => {
        const row = assertOwned(id);
        db.prepare('UPDATE import_items SET engine_version=? WHERE id=?').run(version, id);
        db.prepare('UPDATE import_attempts SET engine_version=? WHERE item_id=? AND attempt=?').run(
          version,
          id,
          row.attempt!,
        );
      });
    },
    stagingKeys(id: string) {
      return db
        .prepare('SELECT staging_key FROM import_attempts WHERE item_id=? AND cleaned_at IS NULL')
        .all(id)
        .map((row) => validateRelativeKey(String(row.staging_key)));
    },
    advance(
      id: string,
      stage: 'downloading' | 'postprocessing',
      observed?: { title: string; channel: string; channelId: string },
    ) {
      database.transaction(() => {
        const row = assertOwned(id);
        const at = now();
        if (stage === 'downloading') {
          if (
            row.stage !== 'resolving' ||
            !observed?.title ||
            !observed.channel ||
            !observed.channelId
          )
            throw new Error('worker_transition_invalid');
          db.prepare(
            "UPDATE import_items SET stage='downloading',stage_changed_at=?,downloading_at=?,observed_title=?,observed_channel=?,observed_channel_id=? WHERE id=?",
          ).run(at, at, observed.title, observed.channel, observed.channelId, id);
          return;
        }
        if (row.stage !== 'downloading' || observed) throw new Error('worker_transition_invalid');
        db.prepare(
          "UPDATE import_items SET stage='postprocessing',stage_changed_at=?,postprocessing_at=? WHERE id=?",
        ).run(at, at, id);
      });
    },
    saveIntent(id: string, value: PublishIntent) {
      validateRelativeKey(value.fileKey);
      validateRelativeKey(value.stagingKey);
      database.transaction(() => {
        const row = assertOwned(id);
        if (
          row.stage !== 'postprocessing' &&
          !(row.stage === 'resolving' && value.disposition === 'duplicate')
        )
          throw new Error('worker_transition_invalid');
        db.prepare(
          'INSERT INTO import_publish_intents(item_id,relative_file_key,staging_key,event_id,media_link_id,intended_at,disposition) VALUES(?,?,?,?,?,?,?)',
        ).run(
          id,
          value.fileKey,
          value.stagingKey,
          value.eventId,
          value.mediaLinkId,
          now(),
          value.disposition,
        );
        db.prepare(
          "UPDATE import_items SET stage='publishing',publishing_at=?,stage_changed_at=? WHERE id=?",
        ).run(now(), now(), id);
      });
    },
    recordIdentity(id: string, identity: { dev: bigint; ino: bigint }) {
      if (
        ![identity.dev, identity.ino].every(
          (value) => typeof value === 'bigint' && value >= 0n && value <= 9223372036854775807n,
        )
      )
        throw new Error('worker_storage_invalid');
      database.transaction(() => {
        assertOwned(id);
        db.prepare(
          'UPDATE import_publish_intents SET pending_device=?,pending_inode=? WHERE item_id=?',
        ).run(identity.dev, identity.ino, id);
      });
    },
    ownsPublishedFile(id: string, identity: { dev: bigint; ino: bigint }) {
      const row = db
        .prepare(
          'SELECT 1 AS matched FROM import_publish_intents WHERE item_id=? AND pending_device=? AND pending_inode=?',
        )
        .get(id, identity.dev, identity.ino);
      return row?.matched === 1;
    },
    complete(id: string, duplicate: boolean) {
      return database.transaction(() => {
        const row = assertOwned(id);
        const value = intent(id);
        if (!value || row.stage !== 'publishing') throw new Error('worker_transition_invalid');
        const job = imports.getJob(String(row.job_id))!;
        const at = now();
        const media = links.publish({
          id: value.mediaLinkId,
          libraryId: job.libraryId,
          relativeFileKey: value.fileKey,
          at,
        });
        if (!media.created && !duplicate && job.accountDirectory !== undefined)
          links.republish(media.id);
        if (!duplicate)
          db.prepare(
            "INSERT INTO download_events(id,import_item_id,media_link_id,provenance,identity_key,library_id,download_completed_at) VALUES(?,?,?,'musiclatte',?,?,?)",
          ).run(value.eventId, id, media.id, job.identityKey, job.libraryId, at);
        db.prepare('UPDATE import_publish_intents SET completed_at=? WHERE item_id=?').run(at, id);
        db.prepare(
          'UPDATE import_items SET stage=?,media_link_id=?,stage_changed_at=?,registering_at=?,lease_owner=NULL,lease_expires_at=NULL WHERE id=?',
        ).run(duplicate ? 'duplicate' : 'registering', media.id, at, duplicate ? null : at, id);
        return imports.getJob(job.id)!;
      });
    },
    /** Keeps the publish intent and lets other downloads run until the next attempt. */
    wait(id: string) {
      database.transaction(() => {
        const row = assertOwned(id);
        if (row.stage !== 'publishing') throw new Error('worker_transition_invalid');
        db.prepare('UPDATE import_items SET lease_owner=?,lease_expires_at=? WHERE id=?').run(
          waitingOwner,
          now() + leaseMs,
          id,
        );
      });
    },
    finish(id: string, cancelled: boolean, failureCode: string) {
      database.transaction(() => {
        assertOwned(id);
        db.prepare(
          'UPDATE import_items SET stage=?,failure_code=?,stage_changed_at=?,lease_owner=NULL,lease_expires_at=NULL WHERE id=?',
        ).run(cancelled ? 'cancelled' : 'failed', cancelled ? null : failureCode, now(), id);
      });
    },
    findSource(libraryId: string, sourceId: string) {
      const row = db
        .prepare(
          "SELECT m.id,m.relative_file_key FROM import_items i JOIN import_jobs j ON j.id=i.job_id JOIN media_links m ON m.id=i.media_link_id WHERE i.source_id=? AND j.library_id=? AND j.account_directory IS NULL AND m.relative_file_key NOT LIKE '.musiclatte-retired/%' AND i.stage IN ('registering','ready','duplicate') ORDER BY i.id LIMIT 1",
        )
        .get(sourceId, libraryId);
      return row
        ? { id: String(row.id), fileKey: validateRelativeKey(String(row.relative_file_key)) }
        : null;
    },
    findManagedSource(libraryId: string, sourceId: string) {
      const row = db
        .prepare(
          "SELECT m.id,l.managed_key FROM organization_source_locations l JOIN media_links m ON m.id=l.media_link_id JOIN organization_items o ON o.id=l.organization_item_id WHERE l.source_id=? AND m.library_id=? AND o.stage IN ('rebound','migrating_references','verifying','succeeded','recovery_required') LIMIT 1",
        )
        .get(sourceId, libraryId);
      return row
        ? { id: String(row.id), fileKey: validateRelativeKey(String(row.managed_key)) }
        : null;
    },
    markManagedUnavailable(mediaLinkId: string) {
      links.markUnavailable(mediaLinkId, now());
    },
    cleaned(stagingKey: string) {
      db.prepare(
        'UPDATE import_attempts SET cleaned_at=? WHERE staging_key=? AND cleaned_at IS NULL',
      ).run(now(), stagingKey);
    },
    idle() {
      db.prepare(
        "UPDATE worker_state SET worker_id=?,status='idle',heartbeat_at=?,active_item_id=NULL WHERE singleton=1 AND NOT EXISTS (SELECT 1 FROM import_items WHERE stage IN ('resolving','downloading','postprocessing','publishing') AND lease_owner<>? AND lease_expires_at>?)",
      ).run(owner, now(), waitingOwner, now());
    },
    stop() {
      db.prepare(
        "UPDATE worker_state SET worker_id=NULL,status='stopped',heartbeat_at=NULL,active_item_id=NULL WHERE singleton=1 AND worker_id=?",
      ).run(owner);
    },
    newIntent(fileKey: string, stagingKey: string, duplicate = false): PublishIntent {
      return {
        fileKey,
        stagingKey,
        eventId: randomUUID(),
        mediaLinkId: randomUUID(),
        disposition: duplicate ? 'duplicate' : 'new',
      };
    },
  };
}
