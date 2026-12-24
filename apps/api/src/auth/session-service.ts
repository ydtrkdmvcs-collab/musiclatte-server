import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  ApiErrorCode,
  ApiErrorDetails,
  ApiFailureReason,
  AuthScheme,
  SessionExchange,
  SessionResponse,
  SubsonicTokenProof,
} from '@musiclatte/contracts';
import { createSubsonicClient } from '../subsonic/client.js';
import { SubsonicError } from '../subsonic/errors.js';
import type { createSessionRepository } from '../storage/session-repository.js';
import type { createInstanceRepository } from '../storage/instance-repository.js';
import type { createPlaylistOperationRepository } from '../storage/playlist-operation-repository.js';

import type { ImportOptions } from '../imports/import-service.js';
import type { MetadataOptions } from '../metadata/provider.js';

const MEDIA_IDENTITY_REUSE_MS = 5_000;

export interface AuthOptions {
  streamQuality?: boolean;
  artistInfo?: boolean;
  listening?: {
    repository: ReturnType<
      typeof import('../storage/listening-repository.js').createListeningRepository
    >;
    scrobble: boolean;
    clock(): number;
    /** The current ID of a song that was moved away from this one. */
    successorOf(songId: string): string | null;
  };
  mixes?: ReturnType<typeof import('../storage/mix-repository.js').createMixRepository>;
  automation?: import('../automation/config.js').AutomationOptions;
  scan?: import('../scan/scheduler.js').ScanOptions;
  metadata?: MetadataOptions;
  imports?: ImportOptions;
  recent?: { musicRoot: string };
  sessions: ReturnType<typeof createSessionRepository>;
  instances: ReturnType<typeof createInstanceRepository>;
  playlistOperations: ReturnType<typeof createPlaylistOperationRepository>;
  signingKey: Uint8Array;
  origin: string;
  upstream: string;
  timeoutMs: number;
  secureCookies: boolean;
  allowScan: boolean;
}
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode,
    readonly reason?: ApiFailureReason,
    readonly details?: ApiErrorDetails,
  ) {
    super(code);
  }
}
export function upstreamError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof SubsonicError) {
    if (error.kind === 'authentication' || error.httpStatus === 401)
      return new ApiError(401, 'unauthenticated');
    if (error.kind === 'forbidden' || error.httpStatus === 403)
      return new ApiError(403, 'forbidden');
    if (error.kind === 'token_auth_unsupported') return new ApiError(422, 'token_auth_unsupported');
  }
  return new ApiError(503, 'upstream_unavailable');
}
/** Library data and collections also have to tell a missing item from an unusable request. */
export function libraryError(error: unknown): ApiError {
  if (error instanceof SubsonicError) {
    if (error.kind === 'not_found' || error.httpStatus === 404)
      return new ApiError(404, 'not_found');
    if (error.kind === 'protocol_incompatible') return new ApiError(422, 'upstream_incompatible');
    if (error.kind === 'invalid_request') return new ApiError(400, 'invalid_request');
  }
  return upstreamError(error);
}
export function createAuthSigner(signingKey: Uint8Array) {
  const key = Buffer.from(signingKey);
  if (key.length !== 32) throw new Error('Invalid authentication configuration');
  return (purpose: string, value: string) =>
    createHmac('sha256', key)
      .update(JSON.stringify(['musiclatte-auth', 1, purpose, value]))
      .digest('base64url');
}

