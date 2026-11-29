import { createSuccessorReferences, type ReferenceClient } from './successor-references.js';
import {
  captureMetadataReferences,
  decodeMetadataReferences,
  type MetadataReferences,
} from './reference-check.js';

/** Restores only the authenticated account's exact pre-move references. */
export async function restoreMetadataReferencesForSuccessor(input: {
  client: ReferenceClient;
  username: string;
  baseline: MetadataReferences;
  newTrackId: string;
  predecessorTrackIds?: readonly string[];
  allowIdentityReuse?: boolean;
  signal?: AbortSignal;
}) {
  const baseline = decodeMetadataReferences(input.baseline);
  const identityReused = baseline.trackId === input.newTrackId;
  const predecessorTrackIds = [...new Set(input.predecessorTrackIds ?? [baseline.trackId])].filter(
    (trackId) => trackId !== input.newTrackId,
  );
  if (
    (identityReused && !input.allowIdentityReuse) ||
    (!identityReused && !predecessorTrackIds.includes(baseline.trackId))
  )
    throw new Error('reference_conflict');
  const references = createSuccessorReferences({
    client: input.client,
    username: input.username,
    successor: input.newTrackId,
    predecessors: predecessorTrackIds,
    basis: 'account-snapshot',
    signal: input.signal,
  });
  const playlists = baseline.playlists.map(references.playlist);
  for (const playlist of playlists) {
    if (!(await playlist.reconcile())) throw new Error('reference_conflict');
  }
  if (!(await references.favorite(baseline.starred))) throw new Error('reference_conflict');
  const actual = await captureMetadataReferences(input.client, input.newTrackId, input.signal);
  const expected: MetadataReferences = {
    trackId: input.newTrackId,
    starred: baseline.starred,
    playlists: playlists.map(({ before, desired }) => ({ ...before, songIds: desired })),
  };
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('reference_conflict');
  return expected;
}
