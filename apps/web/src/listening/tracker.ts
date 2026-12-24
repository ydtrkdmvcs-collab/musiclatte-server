import { listeningThresholdMs, type ListeningEventInput } from '@musiclatte/contracts';
export interface ListeningSample {
  time: number;
  rate?: number;
  paused?: boolean;
  seeking?: boolean;
}

function newListeningEventId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

/** Passive interval accounting. All coordinates are absolute media seconds, including offset sources. */
export function createListeningTracker({
  emit,
  wallClock = Date.now,
  monotonic = () => performance.now(),
  eventId = newListeningEventId,
}: {
  emit(event: Readonly<ListeningEventInput>): void;
  wallClock?: () => number;
  monotonic?: () => number;
  eventId?: () => string;
}) {
  let current: {
    songId: string;
    duration: number | undefined;
    startedAt: number | null;
    intervals: [number, number][];
    sent: boolean;
  } | null = null;
  let active = false;
  let resumeAfterSeek = false;
  let previous: number | null = null;
  let tick = 0;
  function anchor(sample: ListeningSample) {
    previous = Number.isFinite(sample.time) && sample.time >= 0 ? sample.time : null;
    tick = monotonic();
  }
  function sampleProgress(sample: ListeningSample) {
    if (!current) return;
    const now = monotonic();
    const rate = sample.rate ?? 1;
    const delta = previous === null ? 0 : sample.time - previous;
    if (
      active &&
      previous !== null &&
      Number.isFinite(sample.time) &&
      delta > 0 &&
      Number.isFinite(rate) &&
      rate > 0 &&
      now >= tick &&
      delta * 1000 <= (now - tick) * rate + 100
    ) {
      let start = previous;
      let end = sample.time;
      const merged: [number, number][] = [];
      for (const interval of current.intervals) {
        if (interval[1] < start) merged.push(interval);
        else if (interval[0] > end) {
          merged.push([start, end]);
          start = interval[0];
          end = interval[1];
        } else {
          start = Math.min(start, interval[0]);
          end = Math.max(end, interval[1]);
        }
      }
      merged.push([start, end]);
      current.intervals = merged;
    }
    anchor(sample);
    if (current.startedAt === null || current.sent) return;
    const union = current.intervals.reduce((sum, [start, end]) => sum + (end - start) * 1000, 0);
    const listenedMs = Math.floor(Math.min(union, wallClock() - current.startedAt));
    if (listenedMs >= listeningThresholdMs(current.duration) && listenedMs > 0) {
      const event = Object.freeze({
        eventId: eventId(),
        songId: current.songId,
        startedAt: new Date(current.startedAt).toISOString(),
        qualifiedAt: new Date(wallClock()).toISOString(),
        listenedMs,
      });
      emit(event);
      current.sent = true;
    }
  }
  return {
    /** `duration` is the catalog's. The server judges by it, so no measured one may replace it. */
    start(songId: string, duration?: number) {
      current = {
        songId,
        duration,
        startedAt: null,
        intervals: [],
        sent: false,
      };
      active = false;
      resumeAfterSeek = false;
      previous = null;
    },
    /** The song that is heard has another ID now; what was heard of it still counts. */
    follow(songId: string) {
      if (current) current.songId = songId;
    },
    clear() {
      current = null;
      active = false;
      previous = null;
      resumeAfterSeek = false;
    },
    observe(type: string, sample: ListeningSample) {
      if (!current) return;
      if (type === 'playing') {
        if (current.startedAt === null) current.startedAt = wallClock();
        active = true;
        anchor(sample);
        return;
      }
      if (type === 'seeking') {
        resumeAfterSeek = resumeAfterSeek || active;
        active = false;
        anchor(sample);
        return;
      }
      if (type === 'seeked') {
        active = resumeAfterSeek && !sample.paused;
        resumeAfterSeek = false;
        anchor(sample);
        return;
      }
      if (type === 'timeupdate' || type === 'durationchange') {
        if (!sample.paused && !sample.seeking) sampleProgress(sample);
        else anchor(sample);
        return;
      }
      if (type === 'ratechange') {
        anchor(sample);
        return;
      }
      if (['pause', 'waiting', 'stalled', 'error', 'ended'].includes(type)) {
        sampleProgress(sample);
        active = false;
        anchor(sample);
        return;
      }
      if (type === 'loadstart' || type === 'emptied') {
        active = false;
        anchor(sample);
      }
    },
  };
}