export function createSessionService(input: AuthOptions) {
  const options = { ...input };
  const sign = createAuthSigner(options.signingKey);
  const origin = new URL(options.origin);
  if (
    origin.origin !== options.origin ||
    !['http:', 'https:'].includes(origin.protocol) ||
    origin.username ||
    origin.password ||
    (origin.protocol === 'https:' && !options.secureCookies)
  )
    throw new Error('Invalid authentication configuration');
  // Validate trusted upstream configuration at startup, before accepting credentials.
  createSubsonicClient({
    upstream: options.upstream,
    timeoutMs: options.timeoutMs,
    proof: { username: 'configuration-check', t: '0'.repeat(32), s: 'configuration-check' },
  });
  // Bounded advisory observations only; eviction/restart returns unknown, never false.
  const randomSupport = new Set<string>();
  const matches = (a: string, b: string) => {
    const left = Buffer.from(a);
    const right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
  };
  function unwrap(value: string, scheme: AuthScheme): string {
    if (value.startsWith('mlpat_')) throw new ApiError(403, 'forbidden');
    const parts = value.split('.');
    const raw = parts[1];
    const mac = parts[2];
    if (
      parts.length !== 3 ||
      parts[0] !== scheme ||
      !raw ||
      !/^[A-Za-z0-9_-]{43}$/.test(raw) ||
      !mac ||
      !matches(mac, sign(scheme, raw))
    )
      throw new ApiError(401, 'unauthenticated');
    return raw;
  }
  function find(value: string, scheme: AuthScheme) {
    const raw = unwrap(value, scheme);
    const session = options.sessions.find(raw);
    if (!session) throw new ApiError(401, 'unauthenticated');
    return { ...session, raw, token: value, scheme };
  }
  const client = (proof: SubsonicTokenProof) =>
    createSubsonicClient({ upstream: options.upstream, timeoutMs: options.timeoutMs, proof });
  type Identity = Awaited<ReturnType<ReturnType<typeof client>['currentUser']>>;
  type IdentityCheck = {
    controller: AbortController;
    promise: Promise<Identity>;
    settled: boolean;
    subscribers: number;
  };
  const identityChecks = new Map<string, IdentityCheck>();
  const mediaIdentities = new Map<string, { identity: Identity; expiresAt: number }>();
  function identityCheck(raw: string, proof: SubsonicTokenProof): IdentityCheck {
    const existing = identityChecks.get(raw);
    if (existing) return existing;
    const controller = new AbortController();
    let check!: IdentityCheck;
    const promise = client(proof)
      .currentUser({ signal: controller.signal })
      .finally(() => {
        check.settled = true;
        if (identityChecks.get(raw) === check) identityChecks.delete(raw);
      });
    check = { controller, promise, settled: false, subscribers: 0 };
    identityChecks.set(raw, check);
    return check;
  }
  async function sharedIdentity(
    raw: string,
    proof: SubsonicTokenProof,
    signal?: AbortSignal,
    reuse = false,
  ): Promise<Identity> {
    signal?.throwIfAborted();
    const cached = mediaIdentities.get(raw);
    if (reuse && cached) {
      if (cached.expiresAt > Date.now()) return cached.identity;
      mediaIdentities.delete(raw);
    }
    const check = identityCheck(raw, proof);
    check.subscribers += 1;
    let abort: (() => void) | undefined;
    try {
      const identity = !signal
        ? await check.promise
        : await Promise.race([
            check.promise,
            new Promise<never>((_resolve, reject) => {
              abort = () => reject(signal.reason);
              signal.addEventListener('abort', abort, { once: true });
            }),
          ]);
      if (reuse) {
        mediaIdentities.delete(raw);
        mediaIdentities.set(raw, { identity, expiresAt: Date.now() + MEDIA_IDENTITY_REUSE_MS });
        if (mediaIdentities.size > 256)
          mediaIdentities.delete(mediaIdentities.keys().next().value!);
      }
      return identity;
    } finally {
      if (abort) signal?.removeEventListener('abort', abort);
      check.subscribers -= 1;
      if (!check.settled && check.subscribers === 0) {
        // A request that arrives while this check is being cancelled starts its own.
        if (identityChecks.get(raw) === check) identityChecks.delete(raw);
        check.controller.abort();
      }
    }
  }
  function rejectUpstream(error: unknown, raw?: string): never {
    const mapped = upstreamError(error);
    if (mapped.status === 401 && raw) {
      options.sessions.revoke(raw);
      randomSupport.delete(sign('random-support', raw));
      mediaIdentities.delete(raw);
    }
    throw mapped;
  }
  async function verify(
    value: string,
    scheme: AuthScheme,
    requestOptions: { signal?: AbortSignal; reuseIdentity?: boolean } = {},
  ) {
    const session = find(value, scheme);
    const upstream = client(session.proof);
    try {
      const identity = await sharedIdentity(
        session.raw,
        session.proof,
        requestOptions.signal,
        requestOptions.reuseIdentity,
      );
      if (identity.username !== session.username) throw new ApiError(401, 'unauthenticated');
      // A logout/policy change during network I/O cannot resurrect a session.
      find(value, scheme);
      return { session, identity, upstream };
    } catch (error) {
      return rejectUpstream(error, session.raw);
    }
  }
  function response(session: ReturnType<typeof find>, includeBearer = false): SessionResponse {
    return {
      schemaVersion: 1,
      username: session.username,
      authScheme: session.scheme,
      expiresAt: session.expiresAt,
      ...(session.scheme === 'cookie'
        ? { csrfToken: sign('csrf', session.token) }
        : includeBearer
          ? { accessToken: session.token }
          : {}),
    };
  }
  return {
    options,
    find,
    verify,
    response,
    sign,
    matches,
    rejectUpstream,
    knownRandom(raw: string) {
      return randomSupport.has(sign('random-support', raw));
    },
    rememberRandom(raw: string) {
      randomSupport.add(sign('random-support', raw));
      if (randomSupport.size > 256) randomSupport.delete(randomSupport.values().next().value!);
    },
    cookieName: options.secureCookies ? '__Host-musiclatte-session' : 'musiclatte-session',
    cookie(value: string, expiresAt?: number) {
      return `${options.secureCookies ? '__Host-musiclatte-session' : 'musiclatte-session'}=${value}; Path=/; HttpOnly; SameSite=Strict${options.secureCookies ? '; Secure' : ''}${expiresAt === undefined ? '; Max-Age=0' : `; Expires=${new Date(expiresAt).toUTCString()}`}`;
    },
    async login(exchange: SessionExchange, scheme: AuthScheme, previous?: string) {
      const salt = exchange.kind === 'password' ? randomBytes(16).toString('hex') : exchange.s;
      const proof: SubsonicTokenProof = {
        username: exchange.username,
        s: salt,
        t:
          exchange.kind === 'password'
            ? createHash('md5')
                .update(exchange.password + salt)
                .digest('hex')
            : exchange.t,
      };
      try {
        const identity = await client(proof).currentUser();
        if (identity.username !== proof.username) throw new ApiError(401, 'unauthenticated');
      } catch (error) {
        return rejectUpstream(error);
      }
      // No async boundary between checking the old session, creation and revocation.
      const old = previous ? find(previous, scheme) : undefined;
      const created = options.sessions.create(proof);
      try {
        if (old) {
          options.sessions.revoke(old.raw);
          randomSupport.delete(sign('random-support', old.raw));
          mediaIdentities.delete(old.raw);
        }
      } catch (error) {
        options.sessions.revoke(created.token);
        throw error;
      }
      const token = `${scheme}.${created.token}.${sign(scheme, created.token)}`;
      const session = find(token, scheme);
      return { session, body: response(session, true) };
    },
    logout(value: string, scheme: AuthScheme) {
      const session = find(value, scheme);
      options.sessions.revoke(session.raw);
      randomSupport.delete(sign('random-support', session.raw));
      mediaIdentities.delete(session.raw);
    },
  };
}
export type SessionService = ReturnType<typeof createSessionService>;
