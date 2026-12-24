import { metadataFields, type MetadataField, type MusicEntry } from '@musiclatte/contracts';
import { sanitizeMediaName } from '../imports/file-keys.js';
import type { MetadataTagSnapshot } from './helper-client.js';

/** The tags that gonic's standard song shows. The others can only be verified in the file. */
export type GonicField = Extract<
  MetadataField,
  'title' | 'artist' | 'album' | 'trackNumber' | 'year' | 'genre'
>;

const plain = (value: string | null | undefined) => (value ?? '').normalize('NFC').trim();
const plainList = (values: readonly string[]) => values.map(plain).filter(Boolean);
/** gonic takes the leading digits of a number and shows nothing for any other text. */
const leadingNumber = (value: string | null) => Number.parseInt(value ?? '', 10) || 0;
const sameFolder = (left: string, right: string) =>
  sanitizeMediaName(left).toLowerCase() === sanitizeMediaName(right).toLowerCase();

/**
 * Compares the tags of a file with the song gonic v0.22.0 shows for it, for the asked fields only.
 *
 * gonic trims values. It shows one of several artists and genres, `Unknown Artist` or `Unknown
 * Album` for a missing tag, and the file name for a missing title. The album title belongs to the
 * folder and comes from its first track, so `same_folder` also accepts the title of a neighbour
 * whose name leads to the same folder. An original release date in the file wins over the year;
 * the snapshot does not carry it, so a year that differs is not proof that gonic is behind.
 */
export function checkGonicProjection(
  { values }: Pick<MetadataTagSnapshot, 'values'>,
  song: Pick<MusicEntry, 'title' | 'artist' | 'album' | 'track' | 'year' | 'genre'>,
  options: {
    fields: readonly GonicField[];
    filename: string;
    album?: 'exact' | 'same_folder';
  },
) {
  const agrees: Record<GonicField, () => boolean> = {
    title: () => plain(song.title) === (plain(values.title) || plain(options.filename)),
    artist() {
      const shown = plain(song.artist);
      const artists = plainList(values.artist);
      if (artists.length) return artists.includes(shown);
      return ['', 'Unknown Artist', ...plainList(values.albumArtist)].includes(shown);
    },
    album() {
      const shown = plain(song.album);
      const album = plain(values.album);
      if (!album) return ['', 'Unknown Album'].includes(shown);
      return shown === album || (options.album === 'same_folder' && sameFolder(shown, album));
    },
    trackNumber: () => (song.track ?? 0) === leadingNumber(values.trackNumber),
    year: () => (song.year ?? 0) === leadingNumber(values.year),
    genre() {
      const shown = plain(song.genre);
      const genres = plainList(values.genre);
      return genres.length ? genres.includes(shown) : !shown;
    },
  };
  const verified: GonicField[] = [];
  const mismatched: GonicField[] = [];
  for (const field of options.fields) (agrees[field]() ? verified : mismatched).push(field);
  return { verified, mismatched };
}

type AlbumProjectionRow = {
  stage?: unknown;
  error_code?: unknown;
  changed_fields_json?: unknown;
  reflection_json?: unknown;
};

function fields(value: unknown): MetadataField[] | null {
  if (
    !Array.isArray(value) ||
    value.some((field) => typeof field !== 'string' || !metadataFields.includes(field as never))
  )
    return null;
  return value as MetadataField[];
}

/**
 * gonic projects directory-level album metadata from the first track. A verified file whose only
 * remaining mismatch is that album projection may move to its ID3-managed album directory, where
 * organization registration will build the final projection.
 */
export function isOrganizationAlbumProjectionPending(row: AlbumProjectionRow | undefined) {
  if (
    !row ||
    row.stage !== 'reflecting' ||
    row.error_code !== 'reflection_mismatch' ||
    typeof row.changed_fields_json !== 'string' ||
    typeof row.reflection_json !== 'string'
  )
    return false;
  try {
    const changed = fields(JSON.parse(row.changed_fields_json));
    const reflection = JSON.parse(row.reflection_json) as Record<string, unknown>;
    const verified = fields(reflection.fileVerifiedFields);
    const mismatched = fields(reflection.mismatched);
    return (
      !!changed &&
      !!verified &&
      !!mismatched &&
      mismatched.length === 1 &&
      mismatched[0] === 'album' &&
      changed.includes('album') &&
      changed.every((field) => verified.includes(field))
    );
  } catch {
    return false;
  }
}
