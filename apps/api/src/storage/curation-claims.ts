import type { DatabaseSync } from 'node:sqlite';
import {
  optionalCurationFields,
  requiredCurationFields,
  type ClaimPurpose,
  type CurationField,
} from '@musiclatte/contracts';

export interface CurationClaim {
  id: string;
  actorKey: string;
  purpose: ClaimPurpose;
  fields: CurationField[];
  generation: number;
  leaseUntil: number;
}
/** A file held by a claim, as it was when the claim was granted or last saved by its own job. */
export interface ClaimedFile {
  trackRef: string;
  fileIdentity: string;
  bindingRevision: number;
  expectedRevision: string;
}

const claimOf = (row: Record<string, unknown>): CurationClaim => ({
  id: String(row.id),
  actorKey: String(row.actor_key),
  purpose: row.purpose as ClaimPurpose,
  fields: JSON.parse(String(row.fields_json)) as CurationField[],
  generation: Number(row.generation),
  leaseUntil: Number(row.lease_until),
});
const fileOf = (row: Record<string, unknown>): ClaimedFile => ({
  trackRef: String(row.track_ref),
  fileIdentity: String(row.file_identity),
  bindingRevision: Number(row.binding_revision),
  expectedRevision: String(row.expected_revision),
});

/** Refuses a database, for example a restored backup, whose claims this version cannot read. */
export function validateCurationClaims(db: DatabaseSync): void {
  for (const row of db.prepare('SELECT * FROM curation_claims').iterate()) {
    const { purpose, fields } = claimOf(row);
    const allowed: readonly CurationField[] =
      purpose === 'required_review' ? requiredCurationFields : optionalCurationFields;
    if (
      !Array.isArray(fields) ||
      !fields.length ||
      new Set(fields).size !== fields.length ||
      !fields.every((field) => allowed.includes(field))
    )
      throw new Error('Invalid curation claim');
  }
}

/**
 * The reservations of library files for one actor's curation work. This file is the only code that
 * reads or writes them. A claim is live until it is released or its lease ends; a restored backup starts a
 * new epoch and ends every older claim. Every renewal and release advances the generation, so a
 * request that names an older one is refused.
 *
 * Callers decide who may ask and hold the file fence. Changes that belong together need the
 * caller's transaction.
 */
