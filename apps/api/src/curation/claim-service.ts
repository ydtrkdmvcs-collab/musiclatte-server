import { randomUUID } from 'node:crypto';
import {
  decodeCurationClaimResult,
  decodeCurationClaimRenewed,
  optionalCurationFields,
  requiredCurationFields,
  type CurationClaimRequest,
  type CurationClaimResult,
  type ClaimPurpose,
  type CurationField,
  type AccessTokenScope,
} from '@musiclatte/contracts';
import { ApiError, type SessionService } from '../auth/session-service.js';
import {
  checkMetadataPrincipal,
  isTokenPrincipal,
  type MetadataPrincipal,
} from '../auth/metadata-principal.js';
import { createCurationQueryService } from './query-service.js';
import { createMetadataProvider, metadataErrors } from '../metadata/provider.js';
import { canEditMetadata } from '../metadata/policy.js';
import {
  createMediaPublicationLedger,
  type PublicationFence,
  type HeldMediaFence,
} from '../metadata/media-fence.js';
import type { CurationScope } from '../storage/curation-repository.js';
interface PendingClaim {
  pending: true;
  id: string;
  createdAt: number;
  leaseUntil: number;
  results: CurationClaimResult['results'];
}
export function createCurationClaimService(service: SessionService) {
  const { automation } = service.options;
  if (!automation?.curation?.fence) throw new ApiError(503, 'upstream_unavailable');
  const config = automation;
  const { fence } = automation.curation;
  const q = createCurationQueryService(service);
  const repo = q.repository;
  const p = createMetadataProvider(service);
  const publications = createMediaPublicationLedger(config.database, config.clock);
  function requirePurpose(
    principal: MetadataPrincipal,
    purpose: ClaimPurpose,
    fields: readonly CurationField[],
  ) {
    const supported: readonly CurationField[] =
      purpose === 'required_review'
        ? requiredCurationFields
        : purpose === 'optional_enrichment'
          ? optionalCurationFields
          : [];
    if (
      !fields.length ||
      new Set(fields).size !== fields.length ||
      fields.some((field) => !supported.includes(field))
    )
      throw new ApiError(400, 'invalid_request');
    if (isTokenPrincipal(principal)) {
      const required: AccessTokenScope[] =
        purpose === 'required_review'
          ? ['curation:write']
          : fields.includes('lyrics')
            ? ['metadata:write', 'lyrics:write']
            : ['metadata:write'];
      if (required.some((scope) => !principal.accessToken.scopes.includes(scope)))
        throw new ApiError(403, 'forbidden');
    }
  }
  async function current(principal: MetadataPrincipal, scope: CurationScope) {
    const fresh =
      principal.kind === 'access_token'
        ? { ...principal, ...(await principal.revalidate()) }
        : { ...principal, ...(await principal.revalidate()) };
    if (JSON.stringify(await q.scope(fresh)) !== JSON.stringify(scope))
      throw new ApiError(403, 'forbidden');
    checkMetadataPrincipal(service, principal);
  }
  function owner(scope: CurationScope, id: string) {
    const claim = repo.claims.owned(id, scope.actorKey);
    if (!claim) throw new ApiError(404, 'not_found');
    return claim;
  }
  function operation(scope: CurationScope, route: string, operationId: string, intent: unknown) {
    try {
      return repo.operation(scope.actorKey, route, operationId, intent);
    } catch {
      throw new ApiError(409, 'conflict');
    }
  }
  /**
   * A refused request answers without a claim ID, so whatever it reserved could never be released.
   * A lost answer is different: the request stays pending and sending it again continues it.
   */
  function abandon(scope: CurationScope, body: CurationClaimRequest, pendingId: string) {
    repo.atomic(() => {
      const value = repo.operationResult(scope.actorKey, 'claim', body.operationId) as
        PendingClaim | CurationClaimResult | null;
      if (!value || !('pending' in value) || value.id !== pendingId) return;
      repo.claims.release(pendingId);
      repo.dropOperation(scope.actorKey, 'claim', body.operationId);
    });
  }
  /** Reserves the targets one by one and answers once, also when the same request runs twice. */
  async function reserve(
    principal: MetadataPrincipal,
    scope: CurationScope,
    body: CurationClaimRequest,
    pendingId: string,
  ): Promise<CurationClaimResult> {
    /** Another run of this request may have been refused meanwhile, which ended this claim. */
    const stored = () => {
      const value = operation(scope, 'claim', body.operationId, body) as
        PendingClaim | CurationClaimResult | null;
      if (!value || ('pending' in value && value.id !== pendingId))
        throw new ApiError(409, 'conflict');
      return value;
    };
    const save = (value: PendingClaim | CurationClaimResult) =>
      repo.updateOperationResult(scope.actorKey, 'claim', body.operationId, value);
    for (const target of body.targets) {
      const latest = stored();
      if (!('pending' in latest)) return decodeCurationClaimResult(latest);
      if (latest.results.some((result) => result.trackId === target.trackId)) continue;
      let status: CurationClaimResult['results'][number]['status'] = 'not_found';
      try {
        const id = q.trackRef(scope, target.trackId);
        const row = repo.rowFor(id)!;
        if (!canEditMetadata(config.policy, principal.identity.username, String(row.library_id)))
          throw new ApiError(403, 'forbidden');
        if (!row.file_identity || row.validation !== 'verified' || row.binding_revision === null) {
          repo.requestVerification(id);
          status = 'inventory_pending';
        } else
          await fence.withMediaFence(String(row.file_identity), 'verify', async (held) => {
            const publication = publications.begin(held.fileIdentity, held.nonce);
            const active = repo.claims.onTrack(id);
            if (active && active.id !== pendingId) {
              if (active.actorKey === scope.actorKey) throw new ApiError(409, 'conflict');
              status = 'claimed_by_other';
              return;
            }
            try {
              publications.assertAvailable(held.fileIdentity, scope.actorKey, {
                allowOrganizationAlbumProjection: true,
              });
            } catch {
              status = 'file_busy';
              return;
            }
            const file = await p.resolver.resolve(principal, target.trackId, 'read');
            if (
              file.fileIdentity !== held.fileIdentity ||
              file.fileRevision !== target.expectedRevision
            ) {
              status = 'stale_revision';
              return;
            }
            if (
              row.revision !== file.fileRevision ||
              row.binding_revision !== file.bindingRevision
            ) {
              status = 'inventory_pending';
              return;
            }
            await current(principal, scope);
            await held.validate();
            repo.atomic(() => {
              held.assertHeld();
              publications.validate(publication);
              checkMetadataPrincipal(service, principal);
              const currentPending = stored() as PendingClaim;
              if (currentPending.results.some((result) => result.trackId === target.trackId))
                return;
              if (
                config.clock() < currentPending.createdAt ||
                config.clock() >= currentPending.leaseUntil
              )
                throw new ApiError(409, 'conflict');
              const competing = repo.claims.onTrack(id);
              if (competing && competing.id !== pendingId) throw new ApiError(409, 'conflict');
              publications.assertAvailable(held.fileIdentity, scope.actorKey, {
                allowOrganizationAlbumProjection: true,
              });
              repo.claims.grant(
                {
                  id: pendingId,
                  actorKey: scope.actorKey,
                  purpose: body.purpose,
                  fields: body.fields,
                  createdAt: currentPending.createdAt,
                  leaseUntil: currentPending.leaseUntil,
                },
                {
                  trackRef: id,
                  fileIdentity: held.fileIdentity,
                  bindingRevision: file.bindingRevision,
                  expectedRevision: file.fileRevision,
                },
              );
              status = 'granted';
              currentPending.results.push({ trackId: target.trackId, status });
              save(currentPending);
            });
          });
      } catch (error) {
        if (error instanceof ApiError && [400, 403, 401, 409].includes(error.status)) throw error;
        if (error instanceof ApiError && error.status === 404) status = 'not_found';
        else if (error instanceof Error && ['file_busy', 'fence_lost'].includes(error.message))
          status = 'file_busy';
        else status = 'inventory_pending';
      }
      repo.atomic(() => {
        const value = stored();
        if (
          'pending' in value &&
          !value.results.some((result) => result.trackId === target.trackId)
        ) {
          value.results.push({ trackId: target.trackId, status });
          save(value);
        }
      });
    }
    await current(principal, scope);
    return repo.atomic(() => {
      const result = stored();
      if (!('pending' in result)) return decodeCurationClaimResult(result);
      const granted = result.results.some((entry) => entry.status === 'granted');
      const response = decodeCurationClaimResult({
        schemaVersion: 1,
        claimId: granted ? result.id : null,
        leaseUntil: granted ? result.leaseUntil : null,
        generation: granted ? 1 : null,
        results: body.targets.map((target) =>
          result.results.find((row) => row.trackId === target.trackId)!,
        ),
      });
      save(response);
      return response;
    });
  }
  return {
    query: q,
    provider: p,
    publications,
    current,
    requirePurpose,
    async claimTracks(
      principal: MetadataPrincipal,
      body: CurationClaimRequest,
    ): Promise<CurationClaimResult> {
      requirePurpose(principal, body.purpose, body.fields);
      if (
        !body.targets.length ||
        body.targets.length > q.limits.maxTargets ||
        new Set(body.targets.map((target) => target.trackId)).size !== body.targets.length
      )
        throw new ApiError(400, 'invalid_request');
      const scope = await q.scope(principal);
      const saved = operation(scope, 'claim', body.operationId, body) as
        PendingClaim | CurationClaimResult | null;
      if (saved && !('pending' in saved)) return decodeCurationClaimResult(saved);
      let pending = saved;
      if (!pending)
        pending = repo.atomic(() => {
          const existing = operation(scope, 'claim', body.operationId, body) as PendingClaim | null;
          if (existing) return existing;
          const value: PendingClaim = {
            pending: true,
            id: randomUUID(),
            createdAt: config.clock(),
            leaseUntil: config.clock() + q.limits.claimLeaseMs,
            results: [],
          };
          repo.recordOperation(scope.actorKey, 'claim', body.operationId, body, value);
          return value;
        });
      const pendingId = pending.id;
      try {
        return await reserve(principal, scope, body, pendingId);
      } catch (error) {
        abandon(scope, body, pendingId);
        throw error;
      }
    },
    async renewClaim(
      principal: MetadataPrincipal,
      id: string,
      body: { operationId: string; expectedGeneration: number },
    ) {
      const scope = await q.scope(principal);
      const claim = owner(scope, id);
      requirePurpose(principal, claim.purpose, claim.fields);
      const replay = operation(scope, 'renew:' + id, body.operationId, body);
      if (replay) return decodeCurationClaimRenewed(replay);
      if (!repo.claims.isLive(claim.id) || claim.generation !== body.expectedGeneration)
        throw new ApiError(409, 'conflict');
      const heldGenerations: PublicationFence[] = [];
      const locks: HeldMediaFence[] = [];
      try {
        return await fence.withHeldFences('verify', async (hold) => {
          for (const item of repo.claims.files(id)) {
            const track = repo.rowFor(item.trackRef)!;
            const libraryId = String(track.library_id);
            if (
              !scope.libraryIds.includes(libraryId) ||
              !canEditMetadata(config.policy, principal.identity.username, libraryId)
            )
              throw new ApiError(403, 'forbidden');
            const held = await hold(item.fileIdentity);
            locks.push(held);
            const publication = publications.begin(held.fileIdentity, held.nonce);
            const file = await metadataErrors(() =>
              p.resolver.resolve(principal, String(track.track_id), 'read'),
            );
            if (
              file.fileIdentity !== held.fileIdentity ||
              file.bindingRevision !== item.bindingRevision ||
              file.fileRevision !== item.expectedRevision
            )
              throw new ApiError(409, 'conflict');
            await held.validate();
            heldGenerations.push(publication);
          }
          await current(principal, scope);
          return repo.atomic(() => {
            const replay = operation(scope, 'renew:' + id, body.operationId, body);
            if (replay) return decodeCurationClaimRenewed(replay);
            const fresh = owner(scope, id);
            if (!repo.claims.isLive(fresh.id) || fresh.generation !== body.expectedGeneration)
              throw new ApiError(409, 'conflict');
            locks.forEach((held) => held.assertHeld());
            checkMetadataPrincipal(service, principal);
            heldGenerations.forEach(publications.validate);
            const response = {
              schemaVersion: 1 as const,
              claimId: id,
              generation: body.expectedGeneration + 1,
              leaseUntil: config.clock() + q.limits.claimLeaseMs,
            };
            repo.claims.renew(id, response.leaseUntil);
            repo.recordOperation(scope.actorKey, 'renew:' + id, body.operationId, body, response);
            return decodeCurationClaimRenewed(response);
          });
        });
      } catch (error) {
        if (error instanceof Error && ['file_busy', 'fence_lost'].includes(error.message))
          throw new ApiError(409, 'conflict');
        throw error;
      }
    },
    async releaseClaim(principal: MetadataPrincipal, id: string) {
      const scope = await q.scope(principal);
      const claim = owner(scope, id);
      requirePurpose(principal, claim.purpose, claim.fields);
      await current(principal, scope);
      repo.atomic(() => {
        owner(scope, id);
        checkMetadataPrincipal(service, principal);
        repo.claims.release(id);
      });
    },
    assertClaimForMutation(
      scope: CurationScope,
      id: string,
      generation: number,
      trackRef: string,
      purpose: ClaimPurpose,
      fields: readonly CurationField[],
    ) {
      owner(scope, id);
      const file = repo.claims.permits({
        id,
        actorKey: scope.actorKey,
        generation,
        purpose,
        fields,
        trackRef,
      });
      if (!file) throw new ApiError(409, 'conflict');
      return file;
    },
  };
}
