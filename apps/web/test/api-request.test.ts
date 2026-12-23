import { describe, expect, it, vi } from 'vitest';
import { ApiError, requestJson, whileCurrent } from '../src/api/request';
import { createAccessTokenClient } from '../src/automation/client';
import { createEngineClient } from '../src/engine/client';
import { createFavoritesClient } from '../src/favorites/client';
import { createImportClient } from '../src/imports/client';
import { createListeningReader } from '../src/listening/state';
import { createMetadataClient } from '../src/metadata/client';
import { createMixClient } from '../src/mixes/client';
import { isMusicEntry, isSong } from '../src/music/entry';
import { fetchRandomSongs } from '../src/player/random';
import { createPlaylistClient, PlaylistMutationError } from '../src/playlists/client';
import { createScanClient } from '../src/scan/client';

const json = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
const html = (status: number) => new Response('<html>gateway</html>', { status });
const failure = (code: string) => ({ schemaVersion: 1, error: { code, retryable: false } });

function makeSUT(response: Response | (() => Promise<Response>)) {
  const fetcher = vi.fn<typeof fetch>(async () =>
    typeof response === 'function' ? response() : response,
  );
  return {
    fetcher,
    request: (options?: Parameters<typeof requestJson>[3]) =>
      requestJson(fetcher, '/api/v1/fixture', (value) => value, options),
  };
}

describe('web request module', () => {
  it('should read JSON with the session cookie and no write proof', async () => {
    const s = makeSUT(json({ ok: true }));
    await expect(s.request()).resolves.toEqual({ ok: true });
    const [url, init] = s.fetcher.mock.calls[0]!;
    expect(url).toBe('/api/v1/fixture');
    expect(init).toMatchObject({
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
      redirect: 'error',
      headers: { Accept: 'application/json' },
    });
    expect(init!.headers).not.toHaveProperty('X-Musiclatte-Client');
    expect(init!.body).toBeUndefined();
  });

  it('should prove browser writes and send the JSON body', async () => {
    const s = makeSUT(json({}));
    await s.request({ method: 'POST', csrfToken: 'fixture-csrf', body: { name: 'A' } });
    expect(s.fetcher.mock.calls[0]![1]).toMatchObject({
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Musiclatte-Client': 'web',
        'X-CSRF-Token': 'fixture-csrf',
      },
      body: '{"name":"A"}',
    });
  });

  it('should send binary bodies as their own type with extra headers', async () => {
    const s = makeSUT(json({}));
    const body = new Blob(['x'], { type: 'image/png' });
    await s.request({ method: 'POST', csrfToken: 'c', body, headers: { 'X-Operation-Id': 'op' } });
    const init = s.fetcher.mock.calls[0]![1]!;
    expect(init.headers).toMatchObject({ 'Content-Type': 'image/png', 'X-Operation-Id': 'op' });
    expect(init.body).toBe(body);
  });

  it('should stop with the caller and report a failed transport as unavailable', async () => {
    const s = makeSUT(() => Promise.reject(new TypeError('network')));
    await expect(s.request()).rejects.toMatchObject({ code: 'upstream_unavailable' });
    const controller = new AbortController();
    await s.request({ signal: controller.signal }).catch(() => {});
    const signal = s.fetcher.mock.calls[1]![1]!.signal!;
    expect(signal.aborted).toBe(false);
    controller.abort();
    expect(signal.aborted).toBe(true);
  });

  /** The server's own reason is more precise than its status. */
  it.each([
    [403, failure('csrf_rejected'), 'csrf_rejected'],
    [503, failure('metadata_conflict'), 'upstream_unavailable'],
    [401, failure('something_new'), 'unauthenticated'],
    [403, {}, 'forbidden'],
    [404, {}, 'not_found'],
    [409, {}, 'upstream_unavailable'],
    [500, null, 'upstream_unavailable'],
  ])('should turn %i %j into %s', async (status, body, code) => {
    const error = await makeSUT(json(body, status))
      .request()
      .catch((value: unknown) => value);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code });
  });

  it.each([
    [401, 'unauthenticated'],
    [403, 'forbidden'],
    [404, 'not_found'],
    [502, 'upstream_unavailable'],
  ])('should keep the meaning of %i when the body is not JSON', async (status, code) => {
    await expect(makeSUT(html(status)).request()).rejects.toMatchObject({ code });
  });

  it('should let a client name the meaning of its own statuses', async () => {
    const options = { statusCodes: { 409: 'outcome_unknown' as const } };
    await expect(makeSUT(html(409)).request(options)).rejects.toMatchObject({
      code: 'outcome_unknown',
    });
    await expect(makeSUT(json(failure('conflict'), 409)).request(options)).rejects.toMatchObject({
      code: 'conflict',
    });
  });

  it('should accept an empty 204 and reject unreadable or undecodable success', async () => {
    await expect(makeSUT(new Response(null, { status: 204 })).request()).resolves.toBeUndefined();
    await expect(makeSUT(html(200)).request()).rejects.toMatchObject({ code: 'internal_error' });
    const s = makeSUT(json({}));
    await expect(
      requestJson(s.fetcher, '/api/v1/fixture', () => {
        throw new Error('shape');
      }),
    ).rejects.toMatchObject({ code: 'internal_error' });
    await expect(makeSUT(json({})).request({ expectedStatus: 202 })).rejects.toMatchObject({
      code: 'internal_error',
    });
  });

  /** A write that may have been applied must not look like one that was refused. */
  it('should report an unknown outcome only when the write could have been applied', async () => {
    const options = { method: 'POST' as const, uncertain: true };
    for (const response of [() => Promise.reject(new TypeError('network')), html(201)])
      await expect(makeSUT(response).request(options)).rejects.toMatchObject({
        code: 'outcome_unknown',
      });
    await expect(makeSUT(html(502)).request(options)).rejects.toMatchObject({
      code: 'upstream_unavailable',
    });
  });
});

