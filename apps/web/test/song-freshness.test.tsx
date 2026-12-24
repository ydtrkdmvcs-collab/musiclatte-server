// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import type { MusicEntry } from '@musiclatte/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initialMetadataState, type MetadataSyncState } from '../src/metadata/state';
import { useFreshSongs, useSongChanges } from '../src/metadata/song-freshness';

const feed = vi.hoisted(() => ({ value: {} as { state: MetadataSyncState; client: object } }));
vi.mock('../src/metadata/MetadataSyncProvider', () => ({ useMetadataSync: () => feed.value }));
afterEach(cleanup);

const song = (id: string, title = id): MusicEntry => ({ id, title, isDir: false });
/** The feed applied `version` pages; each entry says which of them changed the song. */
function publish(
  version: number,
  songs: Record<string, number> = {},
  moved: Record<string, string> = {},
  client = feed.value.client ?? {},
) {
  feed.value = {
    client,
    state: {
      ...initialMetadataState,
      version,
      trackVersions: new Map(Object.entries(songs)),
      movedTracks: new Map(Object.entries(moved)),
    },
  };
}
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 0))));

describe('useSongChanges', () => {
  function setup(ids: string[]) {
    let seen = 0;
    function List({ shown }: { shown: string[] }) {
      seen = useSongChanges(shown);
      return null;
    }
    const view = render(<List shown={ids} />);
    return { value: () => seen, show: (shown: string[]) => view.rerender(<List shown={shown} />) };
  }

  it('ignores what gonic already showed when the list was opened', () => {
    publish(3, { one: 3 });
    const list = setup([]);
    list.show(['one']);
    expect(list.value()).toBe(0);
  });
  it('grows for a shown song only and never falls back when the song leaves the list', () => {
    publish(0);
    const list = setup(['one', 'two']);
    publish(1, { other: 1 });
    list.show(['one', 'two']);
    expect(list.value()).toBe(0);
    publish(2, { other: 1, two: 2 });
    list.show(['one', 'two']);
    const first = list.value();
    expect(first).toBeGreaterThan(0);
    list.show(['one']);
    expect(list.value()).toBe(first);
    publish(3, { other: 1, two: 2, one: 3 });
    list.show(['one']);
    expect(list.value()).toBeGreaterThan(first);
  });
  it('starts over for another account', () => {
    publish(5, { one: 5 });
    const list = setup(['one']);
    publish(0, {}, {}, {});
    list.show(['one']);
    publish(1, { one: 1 });
    list.show(['one']);
    expect(list.value()).toBe(1);
  });
});

describe('useFreshSongs', () => {
  function setup(ids: string[]) {
    const reads: {
      id: string;
      signal: AbortSignal;
      answer(value?: MusicEntry): void;
      fail(): void;
    }[] = [];
    const applied: [string, string][] = [];
    const music = {
      song: (id: string, signal: AbortSignal) =>
        new Promise<MusicEntry>((resolve, reject) => {
          reads.push({
            id,
            signal,
            answer: (value = song(id)) => resolve(value),
            fail: () => reject(new Error('unavailable')),
          });
        }),
    };
    function List({ shown }: { shown: string[] }) {
      useFreshSongs({
        ids: shown,
        music,
        apply: (id, fresh) => applied.push([id, `${fresh.id}:${fresh.title}`]),
      });
      return null;
    }
    const view = render(<List shown={ids} />);
    return {
      reads,
      applied,
      unmount: view.unmount,
      show: (shown: string[]) => view.rerender(<List shown={shown} />),
    };
  }

  it('reads each changed song once, four at a time', async () => {
    publish(0);
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    const list = setup([...ids, 'a', 'same']);
    expect(list.reads).toEqual([]);
    publish(1, Object.fromEntries(ids.map((id) => [id, 1])));
    list.show([...ids, 'a', 'same']);
    expect(list.reads.map((read) => read.id)).toEqual(['a', 'b', 'c', 'd']);
    list.reads[0]!.answer();
    list.reads[1]!.fail();
    await settle();
    expect(list.reads.map((read) => read.id)).toEqual(ids);
    for (const read of list.reads) read.answer();
    await settle();
    expect(list.applied.map(([id]) => id)).toEqual(['a', 'c', 'd', 'e', 'f']);
    list.show([...ids, 'added']);
    await settle();
    expect(list.reads.filter((read) => read.id === 'a')).toHaveLength(1);
  });
  it('reads a moved song under its new ID and hands it over under the shown one', async () => {
    publish(0);
    const list = setup(['old']);
    publish(1, { old: 1, new: 1 }, { old: 'new' });
    list.show(['old']);
    list.reads[0]!.answer(song('new'));
    await settle();
    expect(list.applied).toEqual([['old', 'new:new']]);
    list.show(['new']);
    await settle();
    expect(list.reads.map((read) => read.id)).toEqual(['new']);
    publish(2, { old: 1, new: 2 }, { old: 'new' });
    list.show(['old']);
    expect(list.reads.map((read) => read.id)).toEqual(['new', 'new']);
  });
  it('keeps the newest answer when two changes overlap', async () => {
    publish(0);
    const list = setup(['one']);
    publish(1, { one: 1 });
    list.show(['one']);
    publish(2, { one: 2 });
    list.show(['one']);
    list.reads[1]!.answer(song('one', 'newest'));
    await settle();
    list.reads[0]!.answer(song('one', 'older'));
    await settle();
    expect(list.applied).toEqual([['one', 'one:newest']]);
  });
  it('stops reading when the list closes', async () => {
    publish(0);
    const list = setup(['one']);
    publish(1, { one: 1 });
    list.show(['one']);
    list.unmount();
    expect(list.reads[0]!.signal.aborted).toBe(true);
    list.reads[0]!.answer();
    await settle();
    expect(list.applied).toEqual([]);
  });
  it('reads a song again when an older copy of it comes back', async () => {
    publish(0);
    const list = setup(['one']);
    publish(1, { one: 1, new: 1 }, { one: 'new' });
    list.show(['one']);
    list.reads[0]!.answer(song('new'));
    await settle();
    list.show(['new']);
    list.show(['other']);
    list.show(['one']);
    list.reads[1]!.answer(song('new'));
    await settle();
    expect(list.applied).toEqual([
      ['one', 'new:new'],
      ['one', 'new:new'],
    ]);
  });
  it('tries a failed read again a few times', async () => {
    vi.useFakeTimers();
    try {
      publish(0);
      const list = setup(['one']);
      publish(1, { one: 1 });
      list.show(['one']);
      for (let read = 0; read < 4; read++) {
        expect(list.reads).toHaveLength(read + 1);
        list.reads[read]!.fail();
        await act(() => vi.advanceTimersByTimeAsync(0));
        expect(list.reads).toHaveLength(read + 1);
        await act(() => vi.advanceTimersByTimeAsync(300_000));
      }
      expect(list.reads).toHaveLength(4);
      publish(2, { one: 2 });
      list.show(['one']);
      list.reads[4]!.fail();
      await act(() => vi.advanceTimersByTimeAsync(10_000));
      list.reads[5]!.answer();
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(list.applied).toEqual([['one', 'one:one']]);
    } finally {
      vi.useRealTimers();
    }
  });
});
