import type { AccessTokenScope, AuthScheme } from '@musiclatte/contracts';
import { createAccessTokenService } from './access-token-service.js';
import { ApiError, upstreamError, type SessionService } from './session-service.js';

type VerifiedToken = Awaited<ReturnType<ReturnType<typeof createAccessTokenService>['verify']>>;
export interface SessionPrincipal extends Awaited<ReturnType<SessionService['verify']>> {
  kind: 'session';
  /** Asks Gonic for the same account again. */
  revalidate(signal?: AbortSignal): Promise<SessionPrincipal>;
}
export interface AccessTokenPrincipal extends VerifiedToken {
  kind: 'access_token';
  actorIdentityKey: string;
  checkCurrent(): ReturnType<ReturnType<typeof createAccessTokenService>['find']>;
  revalidate(signal?: AbortSignal): Promise<AccessTokenPrincipal>;
}

/** The metadata routes accept a token as well as a session; ordinary session APIs never do. */
export async function verifyMetadataPrincipal(
  service: SessionService,
  auth: { token: string; scheme: AuthScheme },
  scopes: readonly AccessTokenScope[] = ['metadata:read'],
  signal?: AbortSignal,
): Promise<MetadataPrincipal> {
  if (auth.token.startsWith('mlpat_'))
    return verifyAccessTokenPrincipal(service, auth.token, scopes, signal);
  const verify = async (signal?: AbortSignal): Promise<SessionPrincipal> => ({
    kind: 'session',
    ...(await service.verify(auth.token, auth.scheme, signal ? { signal } : {})),
    revalidate: verify,
  });
  return verify(signal);
}
/** Refuses a credential that this server never issued or no longer knows, without asking Gonic. */
export function findCredential(
  service: SessionService,
  auth: { token: string; scheme: AuthScheme },
): void {
  if (!auth.token.startsWith('mlpat_')) service.find(auth.token, auth.scheme);
  else if (!service.options.automation) throw new ApiError(403, 'forbidden');
  else createAccessTokenService(service, service.options.automation).find(auth.token);
}
export async function verifyAccessTokenPrincipal(
  service: SessionService,
  token: string,
  scopes: readonly AccessTokenScope[] = ['metadata:read'],
  signal?: AbortSignal,
): Promise<AccessTokenPrincipal> {
  if (!service.options.automation) throw new ApiError(403, 'forbidden');
  const tokens = createAccessTokenService(service, service.options.automation);
  const verify = async (signal?: AbortSignal): Promise<AccessTokenPrincipal> => {
    const verified = await tokens.verify(token, scopes, signal ? { signal } : {});
    return {
      kind: 'access_token',
      ...verified,
      actorIdentityKey: Buffer.from(
        service.sign(
          'metadata-identity',
          JSON.stringify([verified.instanceId, verified.identity.username]),
        ),
        'base64url',
      ).toString('hex'),
      checkCurrent: () => tokens.find(token),
      revalidate: verify,
    };
  };
  return verify(signal);
}
export type MetadataPrincipal = SessionPrincipal | AccessTokenPrincipal;
export type VerifiedMetadataActor =
  Awaited<ReturnType<SessionService['verify']>> | AccessTokenPrincipal;
export function isTokenPrincipal(v: VerifiedMetadataActor): v is AccessTokenPrincipal {
  return 'kind' in v && v.kind === 'access_token';
}
export function metadataContext(v: VerifiedMetadataActor) {
  return isTokenPrincipal(v)
    ? { instanceId: v.instanceId, policyRevision: v.policyRevision }
    : v.session;
}
export function metadataSession(v: VerifiedMetadataActor) {
  if (isTokenPrincipal(v)) throw new ApiError(403, 'forbidden');
  return v.session;
}
export function checkMetadataPrincipal(service: SessionService, v: VerifiedMetadataActor): void {
  if (isTokenPrincipal(v)) v.checkCurrent();
  else service.find(v.session.token, v.session.scheme);
}
export async function revalidateMetadataPrincipal(
  service: SessionService,
  v: VerifiedMetadataActor,
): Promise<void> {
  if (isTokenPrincipal(v)) await v.revalidate();
  else await service.verify(v.session.token, v.session.scheme);
}
export function rejectMetadataUpstream(
  service: SessionService,
  v: VerifiedMetadataActor,
  error: unknown,
): never {
  if (!isTokenPrincipal(v)) return service.rejectUpstream(error, v.session.raw);
  const mapped = upstreamError(error);
  if (mapped.status === 401 && service.options.automation)
    createAccessTokenService(service, service.options.automation).repository.revokeOwned(
      v.ownerUsername,
      v.accessToken.id,
    );
  throw mapped;
}
export function metadataCredentialFingerprint(v: VerifiedMetadataActor): unknown {
  return isTokenPrincipal(v)
    ? ['access_token', v.accessToken.id, v.accessToken.scopes, v.allowedLibraries, v.policyRevision]
    : null;
}
