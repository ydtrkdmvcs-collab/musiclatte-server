import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  withSession,
  type RequestRules,
  type VerifiedSession,
} from '../auth/authenticated-request.js';
import { ApiError, libraryError, type SessionService } from '../auth/session-service.js';
import type { SubsonicClient } from '../subsonic/client.js';

/** `withSession` whose upstream failures are library errors. Each is one bounded read; no recursive traversal or library cache. */
export async function libraryRead<T, Input = void>(
  service: SessionService,
  request: FastifyRequest,
  reply: FastifyReply,
  read: (
    upstream: SubsonicClient,
    signal: AbortSignal,
    verified: VerifiedSession,
    input: Input,
  ) => Promise<T>,
  rules: RequestRules<Input> = {},
): Promise<T> {
  return withSession(service, request, reply, rules, async (verified, signal, input) => {
    try {
      return await read(verified.upstream, signal, verified, input);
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
