// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as metadata from '../src/metadata/MetadataSyncProvider';
import { useListSelection } from '../src/selection/list-selection';
import { SelectionProvider, useSelection } from '../src/selection/SelectionProvider';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** A page that shows `ids`; a new array stands for a list that was read or changed again. */
function makeSUT(initial: { ids: string[]; scope?: string; ready?: boolean }) {
  const hook = renderHook(
    ({ ids, scope = 'list', ready = true }: typeof initial) => {
      const songs = ids.map((id) => ({ id }));
      const list = useListSelection({
        scope,
        songs,
        reading: { key: 'page', data: ids, ready },
      });
      return { list, selection: useSelection() };
    },
    { initialProps: initial, wrapper: SelectionProvider },
  );
  return {
    show: hook.rerender,
    choose: (id: string) =>
      act(() => {
        const { list, selection } = hook.result.current;
        selection.dispatch({ type: 'toggle', item: { id, order: list.orderOf({ id })! } });
      }),
    continueAs: (scope: string, ids: string[]) =>
      act(() =>
        hook.result.current.list.continueAs(
          scope,
          ids.map((id) => ({ id })),
        ),
      ),
    chosen: () => hook.result.current.selection.state.items.map((item) => item.id),
  };
}

describe('selection of a listed page', () => {
  it('follows the list when songs leave it', () => {
    const page = makeSUT({ ids: ['a', 'b', 'c', 'd'] });
    page.choose('c');
    page.show({ ids: ['c', 'd'] });
    page.choose('d');
    expect(page.chosen()).toEqual(['c', 'd']);
  });

  it('follows the list when a line moves and the list gets a new scope', () => {
    const page = makeSUT({ ids: ['a', 'b'], scope: 'playlist@1' });
    page.choose('a');
    page.choose('b');
    page.continueAs('playlist@2', ['b', 'a']);
    page.show({ ids: ['b', 'a'], scope: 'playlist@2' });
    expect(page.chosen()).toEqual(['b', 'a']);
  });

  it('drops a song that moved once the list can be read again', () => {
    const client = {};
    const sync = vi.spyOn(metadata, 'useMetadataSync');
    const changes = (version: number) =>
      sync.mockReturnValue({ client, state: { version } } as never);
    changes(0);
    const page = makeSUT({ ids: ['a', 'b', 'c'] });
    page.choose('b');
    page.choose('c');
    changes(1);
    page.show({ ids: ['c', 'b'], ready: false });
    expect(page.chosen()).toEqual(['c', 'b']);
    page.show({ ids: ['c', 'b-moved'] });
    expect(page.chosen()).toEqual(['c']);
  });

  it('starts empty when the page shows another list', () => {
    const page = makeSUT({ ids: ['a'], scope: 'playlist@1' });
    page.choose('a');
    page.show({ ids: ['a'], scope: 'playlist@2' });
    expect(page.chosen()).toEqual([]);
  });
});
