// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { FavoriteSongResponse, MusicEntry } from '@musiclatte/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Router } from '../src/app/Router';

const songs = [
  { id: 'song-a', title: 'First song', artist: 'Fixture artist', isDir: false },
  { id: 'song-b', title: 'Second song', artist: 'Fixture artist', isDir: false },
] satisfies MusicEntry[];

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

function createTestContext() {
  let favorites: MusicEntry[] = [];
  let failNextWrite = false;
  let pendingWrite: ReturnType<typeof deferred<FavoriteSongResponse>> | undefined;
  const calls: Array<{ url: URL; method: string }> = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push({ url, method });
    if (url.pathname.endsWith('/session'))
      return Response.json({
        schemaVersion: 1,
        authScheme: 'cookie',
        username: 'fixture-listener',
        role: 'user',
        expiresAt: Date.now() + 3_600_000,
        csrfToken: 'synthetic-csrf',
      });
    if (url.pathname.endsWith('/capabilities'))
      return Response.json({
        schemaVersion: 1,
        instanceId: 'fixture',
        revision: 'favorites',
        features: {
          'music.browse': { supported: true, permission: 'allowed', availability: 'available' },
          'music.stream': { supported: true, permission: 'allowed', availability: 'available' },
          'playlists.read': { supported: true, permission: 'allowed', availability: 'available' },
          'playlists.write': { supported: true, permission: 'allowed', availability: 'available' },
          'favorites.songs': { supported: true, permission: 'allowed', availability: 'available' },
        },
      });
    if (url.pathname.endsWith('/music/folders/fixture'))
      return Response.json({
        schemaVersion: 1,
        directory: { id: 'fixture', name: 'Fixture folder', child: songs },
      });
    if (url.pathname === '/api/v1/favorites/songs' && method === 'GET')
      return Response.json({ schemaVersion: 1, songs: favorites });
    if (url.pathname === '/api/v1/account/summary' && method === 'GET')
      return Response.json({
        schemaVersion: 1,
        favoriteSongCount: favorites.length,
        playlistCount: 0,
      });
    if (url.pathname.startsWith('/api/v1/favorites/songs/') && method === 'PUT') {
      if (failNextWrite) {
        failNextWrite = false;
        return Response.json({ error: { code: 'upstream_unavailable' } }, { status: 503 });
      }
      if (pendingWrite) return Response.json(await pendingWrite.promise);
      const id = decodeURIComponent(url.pathname.split('/').at(-1)!);
      const starred = JSON.parse(String(init?.body)).starred as boolean;
      favorites = starred
        ? [songs.find((entry) => entry.id === id)!, ...favorites.filter((entry) => entry.id !== id)]
        : favorites.filter((entry) => entry.id !== id);
      return Response.json(
        starred
          ? { schemaVersion: 1, id, starred: true, song: favorites[0] }
          : { schemaVersion: 1, id, starred: false },
      );
    }
    if (url.pathname === '/api/v1/playlists' && method === 'GET')
      return Response.json({ schemaVersion: 1, playlists: [] });
    throw new Error(`Unexpected ${method} ${url.pathname}`);
  };
  return {
    calls,
    fetcher,
    failWrite() {
      failNextWrite = true;
    },
    delayWrite() {
      pendingWrite = deferred<FavoriteSongResponse>();
      return pendingWrite;
    },
    setFavorites(value: MusicEntry[]) {
      favorites = value;
    },
  };
}

