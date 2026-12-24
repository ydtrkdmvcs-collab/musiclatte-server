import type { DatabaseSync } from 'node:sqlite';

/** One moment when Gonic's ID for a file changed hands. */
interface Move {
  libraryId: string;
  mediaLinkId: string;
  oldTrackId: string;
  newTrackId: string;
  /** The approved track this move replaced at its destination. */
  displacedTrackId: string | null;
  displacedMediaLinkId: string | null;
  /** 0 while the account references of the move are still being restored. */
  completed: number;
}
export interface TrackSuccession {
  libraryId: string;
  /** The IDs whose account references belong to the successor since the track left the first ID. */
  predecessorTrackIds: string[];
  /** Whether the successor's current media link is the one this history ended with. */
  holds(binding: { libraryId: string; mediaLinkId: string }): boolean;
}

/** Where a track's own history begins, and its file's link once a move has named it. */
interface Start {
  index: number;
  mediaLinkId: string | null;
}

const maxMoves = 16;
/** The media link through which this move takes the ID away from its holder, if it does. */
const takenLink = (move: Move, trackId: string): string | null => {
  if (move.oldTrackId === trackId) return move.mediaLinkId;
  return move.displacedTrackId === trackId ? move.displacedMediaLinkId : null;
};

/**
 * Answers which track replaced another from completed organization moves and approved replacements.
 * Gonic derives an ID from a path, so unrelated tracks can hold the same ID one after another. A
 * track is therefore followed by its ID and its file's link together, in the order IDs changed hands.
 */
export function createTrackLineage(db: DatabaseSync) {
  /** The rebinding event tells when an ID changed hands; restoring references can end much later. */
  const readMoves = (only = '', ...values: string[]) =>
    db
      .prepare(
        `SELECT j.library_id AS libraryId,i.media_link_id AS mediaLinkId,i.old_track_id AS oldTrackId,COALESCE(e.track_id,i.new_track_id) AS newTrackId,r.displaced_track_id AS displacedTrackId,r.displaced_media_link_id AS displacedMediaLinkId,i.stage='succeeded' AS completed FROM organization_items i JOIN organization_jobs j ON j.id=i.job_id LEFT JOIN curation_source_events e ON e.source_key='organization:'||i.id||':rebound' LEFT JOIN organization_target_replacements r ON r.item_id=i.id WHERE COALESCE(e.track_id,i.new_track_id)!=i.old_track_id ${only} ORDER BY e.sequence,i.stage_changed_at,i.rowid`,
      )
      .all(...values) as unknown as Move[];

  /** Every track that ever held this ID, as the points where their histories begin. */
  function holders(moves: readonly Move[], trackId: string): Start[] {
    const starts: Start[] = [{ index: 0, mediaLinkId: null }];
    let vacant = false;
    let holder: string | null = null;
    moves.forEach((move, index) => {
      const taken = takenLink(move, trackId);
      const arrives = move.newTrackId === trackId;
      if (taken !== null) {
        // A scan can give a freed ID to a new file, which no move records.
        if (vacant || (holder !== null && holder !== taken))
          starts.push({ index, mediaLinkId: taken });
      }
      if (arrives) starts.push({ index: index + 1, mediaLinkId: move.mediaLinkId });
      if (taken === null && !arrives) return;
      vacant = !arrives;
      holder = arrives ? move.mediaLinkId : null;
    });
    return starts;
  }

  /** The moves of the one track that holds the ID at this point of the ledger. */
  function follow(moves: readonly Move[], start: Start, trackId: string): Move[] {
    const history: Move[] = [];
    let current = trackId;
    let link = start.mediaLinkId;
    let changes = 0;
    for (const move of moves.slice(start.index)) {
      const taken = takenLink(move, current);
      if (taken !== null) {
        if (!move.completed || (link !== null && link !== taken)) break;
        if (move.newTrackId !== current && ++changes > maxMoves) break;
        history.push(move);
        current = move.newTrackId;
        link = move.mediaLinkId;
      } else if (move.newTrackId === current) break; // The track left without a record.
    }
    return history;
  }

  function succession(history: readonly Move[]): TrackSuccession | null {
    const last = history.at(-1);
    if (!last || history.some((move) => move.libraryId !== last.libraryId)) return null;
    return {
      libraryId: last.libraryId,
      predecessorTrackIds: [
        ...new Set(
          history
            .flatMap((move) => [move.oldTrackId, move.displacedTrackId])
            .filter((trackId): trackId is string => trackId !== null),
        ),
      ],
      holds: (binding) =>
        binding.libraryId === last.libraryId && binding.mediaLinkId === last.mediaLinkId,
    };
  }

  /** The link of the file that a track became when another one took its place. */
  function displacedBy(mediaLinkId: string): string | undefined {
    return readMoves('AND r.displaced_media_link_id=?', mediaLinkId).at(-1)?.mediaLinkId;
  }

  return {
    /**
     * The ID that Gonic uses now for the track that last held this ID, or null when that is still
     * the same ID or nothing is known. Unlike `trace` it says nothing about account references, so a
     * move counts from the moment the ID changed hands.
     */
    currentTrackId(trackId: string): string | null {
      let link = readMoves(
        'AND ? IN (i.old_track_id,r.displaced_track_id,COALESCE(e.track_id,i.new_track_id))',
        trackId,
      ).at(-1)?.mediaLinkId;
      for (let changes = 0; link !== undefined && changes < maxMoves; changes++) {
        const file = db
          .prepare(
            "SELECT gonic_song_id AS id FROM media_links WHERE id=? AND availability='available'",
          )
          .get(link);
        if (typeof file?.id === 'string') return file.id === trackId ? null : file.id;
        link = displacedBy(link);
      }
      return null;
    },
    /** Returns null when no recorded move, or more than one history, leads to the successor. */
    trace(trackId: string, newTrackId: string): TrackSuccession | null {
      const moves = readMoves();
      const routes = holders(moves, trackId)
        .map((start) => follow(moves, start, trackId))
        .map((history) =>
          history.slice(0, history.findLastIndex((move) => move.newTrackId === newTrackId) + 1),
        )
        .filter((route) => route.length > 0);
      // A track that came back to the ID it started from has one history, seen from two points.
      const distinct = routes.filter(
        (route) => !routes.some((other) => other !== route && other.includes(route[0]!)),
      );
      // The same ID names its latest holder; any other ID must name a single one.
      if (distinct.length > 1 && trackId !== newTrackId) return null;
      const route = distinct.at(-1) ?? [];
      // Before its last departure the track held IDs that other songs may have taken since.
      return succession(
        route.slice(route.findLastIndex((move) => takenLink(move, trackId) !== null)),
      );
    },
  };
}
