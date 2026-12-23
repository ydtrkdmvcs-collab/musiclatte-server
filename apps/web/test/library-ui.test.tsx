// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Router } from '../src/app/Router';
import { messages } from '../src/i18n';
import type { MusicEntry, MusicSearchResult } from '@musiclatte/contracts';

const song: MusicEntry = {
  id: 'song/한글?&',
  title: '아주 긴 노래 제목 — Afternoon & sunshine / 특별한 하루 '.repeat(4).trim(),
  isDir: false,
  artist: 'Daylight',
  artistId: 'artist/1',
  album: 'Small hours',
  albumId: 'album/1',
  duration: 185,
};
const result: MusicSearchResult = {
  song: [song],
  artist: [{ id: 'artist/1', name: 'Daylight', album: [] }],
  album: [{ id: 'album/1', name: 'Small hours', song: [] }],
};

/** Wrapped artist utilities stay aligned to the content edge like other music-page language pickers. */
it('should align wrapped artist utilities to the inline end', () => {
  const css = readFileSync(resolve('apps/web/src/pages/music/Music.module.css'), 'utf8');
  const utilities = css.match(/\.utilities\s*\{([^}]*)\}/)?.[1];

  expect(utilities).toContain('margin-inline-start: auto');
});

function createTestContext(libraries = [{ id: 'root & 1', name: 'My music' }]) {
  let signedIn = true;
  let failure = '';
  let pending: ((value: Response) => void) | undefined;
  const calls: { url: URL; init?: RequestInit }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    calls.push({ url, ...(init ? { init } : {}) });
    if (url.pathname.endsWith('/session')) {
      if (init?.method === 'POST') signedIn = true;
      return signedIn
        ? Response.json({
            schemaVersion: 1,
            authScheme: 'cookie',
            username: 'fixture-listener',
            role: 'user',
            expiresAt: Date.now() + 3600000,
            csrfToken: 'synthetic-csrf',
          })
        : Response.json({ error: { code: 'unauthenticated' } }, { status: 401 });
    }
    if (url.pathname.endsWith('/capabilities'))
      return Response.json({
        schemaVersion: 1,
        instanceId: 'fixture',
        revision: 'one',
        features: {
          'music.browse': { supported: true, permission: 'allowed', availability: 'available' },
        },
      });
    if (failure)
      return Response.json(
        { error: { code: failure } },
        { status: failure === 'not_found' ? 404 : failure === 'unauthenticated' ? 401 : 503 },
      );
    if (url.pathname.endsWith('/search')) {
      const q = url.searchParams.get('q');
      if (q === 'old')
        return new Promise<Response>((resolve) => {
          pending = resolve;
        });
      return Response.json({
        schemaVersion: 1,
        result:
          q === 'empty'
            ? { song: [], artist: [], album: [] }
            : {
                ...result,
                song:
                  q === 'pages'
                    ? Array.from({ length: 20 }, (_, i) => ({
                        ...song,
                        id: String(i),
                        title: `Page ${url.searchParams.get('songOffset') ?? '0'} song ${i}`,
                      }))
                    : [{ ...song, title: q === 'new' ? 'Newest result' : song.title }],
              },
      });
    }
    if (url.pathname.endsWith('/folders'))
      return Response.json(
        url.searchParams.has('musicFolderId')
          ? {
              schemaVersion: 1,
              indexes: {
                index: [
                  { name: 'D', artist: [{ id: 'dir/한글?&', name: 'Daylight folder', album: [] }] },
                ],
              },
            }
          : { schemaVersion: 1, folders: libraries },
      );
    if (url.pathname.includes('/folders/'))
      return Response.json({
        schemaVersion: 1,
        directory: {
          id: 'dir/한글?&',
          name: 'Daylight folder',
          child: [{ id: 'empty', title: 'Empty folder', isDir: true }, song],
        },
      });
    if (url.pathname.includes('/artists/'))
      return Response.json({
        schemaVersion: 1,
        artist: {
          id: 'artist/1',
          name: 'Daylight',
          album: [{ id: 'album/1', name: 'Small hours', song: [] }],
        },
      });
    if (url.pathname.includes('/albums/'))
      return Response.json({
        schemaVersion: 1,
        album: {
          id: 'album/1',
          name: 'Small hours',
          artist: 'Daylight',
          artistId: 'artist/1',
          song: [song],
        },
      });
    throw new Error(`Unexpected endpoint ${url.pathname}`);
  };
  return {
    fetcher,
    calls,
    fail: (value: string) => {
      failure = value;
    },
    signOut: () => {
      signedIn = false;
    },
    finishOld: () =>
      pending?.(
        Response.json({
          schemaVersion: 1,
          result: { ...result, song: [{ ...song, title: 'Obsolete result' }] },
        }),
      ),
  };
}

