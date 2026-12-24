import { useCallback, useEffect, useRef } from 'react';
import { useMetadataSync } from '../metadata/MetadataSyncProvider';
import { useMetadataSelectionRebase } from '../metadata/selection';
import type { SelectionItem } from './model';
import { useSelection } from './SelectionProvider';

type ListedSong = { id: string };

const inOrder = (songs: readonly ListedSong[], first = 0): SelectionItem[] =>
  songs.map(({ id }, index) => ({ id, order: first + index }));

/**
 * Connects a page that lists songs to the song selection. The page names its scope and gives the
 * songs in the order it shows them; "select page" and the single lines take their order from that
 * one list. Another scope starts an empty selection, and leaving the page or changing the account
 * ends it.
 */
export function useListSelection({
  scope,
  songs,
  first = 0,
  reading,
}: {
  /** Left out while the page has no list to choose from. */
  scope: string | undefined;
  songs: readonly ListedSong[];
  /** Place of the first song when the page shows a later part of a longer list. */
  first?: number;
  /**
   * How the page reads its list. New `data` of the same `key` reorders the selection, and drops the
   * songs that this page lost when a song changed. A page that leaves it out calls `continueAs`.
   */
  reading?: { key: string; data: unknown; ready: boolean };
}) {
  const { client } = useMetadataSync();
  const { state, dispatch } = useSelection();
  const pageItems = inOrder(songs, first);
  useMetadataSelectionRebase({
    key: reading?.key ?? '',
    ...(scope ? { scope } : {}),
    data: reading?.data,
    items: pageItems,
    ready: reading?.ready ?? false,
  });

  const last = useRef(scope);
  useEffect(() => {
    last.current = scope;
    dispatch({ type: 'scope', ...(scope ? { key: scope } : {}) });
  }, [dispatch, scope, client]);
  useEffect(
    () => () => {
      if (last.current) dispatch({ type: 'leave', key: last.current });
    },
    [dispatch, client],
  );

  /** Keeps the selection when the page itself replaces its list by one with another scope. */
  const continueAs = useCallback(
    (next: string, songs: readonly ListedSong[], gone: readonly string[] = []) => {
      last.current = next;
      dispatch({ type: 'rebase', key: next, order: inOrder(songs) });
      if (gone.length) dispatch({ type: 'remove-applied', ids: gone });
    },
    [dispatch],
  );

  // A song that is listed twice is chosen once, at its first line.
  const orders = new Map<string, number>();
  if (scope) for (const { id, order } of pageItems) if (!orders.has(id)) orders.set(id, order);
  return {
    active: state.active,
    pageItems,
    orderOf: (song: ListedSong) => orders.get(song.id),
    continueAs,
  };
}
