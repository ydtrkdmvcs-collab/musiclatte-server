import { posix } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ManagementDatabase } from './database.js';

export interface MediaLink {
  id: string;
  libraryId: string;
  relativeFileKey: string;
  gonicSongId: string | null;
  revision: number;
  availability: 'available' | 'missing' | 'unavailable';
  createdAt: number;
  validatedAt: number | null;
}

const availability = new Set<MediaLink['availability']>(['available', 'missing', 'unavailable']);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const time = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const validKey = (key: string) =>
  text(key) &&
  !posix.isAbsolute(key) &&
  posix.normalize(key) === key &&
  !key.split('/').some((part) => !part || part === '.' || part === '..') &&
  !key.includes('\\') &&
  !/^[A-Za-z]:/.test(key) &&
  !key.includes('\0');

function decode(row: Record<string, unknown> | undefined): MediaLink | null {
  if (!row) return null;
  const link = {
    id: row.id,
    libraryId: row.library_id,
    relativeFileKey: row.relative_file_key,
    gonicSongId: row.gonic_song_id,
    revision: row.revision,
    availability: row.availability,
    createdAt: row.created_at,
    validatedAt: row.validated_at,
  };
  if (
    !text(link.id) ||
    !text(link.libraryId) ||
    typeof link.relativeFileKey !== 'string' ||
    !validKey(link.relativeFileKey) ||
    !(link.gonicSongId === null || text(link.gonicSongId)) ||
    (link.gonicSongId === null && link.availability !== 'unavailable') ||
    !time(link.revision) ||
    link.revision < 1 ||
    typeof link.availability !== 'string' ||
    !availability.has(link.availability as MediaLink['availability']) ||
    !time(link.createdAt) ||
    !(link.validatedAt === null || time(link.validatedAt))
  )
    throw new Error('Storage unavailable');
  return link as MediaLink;
}

export function validateMediaLinks(database: DatabaseSync): void {
  for (const row of database.prepare('SELECT * FROM media_links').iterate()) decode(row);
}

/** The path a link must still have, and the song it must still name, to be changed. */
interface LinkedFile {
  libraryId: string;
  relativeFileKey: string;
  songId: string;
}

/**
 * Every way a library file's link to its Gonic song may change. Each change raises the revision by
 * one and runs inside the caller's transaction, together with the state that caused it.
 */
export function createMediaLinkChanges(db: DatabaseSync) {
  const requireKey = (key: string) => {
    if (!validKey(key)) throw new Error('Invalid media link');
  };
  const requireChange = (changes: number | bigint) => {
    if (Number(changes) !== 1) throw new Error('Media link conflict');
  };
  return {
    /** Links a file that has no song yet. A file that is already linked keeps its link. */
    publish(input: { id: string; libraryId: string; relativeFileKey: string; at: number }) {
      requireKey(input.relativeFileKey);
      const existing = db
        .prepare('SELECT id FROM media_links WHERE library_id=? AND relative_file_key=?')
        .get(input.libraryId, input.relativeFileKey);
      if (existing) return { id: String(existing.id), created: false };
      db.prepare(
        "INSERT INTO media_links(id,library_id,relative_file_key,gonic_song_id,revision,availability,created_at,validated_at) VALUES(?,?,?,NULL,1,'unavailable',?,NULL)",
      ).run(input.id, input.libraryId, input.relativeFileKey, input.at);
      return { id: input.id, created: true };
    },
    /** The file at this path was overwritten, so its song has to be registered again. */
    republish(id: string) {
      db.prepare(
        "UPDATE media_links SET availability='unavailable',revision=revision+1,validated_at=NULL WHERE id=?",
      ).run(id);
    },
    /** Names the song Gonic found for the file. False when the link already names another song. */
    register(input: { id: string; songId: string; at: number; replaceSong?: boolean }): boolean {
      const result = db
        .prepare(
          "UPDATE media_links SET gonic_song_id=?,availability='available',revision=revision+1,validated_at=? WHERE id=? AND (? OR gonic_song_id IS NULL OR gonic_song_id=?)",
        )
        .run(input.songId, input.at, input.id, input.replaceSong ? 1 : 0, input.songId);
      return result.changes === 1;
    },
    /** The same song was found at a new path. */
    move(input: { id: string; revision: number; relativeFileKey: string; at: number }) {
      requireKey(input.relativeFileKey);
      requireChange(
        db
          .prepare(
            'UPDATE media_links SET relative_file_key=?,revision=revision+1,validated_at=? WHERE id=? AND revision=?',
          )
          .run(input.relativeFileKey, input.at, input.id, input.revision).changes,
      );
    },
    /** The file is now at this path under this song ID, whatever it was before. */
    rebind(input: {
      id: string;
      revision: number;
      relativeFileKey: string;
      songId: string;
      at: number;
    }) {
      requireKey(input.relativeFileKey);
      requireChange(
        db
          .prepare(
            "UPDATE media_links SET relative_file_key=?,gonic_song_id=?,availability='available',revision=revision+1,validated_at=? WHERE id=? AND revision=?",
          )
          .run(input.relativeFileKey, input.songId, input.at, input.id, input.revision).changes,
      );
    },
    /** Gives up the path and the song ID. The row stays because history refers to it. */
    retire(input: { id: string; retiredKey: string; at: number; only?: LinkedFile }) {
      requireKey(input.retiredKey);
      const { only } = input;
      db.prepare(
        "UPDATE media_links SET relative_file_key=?,gonic_song_id=NULL,availability='unavailable',revision=revision+1,validated_at=? WHERE id=? AND (? OR library_id=? AND relative_file_key=? AND gonic_song_id=?)",
      ).run(
        input.retiredKey,
        input.at,
        input.id,
        only ? 0 : 1,
        only?.libraryId ?? null,
        only?.relativeFileKey ?? null,
        only?.songId ?? null,
      );
    },
    /** The file is missing from its path; the song ID is kept for when it returns. */
    markUnavailable(id: string, at: number) {
      db.prepare(
        "UPDATE media_links SET availability='unavailable',revision=revision+1,validated_at=? WHERE id=? AND availability<>'unavailable'",
      ).run(at, id);
    },
    /** Leaves the curated track as history without a file, optionally freeing its song ID. */
    detachTrack(trackRef: string, retiredTrackId?: string) {
      db.prepare(
        "UPDATE curation_tracks SET track_id=COALESCE(?,track_id),media_link_id=NULL,file_identity=NULL,binding_revision=NULL,validation='stale',tombstoned=1 WHERE id=?",
      ).run(retiredTrackId ?? null, trackRef);
    },
  };
}

