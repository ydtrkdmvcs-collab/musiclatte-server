import { createHash } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { OrganizationStatusItem, OrganizationStatusTarget } from '@musiclatte/contracts';
import type { ManagementDatabase } from './database.js';
import { createMediaLinkChanges } from './media-link-repository.js';
import { validateExistingRelativeKey, validateRelativeKey } from '../imports/policy.js';
import {
  advanceOrganizationState,
  claimOrganizationState,
  failOrganizationState,
  organizationNotMoved,
  organizationAbandoned,
  organizationRestored,
  organizationStages,
  organizationPathDrivingFields,
  organizationWorkFor,
  organizationWorks,
  projectOrganizationState,
  restoreOrganizationState,
  withdrawOrganizationMove,
  type OrganizationRecoveryOwner,
  type OrganizationStage,
  type OrganizationState,
  type OrganizationWork,
} from '../metadata/organization-state.js';
import { decodeMetadataReferences, type MetadataReferences } from '../metadata/reference-check.js';
import { transientSqliteContention } from './sqlite-contention.js';
import { claimIsLive, metadataInProgress } from './library-file-occupancy.js';

type Row = Record<string, SQLOutputValue>;
const stateOf = (row: Row): OrganizationState => ({
  stage: row.stage as OrganizationStage,
  errorCode: row.error_code === undefined ? null : (row.error_code as string | null),
  nextOwner: row.next_owner as OrganizationRecoveryOwner | null,
});
const firstRetryMs = 5_000;
const longestRetryMs = 15 * 60_000;
const longestWaitMs = 24 * 60 * 60_000;
const hex = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const text = (value: unknown) => {
  if (typeof value !== 'string' || !value) throw new Error('Storage unavailable');
  return value;
};
const integer = (value: unknown) => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('Storage unavailable');
  return value;
};

export interface OrganizationIntent {
  id: string;
  itemId: string;
  identityKey: string;
  libraryId: string;
  operationIdHash: string;
  requestHash: string;
  actorTokenId: string;
  policyRevision: number;
  policyVersion: 'id3-managed-v1';
  metadataJobId: string;
  metadataRevision: string;
  sourceEvidence: readonly { url: string; kind: string; fields: readonly string[] }[];
  mediaLinkId: string;
  sourceKey: string;
  targetKey: string;
  oldTrackId: string;
  fileIdentity: string;
  audioIdentity: string;
  encryptedJobGrant: string;
  grantEpoch: string;
}

export type OrganizationNoOpIntent = Omit<OrganizationIntent, 'encryptedJobGrant' | 'grantEpoch'>;

export interface OrganizationClaim {
  itemId: string;
  jobId: string;
  libraryId: string;
  workerId: string;
  generation: number;
  stage: OrganizationStage;
  sourceKey: string;
  targetKey: string;
  fileIdentity: string;
  audioIdentity: string;
  oldTrackId: string;
  newTrackId: string | null;
  preimage: {
    device: string;
    inode: string;
    digest: string;
    mode: number;
    uid: number;
    gid: number;
    audioIdentity: string;
    targetParentDevice: string;
    targetParentInode: string;
  } | null;
}

function decodeItem(row: Row) {
  if (
    !organizationStages.includes(row.stage as OrganizationStage) ||
    !hex(row.file_identity) ||
    !hex(row.audio_identity)
  )
    throw new Error('Storage unavailable');
  return {
    itemId: text(row.id),
    jobId: text(row.job_id),
    stage: row.stage as OrganizationStage,
    sourceKey: text(row.source_key),
    targetKey: text(row.target_key),
    oldTrackId: text(row.old_track_id),
    newTrackId: row.new_track_id === null ? null : text(row.new_track_id),
    fileIdentity: text(row.file_identity),
    audioIdentity: text(row.audio_identity),
    generation: integer(row.generation),
    errorCode: row.error_code === null ? null : text(row.error_code),
    nextOwner: row.next_owner as OrganizationRecoveryOwner | null,
    preimage:
      row.source_digest === null
        ? null
        : {
            device: text(row.source_device),
            inode: text(row.source_inode),
            digest: text(row.source_digest),
            mode: integer(row.source_mode),
            uid: integer(row.source_uid),
            gid: integer(row.source_gid),
            audioIdentity: text(row.audio_identity),
            targetParentDevice: text(row.target_parent_device),
            targetParentInode: text(row.target_parent_inode),
          },
  };
}

/** Prepares the operations of a restored copy: every lease and grant of the original is void. */
export function resetRestoredOrganizations(db: DatabaseSync): void {
  db.prepare(
    'UPDATE organization_attempts SET finished_at=started_at,error_code=? WHERE finished_at IS NULL',
  ).run(organizationRestored);
  const update = db.prepare(
    'UPDATE organization_items SET encrypted_job_grant=NULL,grant_epoch=NULL,lease_owner=NULL,lease_expires_at=NULL,generation=generation+1,stage=?,error_code=?,next_owner=? WHERE id=?',
  );
  for (const row of db
    .prepare('SELECT id,stage,error_code,next_owner FROM organization_items')
    .all()) {
    const state = restoreOrganizationState(stateOf(row));
    update.run(state.stage, state.errorCode ?? null, state.nextOwner ?? null, text(row.id));
  }
}
export function validateOrganizationStorage(db: DatabaseSync): void {
  for (const raw of db
    .prepare(
      'SELECT i.*,j.identity_key,j.library_id,j.request_hash,j.source_evidence_json FROM organization_items i JOIN organization_jobs j ON j.id=i.job_id',
    )
    .iterate()) {
    const row = raw as Row;
    const item = decodeItem(row);
    if (!hex(row.identity_key) || !hex(row.request_hash)) throw new Error('Storage unavailable');
    validateExistingRelativeKey(item.sourceKey);
    validateRelativeKey(item.targetKey);
    const evidence = JSON.parse(text(row.source_evidence_json)) as unknown;
    if (!Array.isArray(evidence) || Buffer.byteLength(text(row.source_evidence_json)) > 65536)
      throw new Error('Storage unavailable');
    if (row.baseline_json !== null && Buffer.byteLength(text(row.baseline_json)) > 1024 * 1024)
      throw new Error('Storage unavailable');
    const verifiedNoOp =
      item.stage === 'succeeded' &&
      item.sourceKey === item.targetKey &&
      item.oldTrackId === item.newTrackId &&
      row.baseline_json === null &&
      row.source_device === null &&
      row.source_inode === null &&
      row.source_digest === null &&
      row.source_mode === null &&
      row.source_uid === null &&
      row.source_gid === null &&
      row.target_parent_device === null &&
      row.target_parent_inode === null &&
      row.encrypted_job_grant === null &&
      row.grant_epoch === null &&
      row.generation === 0 &&
      Boolean(
        db
          .prepare(
            "SELECT 1 FROM organization_events WHERE item_id=? AND kind='stage_changed' AND json_extract(payload_json,'$.stage')='succeeded' AND json_extract(payload_json,'$.mode')='verified_no_op' LIMIT 1",
          )
          .get(item.itemId),
      );
    if (
      [
        'moving',
        'moved',
        'scanning',
        'rebound',
        'migrating_references',
        'verifying',
        'succeeded',
      ].includes(item.stage) &&
      !verifiedNoOp &&
      (!hex(row.source_digest) ||
        typeof row.source_device !== 'string' ||
        !/^\d+$/.test(row.source_device) ||
        typeof row.source_inode !== 'string' ||
        !/^\d+$/.test(row.source_inode) ||
        typeof row.target_parent_device !== 'string' ||
        !/^\d+$/.test(row.target_parent_device) ||
        typeof row.target_parent_inode !== 'string' ||
        !/^\d+$/.test(row.target_parent_inode))
    )
      throw new Error('Storage unavailable');
  }
  for (const raw of db.prepare('SELECT * FROM organization_reference_checkpoints').iterate()) {
    const row = raw as Row;
    if (
      !['playlist', 'star'].includes(text(row.kind)) ||
      !['pending', 'completed', 'conflict', 'failed'].includes(text(row.status)) ||
      Buffer.byteLength(text(row.baseline_json)) > 1024 * 1024 ||
      Buffer.byteLength(text(row.desired_json)) > 1024 * 1024
    )
      throw new Error('Storage unavailable');
  }
  for (const raw of db.prepare('SELECT * FROM organization_target_replacements').iterate()) {
    const row = raw as Row;
    let referenceDigests: unknown;
    try {
      referenceDigests = JSON.parse(text(row.reference_snapshot_digests_json));
    } catch {
      throw new Error('Storage unavailable');
    }
    if (
      !hex(row.operation_id_hash) ||
      !hex(row.request_hash) ||
      !hex(row.backup_receipt_digest) ||
      !Array.isArray(referenceDigests) ||
      referenceDigests.length < 1 ||
      referenceDigests.length > 16 ||
      new Set(referenceDigests).size !== referenceDigests.length ||
      !referenceDigests.every(hex)
    )
      throw new Error('Storage unavailable');
  }
}

