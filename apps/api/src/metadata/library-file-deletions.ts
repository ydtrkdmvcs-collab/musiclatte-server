import { randomUUID } from 'node:crypto';
import {
  activeLibraryFileDeletionStates,
  isLibraryFileDeletion,
  type ActiveLibraryFileDeletionState,
  type LibraryFileDeletion,
} from '@musiclatte/contracts';
import type { ManagementDatabase } from '../storage/database.js';
import { createListeningRepository } from '../storage/listening-repository.js';
import { createMediaPublicationLedger } from './media-fence.js';

interface DeletionJob {
  id: string;
  library_id: string;
  track_id: string;
  file_key: string;
  identity_json: string;
  state: ActiveLibraryFileDeletionState;
  session_id: string;
  link_id: string | null;
  scan_requested: number;
  through_sequence: number;
}

// Keep this predicate identical to the active-file partial index in migration 034.
const active = activeLibraryFileDeletionStates.map((state) => `'${state}'`).join(',');
function deletionStatus(row: unknown): LibraryFileDeletion | undefined {
  if (row === undefined) return undefined;
  if (!isLibraryFileDeletion(row)) throw new Error('invalid_deletion_state');
  return { id: row.id, state: row.state };
}

export function createLibraryFileDeletions(options: {
  database: ManagementDatabase;
  clock(): number;
}) {
  const db = options.database.connection;
  const ledger = createMediaPublicationLedger(options.database, options.clock);
  const listening = createListeningRepository(options);
  function binding(job: DeletionJob) {
    const row = db
      .prepare(
        'SELECT id,gonic_song_id,availability FROM media_links WHERE library_id=? AND relative_file_key=?',
      )
      .get(job.library_id, job.file_key);
    if (
      (row && (row.gonic_song_id !== job.track_id || row.availability !== 'available')) ||
      (job.link_id !== null && row?.id !== job.link_id)
    )
      throw new Error('revision_conflict');
    return row ? String(row.id) : null;
  }
  function idle(job: DeletionJob, identity: string) {
    ledger.assertAvailable(identity, 'library-file-deletion');
    if (
      db
        .prepare(
          "SELECT 1 FROM organization_items WHERE (source_key=? OR target_key=?) AND stage NOT IN ('failed','succeeded','conflict') LIMIT 1",
        )
        .get(job.file_key, job.file_key) ||
      db
        .prepare(
          "SELECT 1 FROM import_publish_intents p JOIN import_items i ON i.id=p.item_id JOIN import_jobs j ON j.id=i.job_id WHERE p.relative_file_key=? AND j.library_id=? AND p.completed_at IS NULL AND i.stage='publishing' LIMIT 1",
        )
        .get(job.file_key, job.library_id) ||
      db.prepare('SELECT 1 FROM media_publications WHERE file_identity=? AND dirty=1').get(identity)
    )
      throw new Error('file_busy');
  }
  function finishCapture(job: DeletionJob) {
    options.database.transaction(() => {
      if (
        !db
          .prepare("SELECT 1 FROM library_file_deletions WHERE id=? AND state='moving'")
          .get(job.id)
      )
        return;
      const link = job.link_id;
      if (link) {
        db.prepare('DELETE FROM external_file_observations WHERE media_link_id=?').run(link);
        db.prepare('DELETE FROM download_events WHERE media_link_id=?').run(link);
        db.prepare('DELETE FROM organization_source_locations WHERE media_link_id=?').run(link);
        db.prepare(
          "UPDATE media_links SET relative_file_key=?,gonic_song_id=NULL,availability='unavailable',revision=revision+1,validated_at=? WHERE id=? AND library_id=? AND relative_file_key=? AND gonic_song_id=?",
        ).run(
          '.musiclatte-retired/' + job.id,
          options.clock(),
          link,
          job.library_id,
          job.file_key,
          job.track_id,
        );
      }
      db.prepare(
        "UPDATE curation_tracks SET track_id=?,media_link_id=NULL,file_identity=NULL,binding_revision=NULL,validation='stale',tombstoned=1 WHERE library_id=? AND track_id=? AND (media_link_id IS NULL OR media_link_id=?)",
      ).run('deleted-' + job.id, job.library_id, job.track_id, link);
      const cutoff = job.through_sequence;
      listening.purgeDeletedFile(job.track_id, cutoff);
      db.prepare(
        "UPDATE library_file_deletions SET state='captured',through_sequence=? WHERE id=? AND state='moving'",
      ).run(cutoff, job.id);
    });
  }

  return {
    replay(actor: string, trackId: string, revision: string) {
      return deletionStatus(
        db
          .prepare(
            'SELECT id,state FROM library_file_deletions WHERE actor=? AND track_id=? AND revision=?',
          )
          .get(actor, trackId, revision),
      );
    },
    lastConflict(actor: string, library: string, trackId: string) {
      return (
        db
          .prepare(
            "SELECT id FROM library_file_deletions WHERE actor=? AND library_id=? AND track_id=? AND state='conflict' ORDER BY rowid DESC LIMIT 1",
          )
          .get(actor, library, trackId)?.id ?? null
      );
    },
    status(id: string) {
      return deletionStatus(
        db.prepare('SELECT id,state FROM library_file_deletions WHERE id=?').get(id),
      );
    },
    accept(input: {
      revision: string;
      actor: string;
      sessionId: string;
      linkId: string | null;
      libraryId: string;
      fileKey: string;
      trackId: string;
      identity: string[];
    }) {
      return options.database.transaction(() => {
        const { revision, actor, sessionId, linkId, libraryId, fileKey, trackId, identity } = input;
        const existing = db
          .prepare(
            `SELECT id,state,revision FROM library_file_deletions WHERE revision=? OR (library_id=? AND file_key=? AND state IN (${active}))`,
          )
          .get(revision, libraryId, fileKey);
        if (existing) {
          if (existing.revision !== revision) throw new Error('revision_conflict');
          return deletionStatus(existing)!;
        }
        const id = randomUUID();
        db.prepare(
          "INSERT INTO library_file_deletions(id,revision,actor,session_id,link_id,library_id,file_key,track_id,identity_json,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,'queued',?)",
        ).run(
          id,
          revision,
          actor,
          sessionId,
          linkId,
          libraryId,
          fileKey,
          trackId,
          JSON.stringify(identity),
          options.clock(),
        );
        return { id, state: 'queued' } satisfies LibraryFileDeletion;
      });
    },
    next() {
      return db
        .prepare(
          `SELECT * FROM library_file_deletions WHERE state IN (${active}) AND retry_at<=? ORDER BY retry_at,created_at,id LIMIT 1`,
        )
        .get(options.clock()) as unknown as DeletionJob | undefined;
    },
    beginCapture(job: DeletionJob) {
      options.database.transaction(() => {
        const link = binding(job);
        db.prepare(
          "UPDATE library_file_deletions SET link_id=?,state='capturing' WHERE id=? AND state='queued'",
        ).run(link, job.id);
      });
    },
    assertIdle: idle,
    reserveCapture(job: DeletionJob, identity: string): DeletionJob {
      const reservation = options.database.transaction(() => {
        const link = binding(job);
        idle(job, identity);
        if (job.state === 'capturing') {
          const cutoff = Number(
            db
              .prepare(
                'SELECT COALESCE(MAX(sequence),0) AS cutoff FROM listening_events WHERE song_id=?',
              )
              .get(job.track_id)!.cutoff,
          );
          const row = db
            .prepare(
              "UPDATE library_file_deletions SET state='moving',file_identity=?,link_id=?,through_sequence=?,capture_at=? WHERE id=? AND state='capturing'",
            )
            .run(identity, link, cutoff, options.clock(), job.id);
          if (!row.changes) throw new Error('file_busy');
          return { link_id: link, through_sequence: cutoff };
        }
        const row = db
          .prepare("UPDATE library_file_deletions SET capture_at=? WHERE id=? AND state='moving'")
          .run(options.clock(), job.id);
        if (!row.changes) throw new Error('file_busy');
        return { link_id: job.link_id, through_sequence: job.through_sequence };
      });
      return { ...job, ...reservation, state: 'moving' };
    },
    finishCapture,
    beginScan(job: DeletionJob) {
      db.prepare(
        "UPDATE library_file_deletions SET state='scanning',retry_at=0 WHERE id=? AND state='captured'",
      ).run(job.id);
    },
    scanRequested(job: DeletionJob) {
      db.prepare(
        "UPDATE library_file_deletions SET scan_requested=1,retry_at=? WHERE id=? AND state='scanning'",
      ).run(options.clock() + 5000, job.id);
    },
    observeIndex(
      job: DeletionJob,
      song: { found: false } | { found: true; identity: string[] | undefined },
    ) {
      if (!job.scan_requested) return false;
      if (song.found && (!song.identity || JSON.stringify(song.identity) === job.identity_json))
        return false;
      const update = db
        .prepare(
          "UPDATE library_file_deletions SET state='complete',check_stars=?,retry_at=0 WHERE id=? AND state='scanning' AND scan_requested=1",
        )
        .run(song.found ? 1 : 0, job.id);
      return update.changes === 1;
    },
    failed(job: DeletionJob, error: unknown) {
      if (
        (job.state === 'queued' || job.state === 'capturing' || job.state === 'moving') &&
        error instanceof Error &&
        [
          'revision_conflict',
          'registration_pending',
          'registration_ambiguous',
          'registration_path',
          'authentication',
          'forbidden',
        ].includes(error.message)
      ) {
        db.prepare(
          "UPDATE library_file_deletions SET state='conflict',retry_at=0 WHERE id=? AND state=?",
        ).run(job.id, job.state);
      } else {
        db.prepare('UPDATE library_file_deletions SET retry_at=? WHERE id=? AND state=?').run(
          options.clock() + 10000,
          job.id,
          job.state,
        );
      }
    },
  };
}
