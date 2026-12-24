import { useEffect, useRef } from 'react';
import { useSelection } from '../selection/SelectionProvider';
import type { SelectionItem } from '../selection/model';
import { useMetadataSync } from './MetadataSyncProvider';

/**
 * Keeps the selection in the order of a list that is read or changed again. Only a reading after a
 * song changed also removes the songs that the page lost; pagination changes nothing.
 */
export function useMetadataSelectionRebase({
  key,
  scope,
  data,
  items,
  ready,
}: {
  key: string;
  scope?: string;
  data: unknown;
  items: readonly SelectionItem[];
  ready: boolean;
}) {
  const metadata = useMetadataSync();
  const selection = useSelection();
  const previous = useRef<
    | {
        key: string;
        scope: string;
        data: unknown;
        items: readonly SelectionItem[];
        version: number;
        client: typeof metadata.client;
      }
    | undefined
  >(undefined);
  useEffect(() => {
    if (!scope || !data) return;
    const before = previous.current;
    if (!ready) {
      // The page could not be read again. It can still change its list, and which songs it lost is
      // left to the next reading.
      if (before?.key !== key || before.scope !== scope || before.data === data) return;
      previous.current = { ...before, data };
      if (selection.state.scopeKey === scope)
        selection.dispatch({ type: 'rebase', key: scope, order: items });
      return;
    }
    if (before?.data === data && before.key === key && before.client === metadata.client) return;
    previous.current = {
      key,
      scope,
      data,
      items,
      version: metadata.state.version,
      client: metadata.client,
    };
    if (
      !before ||
      before.key !== key ||
      before.client !== metadata.client ||
      selection.state.scopeKey !== before.scope
    )
      return;
    const songsChanged = before.version !== metadata.state.version;
    if (!songsChanged && before.scope !== scope) return;
    const currentIds = new Set(items.map((item) => item.id));
    selection.dispatch({ type: 'rebase', key: scope, order: items });
    if (!songsChanged) return;
    selection.dispatch({
      type: 'remove-applied',
      ids: before.items.filter((item) => !currentIds.has(item.id)).map((item) => item.id),
    });
  }, [
    key,
    scope,
    data,
    items,
    ready,
    metadata.client,
    metadata.state.version,
    selection.dispatch,
    selection.state.scopeKey,
  ]);
}