export function createOrganizationRepository(options: {
  database: ManagementDatabase;
  clock: () => number;
}) {
  const { database, clock } = options;
  const db = database.connection;
  const links = createMediaLinkChanges(db);
  const now = () => {
    const value = clock();
    if (!Number.isSafeInteger(value) || value < 0) throw new Error('invalid_time');
    return value;
  };
  const atomic = <T>(work: () => T): T => (db.isTransaction ? work() : database.transaction(work));
  const event = (itemId: string, kind: string, payload: unknown) =>
    db
      .prepare(
        'INSERT INTO organization_events(item_id,kind,payload_json,created_at) VALUES(?,?,?,?)',
      )
      .run(itemId, kind, JSON.stringify(payload), now());
  const publishIdentityResolution = (
    itemId: string,
    mediaLinkId: string,
    resolution: 'replacement_pending' | 'replacement_verified',
  ) => {
    const timestamp = now();
    const marker = db
      .prepare(
        'INSERT OR IGNORE INTO organization_identity_publications(item_id,resolution,created_at) VALUES(?,?,?)',
      )
      .run(itemId, resolution, timestamp);
    if (marker.changes === 0) return;
    db.prepare(
      `INSERT INTO metadata_changes(
        item_id,media_link_id,identity_key,library_id,old_revision,new_revision,
        related_ids_json,cover_generation,changed_fields_json,reflection_result,created_at
      )
      SELECT item_id,media_link_id,identity_key,library_id,old_revision,new_revision,
        related_ids_json,cover_generation,changed_fields_json,reflection_result,?
      FROM metadata_changes
      WHERE sequence=(SELECT MAX(sequence) FROM metadata_changes WHERE media_link_id=?)
      ON CONFLICT(item_id) DO UPDATE SET sequence=excluded.sequence,created_at=excluded.created_at`,
    ).run(timestamp, mediaLinkId);
  };
  const rowFor = (itemId: string) =>
    db.prepare('SELECT * FROM organization_items WHERE id=?').get(itemId) as Row | undefined;
  const owned = (claim: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'>) => {
    const row = rowFor(claim.itemId);
    if (
      !row ||
      row.lease_owner !== claim.workerId ||
      row.generation !== claim.generation ||
      Number(row.lease_expires_at) <= now()
    )
      throw new Error('conflict');
    return row;
  };
  const endAttempt = (
    claim: Pick<OrganizationClaim, 'itemId' | 'generation'>,
    at: number,
    errorCode: string | null,
  ) =>
    db
      .prepare(
        'UPDATE organization_attempts SET finished_at=?,error_code=? WHERE item_id=? AND generation=?',
      )
      .run(at, errorCode, claim.itemId, claim.generation);
  const enter = (
    claim: Pick<OrganizationClaim, 'itemId' | 'generation'>,
    state: OrganizationState,
    release: boolean,
  ) => {
    const at = now();
    const finished = organizationWorkFor(state) === null;
    db.prepare(
      `UPDATE organization_items SET stage=?,error_code=?,next_owner=?,stage_changed_at=?${
        release ? ',lease_owner=NULL,lease_expires_at=NULL' : ''
      }${finished ? ',encrypted_job_grant=NULL,grant_epoch=NULL' : ''} WHERE id=?`,
    ).run(state.stage, state.errorCode ?? null, state.nextOwner ?? null, at, claim.itemId);
    if (release) endAttempt(claim, at, state.errorCode ?? null);
    event(claim.itemId, 'stage_changed', {
      stage: state.stage,
      errorCode: state.errorCode ?? null,
      nextOwner: state.nextOwner ?? null,
    });
    return decodeItem(rowFor(claim.itemId)!);
  };
  const acceptedAt = (itemId: string) =>
    integer(
      db
        .prepare(
          "SELECT max(created_at) AS at FROM organization_events WHERE item_id=? AND kind IN ('accepted','transient_requeued')",
        )
        .get(itemId)?.at,
    );
  /**
   * When an operation may be tried again, from its failures since the last success. A retry the
   * user asked for moves `stage_changed_at` past the last attempt and does not wait.
   */
  const nextAttemptAt = (row: Row): number => {
    let failures = 0;
    let last = 0;
    for (const attempt of db
      .prepare(
        'SELECT finished_at,error_code FROM organization_attempts WHERE item_id=? AND finished_at IS NOT NULL AND error_code IS NOT ? ORDER BY generation DESC LIMIT 10',
      )
      .iterate(text(row.id), organizationRestored)) {
      if (attempt.error_code === null) break;
      last = Math.max(last, integer(attempt.finished_at));
      failures += 1;
    }
    if (!failures || integer(row.stage_changed_at) > last) return 0;
    return last + Math.min(longestRetryMs, firstRetryMs * 2 ** (failures - 1));
  };
  const readJob = (id: string, identityKey?: string) => {
    const job = db.prepare('SELECT * FROM organization_jobs WHERE id=?').get(id) as Row | undefined;
    if (!job || (identityKey && job.identity_key !== identityKey)) return null;
    const item = rowFor(
      text(db.prepare('SELECT id FROM organization_items WHERE job_id=?').get(id)?.id),
    );
    if (!item) throw new Error('Storage unavailable');
    return {
      id: text(job.id),
      identityKey: text(job.identity_key),
      libraryId: text(job.library_id),
      requestHash: text(job.request_hash),
      item: decodeItem(item),
    };
  };
  return {
    readOrganizationStatuses(input: {
      targets: readonly OrganizationStatusTarget[];
      allowedLibraryIds: readonly string[];
      currentPolicyVersion: string;
      requireInventoryIdentity?: boolean;
      signal?: AbortSignal;
    }): OrganizationStatusItem[] {
      input.signal?.throwIfAborted();
      if (
        input.targets.length < 1 ||
        input.targets.length > 100 ||
        !input.currentPolicyVersion ||
        input.allowedLibraryIds.some((libraryId) => !libraryId)
      )
        throw new Error('invalid_organization_status_lookup');
      const targetKeys = input.targets.map((target) =>
        target.kind === 'track' ? `track:${target.trackId}` : `media_link:${target.mediaLinkId}`,
      );
      if (
        input.targets.some((target) =>
          target.kind === 'track' ? !target.trackId : !target.mediaLinkId,
        ) ||
        new Set(targetKeys).size !== targetKeys.length
      )
        throw new Error('invalid_organization_status_lookup');
      if (input.allowedLibraryIds.length === 0)
        return input.targets.map((target) => ({
          target,
          state: 'unknown',
          reason: 'identity_unavailable',
          stage: null,
          changedAt: null,
        }));

      const requested = input.targets.map(() => '(?,?,?)').join(',');
      const libraries = input.allowedLibraryIds.map(() => '?').join(',');
      const pathFields = organizationPathDrivingFields.map(() => '?').join(',');
      const bindings: Array<string | number> = input.targets.flatMap((target, ordinal) => [
        ordinal,
        target.kind,
        target.kind === 'track' ? target.trackId : target.mediaLinkId,
      ]);
      bindings.push(...input.allowedLibraryIds);
      bindings.push(...organizationPathDrivingFields);
      const rows = db
        .prepare(
          `WITH requested(ordinal,kind,target_id) AS (VALUES ${requested}),
          scoped AS (
            SELECT r.ordinal,r.kind,r.target_id,
              CASE WHEN count(m.id)=1 THEN min(m.id) ELSE NULL END AS media_link_id
            FROM requested r
            LEFT JOIN media_links m
              ON m.library_id IN (${libraries})
              AND m.availability='available'
              AND ((r.kind='track' AND m.gonic_song_id=r.target_id)
                OR (r.kind='media_link' AND m.id=r.target_id))
            GROUP BY r.ordinal,r.kind,r.target_id
          )
          SELECT s.ordinal,m.id AS media_link_id,m.library_id,m.relative_file_key,m.gonic_song_id,
            m.revision AS media_link_revision,i.id AS item_id,i.stage,i.stage_changed_at,
            i.new_track_id,i.target_key,j.policy_version,
            (SELECT imported.source_id FROM import_items imported
              WHERE imported.media_link_id=m.id
                AND imported.stage IN ('registering','ready','duplicate')
              ORDER BY imported.id LIMIT 1
            ) AS import_source_id,
            l.media_link_id AS source_location_media_link_id,
            l.source_id AS source_location_source_id,l.managed_key,
            l.organization_item_id,
            (SELECT max(c.sequence)
              FROM metadata_changes c
              JOIN metadata_items mi ON mi.id=c.item_id
              WHERE mi.job_id=j.metadata_job_id AND c.media_link_id=m.id
            ) AS metadata_watermark,
            EXISTS(
              SELECT 1 FROM metadata_changes later,json_each(later.changed_fields_json) field
              WHERE later.media_link_id=m.id
                AND later.sequence>(SELECT max(c.sequence)
                  FROM metadata_changes c
                  JOIN metadata_items mi ON mi.id=c.item_id
                  WHERE mi.job_id=j.metadata_job_id AND c.media_link_id=m.id)
                AND field.value IN (${pathFields})
            ) AS path_metadata_changed,
            EXISTS(
              SELECT 1 FROM curation_tracks c
              WHERE c.media_link_id=m.id AND c.library_id=m.library_id
                AND c.track_id=m.gonic_song_id AND c.binding_revision=m.revision
                AND c.tombstoned=0 AND c.validation='verified'
            ) AS inventory_matches
          FROM scoped s
          LEFT JOIN media_links m ON m.id=s.media_link_id
          LEFT JOIN organization_items i ON i.id=(
            SELECT latest.id FROM organization_items latest
            WHERE latest.media_link_id=m.id
            ORDER BY latest.stage_changed_at DESC,latest.id DESC LIMIT 1
          )
          LEFT JOIN organization_jobs j ON j.id=i.job_id
          LEFT JOIN organization_source_locations l ON l.media_link_id=m.id
          ORDER BY s.ordinal`,
        )
        .all(...bindings) as Row[];
      input.signal?.throwIfAborted();
      if (rows.length !== input.targets.length) throw new Error('Storage unavailable');
      return rows.map((row, ordinal) => {
        const target = input.targets[ordinal]!;
        const stage = row.stage === null ? null : (row.stage as OrganizationStage);
        if (stage !== null && !organizationStages.includes(stage))
          throw new Error('Storage unavailable');
        const identityAvailable =
          row.media_link_id !== null &&
          (!input.requireInventoryIdentity || row.inventory_matches === 1);
        const importSourceId = row.import_source_id === null ? null : text(row.import_source_id);
        const hasSourceLocation = row.source_location_media_link_id !== null;
        const verificationComplete =
          stage !== 'succeeded' ||
          (typeof row.metadata_watermark === 'number' &&
            (importSourceId === null || hasSourceLocation));
        const bindingMatches =
          stage !== 'succeeded' ||
          (row.new_track_id === row.gonic_song_id &&
            row.target_key === row.relative_file_key &&
            (importSourceId === null ||
              (row.source_location_media_link_id === row.media_link_id &&
                row.source_location_source_id === importSourceId &&
                row.managed_key === row.relative_file_key &&
                row.organization_item_id === row.item_id)));
        const publicState = projectOrganizationState({
          stage,
          identityAvailable,
          verificationComplete,
          pathMetadataChanged: row.path_metadata_changed === 1,
          bindingMatches,
          policyMatches: row.policy_version === input.currentPolicyVersion,
        });
        return {
          target,
          ...publicState,
          stage: identityAvailable ? stage : null,
          changedAt:
            identityAvailable && typeof row.stage_changed_at === 'number'
              ? row.stage_changed_at
              : null,
        };
      });
    },
    createOrReplay(input: OrganizationIntent) {
      return atomic(() => {
        const replay = db
          .prepare(
            'SELECT id,request_hash FROM organization_jobs WHERE identity_key=? AND operation_id_hash=?',
          )
          .get(input.identityKey, input.operationIdHash);
        if (replay) {
          if (replay.request_hash !== input.requestHash) throw new Error('conflict');
          const replayId = text(replay.id);
          const job = db.prepare('SELECT * FROM organization_jobs WHERE id=?').get(replayId) as
            Row | undefined;
          const item = db
            .prepare('SELECT * FROM organization_items WHERE job_id=?')
            .get(replayId) as Row | undefined;
          if (
            job &&
            item &&
            item.stage === 'failed' &&
            transientSqliteContention(item.error_code) &&
            item.new_track_id === null
          ) {
            if (
              input.id !== job.id ||
              input.itemId !== item.id ||
              input.identityKey !== job.identity_key ||
              input.libraryId !== job.library_id ||
              input.actorTokenId !== job.actor_token_id ||
              input.policyRevision !== job.policy_revision ||
              input.policyVersion !== job.policy_version ||
              input.metadataJobId !== job.metadata_job_id ||
              input.metadataRevision !== job.metadata_revision ||
              JSON.stringify(input.sourceEvidence) !== job.source_evidence_json ||
              input.mediaLinkId !== item.media_link_id ||
              input.sourceKey !== item.source_key ||
              input.targetKey !== item.target_key ||
              input.oldTrackId !== item.old_track_id ||
              input.fileIdentity !== item.file_identity ||
              input.audioIdentity !== item.audio_identity ||
              !input.encryptedJobGrant ||
              !hex(input.grantEpoch)
            )
              throw new Error('conflict');
            const stage = item.baseline_json === null ? 'queued' : 'references_captured';
            const updated = db
              .prepare(
                "UPDATE organization_items SET stage=?,error_code=NULL,next_owner=NULL,stage_changed_at=?,lease_owner=NULL,lease_expires_at=NULL,encrypted_job_grant=?,grant_epoch=? WHERE id=? AND stage='failed' AND new_track_id IS NULL AND lease_owner IS NULL",
              )
              .run(stage, now(), input.encryptedJobGrant, input.grantEpoch, input.itemId);
            if (Number(updated.changes) !== 1) throw new Error('conflict');
            event(input.itemId, 'transient_requeued', {
              stage,
              reason: 'sqlite_contention',
            });
          }
          return readJob(replayId, input.identityKey)!;
        }
        if (
          !input.id ||
          !input.itemId ||
          !hex(input.identityKey) ||
          !hex(input.operationIdHash) ||
          !hex(input.requestHash) ||
          !hex(input.fileIdentity) ||
          !hex(input.audioIdentity) ||
          !hex(input.grantEpoch) ||
          input.policyVersion !== 'id3-managed-v1' ||
          !Number.isSafeInteger(input.policyRevision) ||
          input.policyRevision < 1 ||
          !Array.isArray(input.sourceEvidence) ||
          Buffer.byteLength(JSON.stringify(input.sourceEvidence)) > 65536
        )
          throw new Error('invalid_organization_intent');
        validateExistingRelativeKey(input.sourceKey);
        validateRelativeKey(input.targetKey);
        const timestamp = now();
        db.prepare(
          'INSERT INTO organization_jobs(id,identity_key,library_id,operation_id_hash,request_hash,actor_token_id,policy_revision,policy_version,metadata_job_id,metadata_revision,source_evidence_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        ).run(
          input.id,
          input.identityKey,
          input.libraryId,
          input.operationIdHash,
          input.requestHash,
          input.actorTokenId,
          input.policyRevision,
          input.policyVersion,
          input.metadataJobId,
          input.metadataRevision,
          JSON.stringify(input.sourceEvidence),
          timestamp,
        );
        db.prepare(
          "INSERT INTO organization_items(id,job_id,media_link_id,source_key,target_key,old_track_id,file_identity,audio_identity,stage,encrypted_job_grant,grant_epoch,stage_changed_at) VALUES(?,?,?,?,?,?,?,?,'queued',?,?,?)",
        ).run(
          input.itemId,
          input.id,
          input.mediaLinkId,
          input.sourceKey,
          input.targetKey,
          input.oldTrackId,
          input.fileIdentity,
          input.audioIdentity,
          input.encryptedJobGrant,
          input.grantEpoch,
          timestamp,
        );
        event(input.itemId, 'accepted', {
          policyVersion: input.policyVersion,
          metadataRevision: input.metadataRevision,
        });
        return readJob(input.id, input.identityKey)!;
      });
    },
    createOrReplayNoOp(input: OrganizationNoOpIntent) {
      return atomic(() => {
        const replay = db
          .prepare(
            'SELECT id,request_hash FROM organization_jobs WHERE identity_key=? AND operation_id_hash=?',
          )
          .get(input.identityKey, input.operationIdHash);
        if (replay) {
          if (replay.request_hash !== input.requestHash) throw new Error('conflict');
          return readJob(text(replay.id), input.identityKey)!;
        }
        if (
          !input.id ||
          !input.itemId ||
          !hex(input.identityKey) ||
          !hex(input.operationIdHash) ||
          !hex(input.requestHash) ||
          !hex(input.fileIdentity) ||
          !hex(input.audioIdentity) ||
          input.policyVersion !== 'id3-managed-v1' ||
          !Number.isSafeInteger(input.policyRevision) ||
          input.policyRevision < 1 ||
          !Array.isArray(input.sourceEvidence) ||
          Buffer.byteLength(JSON.stringify(input.sourceEvidence)) > 65536 ||
          input.sourceKey !== input.targetKey ||
          !input.oldTrackId
        )
          throw new Error('invalid_organization_intent');
        validateExistingRelativeKey(input.sourceKey);
        validateRelativeKey(input.targetKey);
        const link = db.prepare('SELECT * FROM media_links WHERE id=?').get(input.mediaLinkId) as
          Row | undefined;
        if (
          !link ||
          link.library_id !== input.libraryId ||
          link.relative_file_key !== input.targetKey ||
          link.gonic_song_id !== input.oldTrackId ||
          link.availability !== 'available'
        )
          throw new Error('conflict');
        const timestamp = now();
        db.prepare(
          'INSERT INTO organization_jobs(id,identity_key,library_id,operation_id_hash,request_hash,actor_token_id,policy_revision,policy_version,metadata_job_id,metadata_revision,source_evidence_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        ).run(
          input.id,
          input.identityKey,
          input.libraryId,
          input.operationIdHash,
          input.requestHash,
          input.actorTokenId,
          input.policyRevision,
          input.policyVersion,
          input.metadataJobId,
          input.metadataRevision,
          JSON.stringify(input.sourceEvidence),
          timestamp,
        );
        db.prepare(
          "INSERT INTO organization_items(id,job_id,media_link_id,source_key,target_key,old_track_id,new_track_id,file_identity,audio_identity,stage,stage_changed_at) VALUES(?,?,?,?,?,?,?,?,?,'succeeded',?)",
        ).run(
          input.itemId,
          input.id,
          input.mediaLinkId,
          input.sourceKey,
          input.targetKey,
          input.oldTrackId,
          input.oldTrackId,
          input.fileIdentity,
          input.audioIdentity,
          timestamp,
        );
        const provenance = db
          .prepare(
            "SELECT source_id FROM import_items WHERE media_link_id=? AND stage IN ('registering','ready','duplicate') ORDER BY id LIMIT 1",
          )
          .get(input.mediaLinkId);
        if (provenance)
          db.prepare(
            'INSERT INTO organization_source_locations(media_link_id,source_id,managed_key,organization_item_id,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(media_link_id) DO UPDATE SET source_id=excluded.source_id,managed_key=excluded.managed_key,organization_item_id=excluded.organization_item_id,updated_at=excluded.updated_at',
          ).run(
            input.mediaLinkId,
            text(provenance.source_id),
            input.targetKey,
            input.itemId,
            timestamp,
          );
        event(input.itemId, 'accepted', {
          policyVersion: input.policyVersion,
          metadataRevision: input.metadataRevision,
          mode: 'verified_no_op',
        });
        event(input.itemId, 'stage_changed', {
          stage: 'succeeded',
          errorCode: null,
          nextOwner: null,
          mode: 'verified_no_op',
        });
        return readJob(input.id, input.identityKey)!;
      });
    },
    getJob: readJob,
    requestRetry(input: {
      itemId: string;
      identityKey: string;
      operationIdHash: string;
      requestHash: string;
    }) {
      return atomic(() => {
        if (!hex(input.identityKey) || !hex(input.operationIdHash) || !hex(input.requestHash))
          throw new Error('conflict');
        const row = db
          .prepare(
            `SELECT i.*,j.identity_key,${organizationAbandoned} AS abandoned FROM organization_items i JOIN organization_jobs j ON j.id=i.job_id WHERE i.id=?`,
          )
          .get(input.itemId) as Row | undefined;
        if (!row || row.identity_key !== input.identityKey) throw new Error('not_found');
        const prior = db
          .prepare(
            "SELECT payload_json FROM organization_events WHERE item_id=? AND kind='retry_requested' ORDER BY sequence",
          )
          .all(input.itemId)
          .map((event) => JSON.parse(String(event.payload_json)) as Record<string, unknown>)
          .find((payload) => payload.operationIdHash === input.operationIdHash);
        if (prior) {
          if (prior.requestHash !== input.requestHash) throw new Error('conflict');
          return readJob(text(row.job_id), input.identityKey)!;
        }
        if (row.stage !== 'recovery_required' || row.lease_owner !== null) {
          if (
            [
              'moving',
              'moved',
              'scanning',
              'rebound',
              'migrating_references',
              'verifying',
              'succeeded',
            ].includes(String(row.stage))
          )
            return readJob(text(row.job_id), input.identityKey)!;
          throw new Error('conflict');
        }
        if (
          row.abandoned ||
          !['filesystem', 'gonic', 'references', 'verification'].includes(String(row.next_owner))
        )
          throw new Error('conflict');
        event(input.itemId, 'retry_requested', {
          operationIdHash: input.operationIdHash,
          requestHash: input.requestHash,
          nextOwner: row.next_owner,
        });
        db.prepare('UPDATE organization_items SET stage_changed_at=? WHERE id=?').run(
          now(),
          input.itemId,
        );
        return readJob(text(row.job_id), input.identityKey)!;
      });
    },
    /**
     * Takes over the next work that may run now, in the caller's order of preference. An operation
     * that keeps failing waits longer each time, so it cannot keep the others from their turn.
     */
    claimNext(input: {
      workerId: string;
      leaseDurationMs: number;
      works?: readonly OrganizationWork[];
    }): (OrganizationClaim & { work: OrganizationWork }) | null {
      return atomic(() => {
        if (
          !input.workerId ||
          !Number.isSafeInteger(input.leaseDurationMs) ||
          input.leaseDurationMs < 1
        )
          throw new Error('invalid_claim');
        const timestamp = now();
        const waiting = db
          .prepare(
            `SELECT id,stage,next_owner,stage_changed_at FROM organization_items WHERE stage NOT IN ('succeeded','failed','conflict') AND NOT ${organizationAbandoned} AND (lease_owner IS NULL OR lease_expires_at<=?) ORDER BY stage_changed_at,id`,
          )
          .all(timestamp) as Row[];
        for (const work of input.works ?? organizationWorks) {
          const row = waiting.find(
            (candidate) =>
              organizationWorkFor(stateOf(candidate)) === work &&
              nextAttemptAt(candidate) <= timestamp,
          );
          if (!row) continue;
          const itemId = text(row.id);
          const state = claimOrganizationState(stateOf(row));
          db.prepare(
            'UPDATE organization_items SET stage=?,generation=generation+1,lease_owner=?,lease_expires_at=?,stage_changed_at=?,error_code=coalesce(?,error_code),next_owner=coalesce(?,next_owner) WHERE id=?',
          ).run(
            state.stage,
            input.workerId,
            timestamp + input.leaseDurationMs,
            timestamp,
            state.errorCode ?? null,
            state.nextOwner ?? null,
            itemId,
          );
          const claimed = decodeItem(rowFor(itemId)!);
          db.prepare(
            'INSERT INTO organization_attempts(item_id,generation,owner,started_at) VALUES(?,?,?,?)',
          ).run(itemId, claimed.generation, input.workerId, timestamp);
          const libraryId = text(
            db.prepare('SELECT library_id FROM organization_jobs WHERE id=?').get(claimed.jobId)
              ?.library_id,
          );
          return { ...claimed, libraryId, workerId: input.workerId, work };
        }
        return null;
      });
    },
    renew(
      input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'>,
      leaseDurationMs: number,
    ) {
      atomic(() => {
        owned(input);
        db.prepare('UPDATE organization_items SET lease_expires_at=? WHERE id=?').run(
          now() + leaseDurationMs,
          input.itemId,
        );
      });
    },
    /** Every attempt before the move records them again: their owner may change them meanwhile. */
    recordReferences(
      input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
        baseline: unknown;
      },
    ) {
      return atomic(() => {
        const row = owned(input);
        const baseline = JSON.stringify(decodeMetadataReferences(input.baseline));
        if (Buffer.byteLength(baseline) > 1024 * 1024) throw new Error('conflict');
        const state =
          row.stage === 'references_captured'
            ? stateOf(row)
            : advanceOrganizationState(stateOf(row), 'references_captured');
        db.prepare(
          'UPDATE organization_items SET baseline_json=?,stage=?,stage_changed_at=? WHERE id=?',
        ).run(baseline, state.stage, now(), input.itemId);
        event(input.itemId, 'references_captured', {});
      });
    },
    recordMovePreimage(
      input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
        preimage: {
          device: string;
          inode: string;
          digest: string;
          mode: number;
          uid: number;
          gid: number;
          audioIdentity: string;
          targetParentDevice: string;
          targetParentInode: string;
        };
      },
    ) {
      return atomic(() => {
        const row = owned(input);
        const value = input.preimage;
        if (
          row.stage !== 'references_captured' ||
          !/^\d+$/.test(value.device) ||
          !/^\d+$/.test(value.inode) ||
          !/^\d+$/.test(value.targetParentDevice) ||
          !/^\d+$/.test(value.targetParentInode) ||
          !hex(value.digest) ||
          !hex(value.audioIdentity) ||
          value.audioIdentity !== row.audio_identity ||
          ![value.mode, value.uid, value.gid].every(
            (number) => Number.isSafeInteger(number) && number >= 0,
          ) ||
          value.mode > 4095
        )
          throw new Error('conflict');
        db.prepare(
          'UPDATE organization_items SET source_device=?,source_inode=?,source_digest=?,source_mode=?,source_uid=?,source_gid=?,target_parent_device=?,target_parent_inode=? WHERE id=?',
        ).run(
          value.device,
          value.inode,
          value.digest,
          value.mode,
          value.uid,
          value.gid,
          value.targetParentDevice,
          value.targetParentInode,
          input.itemId,
        );
        event(input.itemId, 'move_preimage_recorded', {
          device: value.device,
          inode: value.inode,
          digest: value.digest,
          mode: value.mode,
          uid: value.uid,
          gid: value.gid,
          targetParentDevice: value.targetParentDevice,
          targetParentInode: value.targetParentInode,
        });
      });
    },
    /** One step forward. A stage that hands over to other work also gives up the lease. */
    transition(
      input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
        stage: OrganizationStage;
        newTrackId?: string | null;
      },
    ) {
      return atomic(() => {
        const row = owned(input);
        if (input.stage === 'succeeded') throw new Error('invalid_transition');
        const state = advanceOrganizationState(stateOf(row), input.stage);
        if (input.newTrackId)
          db.prepare('UPDATE organization_items SET new_track_id=? WHERE id=?').run(
            input.newTrackId,
            input.itemId,
          );
        return enter(input, state, state.stage === 'moved' || state.stage === 'rebound');
      });
    },
    /**
     * Ends this attempt. After the move, recovery takes over. Before it the operation ends too,
     * unless the attempt learned nothing: then it keeps its stage and is tried again for a day.
     */
    fail(
      input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
        errorCode: string;
        wait?: boolean;
      },
    ) {
      return atomic(() => {
        const row = owned(input);
        const state = stateOf(row);
        const at = now();
        if (
          input.wait &&
          organizationNotMoved(state.stage) &&
          at - acceptedAt(input.itemId) < longestWaitMs
        ) {
          db.prepare(
            'UPDATE organization_items SET lease_owner=NULL,lease_expires_at=NULL WHERE id=?',
          ).run(input.itemId);
          endAttempt(input, at, input.errorCode);
          return decodeItem(rowFor(input.itemId)!);
        }
        return enter(input, failOrganizationState(state, input.errorCode), true);
      });
    },
    completeVerifiedReferences(
      input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'>,
    ) {
      return atomic(() => {
        const row = owned(input);
        if (
          row.stage !== 'verifying' ||
          row.new_track_id === null ||
          db
            .prepare(
              "SELECT 1 FROM organization_reference_checkpoints WHERE item_id=? AND status<>'completed' LIMIT 1",
            )
            .get(input.itemId)
        )
          throw new Error('conflict');
        const timestamp = now();
        db.prepare(
          "UPDATE organization_items SET stage='succeeded',error_code=NULL,next_owner=NULL,stage_changed_at=?,lease_owner=NULL,lease_expires_at=NULL,encrypted_job_grant=NULL,grant_epoch=NULL WHERE id=?",
        ).run(timestamp, input.itemId);
        db.prepare(
          'UPDATE organization_attempts SET finished_at=?,error_code=NULL WHERE item_id=? AND generation=?',
        ).run(timestamp, input.itemId, input.generation);
        event(input.itemId, 'stage_changed', {
          stage: 'succeeded',
          errorCode: null,
          nextOwner: null,
        });
        publishIdentityResolution(input.itemId, text(row.media_link_id), 'replacement_verified');
        return decodeItem(rowFor(input.itemId)!);
      });
    },
    putReferenceCheckpoint(
      input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
        kind: 'playlist' | 'star';
        referenceId: string;
        baseline: unknown;
        desired: unknown;
        allowApprovedReplacementExpansion?: boolean;
      },
    ) {
      return atomic(() => {
        const row = owned(input);
        if (row.stage !== 'migrating_references') throw new Error('conflict');
        const baseline = JSON.stringify(input.baseline);
        const desired = JSON.stringify(input.desired);
        const existing = db
          .prepare(
            'SELECT baseline_json,desired_json,status FROM organization_reference_checkpoints WHERE item_id=? AND kind=? AND reference_id=?',
          )
          .get(input.itemId, input.kind, input.referenceId);
        if (existing) {
          if (existing.baseline_json !== baseline || existing.desired_json !== desired) {
            const approvedExpansion =
              input.allowApprovedReplacementExpansion === true &&
              input.kind === 'star' &&
              input.referenceId === 'star' &&
              existing.baseline_json === baseline &&
              existing.desired_json === baseline &&
              baseline === 'false' &&
              desired === 'true' &&
              existing.status !== 'completed' &&
              Boolean(
                db
                  .prepare(
                    `SELECT 1
                     FROM organization_target_replacements r
                     JOIN organization_items i ON i.id=r.item_id
                     WHERE r.item_id=? AND r.displaced_track_id=i.new_track_id`,
                  )
                  .get(input.itemId),
              );
            if (!approvedExpansion) throw new Error('conflict');
            db.prepare(
              "UPDATE organization_reference_checkpoints SET desired_json=?,status='pending',error_code=NULL,updated_at=? WHERE item_id=? AND kind='star' AND reference_id='star'",
            ).run(desired, now(), input.itemId);
            event(input.itemId, 'reference_checkpoint_expanded', {});
            return;
          }
          if (existing.status !== 'completed')
            db.prepare(
              "UPDATE organization_reference_checkpoints SET status='pending',error_code=NULL,updated_at=? WHERE item_id=? AND kind=? AND reference_id=?",
            ).run(now(), input.itemId, input.kind, input.referenceId);
          return;
        }
        db.prepare(
          "INSERT INTO organization_reference_checkpoints(item_id,kind,reference_id,baseline_json,desired_json,status,updated_at) VALUES(?,?,?,?,?,'pending',?)",
        ).run(input.itemId, input.kind, input.referenceId, baseline, desired, now());
      });
    },
    completeReferenceCheckpoint(
      input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
        kind: 'playlist' | 'star';
        referenceId: string;
      },
    ) {
      return atomic(() => {
        owned(input);
        const result = db
          .prepare(
            "UPDATE organization_reference_checkpoints SET status='completed',error_code=NULL,updated_at=? WHERE item_id=? AND kind=? AND reference_id=? AND status IN ('pending','completed')",
          )
          .run(now(), input.itemId, input.kind, input.referenceId);
        if (result.changes !== 1) throw new Error('conflict');
      });
    },
    referenceCheckpoints(itemId: string) {
      return db
        .prepare(
          'SELECT kind,reference_id,status,error_code FROM organization_reference_checkpoints WHERE item_id=? ORDER BY kind,reference_id',
        )
        .all(itemId)
        .map((row) => ({
          kind: String(row.kind),
          referenceId: String(row.reference_id),
          status: String(row.status),
          errorCode: row.error_code === null ? null : String(row.error_code),
        }));
    },
    readBaseline(claim: OrganizationClaim): MetadataReferences {
      const row = owned(claim);
      if (row.baseline_json === null) throw new Error('reference_conflict');
      return decodeMetadataReferences(JSON.parse(text(row.baseline_json)));
    },
    approvedTargetReplacement(itemId: string, displacedTrackId: string) {
      return Boolean(
        db
          .prepare(
            'SELECT 1 FROM organization_target_replacements WHERE item_id=? AND displaced_track_id=?',
          )
          .get(itemId, displacedTrackId),
      );
    },
    hasApprovedTargetReplacement(itemId: string) {
      return Boolean(
        db.prepare('SELECT 1 FROM organization_target_replacements WHERE item_id=?').get(itemId),
      );
    },
    failReferenceCheckpoint(
      input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
        kind: 'playlist' | 'star';
        referenceId: string;
        errorCode: string;
      },
    ) {
      return atomic(() => {
        const row = owned(input);
        if (row.stage !== 'migrating_references' || !input.errorCode) throw new Error('conflict');
        const result = db
          .prepare(
            "UPDATE organization_reference_checkpoints SET status='conflict',error_code=?,updated_at=? WHERE item_id=? AND kind=? AND reference_id=? AND status<>'completed'",
          )
          .run(input.errorCode, now(), input.itemId, input.kind, input.referenceId);
        if (result.changes !== 1) throw new Error('conflict');
      });
    },
    bindSourceLocation(input: {
      itemId: string;
      mediaLinkId: string;
      sourceId: string;
      managedKey: string;
    }) {
      validateRelativeKey(input.managedKey);
      const item = rowFor(input.itemId);
      if (!item || item.media_link_id !== input.mediaLinkId || item.target_key !== input.managedKey)
        throw new Error('conflict');
      db.prepare(
        'INSERT INTO organization_source_locations(media_link_id,source_id,managed_key,organization_item_id,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(media_link_id) DO UPDATE SET source_id=excluded.source_id,managed_key=excluded.managed_key,organization_item_id=excluded.organization_item_id,updated_at=excluded.updated_at',
      ).run(input.mediaLinkId, input.sourceId, input.managedKey, input.itemId, now());
    },
    sourceLocation(sourceId: string) {
      const row = db
        .prepare('SELECT * FROM organization_source_locations WHERE source_id=?')
        .get(sourceId);
      return row
        ? {
            mediaLinkId: String(row.media_link_id),
            sourceId: String(row.source_id),
            managedKey: String(row.managed_key),
            itemId: String(row.organization_item_id),
          }
        : null;
    },
    approveTargetReplacement(input: {
      itemId: string;
      operationIdHash: string;
      requestHash: string;
      displacedTrackId: string;
      backupReceiptDigest: string;
      referenceSnapshotDigests: string[];
    }) {
      return atomic(() => {
        if (
          !input.displacedTrackId ||
          !hex(input.operationIdHash) ||
          !hex(input.requestHash) ||
          !hex(input.backupReceiptDigest) ||
          input.referenceSnapshotDigests.length < 1 ||
          input.referenceSnapshotDigests.length > 16 ||
          new Set(input.referenceSnapshotDigests).size !== input.referenceSnapshotDigests.length ||
          !input.referenceSnapshotDigests.every(hex)
        )
          throw new Error('conflict');
        const item = rowFor(input.itemId);
        if (!item || !['scanning', 'recovery_required'].includes(text(item.stage)))
          throw new Error('conflict');
        const job = db
          .prepare('SELECT library_id FROM organization_jobs WHERE id=?')
          .get(text(item.job_id)) as Row | undefined;
        if (!job) throw new Error('conflict');
        const aliases = db
          .prepare(
            'SELECT * FROM media_links WHERE library_id=? AND id<>? AND relative_file_key=? AND gonic_song_id=?',
          )
          .all(
            text(job.library_id),
            text(item.media_link_id),
            text(item.target_key),
            input.displacedTrackId,
          ) as Row[];
        if (aliases.length !== 1 || aliases[0]!.availability !== 'available')
          throw new Error('conflict');
        const aliasId = text(aliases[0]!.id);
        const referenceSnapshotDigests = JSON.stringify(input.referenceSnapshotDigests);
        const replay = db
          .prepare(
            'SELECT * FROM organization_target_replacements WHERE item_id=? OR operation_id_hash=?',
          )
          .get(input.itemId, input.operationIdHash) as Row | undefined;
        if (replay) {
          if (
            replay.item_id !== input.itemId ||
            replay.displaced_media_link_id !== aliasId ||
            replay.displaced_track_id !== input.displacedTrackId ||
            replay.operation_id_hash !== input.operationIdHash ||
            replay.request_hash !== input.requestHash ||
            replay.backup_receipt_digest !== input.backupReceiptDigest ||
            replay.reference_snapshot_digests_json !== referenceSnapshotDigests
          )
            throw new Error('conflict');
          return { displacedMediaLinkId: aliasId };
        }
        db.prepare(
          'INSERT INTO organization_target_replacements(item_id,displaced_media_link_id,displaced_track_id,operation_id_hash,request_hash,backup_receipt_digest,reference_snapshot_digests_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
        ).run(
          input.itemId,
          aliasId,
          input.displacedTrackId,
          input.operationIdHash,
          input.requestHash,
          input.backupReceiptDigest,
          referenceSnapshotDigests,
          now(),
        );
        event(input.itemId, 'target_replacement_approved', {});
        return { displacedMediaLinkId: aliasId };
      });
    },
    rebindCurrent(
      input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
        newTrackId: string;
        targetFileIdentity: string;
      },
    ) {
      return atomic(() => {
        const row = owned(input);
        if (row.stage !== 'scanning' || !input.newTrackId || !hex(input.targetFileIdentity))
          throw new Error('conflict');
        const job = db
          .prepare('SELECT library_id FROM organization_jobs WHERE id=?')
          .get(text(row.job_id))!;
        const libraryId = text(job.library_id);
        const mediaLinkId = text(row.media_link_id);
        const sourceKey = text(row.source_key);
        const targetKey = text(row.target_key);
        const oldTrackId = text(row.old_track_id);
        const link = db.prepare('SELECT * FROM media_links WHERE id=?').get(mediaLinkId) as
          Row | undefined;
        const conflictingLinks = db
          .prepare(
            'SELECT * FROM media_links WHERE library_id=? AND id<>? AND (relative_file_key=? OR gonic_song_id=?)',
          )
          .all(libraryId, mediaLinkId, targetKey, input.newTrackId) as Row[];
        if (
          !link ||
          link.library_id !== libraryId ||
          !(
            (link.relative_file_key === sourceKey && link.gonic_song_id === oldTrackId) ||
            (link.relative_file_key === targetKey && link.gonic_song_id === input.newTrackId)
          )
        )
          throw new Error('conflict');
        const curation = db
          .prepare('SELECT * FROM curation_tracks WHERE media_link_id=?')
          .all(mediaLinkId) as Row[];
        if (curation.length > 1) throw new Error('conflict');
        let trackRef = curation.length ? text(curation[0]!.id) : null;
        let adoptedTrackRef: string | null = null;
        let replacedTrackRef: string | null = null;
        if (conflictingLinks.length) {
          const alias = conflictingLinks.length === 1 ? conflictingLinks[0]! : null;
          const aliasId = alias ? text(alias.id) : '';
          const aliases = alias
            ? (db
                .prepare('SELECT * FROM curation_tracks WHERE media_link_id=?')
                .all(aliasId) as Row[])
            : [];
          const candidate = aliases.length === 1 ? aliases[0]! : null;
          const replacement = alias
            ? (db
                .prepare('SELECT * FROM organization_target_replacements WHERE item_id=?')
                .get(input.itemId) as Row | undefined)
            : undefined;
          const replacementApproved =
            replacement !== undefined &&
            replacement.displaced_media_link_id === aliasId &&
            replacement.displaced_track_id === alias?.gonic_song_id;
          let retiredKey = validateRelativeKey(
            `.musiclatte-retired/${replacementApproved && candidate ? text(candidate.file_identity) : input.targetFileIdentity}.mp3`,
          );
          const aliasOwned = alias
            ? db
                .prepare(
                  `SELECT 1 WHERE
                    EXISTS(SELECT 1 FROM metadata_items WHERE media_link_id=?) OR
                    EXISTS(SELECT 1 FROM metadata_changes WHERE media_link_id=?) OR
                    EXISTS(SELECT 1 FROM import_items WHERE media_link_id=?) OR
                    EXISTS(SELECT 1 FROM organization_items WHERE media_link_id=?) OR
                    EXISTS(SELECT 1 FROM organization_source_locations WHERE media_link_id=?) OR
                    EXISTS(SELECT 1 FROM curation_source_events WHERE media_link_id=?) OR
                    EXISTS(SELECT 1 FROM organization_selection_snapshot_items WHERE media_link_id=?)`,
                )
                .get(aliasId, aliasId, aliasId, aliasId, aliasId, aliasId, aliasId)
            : null;
          const aliasActiveWork = alias
            ? db
                .prepare(
                  `SELECT 1 WHERE
                    EXISTS(SELECT 1 FROM metadata_items items WHERE items.media_link_id=? AND ${metadataInProgress('items')}) OR
                    EXISTS(SELECT 1 FROM import_items WHERE media_link_id=? AND stage NOT IN ('ready','failed','cancelled','duplicate')) OR
                    EXISTS(SELECT 1 FROM organization_items WHERE media_link_id=? AND stage NOT IN ('succeeded','conflict','failed')) OR
                    EXISTS(SELECT 1 FROM organization_source_locations WHERE media_link_id=?)`,
                )
                .get(aliasId, aliasId, aliasId, aliasId)
            : null;
          const activeClaim =
            candidate && trackRef
              ? (() => {
                  const currentTime = now();
                  return db
                    .prepare(
                      `SELECT 1 FROM curation_claim_items items
                       JOIN curation_claims claims ON claims.id=items.claim_id
                       WHERE items.track_ref IN (@trackRef,@candidateId)
                         AND ${claimIsLive('claims', '@currentTime')} LIMIT 1`,
                    )
                    .get({
                      trackRef,
                      candidateId: text(candidate.id),
                      currentTime,
                    });
                })()
              : null;
          let retiredKeyConflict = alias
            ? db
                .prepare(
                  'SELECT 1 FROM media_links WHERE library_id=? AND id<>? AND relative_file_key=?',
                )
                .get(libraryId, aliasId, retiredKey)
            : null;
          if (replacementApproved && candidate && alias && retiredKeyConflict) {
            const retirementIdentity = createHash('sha256')
              .update(JSON.stringify([text(candidate.file_identity), input.itemId]))
              .digest('hex');
            retiredKey = validateRelativeKey(`.musiclatte-retired/${retirementIdentity}.mp3`);
            retiredKeyConflict = db
              .prepare(
                'SELECT 1 FROM media_links WHERE library_id=? AND id<>? AND relative_file_key=?',
              )
              .get(libraryId, aliasId, retiredKey);
          }
          const currentInvalid =
            !alias ||
            alias.relative_file_key !== targetKey ||
            alias.availability !== 'available' ||
            !candidate ||
            !trackRef ||
            curation[0]!.library_id !== libraryId ||
            curation[0]!.track_id !== oldTrackId ||
            curation[0]!.file_identity !== row.file_identity ||
            curation[0]!.audio_identity !== row.audio_identity ||
            curation[0]!.validation !== 'verified' ||
            curation[0]!.tombstoned !== 0 ||
            curation[0]!.format !== 'mp3' ||
            curation[0]!.base_status !== 'unreviewed' ||
            curation[0]!.receipt_id !== null ||
            candidate.library_id !== libraryId ||
            candidate.media_link_id !== aliasId ||
            candidate.validation !== 'verified' ||
            candidate.tombstoned !== 0 ||
            candidate.format !== 'mp3' ||
            candidate.base_status !== 'unreviewed' ||
            candidate.receipt_id !== null ||
            activeClaim ||
            retiredKeyConflict;
          const invalidApprovedReplacement =
            replacementApproved &&
            (alias!.gonic_song_id !== replacement!.displaced_track_id ||
              candidate!.track_id !== replacement!.displaced_track_id ||
              aliasActiveWork);
          const invalidAutomaticAdoption =
            !replacementApproved &&
            (alias!.gonic_song_id !== input.newTrackId ||
              candidate!.track_id !== input.newTrackId ||
              candidate!.file_identity !== input.targetFileIdentity ||
              candidate!.binding_revision !== alias!.revision ||
              candidate!.audio_identity !== row.audio_identity ||
              aliasOwned);
          if (currentInvalid || invalidApprovedReplacement || invalidAutomaticAdoption)
            throw new Error('conflict');
          links.retire({ id: aliasId, retiredKey, at: now() });
          if (replacementApproved) replacedTrackRef = text(candidate!.id);
          else adoptedTrackRef = text(candidate!.id);
        }
        if (
          link.relative_file_key !== targetKey ||
          link.gonic_song_id !== input.newTrackId ||
          link.availability !== 'available'
        )
          links.rebind({
            id: mediaLinkId,
            revision: integer(link.revision),
            relativeFileKey: targetKey,
            songId: input.newTrackId,
            at: now(),
          });
        const rebound = db.prepare('SELECT revision FROM media_links WHERE id=?').get(mediaLinkId)!;
        db.prepare('UPDATE metadata_items SET current_track_id=? WHERE media_link_id=?').run(
          input.newTrackId,
          mediaLinkId,
        );
        db.prepare('UPDATE organization_items SET new_track_id=? WHERE id=?').run(
          input.newTrackId,
          input.itemId,
        );
        if (replacedTrackRef && trackRef) {
          const replacedCuration = db
            .prepare('SELECT library_id,track_id FROM curation_tracks WHERE id=?')
            .get(replacedTrackRef)!;
          if (text(replacedCuration.track_id) === input.newTrackId) {
            const retiredTrackId = `musiclatte-retired:${replacedTrackRef}`;
            const retiredConflict = db
              .prepare(
                'SELECT 1 FROM curation_tracks WHERE library_id=? AND track_id=? AND id<>? LIMIT 1',
              )
              .get(libraryId, retiredTrackId, replacedTrackRef);
            if (retiredConflict) throw new Error('conflict');
            links.detachTrack(replacedTrackRef, retiredTrackId);
          } else links.detachTrack(replacedTrackRef);
          db.prepare(
            "UPDATE curation_tracks SET track_id=?,file_identity=?,binding_revision=?,format='mp3',tombstoned=0 WHERE id=?",
          ).run(input.newTrackId, input.targetFileIdentity, integer(rebound.revision), trackRef);
          event(input.itemId, 'target_alias_replaced', {});
        } else if (adoptedTrackRef && trackRef) {
          links.detachTrack(trackRef);
          db.prepare(
            "UPDATE curation_tracks SET media_link_id=?,file_identity=?,binding_revision=?,format='mp3',tombstoned=0 WHERE id=?",
          ).run(mediaLinkId, input.targetFileIdentity, integer(rebound.revision), adoptedTrackRef);
          trackRef = adoptedTrackRef;
          event(input.itemId, 'target_alias_adopted', {});
        } else if (trackRef) {
          const conflict = db
            .prepare(
              'SELECT 1 FROM curation_tracks WHERE library_id=? AND track_id=? AND id<>? LIMIT 1',
            )
            .get(libraryId, input.newTrackId, trackRef);
          if (conflict) throw new Error('conflict');
          db.prepare(
            "UPDATE curation_tracks SET track_id=?,file_identity=?,binding_revision=?,format='mp3',tombstoned=0 WHERE id=?",
          ).run(input.newTrackId, input.targetFileIdentity, integer(rebound.revision), trackRef);
        }
        db.prepare(
          "INSERT OR IGNORE INTO curation_source_events(library_id,media_link_id,track_id,kind,source_key,created_at) VALUES(?,?,?,'organization_rebound',?,?)",
        ).run(
          libraryId,
          mediaLinkId,
          input.newTrackId,
          `organization:${input.itemId}:rebound`,
          now(),
        );
        publishIdentityResolution(input.itemId, mediaLinkId, 'replacement_pending');
        return { trackRef };
      });
    },
    completeRegistration(
      input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
        newTrackId: string;
      },
    ) {
      return atomic(() => {
        const row = owned(input);
        const mediaLinkId = text(row.media_link_id);
        const targetKey = text(row.target_key);
        const link = db.prepare('SELECT * FROM media_links WHERE id=?').get(mediaLinkId) as
          Row | undefined;
        if (
          row.stage !== 'scanning' ||
          !input.newTrackId ||
          !link ||
          link.relative_file_key !== targetKey ||
          link.gonic_song_id !== input.newTrackId ||
          link.availability !== 'available'
        )
          throw new Error('conflict');
        const provenance = db
          .prepare(
            "SELECT source_id FROM import_items WHERE media_link_id=? AND stage IN ('registering','ready','duplicate') ORDER BY id LIMIT 1",
          )
          .get(mediaLinkId);
        if (provenance)
          db.prepare(
            'INSERT INTO organization_source_locations(media_link_id,source_id,managed_key,organization_item_id,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(media_link_id) DO UPDATE SET source_id=excluded.source_id,managed_key=excluded.managed_key,organization_item_id=excluded.organization_item_id,updated_at=excluded.updated_at',
          ).run(mediaLinkId, text(provenance.source_id), targetKey, input.itemId, now());
        db.prepare(
          "UPDATE organization_items SET stage='rebound',new_track_id=?,error_code=NULL,next_owner=NULL,stage_changed_at=?,lease_owner=NULL,lease_expires_at=NULL WHERE id=?",
        ).run(input.newTrackId, now(), input.itemId);
        db.prepare(
          'UPDATE organization_attempts SET finished_at=?,error_code=NULL WHERE item_id=? AND generation=?',
        ).run(now(), input.itemId, input.generation);
        event(input.itemId, 'stage_changed', {
          stage: 'rebound',
          newTrackId: input.newTrackId,
        });
        return decodeItem(rowFor(input.itemId)!);
      });
    },
    /** Takes a stored move back to the stage before it, after the file was found untouched. */
    withdrawMove(input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'>) {
      return atomic(() => enter(input, withdrawOrganizationMove(stateOf(owned(input))), false));
    },
    resumeRecovery(
      input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
        stage: 'moved' | 'scanning' | 'migrating_references';
      },
    ) {
      return atomic(() => {
        const row = owned(input);
        if (
          row.stage !== 'recovery_required' ||
          (input.stage === 'scanning'
            ? row.next_owner !== 'gonic'
            : input.stage === 'migrating_references'
              ? !['references', 'verification'].includes(String(row.next_owner))
              : row.next_owner !== 'filesystem')
        )
          throw new Error('conflict');
        db.prepare(
          'UPDATE organization_items SET stage=$stage,error_code=NULL,next_owner=NULL,stage_changed_at=$changed_at,lease_owner=$lease_owner,lease_expires_at=$lease_expires_at WHERE id=$id',
        ).run({
          $stage: input.stage,
          $changed_at: now(),
          $lease_owner: input.stage === 'moved' ? null : input.workerId,
          $lease_expires_at: input.stage === 'moved' ? null : Number(row.lease_expires_at),
          $id: input.itemId,
        });
        if (input.stage === 'moved')
          db.prepare(
            'UPDATE organization_attempts SET finished_at=?,error_code=NULL WHERE item_id=? AND generation=?',
          ).run(now(), input.itemId, input.generation);
        event(input.itemId, 'filesystem_recovered', { stage: input.stage });
        return decodeItem(rowFor(input.itemId)!);
      });
    },
  };
}
