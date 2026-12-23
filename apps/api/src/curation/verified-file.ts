import { ApiError, type SessionService } from '../auth/session-service.js';
import { checkMetadataPrincipal, type MetadataPrincipal } from '../auth/metadata-principal.js';
import type { MetadataTagSnapshot } from '../metadata/helper-client.js';
import type { ResolvedMetadataFile } from '../metadata/resolver.js';
import { canEditMetadata } from '../metadata/policy.js';
import type { CurationScope } from '../storage/curation-repository.js';
import type { createCurationClaimService } from './claim-service.js';
import { reconcileVerifiedSnapshot } from './reconciliation.js';

/** The file is no longer the one the caller decided about. */
export class VerifiedFileChanged extends Error {
  constructor(readonly reason: 'identity_changed' | 'revision_conflict') {
    super(reason);
  }
}
export interface VerifiedFile {
  file: ResolvedMetadataFile;
  snapshot: MetadataTagSnapshot;
}
export interface VerifiedFileDecision<T> {
  principal: MetadataPrincipal;
  scope: CurationScope;
  trackId: string;
  trackRef: string;
  access: 'read' | 'edit';
  /** What the caller decided about. */
  fileIdentity: string;
  bindingRevision: unknown;
  expectedRevision: string;
  /** Refuses the decision. Runs before the file is read and again, with the file, when recording. */
  guard(verified?: VerifiedFile): void;
  /** The caller's own checks of the content. The file is compared again afterwards. */
  inspect?(verified: VerifiedFile): Promise<void> | void;
  /** An answer recorded meanwhile for the same operation. */
  replay(): T | null;
  /** Records the decision; runs in the transaction that holds every guarantee above. */
  record(verified: VerifiedFile): T;
}

/**
 * Records a decision about the bytes on disk. The file fence is held from the first check to the
 * end of the transaction, the content is read once and compared again after every other check, and
 * the verified content settles an earlier publication whose outcome was unknown.
 */
export function createVerifiedFile(
  service: SessionService,
  claims: ReturnType<typeof createCurationClaimService>,
) {
  const { query, provider, publications } = claims;
  const config = service.options.automation!;
  const fence = config.curation!.fence!;
  return function decide<T>(decision: VerifiedFileDecision<T>): Promise<T> {
    const { principal, scope, trackId } = decision;
    return fence.withMediaFence(decision.fileIdentity, 'verify', async (held) => {
      const publication = publications.begin(held.fileIdentity, held.nonce);
      const guard = (verified?: VerifiedFile) => {
        decision.guard(verified);
        publications.assertAvailable(held.fileIdentity, scope.actorKey);
      };
      guard();
      const file = await provider.resolver.resolve(principal, trackId, decision.access);
      if (!canEditMetadata(config.policy, principal.identity.username, file.libraryId))
        throw new ApiError(403, 'forbidden');
      if (
        file.fileIdentity !== held.fileIdentity ||
        file.bindingRevision !== decision.bindingRevision
      )
        throw new VerifiedFileChanged('identity_changed');
      if (file.fileRevision !== decision.expectedRevision)
        throw new VerifiedFileChanged('revision_conflict');
      const snapshot = await provider.helper.read({ key: file.relativeFileKey });
      const verified = { file, snapshot };
      if (snapshot.fullDigest !== file.inspection.digest)
        throw new VerifiedFileChanged('revision_conflict');
      await decision.inspect?.(verified);
      await claims.current(principal, scope);
      await held.validate();
      const after = await provider.fileAccess.inspect(file.relativeFileKey);
      if (
        after.digest !== snapshot.fullDigest ||
        after.inode !== file.inspection.inode ||
        after.ctimeNs !== file.inspection.ctimeNs
      )
        throw new VerifiedFileChanged('revision_conflict');
      return query.repository.atomic(() => {
        checkMetadataPrincipal(service, principal);
        held.assertHeld();
        publications.validate(publication);
        const replay = decision.replay();
        if (replay) return replay;
        guard(verified);
        reconcileVerifiedSnapshot(
          query.repository,
          decision.trackRef,
          snapshot,
          file.fileRevision,
          [],
        );
        const result = decision.record(verified);
        publications.recordMediaPublication(publication, snapshot.fullDigest);
        publications.reconcile(publication);
        return result;
      });
    });
  };
}
