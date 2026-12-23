import { decodeCapabilities, type SessionResponse } from '@musiclatte/contracts';
import { ApiError, requestJson } from '../api/request';
export { ApiError, errorCode, isDenied } from '../api/request';
export type CookieSession = SessionResponse & { authScheme: 'cookie'; csrfToken: string };
function decodeSession(value: unknown): CookieSession {
  if (!value || typeof value !== 'object') throw new ApiError('internal_error');
  const v = value as Record<string, unknown>;
  if (
    v.schemaVersion !== 1 ||
    v.authScheme !== 'cookie' ||
    typeof v.username !== 'string' ||
    !v.username ||
    typeof v.csrfToken !== 'string' ||
    !v.csrfToken ||
    typeof v.expiresAt !== 'number' ||
    !Number.isSafeInteger(v.expiresAt) ||
    v.expiresAt <= 0 ||
    'accessToken' in v
  )
    throw new ApiError('internal_error');
  return {
    schemaVersion: 1,
    username: v.username,
    authScheme: 'cookie',
    csrfToken: v.csrfToken,
    expiresAt: v.expiresAt,
  };
}
export function createSessionClient({
  fetcher = fetch,
  apiOrigin = '',
}: { fetcher?: typeof fetch; apiOrigin?: string } = {}) {
  const url = (path: string) => `${apiOrigin}/api/v1/${path}`;
  const done = () => undefined;
  return {
    read: () => requestJson(fetcher, url('session'), decodeSession),
    login: (username: string, password: string, csrfToken?: string) =>
      requestJson(fetcher, url('session'), decodeSession, {
        method: 'POST',
        body: { kind: 'password', username, password },
        csrfToken,
      }),
    logout: (csrfToken?: string): Promise<void> =>
      requestJson(fetcher, url('session'), done, { method: 'DELETE', body: {}, csrfToken }),
    capabilities: () => requestJson(fetcher, url('capabilities'), decodeCapabilities),
  };
}
export type SessionClient = ReturnType<typeof createSessionClient>;
