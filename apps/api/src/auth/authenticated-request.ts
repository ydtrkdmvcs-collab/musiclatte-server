import type { FastifyReply, FastifyRequest } from 'fastify';
import { cookieMutation, requireJSON } from './csrf.js';
import { requiredCredentials } from './guards.js';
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

export interface SessionRequestRules {
  /** A write must be JSON, and a cookie must also prove that our own page sent it. */
  write?: boolean;
  /** Only the browser session may make this write. */
  cookieOnly?: boolean;
  /** The route's own input checks, after the credentials and before Gonic is asked. */
  validate?: () => void;
}

/**
 * Runs work for the signed-in account. Checks run in a fixed order because the first failure
 * decides the status: credentials, write proof, input, then the account at Gonic. The session must
 * still exist when the work ends.
 */
export async function withSession<T>(
  service: SessionService,
  request: FastifyRequest,
  reply: FastifyReply,
  rules: SessionRequestRules,
  work: (verified: VerifiedSession, signal: AbortSignal) => Promise<T> | T,
): Promise<T> {
  const auth = requiredCredentials(request, service);
  if (rules.write) {
    if (rules.cookieOnly && auth.scheme !== 'cookie') throw new ApiError(403, 'forbidden');
    if (auth.scheme === 'cookie') cookieMutation(request, service, auth.token);
    else requireJSON(request);
  }
  rules.validate?.();
  return whileConnected(request, reply, async (signal) => {
    const verified = await service.verify(auth.token, auth.scheme, { signal });
    const result = await work(verified, signal);
    service.find(auth.token, auth.scheme);
    return result;
  });
}

/** Asks Gonic for the account again, for answers that depend on its current role. */
export function verifyAgain(
  service: SessionService,
  { session }: VerifiedSession,
  signal: AbortSignal,
): Promise<VerifiedSession> {
  return service.verify(session.token, session.scheme, { signal });
}
