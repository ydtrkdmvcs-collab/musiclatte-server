import { randomUUID } from 'node:crypto';
import {
  createId3PrivateState,
  id3Fingerprint,
  id3StateBinding,
} from './id3-organize-private-state.js';

interface ReferencePlaylist {
  id: string;
  name: string;
  owner: string;
  revision: string;
  songIds: string[];
  appendOperationId: string;
  reorderOperationId: string;
  restoredTo: string | null;
}

export interface Id3ReferenceSnapshot {
  schemaVersion: 1;
  apiFingerprint: string;
  credentialFingerprint: string;
  trackId: string;
  starred: boolean;
  favoriteRestoredTo: string | null;
  playlists: ReferencePlaylist[];
}

const fail = (code: string): never => {
  throw new Error(`client_failed:${code}`);
};
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const value = (input: unknown, max = 4096): input is string =>
  typeof input === 'string' && input.length > 0 && input.length <= max && /\S/.test(input);
const nullable = (input: unknown): input is string | null => input === null || value(input);

export function decodeId3ReferenceSnapshot(input: unknown): Id3ReferenceSnapshot {
  if (
    !object(input) ||
    !exact(input, [
      'schemaVersion',
      'apiFingerprint',
      'credentialFingerprint',
      'trackId',
      'starred',
      'favoriteRestoredTo',
      'playlists',
    ]) ||
    input.schemaVersion !== 1 ||
    typeof input.apiFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.apiFingerprint) ||
    typeof input.credentialFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/.test(input.credentialFingerprint) ||
    !value(input.trackId, 2048) ||
    typeof input.starred !== 'boolean' ||
    !nullable(input.favoriteRestoredTo) ||
    !Array.isArray(input.playlists) ||
    input.playlists.length > 1000
  )
    fail('reference_invalid');
  const playlists = (input as { playlists: unknown[] }).playlists.map(
    (entry): ReferencePlaylist => {
      if (
        !object(entry) ||
        !exact(entry, [
          'id',
          'name',
          'owner',
          'revision',
          'songIds',
          'appendOperationId',
          'reorderOperationId',
          'restoredTo',
        ]) ||
        !value(entry.id, 2048) ||
        !value(entry.name, 4096) ||
        !value(entry.owner, 2048) ||
        !value(entry.revision, 2048) ||
        !Array.isArray(entry.songIds) ||
        entry.songIds.length > 100000 ||
        entry.songIds.some((id) => !value(id, 2048)) ||
        !value(entry.appendOperationId, 128) ||
        !value(entry.reorderOperationId, 128) ||
        !nullable(entry.restoredTo)
      )
        fail('reference_invalid');
      return entry as unknown as ReferencePlaylist;
    },
  );
  if (new Set(playlists.map(({ id }: ReferencePlaylist) => id)).size !== playlists.length)
    fail('reference_invalid');
  return { ...(input as unknown as Id3ReferenceSnapshot), playlists };
}

const store = createId3PrivateState({
  codes: {
    private: 'reference_private',
    invalid: 'reference_invalid',
    exists: 'reference_exists',
    locked: 'reference_locked',
    capacity: 'reference_capacity',
    binding: 'reference_context',
  },
  decode: decodeId3ReferenceSnapshot,
});

export function createId3ReferenceSnapshot(input: {
  path: string;
  api: string;
  token: string;
  trackId: string;
  starred: boolean;
  playlists: Array<
    Pick<ReferencePlaylist, 'id' | 'name' | 'owner' | 'songIds'> & { revision?: string }
  >;
}) {
  return store.create(input.path, () => ({
    schemaVersion: 1,
    ...id3StateBinding(input.api, input.token),
    trackId: input.trackId,
    starred: input.starred,
    favoriteRestoredTo: null,
    playlists: input.playlists.map((playlist) => ({
      ...playlist,
      revision:
        playlist.revision ||
        id3Fingerprint(['playlist', playlist.id, playlist.name, playlist.owner, playlist.songIds]),
      songIds: [...playlist.songIds],
      appendOperationId: randomUUID(),
      reorderOperationId: randomUUID(),
      restoredTo: null,
    })),
  }));
}

export const readId3ReferenceSnapshot = store.read;
export const verifyId3ReferenceContext = store.readFor;

export function checkpointId3ReferenceRestore(
  path: string,
  checkpoint:
    | { kind: 'favorite'; newTrackId: string }
    | { kind: 'playlist'; playlistId: string; newTrackId: string },
) {
  return store.update(path, (snapshot) => {
    if (!value(checkpoint.newTrackId, 2048)) fail('reference_invalid');
    if (checkpoint.kind === 'favorite') snapshot.favoriteRestoredTo = checkpoint.newTrackId;
    else {
      const playlist = snapshot.playlists.find(({ id }) => id === checkpoint.playlistId);
      if (!playlist) return fail('reference_invalid');
      playlist.restoredTo = checkpoint.newTrackId;
    }
  });
}