describe('superseded requests', () => {
  it('should end as an abort whether the request succeeded or failed', async () => {
    const obsolete = { name: 'AbortError' };
    await expect(whileCurrent(Promise.resolve(1), () => true)).resolves.toBe(1);
    await expect(whileCurrent(Promise.resolve(1), () => false)).rejects.toMatchObject(obsolete);
    const failed = () => Promise.reject(new ApiError('forbidden'));
    await expect(whileCurrent(failed(), () => true)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(whileCurrent(failed(), () => false)).rejects.toMatchObject(obsolete);
  });
});

describe('clients behind an expired session', () => {
  const signal = new AbortController().signal;
  /** A proxy can answer 401 with HTML; the page must still return to the login screen. */
  it.each([
    ['mixes', (fetcher: typeof fetch) => createMixClient(fetcher, '', 'fixture-csrf').list(signal)],
    [
      'listening',
      (fetcher: typeof fetch) => createListeningReader(fetcher, '').page('history', {}, signal),
    ],
    ['random', (fetcher: typeof fetch) => fetchRandomSongs({ fetcher, apiOrigin: '', signal })],
  ])('should recognize a non-JSON 401 in %s', async (_name, read) => {
    await expect(read(makeSUT(html(401)).fetcher)).rejects.toMatchObject({
      code: 'unauthenticated',
    });
  });
});

describe('write clients', () => {
  const signal = new AbortController().signal;
  const options = { csrfToken: 'fixture-csrf', operationId: 'fixture-operation', signal };
  const token = { name: 'n' } as unknown as Parameters<
    ReturnType<typeof createAccessTokenClient>['create']
  >[0];
  const imported = {} as unknown as Parameters<ReturnType<typeof createImportClient>['create']>[0];
  const writes: [string, string, (fetcher: typeof fetch) => Promise<unknown>][] = [
    ['favorite', 'PUT', (f) => createFavoritesClient({ fetcher: f }).set('song', true, options)],
    ['playlist', 'POST', (f) => createPlaylistClient({ fetcher: f }).create('List', options)],
    [
      'playlist',
      'PATCH',
      (f) => createPlaylistClient({ fetcher: f }).append('p', 'r', [], options),
    ],
    ['playlist', 'DELETE', (f) => createPlaylistClient({ fetcher: f }).delete('p', 'r', options)],
    ['scan', 'POST', (f) => createScanClient(f, '').start('fixture-csrf', signal)],
    ['engine', 'POST', (f) => createEngineClient({ fetcher: f }).action('check_now', options)],
    ['import', 'POST', (f) => createImportClient({ fetcher: f }).create(imported, options)],
    ['import', 'DELETE', (f) => createImportClient({ fetcher: f }).cancel('job', options)],
    [
      'token',
      'POST',
      (f) => createAccessTokenClient({ fetcher: f }).create(token, 'fixture-csrf', signal),
    ],
    [
      'token',
      'DELETE',
      (f) => createAccessTokenClient({ fetcher: f }).revoke('id', 'fixture-csrf', signal),
    ],
  ];

  it.each(writes)(
    'should prove the %s %s and keep a proxy refusal',
    async (_name, method, write) => {
      const s = makeSUT(html(401));
      await expect(write(s.fetcher)).rejects.toMatchObject({ code: 'unauthenticated' });
      expect(s.fetcher.mock.calls[0]![1]).toMatchObject({
        method,
        credentials: 'include',
        headers: { 'X-Musiclatte-Client': 'web', 'X-CSRF-Token': 'fixture-csrf' },
      });
    },
  );

  /** Each client says what its own ambiguous statuses mean. */
  it.each([
    ['favorite', writes[0]![2], 409, 'outcome_unknown'],
    ['playlist', writes[1]![2], 422, 'invalid_request'],
    ['engine', writes[5]![2], 409, 'conflict'],
    ['engine', writes[5]![2], 200, 'internal_error'],
    ['token', writes[8]![2], 200, 'outcome_unknown'],
  ])('should read the %s answer %#', async (_name, write, status, code) => {
    await expect(write(makeSUT(json({}, status)).fetcher)).rejects.toMatchObject({ code });
  });

  it('should offer the current playlist of a conflicting edit', async () => {
    const response = json(failure('conflict'), 409);
    const error = await writes[2]![2](makeSUT(response).fetcher).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(PlaylistMutationError);
    expect(error).toMatchObject({ code: 'conflict', current: undefined });
  });

  it('should drop metadata answers once its session is over', async () => {
    let current = true;
    const s = makeSUT(async () => {
      current = false;
      return html(401);
    });
    const client = createMetadataClient({ fetcher: s.fetcher, isCurrent: () => current });
    await expect(client.read('song', signal)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(client.read('song', signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(s.fetcher).toHaveBeenCalledOnce();
  });
});

describe('music entry', () => {
  const entry = { id: 'song', title: 'Title', isDir: false };
  it.each([
    [entry, true, true],
    [{ ...entry, isDir: true }, true, false],
    [{ ...entry, title: '' }, true, false],
    [{ ...entry, duration: 12.5, starred: '2026' }, true, true],
    [{ ...entry, duration: -1 }, false, false],
    [{ ...entry, album: 3 }, false, false],
    [{ id: 'song', title: 'Title' }, false, false],
    [null, false, false],
  ])('should recognize %j', (value, isEntry, playable) => {
    expect(isMusicEntry(value)).toBe(isEntry);
    expect(isSong(value)).toBe(playable);
  });
});
