// @vitest-environment jsdom
import { act, cleanup, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Router } from '../src/app/Router';
import { safeReturnPath } from '../src/auth/guards';
import { useSongView } from '../src/music/components/SongView';

const available = { supported: true, permission: 'allowed', availability: 'available' };
const mixId = '738cf965-b8e3-41a0-876c-87c1804f2e69';

class Audio extends EventTarget {
  src = '';
  currentTime = 0;
  duration = 0;
  volume = 1;
  paused = true;
  ended = false;
  error = null;
  load = vi.fn();
  pause = vi.fn();
  play = vi.fn(async () => {});
}

/** The real Router; `features` replaces single feature states and `hold` keeps them from arriving. */
function open(
  path: string,
  { features = {}, hold = false, fail = false, base = '/' } = {} as {
    features?: Record<string, object | undefined>;
    hold?: boolean;
    fail?: boolean;
    base?: string;
  },
) {
  let release = () => {};
  const gate = hold ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve();
  const calls: string[] = [];
  const fetcher: typeof fetch = async (input) => {
    const { pathname } = new URL(String(input), 'http://localhost');
    calls.push(pathname);
    if (pathname.endsWith('/session'))
      return Response.json({
        schemaVersion: 1,
        authScheme: 'cookie',
        username: 'demo-user',
        csrfToken: 'synthetic-csrf',
        expiresAt: Date.now() + 3600000,
      });
    if (pathname.endsWith('/capabilities')) {
      await gate;
      if (fail) return new Response(null, { status: 503 });
      return Response.json({
        schemaVersion: 1,
        instanceId: 'demo-instance',
        revision: 'demo',
        features: {
          'music.browse': available,
          'favorites.songs': available,
          'playlists.read': available,
          'library.recentDownloads': available,
          'imports.youtube': available,
          'metadata.write': available,
          'metadata.curation': available,
          'mixes.saved': available,
          'listening.history': available,
          ...features,
        },
      });
    }
    if (pathname.endsWith('/playlists')) return Response.json({ schemaVersion: 1, playlists: [] });
    if (pathname.endsWith('/favorites/songs'))
      return Response.json({ schemaVersion: 1, songs: [] });
    if (pathname.endsWith('/folders')) return Response.json({ schemaVersion: 1, folders: [] });
    if (pathname.endsWith('/genres')) return Response.json({ schemaVersion: 1, genres: [] });
    if (pathname.endsWith('/mixes'))
      return Response.json({ schemaVersion: 1, mixes: [], nextCursor: null });
    if (pathname.endsWith('/metadata-jobs'))
      return Response.json({ schemaVersion: 1, jobs: [], nextCursor: null });
    return Response.json({ error: { code: 'not_found', retryable: false } }, { status: 404 });
  };
  window.history.replaceState(null, '', path);
  render(<Router fetcher={fetcher} base={base} audioFactory={() => new Audio()} />);
  return { calls, release: () => act(async () => release()), user: userEvent.setup() };
}
const heading = () => document.querySelector('[data-page-heading]')?.textContent;
const main = () => within(screen.getByRole('main'));