function withDirectoryTree(
  context: ReturnType<typeof createTestContext>,
  directories: Record<string, { name: string; parent?: string }>,
  failedIds: readonly string[] = [],
) {
  const originalFetch = context.fetcher;
  context.fetcher = async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const match = url.pathname.match(/\/music\/folders\/([^/]+)$/);
    if (!match) return originalFetch(input, init);
    const id = decodeURIComponent(match[1]!);
    if (failedIds.includes(id)) {
      context.calls.push({ url, ...(init ? { init } : {}) });
      return Response.json({ error: { code: 'upstream_unavailable' } }, { status: 503 });
    }
    const directory = directories[id];
    if (!directory) return originalFetch(input, init);
    context.calls.push({ url, ...(init ? { init } : {}) });
    return Response.json({
      schemaVersion: 1,
      directory: { id, ...directory, child: [] },
    });
  };
  return context;
}

function makeSUT(path = '/music', context = createTestContext(), base = '/') {
  localStorage.setItem('musiclatte.locale', 'en');
  window.history.replaceState(null, '', path);
  const view = render(
    <Router fetcher={context.fetcher} base={base} apiOrigin="https://api.example.test" />,
  );
  return { context, view, user: userEvent.setup() };
}
beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});
describe('library UI', () => {
  it.each([false, true])(
    'lets an administrator cancel or confirm the previewed file and recover a lost response (%s)',
    async (loseResponse) => {
      const context = createTestContext();
      const original = context.fetcher;
      let posts = 0;
      let statusReads = 0;
      let deleted = false;
      context.fetcher = async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path.endsWith('/capabilities'))
          return Response.json({
            schemaVersion: 1,
            instanceId: 'fixture',
            revision: 'one',
            features: Object.fromEntries(
              ['music.browse', 'library.deleteFile'].map((k) => [
                k,
                { supported: true, permission: 'allowed', availability: 'available' },
              ]),
            ),
          });
        if (path.endsWith('/deletion-preview'))
          return Response.json({
            schemaVersion: 1,
            trackId: song.id,
            title: 'Verified track',
            filename: 'recording.flac',
            revision: 'r'.repeat(64),
          });
        if (path.endsWith('/file-deletion')) {
          expect(init?.method).toBe('POST');
          expect(JSON.parse(String(init?.body))).toEqual({ revision: 'r'.repeat(64) });
          expect(new Headers(init?.headers).get('x-csrf-token')).toBe('synthetic-csrf');
          posts++;
          if (loseResponse && posts === 1)
            throw new TypeError('network disconnected after acceptance');
          return Response.json({ id: 'job-1', state: 'queued' }, { status: 202 });
        }
        if (path.endsWith('/file-deletions/job-1')) {
          statusReads++;
          if (statusReads === 1) return Response.json({ id: 'job-1', state: 'scanning' });
          deleted = true;
          return Response.json({ id: 'job-1', state: 'complete' });
        }
        if (deleted && path.endsWith('/search'))
          return Response.json({ schemaVersion: 1, result: { song: [], artist: [], album: [] } });
        return original(input, init);
      };
      const { user, view } = makeSUT('/music/search?q=hello', context);
      const trash = await screen.findByRole('button', { name: /Delete file for/ });
      expect(trash.title).toBe(trash.getAttribute('aria-label'));
      expect(trash.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
      expect(trash.textContent).toBe('');
      await user.click(trash);
      let dialog = await screen.findByRole('dialog');
      expect(await within(dialog).findByText('recording.flac')).toBeTruthy();
      expect(within(dialog).getByText('Verified track')).toBeTruthy();
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(posts).toBe(0);
      await user.click(screen.getByRole('button', { name: /Delete file for/ }));
      dialog = await screen.findByRole('dialog');
      await within(dialog).findByText('recording.flac');
      await user.click(within(dialog).getByRole('button', { name: 'Delete permanently' }));
      if (loseResponse) {
        await screen.findByRole('alert');
        view.unmount();
        makeSUT('/music/search?q=hello', context);
      }
      await waitFor(() => expect(statusReads).toBe(1));
      expect(screen.getByText('Deleting the file and updating the library…')).toBeTruthy();
      expect(
        (screen.getByRole('button', { name: /Delete file for/ }) as HTMLButtonElement).disabled,
      ).toBe(true);
      expect(await screen.findByText('File deleted.', {}, { timeout: 4000 })).toBeTruthy();
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: /Delete file for/ })).toBeNull(),
      );
      expect(posts).toBe(loseResponse ? 2 : 1);
    },
  );
  it('says that the song is gone when the file to delete no longer exists', async () => {
    const context = createTestContext();
    const original = context.fetcher;
    context.fetcher = async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith('/capabilities'))
        return Response.json({
          schemaVersion: 1,
          instanceId: 'fixture',
          revision: 'one',
          features: Object.fromEntries(
            ['music.browse', 'library.deleteFile'].map((k) => [
              k,
              { supported: true, permission: 'allowed', availability: 'available' },
            ]),
          ),
        });
      if (path.endsWith('/deletion-preview'))
        return Response.json(
          {
            schemaVersion: 1,
            error: { code: 'not_found', retryable: false, requestId: 'synthetic' },
          },
          { status: 404 },
        );
      return original(input, init);
    };
    const { user } = makeSUT('/music/search?q=hello', context);
    await user.click(await screen.findByRole('button', { name: /Delete file for/ }));
    const alert = await within(await screen.findByRole('dialog')).findByRole('alert');
    expect(alert.textContent).toBe(messages.en['music.notFound']);
  });

  it('keeps file deletion out of the ordinary listener’s song actions', async () => {
    makeSUT('/music/search?q=hello');
    await screen.findAllByText(song.title);
    expect(screen.queryByRole('button', { name: /Delete file for/ })).toBeNull();
  });
  /** Folder tracks use the shared song view and persist artwork tiles for other collections. */
  it('should switch folder songs to the shared tile view', async () => {
    const { user } = makeSUT('/music/folders/fixture?musicFolderId=root');
    await screen.findByRole('heading', { name: 'Daylight folder' });

    const view = screen.getByRole('group', { name: 'Song view' });
    const selectionEntry = screen.getByRole('button', { name: 'Select songs' });
    const tools = view.closest('[data-song-view-tools="true"]');
    expect(screen.getAllByRole('button', { name: 'Select songs' })).toHaveLength(1);
    expect(tools?.contains(selectionEntry)).toBe(true);
    expect(
      selectionEntry.compareDocumentPosition(view) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    await user.click(within(view).getByRole('button', { name: 'Tiles' }));

    const songs = screen.getByRole('list', { name: 'Folder contents' });
    expect(songs.getAttribute('data-view')).toBe('tiles');
    expect(songs.querySelectorAll('li[data-layout="tile"]')).toHaveLength(1);
    expect(localStorage.getItem('musiclatte.songView')).toBe('tiles');
  });

  /** The first authenticated entry exposes browsing, while unfinished transport stays absent. */
  it('should enter music after login and drill through opaque folder IDs', async () => {
    const context = createTestContext();
    context.signOut();
    const { user } = makeSUT('/login', context);
    await user.type(await screen.findByLabelText('Username'), 'fixture-listener');
    await user.type(screen.getByLabelText('Password'), 'synthetic-password{Enter}');
    await waitFor(() =>
      expect(context.calls.some((c) => c.url.pathname.endsWith('/capabilities'))).toBe(true),
    );
    expect(screen.queryByRole('heading', { name: 'All music' })).not.toBeNull();
    expect(screen.getByText('Explore your folders or find a favorite.')).toBeTruthy();
    const views = screen.getByRole('navigation', { name: 'Music' });
    expect(
      within(views).getByRole('link', { name: 'All music' }).getAttribute('aria-current'),
    ).toBe('page');
    expect(await screen.findByRole('link', { name: 'Daylight folder' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'My music' })).toBeNull();
    await user.click(await screen.findByRole('link', { name: 'Daylight folder' }));
    expect(await screen.findAllByText(song.title)).toBeTruthy();
    expect(window.location.pathname).toBe('/music/folders/dir%2F%ED%95%9C%EA%B8%80%3F%26');
    expect(window.location.search).toContain('musicFolderId=root');
    expect(screen.queryByRole('button', { name: /play|random/i })).toBeNull();
    const call = context.calls.find((c) => c.url.pathname.includes('/music/folders/'))!;
    expect(call.url.origin).toBe('https://api.example.test');
    expect(call.url.search).toBe('');
    expect(call.init?.credentials).toBe('include');
    expect(call.init?.signal).toBeTruthy();
  });
  /** A single library opens inline, preserving scope, history and direct reloads. */
  it('should open the sole library without adding a history entry', async () => {
    const { user, context, view } = makeSUT('/latte/music', undefined, '/latte/');
    const initialHistory = window.history.length;
    const folder = await screen.findByRole('link', { name: 'Daylight folder' });
    expect(window.location.pathname + window.location.search).toBe('/latte/music');
    expect(window.history.length).toBe(initialHistory);
    expect(folder.getAttribute('href')).toContain('musicFolderId=root');
    await user.click(folder);
    await screen.findByRole('heading', { name: 'Daylight folder' });
    await act(async () => window.history.back());
    await screen.findByRole('link', { name: 'Daylight folder' });
    expect(window.location.pathname + window.location.search).toBe('/latte/music');
    view.unmount();
    makeSUT('/latte/music', context, '/latte/');
    expect(await screen.findByRole('link', { name: 'Daylight folder' })).toBeTruthy();
  });
  /** Multiple libraries remain explicitly selectable, and an empty library list stays empty. */
  it('should preserve library selection when more than one library exists', async () => {
    const { user } = makeSUT(
      '/music',
      createTestContext([
        { id: 'root & 1', name: 'My music' },
        { id: 'second', name: 'Other music' },
      ]),
    );
    expect(await screen.findByRole('link', { name: 'Other music' })).toBeTruthy();
    await user.click(screen.getByRole('link', { name: 'My music' }));
    expect(await screen.findByRole('link', { name: 'Daylight folder' })).toBeTruthy();
    expect(window.location.search).toContain('musicFolderId=root');
  });

  /** Folder navigation presents every named ancestor as a breadcrumb, distinct from feature tabs. */
  it('should show the complete folder path as breadcrumbs', async () => {
    const context = withDirectoryTree(createTestContext(), {
      leaf: { name: 'Late night', parent: 'jazz' },
      jazz: { name: 'Jazz', parent: 'root-directory' },
      'root-directory': { name: 'jojo-music' },
    });
    makeSUT('/music/folders/leaf?musicFolderId=root%20%26%201', context);
    await screen.findByRole('heading', { name: 'Late night' });

    const breadcrumb = await screen.findByRole('navigation', { name: 'Current location' });
    await waitFor(() =>
      expect(
        within(breadcrumb)
          .getAllByRole('link')
          .map((link) => link.textContent),
      ).toEqual(['All music', 'jojo-music', 'Jazz']),
    );
    expect(breadcrumb.getAttribute('data-variant')).toBe('breadcrumb');
    expect(within(breadcrumb).getAllByText('›')).toHaveLength(3);
    expect(
      within(breadcrumb)
        .getByText('Late night')
        .closest('[aria-current]')
        ?.getAttribute('aria-current'),
    ).toBe('page');
    expect(within(breadcrumb).getByRole('link', { name: 'Jazz' }).getAttribute('href')).toContain(
      '/music/folders/jazz?musicFolderId=root',
    );
    expect(within(breadcrumb).getByRole('link', { name: 'Jazz' }).parentElement?.textContent).toBe(
      '›Jazz',
    );
    const featureTabs = screen.getByRole('navigation', { name: 'Music' });
    expect(featureTabs.getAttribute('data-variant')).toBe('tabs');
    expect(
      within(featureTabs)
        .getByText('All music')
        .closest('[aria-current]')
        ?.getAttribute('aria-current'),
    ).toBe('page');
    expect(screen.queryByRole('link', { name: 'Selected library' })).toBeNull();
  });

  /** A cyclic parent response is bounded and never repeats a folder in the visible trail. */
  it('should stop a cyclic folder breadcrumb safely', async () => {
    const context = withDirectoryTree(createTestContext(), {
      leaf: { name: 'Late night', parent: 'loop' },
      loop: { name: 'Loop', parent: 'leaf' },
    });
    makeSUT('/music/folders/leaf?musicFolderId=root', context);

    const breadcrumb = await screen.findByRole('navigation', { name: 'Current location' });
    expect(await within(breadcrumb).findByRole('link', { name: 'Loop' })).toBeTruthy();
    expect(within(breadcrumb).getAllByText('Late night')).toHaveLength(1);
  });

  /** Ancestor lookup failure leaves the current folder usable instead of replacing it with an error. */
  it('should keep the current folder when breadcrumb ancestry is unavailable', async () => {
    const context = withDirectoryTree(
      createTestContext(),
      { leaf: { name: 'Late night', parent: 'missing-parent' } },
      ['missing-parent'],
    );
    makeSUT('/music/folders/leaf?musicFolderId=root', context);

    expect(await screen.findByRole('heading', { name: 'Late night' })).toBeTruthy();
    const breadcrumb = screen.getByRole('navigation', { name: 'Current location' });
    expect(within(breadcrumb).getByText('Late night')).toBeTruthy();
    await waitFor(() =>
      expect(
        context.calls.some(({ url }) => url.pathname.endsWith('/folders/missing-parent')),
      ).toBe(true),
    );
    expect(screen.queryByRole('alert')).toBeNull();
  });

  /** A broken ancestor above resolved folders preserves the usable partial path. */
  it('should keep resolved breadcrumb ancestors when the root lookup is unavailable', async () => {
    const context = withDirectoryTree(
      createTestContext(),
      {
        leaf: { name: 'Late night', parent: 'jazz' },
        jazz: { name: 'Jazz', parent: 'missing-root' },
      },
      ['missing-root'],
    );
    makeSUT('/music/folders/leaf?musicFolderId=root', context);

    const breadcrumb = await screen.findByRole('navigation', { name: 'Current location' });
    expect(await within(breadcrumb).findByRole('link', { name: 'Jazz' })).toBeTruthy();
    expect(within(breadcrumb).getByText('Late night')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
  /** Preserves a canonical folder origin through search changes and pagination, then returns to it. */
  it('should return to the source folder after requerying and paging search results', async () => {
    const context = createTestContext();
    const folderId = 'dir/한글?&';
    const scopeId = 'root & 1';
    const path = `/latte/music/folders/${encodeURIComponent(folderId)}?${new URLSearchParams({
      musicFolderId: scopeId,
    })}`;
    const { user } = makeSUT(path, context, '/latte/');
    await screen.findByRole('heading', { name: 'Daylight folder' });

    await user.type(screen.getByLabelText('Search music'), 'hello{Enter}');
    await screen.findByRole('heading', { name: 'Search results' });
    const firstSearch = new URL(window.location.href);
    const returnTo = firstSearch.searchParams.get('returnTo');
    expect(returnTo).not.toBeNull();
    const { musicRoute } = await import('../src/music/queries');
    expect(musicRoute(returnTo!, '/latte/')).toMatchObject({
      kind: 'folder',
      id: folderId,
    });
    expect(new URL(returnTo!, window.location.origin).searchParams.get('musicFolderId')).toBe(
      scopeId,
    );
    expect(screen.getByRole('navigation', { name: 'Current location' }).textContent).toContain(
      'Searched folder',
    );
    expect(screen.getByRole('link', { name: 'Searched folder' }).getAttribute('href')).toBe(
      returnTo,
    );

    const input = screen.getByLabelText('Search music');
    await user.clear(input);
    await user.type(input, 'pages{Enter}');
    expect(await screen.findByText('Page 0 song 0')).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get('returnTo')).toBe(returnTo);
    expect(new URLSearchParams(window.location.search).has('songOffset')).toBe(false);

    await user.click(screen.getByRole('link', { name: 'Next songs' }));
    expect(await screen.findByText('Page 20 song 0')).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get('returnTo')).toBe(returnTo);
    expect(
      context.calls
        .filter(({ url }) => url.pathname.endsWith('/music/search'))
        .every(({ url }) => !url.searchParams.has('returnTo')),
    ).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Reset search' }));
    expect(await screen.findByRole('heading', { name: 'Daylight folder' })).toBeTruthy();
    expect(window.location.pathname + window.location.search).toBe(returnTo);
    expect(screen.getByRole('heading', { name: 'Folder contents 2' })).toBeTruthy();
  });
  /** Every result paginator changes only its offset and retains the validated folder origin. */
  it('should preserve the source folder across independent result pagination', async () => {
    const source = '/music/folders/dir%2Fopaque?musicFolderId=root+%26+1';
    makeSUT(
      `/music/search?${new URLSearchParams({
        q: 'pages',
        musicFolderId: 'root & 1',
        returnTo: source,
        artistOffset: '20',
        albumOffset: '20',
        songOffset: '20',
      })}`,
    );
    expect(await screen.findByText('Page 20 song 0')).toBeTruthy();

    for (const kind of ['artist', 'album', 'song'] as const) {
      const label = `Previous ${kind}s`;
      const href = screen.getByRole('link', { name: label }).getAttribute('href');
      const query = new URL(href!, window.location.origin).searchParams;
      expect(query.get('returnTo'), label).toBe(source);
      for (const offsetKind of ['artist', 'album', 'song'] as const)
        expect(query.get(`${offsetKind}Offset`), `${label} ${offsetKind}`).toBe(
          offsetKind === kind ? '0' : '20',
        );
    }
  });
  /** No library must not trigger a fabricated scoped request. */
  it('should keep an empty library response recoverable', async () => {
    const { context } = makeSUT('/music', createTestContext([]));
    await screen.findByText('No music here yet');
    expect(context.calls.some(({ url }) => url.searchParams.has('musicFolderId'))).toBe(false);
  });
  /** Implicit selection also scopes search, and a failed index read can be retried in place. */
  it('should retry the sole library and retain its scope when searching', async () => {
    const context = createTestContext();
    const originalFetch = context.fetcher;
    let failIndexes = true;
    context.fetcher = async (input, init) => {
      if (failIndexes && String(input).includes('musicFolderId=')) {
        return Response.json({ error: { code: 'upstream_unavailable' } }, { status: 503 });
      }
      return originalFetch(input, init);
    };
    const { user } = makeSUT('/music', context);
    expect((await screen.findByRole('alert')).textContent).toContain('Cannot reach the server');
    expect(window.location.pathname + window.location.search).toBe('/music');
    failIndexes = false;
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('link', { name: 'Daylight folder' });
    await user.type(screen.getByLabelText('Search music'), 'Daylight{Enter}');
    await screen.findByRole('heading', { name: 'Search results' });
    expect(new URLSearchParams(window.location.search).get('musicFolderId')).toBe('root & 1');
  });
  /** URL query identity wins even when upstream ignores abort and responds out of order. */
  it('should discard a late search response and restore the previous query on back', async () => {
    const { user, context } = makeSUT('/music/search?q=start');
    await screen.findByRole('navigation', { name: 'Main navigation' });
    expect(screen.queryByLabelText('Search music')).not.toBeNull();
    const input = screen.getByLabelText('Search music');
    await user.clear(input);
    await user.type(input, 'old{Enter}');
    await waitFor(() =>
      expect(context.calls.some((c) => c.url.searchParams.get('q') === 'old')).toBe(true),
    );
    await user.clear(input);
    await user.type(input, 'new{Enter}');
    expect(await screen.findByText('Newest result')).toBeTruthy();
    await act(async () => context.finishOld());
    expect(screen.queryByText('Obsolete result')).toBeNull();
    expect(new URLSearchParams(window.location.search).get('q')).toBe('new');
    expect(
      context.calls.find((c) => c.url.searchParams.get('q') === 'old')?.init?.signal?.aborted,
    ).toBe(true);
    await act(async () => window.history.back());
    await waitFor(() =>
      expect((screen.getByLabelText('Search music') as HTMLInputElement).value).toBe('old'),
    );
  });
  /** Search keeps scope, pagination, original IDs and detail routes through navigation and reload. */
  it('should preserve search scope and traverse artist and album details', async () => {
    const { user, context, view } = makeSUT(
      '/latte/music/search?q=%ED%95%9C%EA%B8%80%26&musicFolderId=root%20%26%201',
      undefined,
      '/latte/',
    );
    const searchView = await screen.findByRole('group', { name: 'Song view' });
    const searchEntry = screen.getByRole('button', { name: 'Select songs' });
    expect(searchView.closest('[data-song-view-tools="true"]')?.contains(searchEntry)).toBe(true);
    await user.click(await screen.findByRole('link', { name: 'Daylight' }));
    expect(await screen.findByRole('heading', { name: 'Daylight' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Select songs' })).toBeNull();
    await user.click(screen.getByRole('link', { name: 'Small hours' }));
    expect(await screen.findByRole('heading', { name: 'Small hours' })).toBeTruthy();
    expect(screen.getAllByText(song.title)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Select songs' })).toBeNull();
    const path = window.location.pathname + window.location.search;
    view.unmount();
    makeSUT(path, context, '/latte/');
    expect(await screen.findByRole('heading', { name: 'Small hours' })).toBeTruthy();
    expect(
      context.calls
        .find((c) => c.url.pathname.endsWith('/search'))
        ?.url.searchParams.get('musicFolderId'),
    ).toBe('root & 1');
  });
  /** Empty and missing results stay in the library with a localized recovery path. */
  it('should recover from a scoped error and distinguish empty search and missing ID', async () => {
    const context = createTestContext();
    context.fail('upstream_unavailable');
    const { user } = makeSUT('/music/search?q=empty', context);
    expect((await screen.findByRole('alert')).textContent).toContain('Cannot reach the server');
    expect(screen.getByLabelText('Search music')).toBeTruthy();
    context.fail('');
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No matches found')).toBeTruthy();
    context.fail('not_found');
    await user.clear(screen.getByLabelText('Search music'));
    await user.type(screen.getByLabelText('Search music'), 'missing{Enter}');
    expect(await screen.findByText('Music not found')).toBeTruthy();
    expect(
      within(screen.getByRole('navigation', { name: 'Music' })).getByRole('link', {
        name: 'All music',
      }),
    ).toBeTruthy();
  });
  /** A successful full page offers independent offset navigation without inventing totals. */
  it('should advance song pages and retain the query in the URL', async () => {
    const { user, context } = makeSUT('/music/search?q=pages');
    expect(await screen.findByText('Page 0 song 0')).toBeTruthy();
    await user.click(screen.getByRole('link', { name: 'Next songs' }));
    expect(await screen.findByText('Page 20 song 0')).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get('songOffset')).toBe('20');
    expect(context.calls.at(-1)?.url.searchParams.get('q')).toBe('pages');
  });
  /** Expired library credentials clear protected results and preserve a safe query return target. */
  it('should reauthenticate on a library 401 without losing the deep link', async () => {
    const context = createTestContext();
    context.fail('unauthenticated');
    context.signOut();
    const source = '/music/folders/dir%2Fopaque?musicFolderId=root+%26+1';
    const search = `/music/search?${new URLSearchParams({
      q: 'hello&world',
      musicFolderId: 'root & 1',
      returnTo: source,
    })}`;
    const { user } = makeSUT(search, context);
    const username = await screen.findByLabelText('Username');
    expect(new URLSearchParams(window.location.search).get('returnTo')).toBe(search);
    await user.type(username, 'fixture-listener');
    context.fail('');
    await user.type(screen.getByLabelText('Password'), 'synthetic-password{Enter}');
    expect(await screen.findAllByText(song.title)).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get('q')).toBe('hello&world');
    expect(new URLSearchParams(window.location.search).get('returnTo')).toBe(source);
  });
  /** Locale switches preserve content and the search URL while translating controls. */
  it('should keep long original content and query while changing language', async () => {
    const { user } = makeSUT('/music/search?q=hello');
    expect(await screen.findAllByText(song.title)).toBeTruthy();
    await user.selectOptions(screen.getByLabelText('Language'), 'ko');
    expect(await screen.findByLabelText('음악 검색')).toBeTruthy();
    expect(screen.getByRole('button', { name: '검색 초기화' })).toBeTruthy();
    expect(screen.getAllByText(song.title)).toBeTruthy();
    expect(window.location.search).toBe('?q=hello');
    expect(within(screen.getByRole('main')).queryByRole('button', { name: /재생/ })).toBeNull();
  });
});

describe('library regression boundaries', () => {
  /** Search origins round-trip opaque IDs and reject every non-canonical nested destination. */
  it('should validate only one canonical folder or music-start search origin', async () => {
    const helpers = (await import('../src/music/queries')) as unknown as {
      createSearchReturnTo: (
        base: string,
        route: { kind: 'folder'; id: string; query: URLSearchParams },
      ) => string | null;
      parseSearchReturnTo: (query: URLSearchParams, base: string) => string | null;
      musicRoute: (
        location: string,
        base?: string,
      ) => { kind: string; id?: string; query: URLSearchParams } | null;
    };
    const base = '/latte/';
    const folderId = '폴더/opaque ?&';
    const scopeId = 'root & 1';
    const origin = helpers.createSearchReturnTo(base, {
      kind: 'folder',
      id: folderId,
      query: new URLSearchParams({ musicFolderId: scopeId, ignored: 'drop-me' }),
    });
    expect(origin).not.toBeNull();
    expect(helpers.parseSearchReturnTo(new URLSearchParams({ returnTo: origin! }), base)).toBe(
      origin,
    );
    expect(helpers.musicRoute(origin!, base)).toMatchObject({ kind: 'folder', id: folderId });
    expect(new URL(origin!, window.location.origin).searchParams.get('musicFolderId')).toBe(
      scopeId,
    );
    expect(
      helpers.parseSearchReturnTo(
        new URLSearchParams({ returnTo: '/latte/music?musicFolderId=root+%26+1' }),
        base,
      ),
    ).toBe('/latte/music?musicFolderId=root+%26+1');

    for (const value of [
      'https://evil.test/music',
      '//evil.test/music',
      '/latte\\music\\folders\\one',
      '/latte//music/folders/one',
      '/latte/music/folders/one#fragment',
      '/latte/music/folders/one\nnext',
      '/latte/music/folders/.',
      '/latte/music/folders/%2e%2e',
      '/latte/music/folders/%252e%252e',
      '/latte/music/folders/one?musicFolderId=a&musicFolderId=b',
      '/latte/music/folders/one?musicFolderId=bad%5Cscope',
      '/latte/music/folders/one?musicFolderId=bad%0Ascope',
      '/latte/music/folders/one?unknown=value',
      `/latte/music/folders/${'x'.repeat(2049)}`,
      `/latte/music/folders/one?${new URLSearchParams({ musicFolderId: 'x'.repeat(2049) })}`,
    ])
      expect(
        helpers.parseSearchReturnTo(new URLSearchParams({ returnTo: value }), base),
        value,
      ).toBeNull();
    const duplicate = new URLSearchParams();
    duplicate.append('returnTo', origin!);
    duplicate.append('returnTo', '/latte/music');
    expect(helpers.parseSearchReturnTo(duplicate, base)).toBeNull();
  });

  /** Invalid origins keep search usable and reset only to the scoped music start. */
  it('should fall back from an unsafe search origin without blocking results', async () => {
    const { user } = makeSUT(
      `/music/search?${new URLSearchParams({
        q: 'hello',
        musicFolderId: 'root & 1',
        returnTo: 'https://evil.test/music',
      })}`,
    );
    expect(await screen.findAllByText(song.title)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Searched folder' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Reset search' }));
    expect(await screen.findByRole('heading', { name: 'All music' })).toBeTruthy();
    expect(window.location.pathname).toBe('/music');
    expect(new URLSearchParams(window.location.search).get('musicFolderId')).toBe('root & 1');
  });
  /** A revoked music request clears the signed-in UI rather than leaving protected data visible. */
  it('should clear a signed-in library on a 401 and keep its search return path', async () => {
    const context = createTestContext();
    context.fail('unauthenticated');
    makeSUT('/music/search?q=revoked', context);
    expect(await screen.findByLabelText('Username')).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get('returnTo')).toBe(
      '/music/search?q=revoked',
    );
    expect(screen.queryByText(song.title)).toBeNull();
  });
  /** The gallery renders and exercises the exact shared music-row play action without real media. */
  it('should expose the shared music row in the development gallery', async () => {
    const { Gallery } = await import('../src/dev/Gallery');
    render(<Gallery />);
    expect(document.querySelector('#music-row')).not.toBeNull();
    const gallery = document.querySelector<HTMLElement>('#music-row')!;
    expect(gallery.querySelectorAll('li').length).toBeGreaterThanOrEqual(2);
    expect(
      gallery.querySelectorAll('[data-gallery-layout="tiles"] li[data-layout="tile"]'),
    ).toHaveLength(5);
    expect(gallery.querySelectorAll('ul[data-view="list"]')).toHaveLength(1);
    expect(gallery.querySelectorAll('ul[data-view="tiles"]')).toHaveLength(1);
    expect(within(gallery).getByRole('button', { name: '곡 선택' })).toBeTruthy();
    expect(within(gallery).getByText('방금 전').closest('[data-song-context]')).not.toBeNull();
    await waitFor(() =>
      expect(
        Array.from(gallery.querySelectorAll('[data-organization-state]')).map((node) =>
          node.getAttribute('data-organization-state'),
        ),
      ).toEqual([
        'organized',
        'needs_organization',
        'processing',
        'attention',
        'unknown',
        'organized',
        'needs_organization',
        'processing',
        'attention',
        'unknown',
      ]),
    );
    const play = within(gallery).getAllByRole('button', { name: /재생$/ })[0]!;
    await userEvent.setup().click(play);
    expect(within(gallery).getAllByRole('button', { name: /일시 정지$/ })).toHaveLength(1);
    const select = within(gallery).getAllByRole('checkbox')[0]!;
    await userEvent.setup().click(select);
    expect((select as HTMLInputElement).checked).toBe(true);
    const sectionNavigation = document.querySelector<HTMLElement>('#section-nav');
    expect(sectionNavigation).not.toBeNull();
    expect(
      within(sectionNavigation!)
        .getAllByRole('navigation')
        .map((navigation) => navigation.getAttribute('data-variant')),
    ).toEqual(['breadcrumb', 'tabs']);
    expect(
      within(sectionNavigation!)
        .getByRole('link', { name: '최근 감상' })
        .getAttribute('aria-current'),
    ).toBe('page');
  });
  /** Unsafe dot path segments cannot become requests to a different endpoint after URL normalization. */
  it('should reject encoded traversal while accepting canonical opaque deep links', async () => {
    const { safeReturnPath } = await import('../src/auth/guards');
    expect(safeReturnPath('/music/folders/%2e%2e')).toBe('/music');
    expect(safeReturnPath('/music/search?q=a%26b')).toBe('/music/search?q=a%26b');
    expect(safeReturnPath('/music/search?q=a&q=b')).toBe('/music');
    const nested = `/music/search?${new URLSearchParams({
      q: 'a&b',
      returnTo: '/music/folders/opaque%2Fid?musicFolderId=root',
    })}`;
    expect(safeReturnPath(nested)).toBe(nested);
    expect(safeReturnPath(`${nested}&returnTo=%2Fmusic`)).toBe('/music');
    expect(safeReturnPath('//evil.test/music')).toBe('/music');
  });
  /** Browser history restores the actual previous list position after async content is available. */
  it('should save and restore list scroll position during drill-in and back', async () => {
    const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    vi.spyOn(window, 'scrollY', 'get').mockReturnValue(420);
    const { user } = makeSUT('/music?musicFolderId=root');
    await user.click(await screen.findByRole('link', { name: 'Daylight folder' }));
    await screen.findByRole('heading', { name: 'Daylight folder' });
    await act(async () => window.history.back());
    await screen.findByRole('link', { name: 'Daylight folder' });
    await waitFor(() => expect(scroll).toHaveBeenCalledWith({ top: 420, behavior: 'instant' }));
  });
});