function makeSUT(path = '/music/folders/fixture', initialFavorites: MusicEntry[] = []) {
  const context = createTestContext();
  context.setFavorites(initialFavorites);
  const audio = {
    src: '',
    currentTime: 0,
    duration: 180,
    volume: 1,
    paused: true,
    load: vi.fn(),
    pause: vi.fn(),
    play: vi.fn(async () => {}),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  localStorage.setItem('musiclatte.locale', 'en');
  window.history.replaceState(null, '', path);
  render(
    <Router
      fetcher={context.fetcher}
      apiOrigin="https://api.example.test"
      audioFactory={() => audio as never}
    />,
  );
  return { context, audio, user: userEvent.setup() };
}

/** Tells the player that the audio element has started. */
function startAudio(audio: ReturnType<typeof makeSUT>['audio']) {
  audio.paused = false;
  act(() => {
    for (const [type, listener] of audio.addEventListener.mock.calls as unknown as Array<
      [string, (event: Event) => void]
    >)
      if (type === 'playing') listener(new Event('playing'));
  });
}

/** The song lines of the page, without the player that repeats their buttons. */
const list = () =>
  within(screen.getAllByRole('list').find((element) => element.hasAttribute('data-view'))!);

beforeEach(() => vi.spyOn(window, 'scrollTo').mockImplementation(() => {}));
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('favorites UI', () => {
  /** The favorite song view switches to artwork tiles and restores the saved preference. */
  it('should switch between list and tile layouts and persist the selected view', async () => {
    const { user } = makeSUT('/music/favorites', songs);
    const view = await screen.findByRole('group', { name: 'Song view' });
    const list = within(view).getByRole('button', { name: 'List' });
    const tiles = within(view).getByRole('button', { name: 'Tiles' });

    expect(list.getAttribute('aria-pressed')).toBe('true');
    await user.click(tiles);

    expect(tiles.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('list', { name: 'Favorite songs' }).getAttribute('data-view')).toBe(
      'tiles',
    );
    expect(document.querySelectorAll('li[data-layout="tile"]')).toHaveLength(2);
    expect(localStorage.getItem('musiclatte.songView')).toBe('tiles');

    cleanup();
    makeSUT('/music/favorites', songs);
    expect(
      (await screen.findByRole('button', { name: 'Tiles' })).getAttribute('aria-pressed'),
    ).toBe('true');
  });

  /** Row state flips immediately, blocks a duplicate request, and commits the server result. */
  it('should expose optimistic pressed and pending state on every song row', async () => {
    const { context, user } = makeSUT();
    const write = context.delayWrite();
    const action = await screen.findByRole('button', { name: 'Add First song to favorites' });
    await user.click(action);
    expect(action.getAttribute('aria-pressed')).toBe('true');
    expect(action.getAttribute('aria-busy')).toBe('true');
    expect((action as HTMLButtonElement).disabled).toBe(true);
    await user.click(action);
    expect(context.calls.filter((call) => call.method === 'PUT')).toHaveLength(1);

    write.resolve({ schemaVersion: 1, id: songs[0]!.id, starred: true, song: songs[0]! });
    await waitFor(() => expect((action as HTMLButtonElement).disabled).toBe(false));
    expect(action.getAttribute('aria-pressed')).toBe('true');
    await waitFor(() =>
      expect(
        context.calls.filter((call) => call.url.pathname === '/api/v1/account/summary'),
      ).toHaveLength(2),
    );
  });

  /** Failed optimistic state rolls back inline and retry replays the failed desired state. */
  it('should rollback a failed row action and recover through its inline retry', async () => {
    const { context, user } = makeSUT();
    context.failWrite();
    const action = await screen.findByRole('button', { name: 'Add First song to favorites' });
    await user.click(action);

    expect((await screen.findByRole('alert')).textContent).toContain('favorite');
    expect(action.getAttribute('aria-pressed')).toBe('false');
    await user.click(screen.getByRole('button', { name: 'Retry adding First song to favorites' }));
    await waitFor(() => expect(action.getAttribute('aria-pressed')).toBe('true'));
  });

  /** The favorites route reuses ordered playback and selection-to-playlist behavior. */
  it('should open favorites from Music and play or select its authoritative order', async () => {
    const { context, audio, user } = makeSUT();
    context.setFavorites([songs[1]!, songs[0]!]);
    window.dispatchEvent(new Event('focus'));
    await user.click(await screen.findByRole('link', { name: 'Favorites' }));

    expect(await screen.findByRole('heading', { name: 'Favorites' })).toBeTruthy();
    const navigation = screen.getByRole('navigation', { name: 'Music' });
    expect(
      within(navigation).getByRole('link', { name: 'Favorites' }).getAttribute('aria-current'),
    ).toBe('page');
    expect(screen.getByRole('region', { name: 'Favorite actions' })).toBeTruthy();
    const view = screen.getByRole('group', { name: 'Song view' });
    const selectionEntry = screen.getByRole('button', { name: 'Select songs' });
    const tools = view.closest('[data-song-view-tools="true"]');
    expect(screen.getAllByRole('button', { name: 'Select songs' })).toHaveLength(1);
    expect(tools?.contains(selectionEntry)).toBe(true);
    expect(
      selectionEntry.compareDocumentPosition(view) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    await user.click(screen.getByRole('button', { name: 'Play favorites' }));
    expect(audio.src).toContain('/songs/song-b/stream');
    await user.click(screen.getByRole('button', { name: 'Select songs' }));
    await user.click(screen.getByRole('button', { name: 'Select this page' }));
    expect(screen.getByText('2 songs selected').textContent).toContain('2 songs selected');
  });

  /** Focus refresh updates row and current-player actions without restarting audio. */
  it('should share refreshed state with the persistent player without replaying audio', async () => {
    const { context, audio, user } = makeSUT();
    await user.click(await screen.findByRole('button', { name: 'Play First song' }));
    context.setFavorites([songs[0]!]);
    act(() => window.dispatchEvent(new Event('focus')));

    await waitFor(() =>
      expect(
        screen
          .getAllByRole('button', { name: 'Remove First song from favorites' })
          .every((button) => button.getAttribute('aria-pressed') === 'true'),
      ).toBe(true),
    );
    expect(audio.play).toHaveBeenCalledOnce();
  });

  /** Removing an earlier favorite moves every later line up by one. */
  it('should keep marking the playing song after the list of favorites changes', async () => {
    const third = { ...songs[1]!, id: 'song-c', title: 'Third song' };
    const { context, audio, user } = makeSUT('/music/favorites', [...songs, third]);
    await user.click(await screen.findByRole('button', { name: 'Play Second song' }));
    startAudio(audio);
    expect(list().getByRole('button', { name: 'Pause Second song' })).toBeTruthy();
    context.setFavorites([songs[1]!, third]);
    act(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(screen.queryByText('First song')).toBeNull());
    expect(list().getByRole('button', { name: 'Pause Second song' })).toBeTruthy();
    expect(list().getByRole('button', { name: 'Play Third song' })).toBeTruthy();
  });

  it('should not mark a favorite that another list is playing', async () => {
    const { audio, user } = makeSUT('/music/folders/fixture', songs);
    await user.click(await screen.findByRole('button', { name: 'Play First song' }));
    startAudio(audio);
    expect(list().getByRole('button', { name: 'Pause First song' })).toBeTruthy();
    await user.click(screen.getByRole('link', { name: 'Favorites' }));
    expect(await screen.findByRole('button', { name: 'Play favorites' })).toBeTruthy();
    expect(list().getByRole('button', { name: 'Play First song' })).toBeTruthy();
  });

  it('should choose a single favorite', async () => {
    const { user } = makeSUT('/music/favorites', songs);
    await user.click(await screen.findByRole('button', { name: 'Select songs' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select Second song' }));
    expect(screen.getByRole('checkbox', { name: 'Deselect Second song' })).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: 'Select First song' })).toBeTruthy();
  });
});
