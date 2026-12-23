import {
  decodeCurationCompletion,
  decodeCurationReopen,
  type CurationCompletionRequest,
  type CurationReopenRequest,
  type CurationFailureReason,
  type MusicEntry,
} from '@musiclatte/contracts';
import { ApiError, type SessionService } from '../auth/session-service.js';
import {
  isTokenPrincipal,
  rejectMetadataUpstream,
  type MetadataPrincipal,
} from '../auth/metadata-principal.js';
import type { MetadataTagSnapshot } from '../metadata/helper-client.js';
import { createCurationClaimService } from './claim-service.js';
import { curationSnapshot } from './reconciliation.js';
import { createVerifiedFile, VerifiedFileChanged } from './verified-file.js';
import type { CurationScope } from '../storage/curation-repository.js';
import { createLibraryFileOccupancy } from '../storage/library-file-occupancy.js';
const fail = (reason: CurationFailureReason, status = 409): never => {
  throw new ApiError(
    status,
    status === 503 ? 'upstream_unavailable' : status === 422 ? 'invalid_request' : 'conflict',
    reason,
  );
};
export function verifyRequiredProjection(snapshot: MetadataTagSnapshot, song: MusicEntry) {
  const normalized = (value: string) => value.normalize('NFC').trim();
  const actual = curationSnapshot(snapshot);
  if (!actual.requiredFingerprint) fail('required_fields_missing', 422);
  if (
    normalized(song.title) !== actual.title ||
    !actual.artist.includes(normalized(song.artist ?? ''))
  )
    fail('reflection_pending');
  return actual;
}
export function createCurationCompletionService(service: SessionService) {
  const claims = createCurationClaimService(service);
  const { query: q } = claims;
  const repo = q.repository;
  const config = service.options.automation!;
  const db = config.database.connection;
  const occupancy = createLibraryFileOccupancy(db, config.clock);
  const decide = createVerifiedFile(service, claims);
  function requireReview(principal: MetadataPrincipal) {
    if (isTokenPrincipal(principal) && !principal.accessToken.scopes.includes('curation:write'))
      throw new ApiError(403, 'forbidden');
  }
  function operation(scope: CurationScope, route: string, id: string, body: unknown) {
    try {
      return repo.operation(scope.actorKey, route, id, body);
    } catch {
      throw new ApiError(409, 'conflict');
    }
  }
  function baseline(scope: CurationScope, id: string, body: CurationCompletionRequest) {
    const own = db
      .prepare('SELECT * FROM curation_claims WHERE id=? AND actor_key=?')
      .get(body.claimId, scope.actorKey);
    if (!own) throw new ApiError(404, 'not_found');
    if (!occupancy.isLiveClaim(String(own.id))) fail('claim_expired');
    try {
      return claims.assertClaimForMutation(
        scope,
        body.claimId,
        body.claimGeneration,
        id,
        'required_review',
        [],
      );
    } catch {
      return fail('claimed_by_other');
    }
  }
  function jobs(fileIdentity: string, revision: string, digest: string) {
    const [pending] = occupancy.metadataWork(fileIdentity);
    if (pending)
      fail(
        ['file_saved', 'reflecting'].includes(pending.stage) ? 'reflection_pending' : 'pending_job',
      );
    if (!digest) return null;
    const latest = db
      .prepare(
        'SELECT id,stage,expected_revision,expected_digest,result_revision,file_saved_at FROM metadata_items WHERE file_identity=? ORDER BY rowid DESC LIMIT 1',
      )
      .get(fileIdentity);
    if (!latest || latest.stage === 'succeeded') return null;
    if (['failed', 'conflict', 'recovery_required'].includes(String(latest.stage))) {
      if (
        latest.file_saved_at === null &&
        latest.expected_revision === revision &&
        latest.expected_digest === digest
      )
        return String(latest.id);
      fail('failed_job');
    }
    return null;
  }
  function consumeClaim(id: string, trackRef: string) {
    db.prepare('DELETE FROM curation_claim_items WHERE claim_id=? AND track_ref=?').run(
      id,
      trackRef,
    );
    db.prepare(
      'UPDATE curation_claims SET released_at=?,generation=generation+1 WHERE id=? AND NOT EXISTS(SELECT 1 FROM curation_claim_items WHERE claim_id=?)',
    ).run(config.clock(), id, id);
  }
  /** Names why a decision about the file was refused. */
  async function refusals<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof VerifiedFileChanged) return fail(error.reason);
      if (error instanceof Error && ['file_busy', 'fence_lost'].includes(error.message))
        return fail('pending_job');
      return fail('file_unavailable', 503);
    }
  }
  async function completeTrack(
    principal: MetadataPrincipal,
    trackId: string,
    body: CurationCompletionRequest,
  ) {
    requireReview(principal);
    const scope = await q.scope(principal);
    const trackRef = q.trackRef(scope, trackId);
    const route = 'complete:' + trackId;
    const previous = operation(scope, route, body.operationId, body);
    if (previous) return decodeCurationCompletion(previous);
    if (body.policyVersion !== q.policy().policy.policyVersion) fail('policy_changed');
    const bound = baseline(scope, trackRef, body);
    if (bound.expected_revision !== body.expectedRevision) fail('revision_conflict');
    let failed: string | null = null;
    return refusals(() =>
      decide({
        principal,
        scope,
        trackId,
        trackRef,
        access: 'read',
        fileIdentity: String(bound.file_identity),
        bindingRevision: bound.binding_revision,
        expectedRevision: body.expectedRevision,
        guard(verified) {
          if (!verified) {
            jobs(String(bound.file_identity), body.expectedRevision, '');
            return;
          }
          const { file, snapshot } = verified;
          if (body.policyVersion !== q.policy().policy.policyVersion) fail('policy_changed');
          const current = baseline(scope, trackRef, body);
          if (
            current.expected_revision !== file.fileRevision ||
            current.binding_revision !== file.bindingRevision
          )
            fail('revision_conflict');
          failed = jobs(file.fileIdentity, file.fileRevision, snapshot.fullDigest);
        },
        async inspect({ file, snapshot }) {
          if (!snapshot.editable) fail('file_unavailable', 422);
          if (!curationSnapshot(snapshot).requiredFingerprint) fail('required_fields_missing', 422);
          let indexed;
          try {
            indexed = await principal.upstream.recentSong(trackId);
          } catch (error) {
            return rejectMetadataUpstream(service, principal, error);
          }
          if (
            indexed.song.id !== trackId ||
            indexed.song.isDir ||
            indexed.path !== file.relativeFileKey
          )
            fail('identity_changed');
          const actual = verifyRequiredProjection(snapshot, indexed.song);
          if (repo.rowFor(trackRef)!.audio_identity !== actual.audioIdentity)
            fail('identity_changed');
        },
        replay() {
          const replay = operation(scope, route, body.operationId, body);
          return replay ? decodeCurationCompletion(replay) : null;
        },
        record({ file }) {
          if (failed)
            repo.event(
              trackRef,
              'failed_intent_not_applied',
              { itemId: failed, verifiedRevision: file.fileRevision },
              'resolved-failure:' + failed + ':' + file.fileRevision,
            );
          const row = repo.rowFor(trackRef)!;
          const receipt =
            row.base_status === 'completed' && row.receipt_id
              ? repo.get(trackRef)!.receipt!
              : repo.complete(
                  trackRef,
                  {
                    username: principal.identity.username,
                    credentialKind: principal.kind,
                    tokenId: isTokenPrincipal(principal) ? principal.accessToken.id : null,
                    clientLabel: isTokenPrincipal(principal) ? principal.accessToken.name : null,
                  },
                  body.sourceNotes,
                );
          consumeClaim(body.claimId, trackRef);
          const result = decodeCurationCompletion({
            schemaVersion: 1,
            curation: repo.get(trackRef),
            receipt,
          });
          repo.recordOperation(scope.actorKey, route, body.operationId, body, result);
          return result;
        },
      }),
    );
  }
  async function reopenTrack(
    principal: MetadataPrincipal,
    trackId: string,
    body: CurationReopenRequest,
  ) {
    requireReview(principal);
    const scope = await q.scope(principal);
    const trackRef = q.trackRef(scope, trackId);
    const route = 'reopen:' + trackId;
    const previous = operation(scope, route, body.operationId, body);
    if (previous) return decodeCurationReopen(previous);
    const row = repo.rowFor(trackRef)!;
    if (!row.file_identity) fail('file_unavailable', 503);
    return refusals(() =>
      decide({
        principal,
        scope,
        trackId,
        trackRef,
        access: 'read',
        fileIdentity: String(row.file_identity),
        bindingRevision: row.binding_revision,
        expectedRevision: body.expectedRevision,
        guard() {
          const claim = repo.activeClaim(trackRef);
          if (claim && claim.actor_key !== scope.actorKey) fail('claimed_by_other');
        },
        replay() {
          const replay = operation(scope, route, body.operationId, body);
          return replay ? decodeCurationReopen(replay) : null;
        },
        record() {
          repo.transition(trackRef, { type: 'reopened' });
          repo.event(trackRef, 'review_requested', {
            reason: body.reason,
            actorRef: scope.actorKey,
          });
          const claim = repo.activeClaim(trackRef);
          if (claim) consumeClaim(String(claim.id), trackRef);
          const result = decodeCurationReopen({ schemaVersion: 1, curation: repo.get(trackRef) });
          repo.recordOperation(scope.actorKey, route, body.operationId, body, result);
          return result;
        },
      }),
    );
  }
  return { completeTrack, reopenTrack, verifyRequiredProjection };
}
