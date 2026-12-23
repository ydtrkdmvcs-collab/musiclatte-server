import {
  decodeAccessTokenCreated,
  decodeAccessTokenList,
  decodeAccessTokenOptions,
  type AccessTokenRequest,
} from '@musiclatte/contracts';
import { requestJson } from '../api/request';
export function createAccessTokenClient({
  fetcher = fetch,
  apiOrigin = '',
}: { fetcher?: typeof fetch; apiOrigin?: string } = {}) {
  const url = (path = '') => `${apiOrigin}/api/v1/access-tokens${path}`;
  return {
    options: (signal: AbortSignal) =>
      requestJson(fetcher, url('/options'), decodeAccessTokenOptions, {
        signal,
        expectedStatus: 200,
      }),
    list: (signal: AbortSignal, cursor?: string) =>
      requestJson(
        fetcher,
        url(cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''),
        decodeAccessTokenList,
        { signal, expectedStatus: 200 },
      ),
    /** The token is shown once, so an answer that was lost must not look like a refusal. */
    create: (body: AccessTokenRequest, csrfToken: string, signal: AbortSignal) =>
      requestJson(fetcher, url(), decodeAccessTokenCreated, {
        method: 'POST',
        body,
        csrfToken,
        signal,
        expectedStatus: 201,
        uncertain: true,
      }),
    revoke: (id: string, csrfToken: string, signal: AbortSignal): Promise<void> =>
      requestJson(fetcher, url(`/${encodeURIComponent(id)}`), () => undefined, {
        method: 'DELETE',
        body: {},
        csrfToken,
        signal,
        expectedStatus: 204,
        uncertain: true,
      }),
  };
}
