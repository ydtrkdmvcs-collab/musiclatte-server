import { afterEach, describe, expect, it } from 'vitest';
import {
  browserHeaders,
  cookieOf,
  createTestContext,
  native,
} from '../../../tests/support/auth-harness.js';

const contexts: Awaited<ReturnType<typeof createTestContext>>[] = [];
afterEach(async () => {
  for (const context of contexts.splice(0)) await context.cleanup();
});

async function makeSUT(timeoutMs = 5000) {
  const context = await createTestContext({ timeoutMs });
  contexts.push(context);
  const login = await context.login();
  const cookie = cookieOf(login);
  const csrf = login.json().csrfToken as string;
  const bearer = (
    await context.app.inject({ method: 'POST', url: '/api/v1/session', payload: native })
  ).json().accessToken as string;
  return {
    ...context,
    cookie: { ...browserHeaders, cookie, 'x-csrf-token': csrf },
    withoutProof: { ...browserHeaders, cookie },
    bearer: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
  };
}

type Send = (headers: Record<string, string>, payload: unknown, suffix?: string) => Promise<string>;
const invalidFirst = {
  anonymous: '400 invalid_request',
  anonymousText: '400 invalid_request',
  cookieText: '400 invalid_request',
  cookieWithoutProof: '400 invalid_request',
  cookieInvalid: '400 invalid_request',
  cookieQuery: '400 invalid_request',
  bearerInvalid: '400 invalid_request',
};
const sessionFirst = {
  anonymous: '401 unauthenticated',
  anonymousText: '401 unauthenticated',
  cookieText: '415 invalid_request',
  cookieWithoutProof: '403 csrf_rejected',
  cookieInvalid: '400 invalid_request',
  cookieQuery: '400 invalid_request',
  bearerInvalid: '400 invalid_request',
};
const cookieOnly = { ...sessionFirst, bearerInvalid: '403 forbidden' };

describe('authenticated request order', () => {
  /** The first failed check decides the status, so moving a check changes the public contract. */
  it.each([
    ['PUT', '/api/v1/favorites/songs/tr-A', { starred: 1 }, invalidFirst],
    ['POST', '/api/v1/scan', { extra: 1 }, invalidFirst],
    ['PUT', '/api/v1/scan/schedule', { enabled: 1 }, invalidFirst],
    ['POST', '/api/v1/metadata-organization/selections', { source: 1 }, invalidFirst],
    ['POST', '/api/v1/playlists', { name: 1 }, sessionFirst],
    ['POST', '/api/v1/imports', { sources: 1 }, cookieOnly],
    ['POST', '/api/v1/engine', { action: 1 }, cookieOnly],
    ['POST', '/api/v1/metadata-organization/statuses', { targets: 1 }, cookieOnly],
  ] as const)('%s %s', async (method, url, invalid, expected) => {
    const s = await makeSUT();
    const send: Send = async (headers, payload, suffix = '') => {
      const response = await s.app.inject({
        method,
        url: url + suffix,
        headers,
        payload: JSON.stringify(payload),
      });
      return `${response.statusCode} ${response.json().error?.code}`;
    };
    s.requests.length = 0;
    const json = { 'content-type': 'application/json' };
    const text = { 'content-type': 'text/plain' };
    expect({
      anonymous: await send(json, invalid),
      anonymousText: await send(text, invalid),
      cookieText: await send({ ...s.cookie, ...text }, invalid),
      cookieWithoutProof: await send(s.withoutProof, invalid),
      cookieInvalid: await send(s.cookie, invalid),
      cookieQuery: await send(s.cookie, invalid, '?extra=1'),
      bearerInvalid: await send(s.bearer, invalid),
    }).toEqual(expected);
    expect(s.requests).toEqual([]);
  });

  /** Valid bodies expose the checks that run before a schema failure would hide them. */
  it.each([
    ['PUT', '/api/v1/favorites/songs/tr-A', { starred: true }],
    ['POST', '/api/v1/scan', {}],
    ['PUT', '/api/v1/scan/schedule', { enabled: true, intervalMinutes: 60 }],
  ] as const)('%s %s with a valid body', async (method, url, payload) => {
    const s = await makeSUT();
    const send = async (headers: Record<string, string>) =>
      (await s.app.inject({ method, url, headers, payload: JSON.stringify(payload) })).statusCode;
    s.requests.length = 0;
    expect(await send({ 'content-type': 'application/json' })).toBe(401);
    expect(await send(s.withoutProof)).toBe(403);
    expect(s.requests).toEqual([]);
  });
});

describe('a client that stops waiting', () => {
  /** The body has been read by then, so only the closed response shows that the client left. */
  async function disconnect(
    s: Awaited<ReturnType<typeof makeSUT>>,
    path: string,
    init: RequestInit,
    operation: string,
  ) {
    const address = await s.app.listen({ port: 0, host: '127.0.0.1' });
    const controller = new AbortController();
    s.requests.length = 0;
    const pending = fetch(address + path, { ...init, signal: controller.signal }).catch(() => {});
    await expect.poll(() => s.requests.some((url) => url.pathname === operation)).toBe(true);
    controller.abort();
    await pending;
  }

  it('should cancel the upstream work of a favorite change', async () => {
    const s = await makeSUT();
    s.state.favoriteReadStall = true;
    await disconnect(
      s,
      '/api/v1/favorites/songs/tr-A',
      { method: 'PUT', headers: s.cookie, body: JSON.stringify({ starred: true }) },
      '/rest/getStarred2',
    );
    await expect.poll(() => s.state.closedFavoriteRequests).toBe(1);
  });

  it('should cancel the upstream work of a playlist change', async () => {
    const s = await makeSUT();
    s.state.collectionStall = true;
    await disconnect(
      s,
      '/api/v1/playlists/pl-1',
      {
        method: 'DELETE',
        headers: s.cookie,
        body: JSON.stringify({ operationId: 'A'.repeat(22), expectedRevision: 'r'.repeat(43) }),
      },
      '/rest/getPlaylist',
    );
    await expect.poll(() => s.state.closedCollectionRequests).toBe(1);
    expect(s.requests.some((url) => url.pathname === '/rest/deletePlaylist')).toBe(false);
  });

  /** Only the answer names the new playlist, so losing it would make a retry unable to find it. */
  it('should still finish a playlist that Gonic is already creating', async () => {
    const s = await makeSUT();
    const request = {
      method: 'POST' as const,
      headers: s.cookie,
      body: JSON.stringify({ operationId: 'A'.repeat(22), name: 'Mine' }),
    };
    s.state.mutationDelayMs = 200;
    await disconnect(s, '/api/v1/playlists', request, '/rest/createPlaylist');
    const retry = () =>
      s.app.inject({ ...request, url: '/api/v1/playlists', payload: request.body });
    await expect.poll(async () => (await retry()).json().outcome).toBe('already_applied');
  });
});
