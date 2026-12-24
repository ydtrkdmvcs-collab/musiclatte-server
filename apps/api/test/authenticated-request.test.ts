import { afterEach, describe, expect, it } from 'vitest';
import {
  browserHeaders,
  cookieOf,
  createTestContext,
  native,
  password,
} from '../../../tests/support/auth-harness.js';
import { createMetadataPrincipalContext } from '../../../tests/support/metadata-principal-harness.js';
import { recentNow } from '../../../tests/support/recent-harness.js';
import { createSessionService } from '../src/auth/session-service.js';

const contexts: { cleanup(): Promise<void> }[] = [];
afterEach(async () => {
  for (const context of contexts.splice(0)) await context.cleanup();
});

const nativeHeaders = {
  'content-type': 'application/json',
  'x-musiclatte-client': 'native',
};

async function makeSUT(timeoutMs = 5000) {
  const context = await createTestContext({ timeoutMs });
  contexts.push(context);
  const login = await context.login();
  const cookie = cookieOf(login);
  const csrf = login.json().csrfToken as string;
  const bearer = (await context.login(nativeHeaders, native)).json().accessToken as string;
  return {
    ...context,
    cookie: { ...browserHeaders, cookie, 'x-csrf-token': csrf },
    withoutProof: { ...browserHeaders, cookie },
    bearer: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
  };
}

/** Every kind of credential, each with everything else about the request in order. */
async function makePrincipals() {
  const context = await createMetadataPrincipalContext();
  contexts.push(context);
  const { 'x-csrf-token': _proof, ...withoutProof } = context.headers;
  const session = await context.login(nativeHeaders, native);
  const token = await context.post('access-tokens', {
    name: 'Synthetic order',
    scopes: ['metadata:read', 'metadata:write', 'media:organize', 'collections:read'],
    libraryIds: ['music'],
    expiresAt: recentNow + 10000,
  });
  const json = { 'content-type': 'application/json' };
  return {
    ...context,
    credentials: {
      anonymous: json,
      withoutProof,
      cookie: context.headers,
      bearer: { ...json, authorization: `Bearer ${session.json().accessToken}` },
      token: { ...json, authorization: `Bearer ${token.json().token}` },
    } as Record<string, Record<string, string>>,
  };
}

/** Well formed, but never issued or already ended. */
const forged = {
  session: { authorization: `Bearer bearer.${'a'.repeat(43)}.${'b'.repeat(43)}` },
  token: { authorization: `Bearer mlpat_${'a'.repeat(43)}` },
};

type Outcome = '401' | '403' | '403 csrf' | '400';
type Row = [method: string, url: string, body: unknown, expected: Record<string, Outcome>];
const each = (
  withoutProof: Outcome,
  cookie: Outcome,
  bearer: Outcome,
  token: Outcome,
): Record<string, Outcome> => ({ anonymous: '401', withoutProof, cookie, bearer, token });
const anySession = each('403 csrf', '400', '400', '403');
const browserOnly = each('403 csrf', '400', '403', '403');
const anyCredential = each('403 csrf', '400', '400', '400');
const browserOrToken = each('403 csrf', '400', '403', '400');
const tokenOnly = each('403', '403', '403', '400');
const readBySession = each('400', '400', '400', '403');
const readByAny = each('400', '400', '400', '400');

