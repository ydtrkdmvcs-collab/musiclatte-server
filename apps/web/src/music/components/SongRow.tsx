import type { ComponentProps, ReactNode } from 'react';
import type { MusicEntry } from '@musiclatte/contracts';
import type { Locale } from '../../i18n';
import { usePlayer } from '../../player/PlayerProvider';
import { useSelection } from '../../selection/SelectionProvider';
import { MusicRow } from './MusicRow';

/**
 * What the play button plays. A row is current when its song is. A `source` limits that to playback
 * started from this list, and a `position` with it to one line of a list that can repeat a song.
 */
type Playback =
  | { songs: readonly MusicEntry[]; position?: number; source?: never; onPlay?: never }
  | { songs: readonly MusicEntry[]; position?: number; source: string; onPlay?: never }
  /** For a page that must fetch the song first. */
  | { onPlay: () => void; songs?: never; position?: never; source?: never };

type SongRowProps = Playback & {
  song: MusicEntry;
  canStream: boolean;
  /** Place among the chosen songs. A page without song selection leaves it out. */
  selectionOrder?: number | undefined;
  context?: ReactNode;
  actions?: ReactNode;
  layout?: 'list' | 'tile';
  locale: Locale;
  base?: string;
  scope?: URLSearchParams;
};

/** A song line that follows the player, and the song selection where the page has one. */
export function SongRow({
  songs = [],
  position,
  source,
  onPlay,
  canStream,
  selectionOrder,
  ...presentation
}: SongRowProps) {
  const player = usePlayer();
  const { queue, current, status } = player.state;
  const row: ComponentProps<typeof MusicRow> = {
    ...presentation,
    songs,
    coverUrl: player.coverUrl,
    current:
      current?.id === presentation.song.id &&
      (source === undefined ||
        (queue?.source === source &&
          // Lines move when the list changes, so the place only tells copies of one song apart.
          (position === undefined ||
            queue.order[queue.position] === position ||
            songs.filter(({ id }) => id === presentation.song.id).length === 1))),
    playbackStatus: status,
    onPause: player.pause,
    onResume: player.resume,
  };
  if (canStream)
    row.onActivate = (activation) => {
      if (onPlay) onPlay();
      else
        player.activate({
          ...activation,
          ...(source === undefined ? {} : { source }),
          ...(position === undefined ? {} : { position }),
        });
    };
  return selectionOrder === undefined ? (
    <MusicRow {...row} />
  ) : (
    <SelectableRow {...row} order={selectionOrder} />
  );
}

function SelectableRow({ order, ...row }: ComponentProps<typeof MusicRow> & { order: number }) {
  const { state, dispatch } = useSelection();
  if (!state.active) return <MusicRow {...row} />;
  const { id } = row.song;
  return (
    <MusicRow
      {...row}
      selected={state.items.some((item) => item.id === id)}
      onSelect={() => dispatch({ type: 'toggle', item: { id, order } })}
    />
  );
}