describe('compact song details', () => {
  /** Expanding a song reveals its complete title in place, without a second repeated title block. */
  it('should show one full title with compact artist and album navigation when expanded', async () => {
    const { MusicRow } = await import('../src/music/components/MusicRow');
    render(
      <ul>
        <MusicRow song={song} locale="en" />
      </ul>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByText(song.title).closest('summary')!);
    await waitFor(() => expect(document.querySelector('details')?.open).toBe(true));
    expect(screen.getAllByText(song.title)).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'View artist: Daylight' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View album: Small hours' })).toBeTruthy();
  });
  /** Missing optional tags provide one concise localized note rather than empty information cards. */
  it('should keep missing metadata compact and localized without empty links', async () => {
    const { MusicRow } = await import('../src/music/components/MusicRow');
    render(
      <ul>
        <MusicRow song={{ id: 'untagged', title: '이름 없는 곡', isDir: false }} locale="ko" />
      </ul>,
    );
    await userEvent.setup().click(screen.getByText('이름 없는 곡').closest('summary')!);
    expect(await screen.findByText('연결된 아티스트나 앨범 정보가 없어요.')).toBeTruthy();
    expect(screen.getAllByText('이름 없는 곡')).toHaveLength(1);
    expect(screen.queryByRole('link')).toBeNull();
  });
});
