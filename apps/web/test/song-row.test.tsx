// @vitest-environment jsdom
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MusicEntry } from '@musiclatte/contracts';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SongRow } from '../src/music/components/SongRow';
import { PlayerProvider, usePlayer } from '../src/player/PlayerProvider';
import { SelectionProvider, useSelection } from '../src/selection/SelectionProvider';

const first = { id: 'song-a', title: 'First song', coverArt: 'cover-a', isDir: false };
const second = { id: 'song-b', title: 'Second song', isDir: false };

class FakeAudio extends EventTarget {
  src = '';
  currentTime = 0;
  duration = 180;
  volume = 1;
  paused = true;
  ended = false;
  error: MediaError | null = null;
  load = vi.fn(() => {
    this.ended = false;
    this.error = null;
  });
  pause = vi.fn(() => {
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  });
  play = vi.fn(async () => {
    this.paused = false;
    this.dispatchEvent(new Event('playing'));
  });

  stop(reason: 'ended' | 'error') {
    if (reason === 'ended') this.ended = true;
    else this.error = { code: 4, message: '' } as MediaError;
    this.dispatchEvent(new Event(reason));
  }
}

/** Starts a selection and shows what is chosen, in the order a playlist would receive it. */
function Selection() {
  const { state, dispatch } = useSelection();
  return (
    <>
      <button onClick={() => dispatch({ type: 'enter' })}>Select songs</button>
      <output aria-label="Chosen">{state.items.map(({ id }) => id).join(' ')}</output>
    </>
  );
}

function Shuffle() {
  const { toggleShuffle } = usePlayer();
  return <button onClick={toggleShuffle}>Shuffle songs</button>;
}

function makeSUT(rows: ReactNode) {
  const audio = new FakeAudio();
  const page = (content: ReactNode) => (
    <SelectionProvider>
      <PlayerProvider
        fetcher={async () => Response.json({}, { status: 404 })}
        apiOrigin="https://api.example.test"
        audioFactory={() => audio}
      >
        <Selection />
        <Shuffle />
        <ul>{content}</ul>
      </PlayerProvider>
    </SelectionProvider>
  );
  const view = render(page(rows));
  return {
    audio,
    user: userEvent.setup(),
    show: (next: ReactNode) => view.rerender(page(next)),
  };
}

/** A list whose lines are told apart by song, or by place when it names its source. */
function list(
  songs: readonly MusicEntry[],
  { source, canStream = true }: { source?: string; canStream?: boolean } = {},
) {
  return songs.map((song, position) => (
    <SongRow
      key={position}
      song={song}
      songs={songs}
      position={position}
      {...(source === undefined ? {} : { source })}
      canStream={canStream}
      locale="en"
    />
  ));
}

