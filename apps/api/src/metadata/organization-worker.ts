import type { MetadataReferences } from './reference-check.js';
import { organizationNotMoved } from './organization-state.js';
import type { OrganizationMovePreimage } from './organization-file-store.js';
import type { OrganizationClaim } from '../storage/organization-repository.js';

interface RepositoryPort {
  recordReferences(
    input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
      baseline: MetadataReferences;
    },
  ): unknown;
  recordMovePreimage(
    input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
      preimage: OrganizationMovePreimage;
    },
  ): unknown;
  withdrawMove(input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'>): unknown;
  transition(
    input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
      stage: 'moving' | 'moved';
    },
  ): unknown;
  resumeRecovery(
    input: Pick<OrganizationClaim, 'itemId' | 'workerId' | 'generation'> & {
      stage: 'moved';
    },
  ): unknown;
}

interface FileStorePort {
  assertAvailable(input: { libraryId: string; sourceKey: string; targetKey: string }): void;
  prepare(input: {
    libraryId: string;
    sourceKey: string;
    targetKey: string;
  }): Promise<OrganizationMovePreimage>;
  move(input: OrganizationMovePreimage): Promise<unknown>;
  classify(input: OrganizationMovePreimage): Promise<'source_only' | 'target_only' | 'ambiguous'>;
}

export function createOrganizationWorker(options: {
  repository: RepositoryPort;
  authorize(claim: OrganizationClaim): Promise<{ client: unknown; metadataRevision: string }>;
  revision(libraryId: string, key: string, digest: string): string;
  captureReferences(client: unknown, trackId: string): Promise<MetadataReferences>;
  fileStore: FileStorePort;
  fileIdentity(libraryId: string, key: string): string;
}) {
  const fence = (claim: OrganizationClaim) => ({
    itemId: claim.itemId,
    workerId: claim.workerId,
    generation: claim.generation,
  });
  async function move(claim: OrganizationClaim) {
    if (!organizationNotMoved(claim.stage)) throw new Error('invalid_transition');
    const account = await options.authorize(claim);
    // Before the move this may be a later attempt, and the owner may have changed them since.
    const baseline = await options.captureReferences(account.client, claim.oldTrackId);
    options.repository.recordReferences({ ...fence(claim), baseline });
    const file = {
      libraryId: claim.libraryId,
      sourceKey: claim.sourceKey,
      targetKey: claim.targetKey,
    };
    // Asked again under the fence, but once `moving` is stored other work waits for this one.
    options.fileStore.assertAvailable(file);
    const preimage = await options.fileStore.prepare(file);
    if (preimage.audioIdentity !== claim.audioIdentity) throw new Error('audio_mismatch');
    // The target path was planned from the tags of the accepted revision.
    if (
      options.revision(claim.libraryId, claim.sourceKey, preimage.digest) !==
      account.metadataRevision
    )
      throw new Error('revision_conflict');
    options.repository.recordMovePreimage({ ...fence(claim), preimage });
    options.repository.transition({ ...fence(claim), stage: 'moving' });
    await options.fileStore.move(preimage);
    options.repository.transition({ ...fence(claim), stage: 'moved' });
  }

  /** Failures are thrown; the caller records them according to the stage reached. */
  return {
    move,
    async recover(claim: OrganizationClaim) {
      if (!claim.preimage) throw new Error('move_uncertain');
      const preimage: OrganizationMovePreimage = {
        libraryId: claim.libraryId,
        sourceKey: claim.sourceKey,
        targetKey: claim.targetKey,
        sourceFenceIdentity: options.fileIdentity(claim.libraryId, claim.sourceKey),
        targetFenceIdentity: options.fileIdentity(claim.libraryId, claim.targetKey),
        ...claim.preimage,
        size: 0,
      };
      if (preimage.sourceFenceIdentity !== claim.fileIdentity) throw new Error('move_uncertain');
      const state = await options.fileStore.classify(preimage);
      if (state === 'ambiguous') throw new Error('move_uncertain');
      if (state === 'target_only') {
        options.repository.resumeRecovery({ ...fence(claim), stage: 'moved' });
        return;
      }
      // The file was never touched. Its references, tags and permissions may have changed since, and
      // other work may be waiting for it, so the move starts over instead of being completed.
      options.repository.withdrawMove(fence(claim));
      await move({ ...claim, stage: 'references_captured' });
    },
  };
}
