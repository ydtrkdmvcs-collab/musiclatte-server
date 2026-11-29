import type { MetadataReferences } from './reference-check.js';
import { captureMetadataReferences, decodeMetadataReferences } from './reference-check.js';
import type { OrganizationClaim } from '../storage/organization-repository.js';
import { createSuccessorReferences, type ReferenceClient } from './successor-references.js';
export { migrateReferenceSequence, withoutReference } from './successor-references.js';

interface ReferenceRepositoryPort {
  approvedTargetReplacement(itemId: string, displacedTrackId: string): boolean;
  hasApprovedTargetReplacement(itemId: string): boolean;
  readBaseline(claim: OrganizationClaim): MetadataReferences;
  transition(
    input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
      stage: 'migrating_references' | 'verifying' | 'recovery_required';
      errorCode?: string;
    },
  ): unknown;
  completeVerifiedReferences(
    input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'>,
  ): unknown;
  resumeRecovery(
    input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
      stage: 'migrating_references';
    },
  ): unknown;
  referenceCheckpoints(itemId: string): Array<{
    kind: string;
    referenceId: string;
    status: string;
    errorCode: string | null;
  }>;
  putReferenceCheckpoint(
    input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
      kind: 'playlist' | 'star';
      referenceId: string;
      baseline: unknown;
      desired: unknown;
      allowApprovedReplacementExpansion?: boolean;
    },
  ): unknown;
  completeReferenceCheckpoint(
    input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
      kind: 'playlist' | 'star';
      referenceId: string;
    },
  ): unknown;
  failReferenceCheckpoint(
    input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
      kind: 'playlist' | 'star';
      referenceId: string;
      errorCode: string;
    },
  ): unknown;
}

export function createReferenceMigration(options: {
  repository: ReferenceRepositoryPort;
  authorize(claim: OrganizationClaim): Promise<{ username: string; client: ReferenceClient }>;
}) {
  const fence = (claim: OrganizationClaim) => ({
    itemId: claim.itemId,
    workerId: claim.workerId,
    generation: claim.generation,
  });
  return {
    async process(claim: OrganizationClaim, signal?: AbortSignal) {
      if (!claim.newTrackId || !['rebound', 'recovery_required'].includes(claim.stage))
        throw new Error('invalid_transition');
      if (claim.stage === 'recovery_required')
        options.repository.resumeRecovery({ ...fence(claim), stage: 'migrating_references' });
      else options.repository.transition({ ...fence(claim), stage: 'migrating_references' });
      try {
        const { username, client } = await options.authorize(claim);
        const baseline = decodeMetadataReferences(options.repository.readBaseline(claim));
        if (baseline.trackId !== claim.oldTrackId) throw new Error('reference_conflict');
        const approvedReplacement = options.repository.hasApprovedTargetReplacement(claim.itemId);
        const successorBaseline = approvedReplacement
          ? await captureMetadataReferences(client, claim.newTrackId, signal)
          : { trackId: claim.newTrackId, starred: false, playlists: [] };
        const desiredStarred = baseline.starred || successorBaseline.starred;
        const completed = new Set(
          options.repository
            .referenceCheckpoints(claim.itemId)
            .filter((checkpoint) => checkpoint.status === 'completed')
            .map((checkpoint) => `${checkpoint.kind}:${checkpoint.referenceId}`),
        );
        const references = createSuccessorReferences({
          client,
          username,
          successor: claim.newTrackId,
          predecessors: [claim.oldTrackId],
          basis: approvedReplacement ? 'approved-replacement' : 'move',
          signal,
        });
        const playlists = baseline.playlists.map(references.playlist);
        for (const { before: entry, desired, reconcile } of playlists) {
          if (completed.has(`playlist:${entry.id}`)) continue;
          options.repository.putReferenceCheckpoint({
            ...fence(claim),
            kind: 'playlist',
            referenceId: entry.id,
            baseline: entry,
            desired,
          });
          if (!(await reconcile())) {
            options.repository.failReferenceCheckpoint({
              ...fence(claim),
              kind: 'playlist',
              referenceId: entry.id,
              errorCode: 'reference_conflict',
            });
            throw new Error('reference_conflict');
          }
          options.repository.completeReferenceCheckpoint({
            ...fence(claim),
            kind: 'playlist',
            referenceId: entry.id,
          });
        }
        if (!completed.has('star:star')) {
          options.repository.putReferenceCheckpoint({
            ...fence(claim),
            kind: 'star',
            referenceId: 'star',
            baseline: baseline.starred,
            desired: desiredStarred,
            ...(approvedReplacement ? { allowApprovedReplacementExpansion: true } : {}),
          });
          if (!(await references.favorite(desiredStarred))) {
            options.repository.failReferenceCheckpoint({
              ...fence(claim),
              kind: 'star',
              referenceId: 'star',
              errorCode: 'reference_conflict',
            });
            throw new Error('reference_conflict');
          }
          options.repository.completeReferenceCheckpoint({
            ...fence(claim),
            kind: 'star',
            referenceId: 'star',
          });
        }
        options.repository.transition({ ...fence(claim), stage: 'verifying' });
        const expected = playlists.map(({ before, desired }) => ({ ...before, songIds: desired }));
        const expectedIds = new Set(expected.map((entry) => entry.id));
        expected.push(...successorBaseline.playlists.filter((entry) => !expectedIds.has(entry.id)));
        expected.sort((a, b) => a.id.localeCompare(b.id));
        const actual = await captureMetadataReferences(client, claim.newTrackId, signal);
        if (
          actual.starred !== desiredStarred ||
          JSON.stringify(actual.playlists) !== JSON.stringify(expected)
        )
          throw new Error('reference_conflict');
        options.repository.completeVerifiedReferences(fence(claim));
      } catch (cause) {
        const code = cause instanceof Error ? cause.message : 'reference_conflict';
        options.repository.transition({
          ...fence(claim),
          stage: 'recovery_required',
          errorCode: code,
        });
        throw cause;
      }
    },
  };
}
