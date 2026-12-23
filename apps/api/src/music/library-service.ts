import type { FastifyReply, FastifyRequest } from 'fastify';
import { withSession, type VerifiedSession } from '../auth/authenticated-request.js';
import { ApiError, libraryError, type SessionService } from '../auth/session-service.js';
import type { SubsonicClient } from '../subsonic/client.js';

/** Each operation is one bounded upstream read; no recursive traversal or library cache. */
export async function libraryRead<T>(
  service: SessionService,
  request: FastifyRequest,
  reply: FastifyReply,
  read: (upstream: SubsonicClient, signal: AbortSignal, verified: VerifiedSession) => Promise<T>,
): Promise<T> {
  return withSession(service, request, reply, {}, async (verified, signal) => {
    try {
      return await read(verified.upstream, signal, verified);
    } catch (error) {
      return service.rejectUpstream(libraryError(error), verified.session.raw);
    }
  });
}
export function integer(
  value: string | undefined,
  fallback: number,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  const result = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(result) || result < min || result > max)
    throw new ApiError(400, 'invalid_request');
  return result;
}
