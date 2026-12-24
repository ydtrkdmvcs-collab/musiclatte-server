import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AccessTokenScope, AuthScheme } from '@musiclatte/contracts';
import { cookieOriginMutation, requireJSON } from './csrf.js';
import { requiredCredentials } from './guards.js';
import {
  checkMetadataPrincipal,
  findCredential,
  verifyAccessTokenPrincipal,
  verifyMetadataPrincipal,
  type AccessTokenPrincipal,
  type MetadataPrincipal,
} from './metadata-principal.js';
import { ApiError, type SessionService } from './session-service.js';

export type VerifiedSession = Awaited<ReturnType<SessionService['verify']>>;

/**
 * Runs work until the client stops waiting for it. The request's own `aborted` event no longer
 * fires once its body has been read, so a write also has to watch the response.
 */
export async function whileConnected<T>(
  request: FastifyRequest,
  reply: FastifyReply,
  work: (signal: AbortSignal) => Promise<T> | T,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const close = () => {
    if (!reply.raw.writableFinished) abort();
  };
  request.raw.once('aborted', abort);
  reply.raw.once('close', close);
  if (request.raw.aborted || reply.raw.destroyed) abort();
  try {
    return await work(controller.signal);
  } finally {
    request.raw.off('aborted', abort);
    reply.raw.off('close', close);
  }
}

/** The browser's session, the app's session, or a personal access token. */
export type CredentialKind = AuthScheme | 'access_token';

export interface RequestRules<Input = void> {
  /** Every other kind is refused before anything else about the request is judged. */
  accepts?: readonly CredentialKind[];
  /** A write names the type of its body, and a cookie also proves that our own page sent it. */
  write?: boolean;
  /** What a write carries: JSON, nothing, or one of these media types. */
  body?: 'json' | 'none' | readonly string[];
  /**
   * The route's own input checks. The schema's result is checked here for every route that sets
   * `attachValidation`; without it Fastify answers 400 before the credentials are known.
   */
  validate?: () => Input;
}

const session = ['cookie', 'bearer'] as const;

function proveWrite(
  request: FastifyRequest,
  service: SessionService,
  auth: { token: string; scheme: AuthScheme },
  body: NonNullable<RequestRules['body']>,
) {
  if (typeof body === 'object') {
    if (!body.includes(String(request.headers['content-type'])))
      throw new ApiError(415, 'invalid_request');
  } else if (body === 'json' || auth.scheme === 'cookie') requireJSON(request);
  if (auth.scheme === 'cookie') cookieOriginMutation(request, service, auth.token);
}

/**
 * Checks run in a fixed order because the first failure decides the status: credentials of a kind
 * that the route accepts, write proof, input. All of them pass before Gonic is asked anything.
 */
function admit<Input>(
  service: SessionService,
  request: FastifyRequest,
  rules: RequestRules<Input>,
) {
  const auth = requiredCredentials(request, service);
  const accepts: readonly CredentialKind[] = rules.accepts ?? session;
  const isToken = auth.token.startsWith('mlpat_');
  if (
    !accepts.includes(isToken ? 'access_token' : auth.scheme) ||
    (isToken && auth.scheme === 'cookie')
  )
    throw new ApiError(403, 'forbidden');
  findCredential(service, auth);
  if (rules.write) proveWrite(request, service, auth, rules.body ?? 'json');
  // A token in an address would be kept in histories and logs.
  if (
    accepts.includes('access_token') &&
    new URL(request.url, service.options.origin).searchParams.has('token')
  )
    throw new ApiError(400, 'invalid_request');
  const input = rules.validate?.() as Input;
  if (request.validationError) throw new ApiError(400, 'invalid_request');
  return { auth, input };
}

/**
 * Runs work for the signed-in account after every check of the request, with the account verified
 * at Gonic. The session must still exist when the work ends.
 */
export async function withSession<T, Input = void>(
  service: SessionService,
  request: FastifyRequest,
  reply: FastifyReply,
  rules: RequestRules<Input>,
  work: (verified: VerifiedSession, signal: AbortSignal, input: Input) => Promise<T> | T,
): Promise<T> {
  const { auth, input } = admit(service, request, rules);
  return whileConnected(request, reply, async (signal) => {
    const verified = await service.verify(auth.token, auth.scheme, { signal });
    const result = await work(verified, signal, input);
    service.find(auth.token, auth.scheme);
    return result;
  });
}

interface PrincipalRules<Input> extends RequestRules<Input> {
  /** What an access token must be allowed to do. A session has the rights of its account. */
  scopes?: readonly AccessTokenScope[];
  /** Asks Gonic again when the work ends, for answers that depend on the current permission. */
  confirm?: boolean;
}

/** `withSession` for the metadata routes, which also accept personal access tokens. */
export async function withMetadataPrincipal<T, Input = void>(
  service: SessionService,
  request: FastifyRequest,
  reply: FastifyReply,
  rules: PrincipalRules<Input>,
  work: (principal: MetadataPrincipal, signal: AbortSignal, input: Input) => Promise<T> | T,
): Promise<T> {
  const { auth, input } = admit(service, request, {
    ...rules,
    accepts: rules.accepts ?? [...session, 'access_token'],
  });
  return whileConnected(request, reply, async (signal) => {
    const principal = await verifyMetadataPrincipal(service, auth, rules.scopes, signal);
    const result = await work(principal, signal, input);
    if (rules.confirm) await principal.revalidate(signal);
    else checkMetadataPrincipal(service, principal);
    return result;
  });
}

/** `withSession` for the routes that only a personal access token may use. */
export async function withAccessToken<T, Input = void>(
  service: SessionService,
  request: FastifyRequest,
  reply: FastifyReply,
  rules: Omit<PrincipalRules<Input>, 'accepts' | 'confirm'>,
  work: (principal: AccessTokenPrincipal, signal: AbortSignal, input: Input) => Promise<T> | T,
): Promise<T> {
  const { auth, input } = admit(service, request, { ...rules, accepts: ['access_token'] });
  return whileConnected(request, reply, async (signal) => {
    const principal = await verifyAccessTokenPrincipal(service, auth.token, rules.scopes, signal);
    const result = await work(principal, signal, input);
    checkMetadataPrincipal(service, principal);
    return result;
  });
}

/** `validate` for routes whose address may not carry anything else. */
export function withoutQuery(request: FastifyRequest): void {
  if (request.url.includes('?')) throw new ApiError(400, 'invalid_request');
}

/** Asks Gonic for the account again, for answers that depend on its current role. */
export function verifyAgain(
  service: SessionService,
  { session }: VerifiedSession,
  signal: AbortSignal,
): Promise<VerifiedSession> {
  return service.verify(session.token, session.scheme, { signal });
}