describe('authenticated request order', () => {
  it('should refuse a credential that was never issued before it judges the input', async () => {
    const s = await makePrincipals();
    s.requests.length = 0;
    const status = async (headers: Record<string, string>, method: 'GET' | 'POST', url: string) =>
      (
        await s.app.inject({
          method,
          url,
          headers: { 'content-type': 'application/json', ...headers },
          ...(method === 'POST' ? { payload: '{"extra":1}' } : {}),
        })
      ).statusCode;
    for (const headers of Object.values(forged)) {
      expect(await status(headers, 'GET', '/api/v1/tracks?format=wav')).toBe(401);
      expect(await status(headers, 'POST', '/api/v1/curation-claims')).toBe(401);
    }
    expect(await status(forged.session, 'POST', '/api/v1/mixes')).toBe(401);
    expect(await status({}, 'GET', '/api/v1/media/cover/x/revisions/y?bad=1')).toBe(401);
    expect(s.requests).toEqual([]);
  });

  async function send(s: Awaited<ReturnType<typeof makePrincipals>>, row: Row) {
    const [method, url, body] = row;
    const outcomes: Record<string, string> = {};
    for (const [kind, headers] of Object.entries(s.credentials)) {
      const response = await s.app.inject({
        method: method as 'POST',
        url,
        headers,
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      });
      const code = response.json().error?.code;
      outcomes[kind] = `${response.statusCode}${code === 'csrf_rejected' ? ' csrf' : ''}`;
    }
    return outcomes;
  }

  /** The first failed check decides the status, so moving a check changes the public contract. */
  it('should refuse the credential, then the proof, then the input, before Gonic is asked', async () => {
    const s = await makePrincipals();
    const rows: Row[] = [
      ['PUT', '/api/v1/favorites/songs/tr-A', { starred: 1 }, anySession],
      ['POST', '/api/v1/scan', { extra: 1 }, anySession],
      ['POST', '/api/v1/scan?extra=1', {}, anySession],
      ['PUT', '/api/v1/scan/schedule', { enabled: 1 }, anySession],
      ['POST', '/api/v1/playlists', { name: 1 }, anySession],
      ['POST', '/api/v1/mixes', { name: 1 }, anySession],
      ['POST', '/api/v1/listening/events?extra=1', {}, anySession],
      ['POST', '/api/v1/tracks/tr-A/file-deletion', { revision: 1 }, anySession],
      ['POST', '/api/v1/access-tokens', { name: 1 }, anySession],
      ['DELETE', '/api/v1/access-tokens/short', {}, anySession],
      ['POST', '/api/v1/imports', { sources: 1 }, browserOnly],
      ['POST', '/api/v1/engine', { action: 1 }, browserOnly],
      ['POST', '/api/v1/metadata-jobs', { targets: 1 }, browserOnly],
      ['POST', '/api/v1/metadata-jobs/job/restores', { itemId: 1 }, browserOnly],
      ['POST', '/api/v1/metadata-jobs', { automation: 1 }, anyCredential],
      ['POST', '/api/v1/curation-claims', { fields: 1 }, anyCredential],
      ['DELETE', '/api/v1/curation-claims/claim?extra=1', {}, anyCredential],
      ['POST', '/api/v1/tracks/tr-A/curation/complete', { fields: 1 }, anyCredential],
      ['POST', '/api/v1/metadata-previews', { targets: 1 }, browserOrToken],
      ['POST', '/api/v1/metadata-jobs/job/retries', { items: 1 }, browserOrToken],
      ['POST', '/api/v1/metadata-organization/statuses', { targets: 1 }, browserOrToken],
      ['POST', '/api/v1/metadata-organization/selections', { source: 1 }, tokenOnly],
      ['POST', '/api/v1/metadata-organization-jobs', { trackId: 1 }, tokenOnly],
      ['GET', '/api/v1/metadata-organization/candidates?limit=x', undefined, tokenOnly],
      ['GET', '/api/v1/favorites/songs?extra=1', undefined, readBySession],
      ['GET', '/api/v1/playlists?extra=1', undefined, readBySession],
      ['GET', '/api/v1/music/random?size=0', undefined, readBySession],
      ['GET', '/api/v1/music/search?q=a&songCount=501', undefined, readBySession],
      ['GET', '/api/v1/music/folders?extra=1', undefined, readBySession],
      ['GET', '/api/v1/mixes?extra=1', undefined, readBySession],
      ['GET', '/api/v1/listening/history?extra=1', undefined, readBySession],
      ['GET', '/api/v1/tracks/tr-A/deletion-preview?extra=1', undefined, readBySession],
      ['GET', '/api/v1/scan?extra=1', undefined, readBySession],
      ['GET', '/api/v1/access-tokens?limit=0', undefined, readBySession],
      ['GET', '/api/v1/tracks/tr-A/metadata?extra=1', undefined, readByAny],
      ['GET', '/api/v1/tracks/tr-A/metadata?token=hidden', undefined, readByAny],
      ['GET', '/api/v1/tracks?format=wav', undefined, readByAny],
      ['GET', '/api/v1/metadata-policy?extra=1', undefined, readByAny],
    ];
    s.requests.length = 0;
    const actual: Record<string, unknown> = {};
    const expected: Record<string, unknown> = {};
    for (const row of rows) {
      const name = `${row[0]} ${row[1]} ${JSON.stringify(row[2])}`;
      actual[name] = await send(s, row);
      expected[name] = row[3];
    }
    expect(actual).toEqual(expected);
    expect(s.requests).toEqual([]);
  });

  it.each([
    ['PUT', '/api/v1/favorites/songs/tr-A', { starred: true }],
    ['POST', '/api/v1/playlists', { operationId: 'A'.repeat(22), name: 'Mine' }],
    ['DELETE', '/api/v1/access-tokens/' + 'a'.repeat(36), undefined],
  ] as const)('%s %s must be JSON from our own page', async (method, url, body) => {
    const s = await makeSUT();
    s.requests.length = 0;
    const response = await s.app.inject({
      method,
      url,
      headers: { ...s.cookie, 'content-type': 'text/plain' },
      ...(body ? { payload: JSON.stringify(body) } : {}),
    });
    expect(response.statusCode).toBe(415);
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

describe('a request that joins an identity check', () => {
  /** The check of a client that left is being cancelled; the next client needs its own answer. */
  it('should not receive the cancellation of an earlier client', async () => {
    const s = await makeSUT();
    const service = createSessionService(s.options);
    const token = s.bearer.authorization.slice('Bearer '.length);
    const controller = new AbortController();
    s.state.stall = true;
    s.requests.length = 0;
    const left = service.verify(token, 'bearer', { signal: controller.signal });
    await expect.poll(() => s.requests.length).toBe(1);
    s.state.stall = false;
    controller.abort();
    const refused = expect(left).rejects.toThrow();
    // `left` has released the check by now, while its request is still being cancelled.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    const next = await service.verify(token, 'bearer', { signal: new AbortController().signal });
    expect(next.identity.username).toBe(password.username);
    await refused;
  });
});

describe('a client that stops waiting', () => {
  /** The body has been read by then, so only the closed response shows that the client left. */
  async function disconnect(
    s: Pick<Awaited<ReturnType<typeof makeSUT>>, 'app' | 'requests'>,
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

  /** Asking Gonic who owns the token is work for the client too. */
  it('should cancel the identity check of a personal access token', async () => {
    const s = await makePrincipals();
    s.state.stall = true;
    await disconnect(
      s,
      '/api/v1/tracks/track-1/metadata',
      { headers: s.credentials.token! },
      '/rest/getUser',
    );
    await expect.poll(() => s.state.closedStalledRequests).toBe(1);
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
