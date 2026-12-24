import type { DatabaseSync } from 'node:sqlite';
import type { MetadataStage } from '@musiclatte/contracts';
import {
  organizationAbandoned,
  organizationNotMoved,
  organizationStages,
  type OrganizationStage,
} from '../metadata/organization-state.js';
import { createCurationClaims } from './curation-claims.js';
import { isOrganizationAlbumProjectionPending } from '../metadata/gonic-projection.js';

/** Unfinished metadata work, for queries that join `metadata_items` under the given alias. */
export const metadataInProgress = (alias: string) =>
  `${alias}.stage IN ('queued','preparing','backed_up','prepared','file_saved','reflecting')`;

/**
 * Metadata work that still decides what the file contains. `recovery_required` has two meanings:
 * without a saved-file receipt the bytes are uncertain and the file stays occupied; with a receipt
 * the edit is finished and only needs attention, so a restore or any later work may use the file.
 */
export const metadataOccupiesFile = (alias: string) =>
  `(${metadataInProgress(alias)} OR ${metadataUncertain(alias)})`;
export const metadataUncertain = (alias: string) =>
  `(${alias}.stage='recovery_required' AND ${alias}.file_saved_at IS NULL)`;

const quoted = (stages: readonly OrganizationStage[]) =>
  stages.map((stage) => `'${stage}'`).join(',');
/** An organization that has not ended, or with `onlyStarted` one that may have moved its file. */
export const organizationHoldsFile = (onlyStarted: boolean) =>
  `stage NOT IN (${quoted(
    organizationStages.filter(
      (stage) =>
        ['succeeded', 'failed', 'conflict'].includes(stage) ||
        (onlyStarted && organizationNotMoved(stage)),
    ),
  )}) AND NOT ${organizationAbandoned}`;

export interface MetadataFileWork {
  itemId: string;
  jobId: string;
  stage: MetadataStage;
  /** Only gonic's directory-level album projection is outstanding; the file itself is verified. */
  albumProjectionPending: boolean;
}

/** Answers whether a library file is in use, and by what. Every caller asks here. */
export function createLibraryFileOccupancy(db: DatabaseSync, clock: () => number) {
  const claims = createCurationClaims(db, clock);
  const work = (join: string, where: string, ...values: string[]): MetadataFileWork[] =>
    db
      .prepare(
        `SELECT i.id,i.job_id,i.stage,i.error_code,i.changed_fields_json,e.reflection_json FROM metadata_items i LEFT JOIN metadata_item_evidence e ON e.item_id=i.id ${join} WHERE ${where} AND ${metadataOccupiesFile('i')} ORDER BY i.stage_changed_at,i.id LIMIT 100`,
      )
      .all(...values)
      .map((row) => ({
        itemId: String(row.id),
        jobId: String(row.job_id),
        stage: row.stage as MetadataStage,
        albumProjectionPending: isOrganizationAlbumProjectionPending(row),
      }));
  const exists = (sql: string, ...values: string[]) =>
    db.prepare(`${sql} LIMIT 1`).get(...values) !== undefined;
  const metadataWork = (fileIdentity: string) => work('', 'i.file_identity=?', fileIdentity);

  function assertNoForeignWork(
    fileIdentity: string,
    actorKey: string | undefined,
    allowAlbumProjection: boolean,
  ) {
    if (
      metadataWork(fileIdentity).some(
        (item) => !allowAlbumProjection || !item.albumProjectionPending,
      )
    )
      throw new Error('file_busy');
    const claim = claims.onFile(fileIdentity);
    if (claim && claim.actorKey !== actorKey) throw new Error('file_conflict');
  }

  /** An interrupted import publication; its own owner must still be able to recover it. */
  const publishing = (fileIdentity: string) =>
    exists(
      "SELECT 1 FROM media_publications p JOIN import_items i ON i.id=p.publication_id WHERE p.file_identity=? AND i.stage='publishing'",
      fileIdentity,
    );

  return {
    /** Unfinished or uncertain metadata work on this file, oldest first. */
    metadataWork,
    metadataWorkAt: (libraryId: string, relativeFileKey: string) =>
      work(
        'JOIN media_links m ON m.id=i.media_link_id',
        'm.library_id=? AND m.relative_file_key=?',
        libraryId,
        relativeFileKey,
      ),
    liveClaim: claims.onFile,
    /**
     * Throws `file_busy` or `file_conflict`. Without an actor the caller is a worker that owns its
     * publication and may see past its own interrupted import.
     */
    assertAvailable(
      fileIdentity: string,
      actorKey?: string,
      options: { allowOrganizationAlbumProjection?: boolean } = {},
    ) {
      if (
        exists(
          "SELECT 1 FROM library_file_deletions WHERE file_identity=? AND state='moving'",
          fileIdentity,
        ) ||
        (actorKey && publishing(fileIdentity))
      )
        throw new Error('file_busy');
      assertNoForeignWork(
        fileIdentity,
        actorKey,
        options.allowOrganizationAlbumProjection ?? false,
      );
    },
    /**
     * Stricter than `assertAvailable`: deletion also waits for moves, imports and unverified bytes.
     * Once it has `reserved` the file, a move that has not started waits for the deletion instead.
     */
    assertDeletable(
      fileIdentity: string,
      libraryId: string,
      relativeFileKey: string,
      { reserved = false }: { reserved?: boolean } = {},
    ) {
      if (
        publishing(fileIdentity) ||
        exists(
          `SELECT 1 FROM organization_items WHERE (source_key=? OR target_key=?) AND ${organizationHoldsFile(reserved)}`,
          relativeFileKey,
          relativeFileKey,
        ) ||
        exists(
          "SELECT 1 FROM import_publish_intents p JOIN import_items i ON i.id=p.item_id JOIN import_jobs j ON j.id=i.job_id WHERE p.relative_file_key=? AND j.library_id=? AND p.completed_at IS NULL AND i.stage='publishing'",
          relativeFileKey,
          libraryId,
        ) ||
        exists('SELECT 1 FROM media_publications WHERE file_identity=? AND dirty=1', fileIdentity)
      )
        throw new Error('file_busy');
      assertNoForeignWork(fileIdentity, undefined, false);
    },
  };
}