export function createMediaLinkRepository(options: {
  database: ManagementDatabase;
  clock: () => number;
}) {
  const { database, clock } = options;
  const db = database.connection;
  const changes = createMediaLinkChanges(db);
  const now = () => {
    const value = clock();
    if (!time(value)) throw new Error('Invalid media link');
    return value;
  };
  const insert = (
    input: { id: string; libraryId: string; relativeFileKey: string; gonicSongId: string },
    at: number,
  ) =>
    db
      .prepare(
        "INSERT INTO media_links(id,library_id,relative_file_key,gonic_song_id,revision,availability,created_at,validated_at) VALUES(?,?,?,?,1,'available',?,?)",
      )
      .run(input.id, input.libraryId, input.relativeFileKey, input.gonicSongId, at, at);
  const get = (id: string) => decode(db.prepare('SELECT * FROM media_links WHERE id=?').get(id));
  return {
    create(input: { id: string; libraryId: string; relativeFileKey: string; gonicSongId: string }) {
      if (
        !text(input.id) ||
        !text(input.libraryId) ||
        !validKey(input.relativeFileKey) ||
        !text(input.gonicSongId)
      )
        throw new Error('Invalid media link');
      const createdAt = now();
      try {
        insert(input, createdAt);
      } catch {
        throw new Error('Media link conflict');
      }
      return get(input.id)!;
    },
    get,
    findBySongId(libraryId: string, gonicSongId: string) {
      if (!text(libraryId) || !text(gonicSongId)) throw new Error('Invalid media link');
      return decode(
        db
          .prepare('SELECT * FROM media_links WHERE library_id=? AND gonic_song_id=?')
          .get(libraryId, gonicSongId),
      );
    },
    /** Called only after current-account exact path and regular-file verification. */
    bindVerified(input: {
      id: string;
      libraryId: string;
      relativeFileKey: string;
      gonicSongId: string;
    }) {
      if (
        !text(input.id) ||
        !text(input.libraryId) ||
        !validKey(input.relativeFileKey) ||
        !text(input.gonicSongId)
      )
        throw new Error('Invalid media link');
      const bind = () => {
        const byFile = decode(
          db
            .prepare('SELECT * FROM media_links WHERE library_id=? AND relative_file_key=?')
            .get(input.libraryId, input.relativeFileKey),
        );
        const bySong = decode(
          db
            .prepare('SELECT * FROM media_links WHERE library_id=? AND gonic_song_id=?')
            .get(input.libraryId, input.gonicSongId),
        );
        if (
          (bySong && bySong.relativeFileKey !== input.relativeFileKey) ||
          (byFile && byFile.gonicSongId !== null && byFile.gonicSongId !== input.gonicSongId)
        )
          throw new Error('Media link conflict');
        const timestamp = now();
        if (byFile) {
          if (byFile.gonicSongId !== input.gonicSongId || byFile.availability !== 'available')
            changes.register({ id: byFile.id, songId: input.gonicSongId, at: timestamp });
          return get(byFile.id)!;
        }
        insert(input, timestamp);
        return get(input.id)!;
      };
      return db.isTransaction ? bind() : database.transaction(bind);
    },
    findByFileKey(libraryId: string, relativeFileKey: string) {
      if (!text(libraryId) || !validKey(relativeFileKey)) throw new Error('Invalid media link');
      return decode(
        db
          .prepare('SELECT * FROM media_links WHERE library_id=? AND relative_file_key=?')
          .get(libraryId, relativeFileKey),
      );
    },
  };
}
