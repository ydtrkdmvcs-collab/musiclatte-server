import type { SubsonicClient } from '../subsonic/client.js';
import type { MetadataReferences } from './reference-check.js';

export type ReferenceClient = Pick<
  SubsonicClient,
  'getPlaylist' | 'createPlaylist' | 'getPlaylists' | 'getStarred2' | 'starSong'
>;
type Playlist = MetadataReferences['playlists'][number];

const same = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, i) => id === b[i]);

function predecessorSet(value: string | ReadonlySet<string>): ReadonlySet<string> {
  return typeof value === 'string' ? new Set([value]) : value;
}

export function migrateReferenceSequence(
  values: readonly string[],
  predecessors: string | ReadonlySet<string>,
  successor: string,
) {
  const previous = predecessorSet(predecessors);
  return values.map((id) => (previous.has(id) ? successor : id));
}

export function withoutReference(
  values: readonly string[],
  predecessors: string | ReadonlySet<string>,
) {
  const previous = predecessorSet(predecessors);
  return values.filter((id) => !previous.has(id));
}

/** Plan the desired order before writing a checkpoint. A failed write can still have
 * reached Gonic, so only an authenticated readback decides the result. */
export function createSuccessorReferences(options: {
  client: ReferenceClient;
  username: string;
  successor: string;
  predecessors: readonly string[];
  basis: 'move' | 'approved-replacement' | 'account-snapshot';
  signal?: AbortSignal | undefined;
}) {
  const { client, username, successor, basis, signal } = options;
  const request = signal ? { signal } : {};
  const previous = new Set(options.predecessors);
  function playlist(before: Playlist) {
    const desired = migrateReferenceSequence(before.songIds, previous, successor);
    return {
      before,
      desired,
      async reconcile() {
        let current = await client.getPlaylist(before.id, request);
        if (
          current.owner !== username ||
          ((basis === 'account-snapshot' || before.owner !== undefined) &&
            current.owner !== before.owner) ||
          ((basis === 'account-snapshot' || before.name !== undefined) &&
            current.name !== before.name)
        )
          return false;
        const ids = current.entry.map((song) => song.id);
        if (same(ids, desired)) return true;
        const first = desired.indexOf(successor);
        const allowed =
          same(ids, before.songIds) ||
          same(ids, withoutReference(before.songIds, previous)) ||
          (basis !== 'move' &&
            same(
              ids,
              desired.filter((id, i) => id !== successor || i === first),
            ));
        if (!allowed) return false;
        try {
          await client.createPlaylist({
            playlistId: before.id,
            name: current.name,
            songIds: desired,
            ...request,
          });
        } catch {
          // The write may already have been committed.
        }
        current = await client.getPlaylist(before.id, request);
        return same(
          current.entry.map((song) => song.id),
          desired,
        );
      },
    };
  }
  async function favorite(desired: boolean) {
    const isStarred = async () =>
      (await client.getStarred2(request)).some((song) => song.id === successor);
    const current = await isStarred();
    if (current === desired) return true;
    if (!desired) return false;
    try {
      await client.starSong(successor, request);
    } catch {
      // Verify the outcome even when the acknowledgement was lost.
    }
    return isStarred();
  }
  return { playlist, favorite };
}