beforeEach(() => {
  localStorage.setItem('musiclatte.locale', 'en');
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

const gated = [
  ['/music', 'music.browse', 'Music', 'All music'],
  ['/music/history', 'listening.history', 'Recent listening', 'Recent listening'],
  ['/music/top', 'listening.history', 'Frequently played', 'Frequently played'],
  ['/music/mixes', 'mixes.saved', 'Saved mixes', 'Saved mixes'],
  ['/music/curation', 'metadata.curation', 'Music curation', 'Music curation'],
  ['/music/recent', 'library.recentDownloads', 'Recent downloads', 'Recent downloads'],
  ['/music/favorites', 'favorites.songs', 'Favorites', 'Favorites'],
  ['/playlists', 'playlists.read', 'Playlists', 'Playlists'],
  ['/imports', 'imports.youtube', 'Import music', 'Import music'],
] as const;

describe('screen addresses', () => {
  /** Reloading a page must not claim it is gone while the server is still being asked. */
  it.each(gated)(
    'should show %s loading until its feature is known',
    async (path, _, title, page) => {
      const c = open(path, { hold: true });
      await waitFor(() => expect(heading()).toBe(title));
      expect(main().getByRole('status')).toBeTruthy();
      expect(main().queryByRole('alert')).toBeNull();
      expect(document.title).toBe(`${title} · Musiclatte`);
      await c.release();
      await waitFor(() => expect(heading()).toBe(page));
      await waitFor(() => expect(document.title).toBe(`${page} · Musiclatte`));
    },
  );

  it.each([
    ...gated.map(([path, , , page]) => [path, page] as const),
    ['/settings', 'Settings'] as const,
    ['/metadata-jobs', 'Edit history'] as const,
  ])('should open %s with a trailing slash', async (path, page) => {
    open(`${path}/`);
    await waitFor(() => expect(heading()).toBe(page));
    await waitFor(() => expect(document.title).toBe(`${page} · Musiclatte`));
  });

  it.each([
    '/music/search/?q=a',
    '/music/search/',
    '/music/folders/x/',
    '/music/albums/x/',
    '/music/artists/x/',
  ])('should open %s like the address without the slash', async (path) => {
    open(path);
    expect(await screen.findByRole('navigation', { name: 'Music' })).toBeTruthy();
    expect(heading()).not.toBe('Page unavailable');
  });

  it('should open the same screens below another base', async () => {
    open('/latte/music/mixes/', { base: '/latte/' });
    await waitFor(() => expect(heading()).toBe('Saved mixes'));
    const tabs = screen.getByRole('navigation', { name: 'Music' });
    expect(within(tabs).getByRole('link', { name: 'Favorites' }).getAttribute('href')).toBe(
      '/latte/music/favorites',
    );
  });

  it.each(['/engine', '/music/unknown', '/music/mixes/not-a-mix', '/imports?url=private'])(
    'should explain that %s has no screen',
    async (path) => {
      open(path);
      await waitFor(() => expect(heading()).toBe('Page unavailable'));
      expect(document.title).toBe('Page unavailable · Musiclatte');
      expect(main().getByRole('link', { name: 'Back to settings' })).toBeTruthy();
    },
  );
});

describe('closed screens', () => {
  const denied = { ...available, permission: 'denied' };
  const outage = { ...available, availability: 'temporarily_unavailable' };
  const outageShown = 'library.recentDownloads';

  it.each(gated)('should refuse %s without permission', async (path, feature) => {
    open(path, { features: { [feature]: denied } });
    await waitFor(() => expect(heading()).toMatch(/denied|not allowed/i));
    expect(main().queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(main().getByRole('link', { name: /^(Back to|Browse)/ })).toBeTruthy();
  });

  it.each(gated.filter(([, feature]) => feature !== outageShown))(
    'should offer another try for %s during an outage',
    async (path, feature) => {
      open(path, { features: { [feature]: outage } });
      await waitFor(() => expect(heading()).toMatch(/unavailable/i));
      expect(main().getByRole('button', { name: 'Try again' })).toBeTruthy();
    },
  );

  /** Deliberate difference: recent downloads explains an outage inside its own page. */
  it('should keep recent downloads visible during an outage', async () => {
    open('/music/recent', { features: { 'library.recentDownloads': outage } });
    await waitFor(() => expect(heading()).toBe('Recent downloads'));
    expect(main().getByRole('navigation', { name: 'Music' })).toBeTruthy();
  });

  /** Deliberate difference: the page itself decides what an account without editing may see. */
  it('should not gate the metadata job screens', async () => {
    open('/metadata-jobs', { features: { 'metadata.write': denied } });
    await waitFor(() => expect(heading()).toBe('Edit history'));
    expect(main().getByText('Editing is unavailable. Check again.')).toBeTruthy();
  });

  /** A server that does not know a feature will never report it, so waiting would never end. */
  it.each(gated.slice(1))(
    'should not wait for %s on a server without it',
    async (path, feature) => {
      open(path, { features: { [feature]: undefined } });
      await waitFor(() => expect(heading()).toMatch(/unavailable|not supported/i));
      expect(main().queryByRole('status')).toBeNull();
    },
  );

  it('should offer another try when features could not be read', async () => {
    open('/music/history', { fail: true });
    await waitFor(() => expect(heading()).toBe('Page unavailable'));
    expect(main().getByRole('button', { name: 'Try again' })).toBeTruthy();
  });
});

describe('music sections', () => {
  it('should list only sections this account can open, in a fixed order', async () => {
    open('/music/history', { features: { 'mixes.saved': undefined } });
    await waitFor(() => expect(heading()).toBe('Recent listening'));
    const tabs = screen.getByRole('navigation', { name: 'Music' });
    expect(
      within(tabs)
        .getAllByRole('link')
        .map((link) => link.textContent),
    ).toEqual([
      'All music',
      'Recent listening',
      'Frequently played',
      'Music curation',
      'Recent downloads',
      'Favorites',
    ]);
    expect(
      within(tabs).getByRole('link', { name: 'Recent listening' }).getAttribute('aria-current'),
    ).toBe('page');
  });
});

/** This is a security rule: only addresses of known screens come back after signing in. */
describe('return path after signing in', () => {
  const known = [
    'settings',
    'imports',
    'playlists',
    'playlists/opaque%2Fid',
    'metadata-jobs',
    'metadata-jobs/job-1',
    'music',
    'music?musicFolderId=root',
    'music/search?q=a%26b&songOffset=20',
    'music/folders/one?musicFolderId=root',
    'music/artists/one',
    'music/albums/one',
    'music/history',
    'music/top',
    'music/mixes',
    `music/mixes/${mixId}`,
    'music/curation',
    'music/recent',
    'music/favorites',
  ];
  it.each(['/', '/latte/'])('should restore every known screen below %s', (base) => {
    for (const path of known) expect(safeReturnPath(base + path, base)).toBe(base + path);
  });

  it('should restore an address with a trailing slash as the exact known path', () => {
    for (const path of ['settings', 'music', 'music/mixes', 'playlists', 'metadata-jobs'])
      expect(safeReturnPath(`/${path}/`)).toBe(`/${path}`);
    expect(safeReturnPath('/music/?musicFolderId=root')).toBe('/music?musicFolderId=root');
  });

  it.each([
    'https://evil.test/music',
    'javascript:alert(1)',
    '//evil.test',
    '//music',
    '/\\evil.test',
    '/%2f%2fevil.test',
    '/%5cevil.test',
    '/music/../settings',
    '/music/./recent',
    '/music/%2e%2e/settings',
    '/music/folders/..',
    '/music/folders/%2e%2e',
    '/music/folders/%2E.',
    '/playlists/%2e%2e',
    '/metadata-jobs/%2E%2E',
    '/music//recent',
    '/music/recent//',
    '/settings//',
    '/Settings',
    '/settings/extra',
    '/music/recent/extra',
    '/music/mixes/not-a-mix',
    `/music/mixes/${mixId}/extra`,
    '/playlists/%zz',
    '/api/v1/session',
    '/login',
    '/login?returnTo=/settings',
    '/music#private',
    '/music\n/recent',
    '/unknown',
  ])('should refuse %j', (path) => {
    expect(safeReturnPath(path)).toBe('/music');
    expect(safeReturnPath(path, '/', 'settings')).toBe('/settings');
  });

  it('should refuse every query a screen did not declare', () => {
    for (const path of known.filter((entry) => !entry.includes('?')))
      for (const query of ['?', '?returnTo=//evil.test', '?token=secret'])
        expect(safeReturnPath(`/${path}${query}`), path + query).toBe('/music');
    for (const query of [
      'q=a&q=b',
      'q=a?token=secret',
      'q=a&token=secret',
      'q=a&returnTo=//evil.test',
      'q=a&returnTo=/settings',
      'q=a&returnTo=/music&returnTo=/music',
    ])
      expect(safeReturnPath(`/music/search?${query}`), query).toBe('/music');
    expect(safeReturnPath('/music?q=a')).toBe('/music');
  });

  it('should refuse a known path outside the base', () => {
    for (const path of ['/settings', '/latte', '/lattesettings', '/latte/latte/settings'])
      expect(safeReturnPath(path, '/latte/')).toBe('/latte/music');
  });
});

/** Storing the preferred view is optional; music must open without it. */
describe('song view preference', () => {
  const blocked = () => {
    throw new DOMException('Unavailable', 'SecurityError');
  };
  it('should use the default view and still switch while storage is blocked', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
    const { result } = renderHook(() => useSongView());
    expect(result.current[0]).toBe('list');
    act(() => result.current[1]('tiles'));
    expect(result.current[0]).toBe('tiles');
  });

  it('should open the music screen while storage is blocked', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
    open('/music');
    await waitFor(() => expect(heading()).toBe('All music'));
  });
});
