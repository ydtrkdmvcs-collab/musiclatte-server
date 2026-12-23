# Playback quality lifecycle

`createPlaybackSession` (`apps/web/src/player/session.ts`) owns the queue, the choice that is still
loading, play/pause intent and the source position. `PlayerProvider` keeps one Audio element alive,
gives the session its adapters (audio, plan and random requests, listening tracker) and passes its
snapshot to React. A rule about playback belongs in the session, where it is tested without React.

Two rules hold for every command:

- The newer choice wins. A song the user picks cancels a pending random request, a pending fetch
  and any other loading song; their late answers count for nothing.
- Changes made while a song is loading survive. Queue edits, shuffle, repeat and play/pause reach
  the pending song as well as the one being heard. The pending song names an item of the live queue,
  or brings the queue that will replace it.

A screen that must fetch a song before playing it uses `usePlayFrom()`, so the fetch counts as one
choice made at the press. Leaving the screen takes it back.

Optional quality selection has enabled, value and account scope. Missing/disabled capability keeps
the legacy synchronous URL path. Selection is read only when starting a new queue occurrence;
changing preference cannot reload audio.

Until a pending plan succeeds, active source, queue and position stay intact. The decoder accepts
only the exact same-origin stream path for the requested ID/profile and a coherent plan. Unknown
metadata/unsupported conversion remains an explicit reason; only already_small can transparently use
the already small original. Original recovery is an explicit context action. A refused choice of
another song keeps its notice until a newer choice; a refused retry of the current song leaves the
notice with that song, whose next source or failure replaces it.

The active source holds plan, integer offset and native restore position. Offset seeks clamp to
whole seconds below duration, reload the same Audio resource and preserve listening occurrence.
Logical time is offset+media.currentTime; plan duration remains the full duration. Rapid seeks
retain explicit playback intent even while the previous load temporarily pauses the element.
Native restore applies again after metadata when necessary. Playing or metadata readiness gates
old source timing events. The media element's `ended` event advances the queue even when the
verified plan duration differs from the encoded resource duration; media `error` remains the
failure boundary that preserves the current occurrence for explicit original recovery.

New occurrences start listening accounting; seeks/retries/original recovery retain its interval
union and event identity. MediaSession receives absolute position and the same seek callbacks.
Stream errors retain position and expose explicit original recovery; a bounded plan read detects
expired authentication. play() rejection generations retain the established concrete media-error
precedence. Unmount aborts plan/probe/random requests and clears the owned Audio source.