/** The play button name of every line, from top to bottom. */
function playButtons() {
  return screen
    .getAllByRole('listitem')
    .map((row) => within(row).getByRole('button', { name: /^(Play|Pause) / }));
}
const names = () => playButtons().map((button) => button.getAttribute('aria-label'));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('SongRow playback', () => {
  it('should mark every line of the playing song when the list names no source', async () => {
    const { audio, user } = makeSUT(list([first, second, first]));
    await user.click(playButtons()[2]!);

    expect(audio.src).toContain('/song-a');
    expect(names()).toEqual(['Pause First song', 'Play Second song', 'Pause First song']);
    // It was the last line that was pressed, so nothing follows it.
    act(() => audio.stop('ended'));
    expect(audio.src).toContain('/song-a');
  });

  it('should find the pressed song when the list gives no position', async () => {
    const songs = [first, second];
    const { audio, user } = makeSUT(
      songs.map((song) => (
        <SongRow key={song.id} song={song} songs={songs} canStream locale="en" />
      )),
    );
    await user.click(playButtons()[1]!);

    expect(audio.src).toContain('/song-b');
    expect(names()).toEqual(['Play First song', 'Pause Second song']);
  });

  it('should mark only the played line when a list with a source repeats a song', async () => {
    const { user } = makeSUT(list([first, second, first], { source: 'playlist:one' }));
    await user.click(playButtons()[2]!);

    expect(names()).toEqual(['Play First song', 'Play Second song', 'Pause First song']);
  });

  /** Shuffling changes the order of playing, not the place of the song in the list. */
  it('should keep marking the played line of a list with a source while shuffled', async () => {
    const { user } = makeSUT(list([first, second, first], { source: 'playlist:one' }));
    await user.click(playButtons()[2]!);
    await user.click(screen.getByRole('button', { name: 'Shuffle songs' }));

    expect(names()).toEqual(['Play First song', 'Play Second song', 'Pause First song']);
  });

  it('should not mark a line of another source at the same place', async () => {
    const songs = [first, second];
    const { user, show } = makeSUT(list(songs, { source: 'playlist:one' }));
    await user.click(playButtons()[0]!);
    show(list(songs, { source: 'playlist:two' }));

    expect(names()).toEqual(['Play First song', 'Play Second song']);
  });

  it('should keep the mark on the played song when its place in the list changes', async () => {
    const { user, show } = makeSUT(list([first, second], { source: 'playlist:one' }));
    await user.click(playButtons()[0]!);
    show(list([second, first], { source: 'playlist:one' }));

    expect(names()).toEqual(['Play Second song', 'Pause First song']);
  });

  it('should pause and then continue the same song', async () => {
    const { audio, user } = makeSUT(list([first, second]));
    await user.click(playButtons()[0]!);
    audio.currentTime = 40;
    const loads = audio.load.mock.calls.length;

    await user.click(screen.getByRole('button', { name: 'Pause First song' }));
    expect(audio.paused).toBe(true);
    expect(names()).toEqual(['Play First song', 'Play Second song']);

    await user.click(screen.getByRole('button', { name: 'Play First song' }));
    expect(audio.paused).toBe(false);
    expect(audio.currentTime).toBe(40);
    expect(audio.load).toHaveBeenCalledTimes(loads);
    expect(names()).toEqual(['Pause First song', 'Play Second song']);
  });

  it.each(['ended', 'error'] as const)(
    'should start over from the list on screen after the song stopped with %s',
    async (reason) => {
      const { audio, user, show } = makeSUT(list([first]));
      await user.click(playButtons()[0]!);
      act(() => audio.stop(reason));
      show(list([first, second]));
      expect(names()).toEqual(['Play First song', 'Play Second song']);

      await user.click(playButtons()[0]!);
      expect(names()).toEqual(['Pause First song', 'Play Second song']);
      // The new list was taken over, so its second song follows.
      await act(async () => audio.stop('ended'));
      expect(audio.src).toContain('/song-b');
    },
  );

  it('should use the way of playing that the page gives', async () => {
    const onPlay = vi.fn();
    const { audio, user } = makeSUT(<SongRow song={first} onPlay={onPlay} canStream locale="en" />);
    await user.click(screen.getByRole('button', { name: 'Play First song' }));

    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(audio.src).toBe('');
  });

  it('should pause a song that the page played in its own way', async () => {
    const onPlay = vi.fn();
    const { audio, user, show } = makeSUT(list([first]));
    await user.click(playButtons()[0]!);
    show(<SongRow song={first} onPlay={onPlay} canStream locale="en" />);
    await user.click(screen.getByRole('button', { name: 'Pause First song' }));

    expect(audio.paused).toBe(true);
    expect(onPlay).not.toHaveBeenCalled();
  });

  it('should have no play button when songs cannot be played', () => {
    makeSUT(list([first], { canStream: false }));

    expect(screen.getByText('First song')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /First song/ })).toBeNull();
  });

  it('should show the cover of the song', () => {
    makeSUT(list([first]));

    expect(screen.getByRole('listitem').querySelector('img')?.getAttribute('src')).toBe(
      'https://api.example.test/api/v1/media/cover/cover-a',
    );
  });
});

describe('SongRow selection', () => {
  const songs = [first, second];
  const selectable = (orders: readonly number[]) =>
    songs.map((song, index) => (
      <SongRow
        key={song.id}
        song={song}
        songs={songs}
        canStream
        selectionOrder={orders[index]!}
        locale="en"
      />
    ));
  const chosen = () => screen.getByRole('status', { name: 'Chosen' }).textContent;

  it('should offer a checkbox only while songs are being selected', async () => {
    const { user } = makeSUT(selectable([0, 1]));
    expect(screen.queryByRole('checkbox')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Select songs' }));
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
  });

  it('should choose and release songs in the order the page gives', async () => {
    const { user } = makeSUT(selectable([51, 50]));
    await user.click(screen.getByRole('button', { name: 'Select songs' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select First song' }));
    await user.click(screen.getByRole('checkbox', { name: 'Select Second song' }));
    expect(chosen()).toBe('song-b song-a');

    const release = screen.getByRole<HTMLInputElement>('checkbox', {
      name: 'Deselect First song',
    });
    expect(release.checked).toBe(true);
    await user.click(release);
    expect(chosen()).toBe('song-b');
    expect(
      screen.getByRole<HTMLInputElement>('checkbox', { name: 'Select First song' }).checked,
    ).toBe(false);
  });

  it('should never offer a checkbox in a list that gives no order', async () => {
    const { user } = makeSUT(list(songs));
    await user.click(screen.getByRole('button', { name: 'Select songs' }));

    expect(screen.queryByRole('checkbox')).toBeNull();
  });
});