export function createCurationClaims(db: DatabaseSync, clock: () => number) {
  const live =
    'c.released_at IS NULL AND c.created_at<=@now AND c.lease_until>@now AND c.claim_epoch=(SELECT claim_epoch FROM curation_state WHERE singleton=1)';
  const held = 'curation_claims c JOIN curation_claim_items i ON i.claim_id=c.id';

  /** Live or not. */
  function owned(id: string, actorKey: string): CurationClaim | null {
    const row = db
      .prepare('SELECT * FROM curation_claims WHERE id=? AND actor_key=?')
      .get(id, actorKey);
    return row ? claimOf(row) : null;
  }
  function isLive(id: string) {
    return (
      db
        .prepare(`SELECT 1 FROM curation_claims c WHERE c.id=@id AND ${live}`)
        .get({ id, now: clock() }) !== undefined
    );
  }
  function release(id: string) {
    db.prepare(
      'UPDATE curation_claims SET released_at=?,generation=generation+1 WHERE id=? AND released_at IS NULL',
    ).run(clock(), id);
  }

  return {
    owned,
    isLive,
    /** The oldest live claim on a track. */
    onTrack(trackRef: string): CurationClaim | null {
      const row = db
        .prepare(
          `SELECT c.* FROM ${held} WHERE i.track_ref=@trackRef AND ${live} ORDER BY c.created_at LIMIT 1`,
        )
        .get({ trackRef, now: clock() });
      return row ? claimOf(row) : null;
    },
    onFile(fileIdentity: string): Pick<CurationClaim, 'id' | 'actorKey'> | null {
      const row = db
        .prepare(
          `SELECT c.id,c.actor_key FROM ${held} WHERE i.file_identity=@fileIdentity AND ${live} LIMIT 1`,
        )
        .get({ fileIdentity, now: clock() });
      return row ? { id: String(row.id), actorKey: String(row.actor_key) } : null;
    },
    files: (id: string): ClaimedFile[] =>
      db
        .prepare('SELECT * FROM curation_claim_items WHERE claim_id=? ORDER BY file_identity')
        .all(id)
        .map(fileOf),

    /** Adds one file. The first file creates the claim. */
    grant(
      claim: Omit<CurationClaim, 'generation'> & { createdAt: number },
      file: ClaimedFile,
    ): void {
      db.prepare(
        'INSERT OR IGNORE INTO curation_claims SELECT ?,?,?,?,1,claim_epoch,?,?,NULL FROM curation_state WHERE singleton=1',
      ).run(
        claim.id,
        claim.actorKey,
        claim.purpose,
        JSON.stringify(claim.fields),
        claim.createdAt,
        claim.leaseUntil,
      );
      db.prepare('INSERT INTO curation_claim_items VALUES(?,?,?,?,?)').run(
        claim.id,
        file.trackRef,
        file.fileIdentity,
        file.bindingRevision,
        file.expectedRevision,
      );
    },
    renew(id: string, leaseUntil: number): void {
      db.prepare('UPDATE curation_claims SET generation=generation+1,lease_until=? WHERE id=?').run(
        leaseUntil,
        id,
      );
    },
    /** Releasing again changes nothing. */
    release,
    /** The work on one track is done; the claim ends with its last track. */
    consume(id: string, trackRef: string): void {
      db.prepare('DELETE FROM curation_claim_items WHERE claim_id=? AND track_ref=?').run(
        id,
        trackRef,
      );
      if (!db.prepare('SELECT 1 FROM curation_claim_items WHERE claim_id=?').get(id)) release(id);
    },

    /** The file this live claim lets its owner change in these fields, or null. */
    permits(request: {
      id: string;
      actorKey: string;
      generation: number;
      purpose: ClaimPurpose;
      fields: readonly CurationField[];
      trackRef: string;
    }): ClaimedFile | null {
      const claim = owned(request.id, request.actorKey);
      if (
        !claim ||
        !isLive(claim.id) ||
        claim.generation !== request.generation ||
        claim.purpose !== request.purpose ||
        request.fields.some((field) => !claim.fields.includes(field))
      )
        return null;
      const row = db
        .prepare('SELECT * FROM curation_claim_items WHERE claim_id=? AND track_ref=?')
        .get(claim.id, request.trackRef);
      return row ? fileOf(row) : null;
    },
    /** Checks once more, while the job is written, that the claim holds this very file. */
    holds(
      request: { id: string; actorKey: string; generation: number },
      file: Omit<ClaimedFile, 'trackRef'>,
    ): boolean {
      return (
        db
          .prepare(
            `SELECT 1 FROM ${held} WHERE c.id=@id AND c.actor_key=@actorKey AND c.generation=@generation AND ${live} AND i.file_identity=@fileIdentity AND i.binding_revision=@bindingRevision AND i.expected_revision=@expectedRevision`,
          )
          .get({
            id: request.id,
            actorKey: request.actorKey,
            generation: request.generation,
            fileIdentity: file.fileIdentity,
            bindingRevision: file.bindingRevision,
            expectedRevision: file.expectedRevision,
            now: clock(),
          }) !== undefined
      );
    },
    /**
     * A job submitted under a claim saved its file, so that claim now expects the saved revision.
     * Only its own accepted job does this: another edit must stay visible as a changed file.
     */
    savedByJob(jobId: string, file: Omit<ClaimedFile, 'trackRef'>, savedRevision: string): void {
      db.prepare(
        "UPDATE curation_claim_items SET expected_revision=? WHERE file_identity=? AND binding_revision=? AND expected_revision=? AND claim_id IN (SELECT json_extract(result_json,'$.claimId') FROM curation_operations WHERE route='write' AND json_extract(result_json,'$.jobId')=?)",
      ).run(savedRevision, file.fileIdentity, file.bindingRevision, file.expectedRevision, jobId);
    },
  };
}
