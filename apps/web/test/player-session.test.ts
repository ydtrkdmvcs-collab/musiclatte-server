import type { MusicEntry, PlaybackPlan, PlaybackQuality } from '@musiclatte/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPlaybackSession } from '../src/player/session';

/** Behaves like a media element: pausing and ending report themselves through events. */
class AudioFixture extends EventTarget {
  src = '';
  currentTime = 0;
  duration = 180;
  volume = 1;
  paused = true;
  ended = false;
  error = null;
  playbackRate = 1;
  load = vi.fn(() => {
    this.ended = false;
  });
  play = vi.fn(async () => {});
  pause = vi.fn(() => {
    if (this.paused) return;
    this.paused = true;
    this.emit('pause');
  });
  emit(type: string) {
    if (type === 'playing') this.paused = false;
    this.dispatchEvent(new Event(type));
  }
  playTo(seconds: number) {
    this.emit('playing');
    this.currentTime = seconds;
    this.emit('timeupdate');
  }
  end() {
    this.ended = true;
    this.paused = true;
    this.emit('pause');
    this.emit('ended');
  }
}

const song = (id: string): MusicEntry => ({ id, title: id, isDir: false, duration: 180 });
const songs = ['one', 'two', 'three', 'four'].map(song);
const economy = (id: string): PlaybackPlan => ({
  schemaVersion: 1,
  requestedQuality: 'economy',
  effectiveQuality: 'economy',
  seekMode: 'offset',
  durationSeconds: 180,
  streamPath: `/api/v1/media/songs/${id}/stream?quality=economy`,
});
const original = (id: string): PlaybackPlan => ({
  schemaVersion: 1,
  requestedQuality: 'original',
  effectiveQuality: 'original',
  seekMode: 'native',
  durationSeconds: 180,
  streamPath: `/api/v1/media/songs/${id}/stream?quality=original`,
});
const unsupported = (id: string): PlaybackPlan => ({
  ...original(id),
  requestedQuality: 'economy',
  reason: 'metadata_unknown',
});

interface Held<Value> {
  signal: AbortSignal;
  answer(value?: Value): Promise<void>;
  fail(): Promise<void>;
}
const settle = () => new Promise<void>((done) => setTimeout(done, 5));
function hold<Value>(signal: AbortSignal, list: Held<Value>[], fallback: Value): Promise<Value> {
  return new Promise((resolve, reject) => {
    list.push({
      signal,
      async answer(value = fallback) {
        resolve(value);
        await settle();
      },
      async fail() {
        reject(new Error('unavailable'));
        await settle();
      },
    });
  });
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

function setup(quality?: PlaybackQuality) {
  const audio = new AudioFixture();
  const plans: (Held<PlaybackPlan> & { id: string; quality: PlaybackQuality })[] = [];
  const randoms: Held<MusicEntry[]>[] = [];
  const listening = { start: vi.fn(), follow: vi.fn(), observe: vi.fn() };
  const session = createPlaybackSession({
    audio,
    mediaUrl: (route) => route,
    fetchPlan(id, requested, signal) {
      const list: Held<PlaybackPlan>[] = [];
      const answer = hold(signal, list, (requested === 'economy' ? economy : original)(id));
      plans.push({ ...list[0]!, id, quality: requested });
      return answer;
    },
    fetchRandom: (signal) => hold(signal, randoms, [song('random-one'), song('random-two')]),
    listening,
  });
  if (quality) session.setQuality({ enabled: true, value: quality, scope: 'account' });
  const disconnect = session.connect();
  cleanups.push(disconnect);
  return {
    audio,
    plans,
    randoms,
    listening,
    session,
    disconnect,
    state: () => session.getSnapshot().state,
    quality: () => session.getSnapshot().quality,
    queueIds: () => {
      const queue = session.getSnapshot().state.queue;
      return queue?.order.map((index) => queue.items[index]!.id);
    },
    activate: (id: string, list = songs) =>
      session.activate({ song: song(id), songs: list, source: 'fixture' }),
    /** Song "one" is heard and nothing is waiting. */
    async startPlaying(list = songs) {
      session.activate({ song: list[0]!, songs: list, source: 'fixture' });
      await plans.at(-1)?.answer();
      audio.playTo(1);
    },
  };
}

describe('the newer choice wins', () => {
  /** A random answer that arrives late belongs to an older choice. */
  it('should keep a song picked while random songs are loading', async () => {
    const sut = setup();
    void sut.session.playRandom();
    sut.activate('two');
    await sut.randoms[0]!.answer();

    expect(sut.state().current?.id).toBe('two');
    expect(sut.state().randomStatus).toBe('idle');
    expect(sut.randoms[0]!.signal.aborted).toBe(true);
  });

  /** Every way of choosing another song counts, not only activation from a list. */
  it.each(['next', 'previous', 'queue'] as const)(
    'should keep the song chosen with %s while random songs are loading',
    async (command) => {
      const sut = setup();
      sut.activate('two');
      sut.audio.playTo(1);
      void sut.session.playRandom();
      if (command === 'queue') sut.session.selectQueueSong(3);
      else sut.session[command]();
      await sut.randoms[0]!.answer();

      expect(sut.state().current?.id).toBe(
        { next: 'three', previous: 'one', queue: 'four' }[command],
      );
    },
  );

  /** Plan answers may arrive in any order. */
  it('should ignore the plan of a song that was replaced by a later pick', async () => {
    const sut = setup('economy');
    sut.activate('one');
    sut.activate('two');
    await sut.plans[1]!.answer();
    await sut.plans[0]!.answer();

    expect(sut.plans[0]!.signal.aborted).toBe(true);
    expect(sut.state().current?.id).toBe('two');
  });

  /** Random is the newest choice here, so it replaces a song that is still loading. */
  it('should let random songs replace an older pick that is still loading', async () => {
    const sut = setup('economy');
    sut.activate('one');
    void sut.session.playRandom();
    await sut.randoms[0]!.answer();
    await sut.plans[0]!.answer();
    await sut.plans[1]!.answer();

    expect(sut.state().current?.id).toBe('random-one');
  });

  /** The end of the old song is not a choice. */
  it('should play the picked song when the old song ends before its plan arrives', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.session.selectQueueSong(3);
    sut.audio.end();
    expect(sut.plans.map((plan) => plan.id)).toEqual(['one', 'four']);
    await sut.plans[1]!.answer();

    expect(sut.state().current?.id).toBe('four');
    expect(sut.audio.play).toHaveBeenCalledTimes(2);
  });

  /** The queue moves on by itself, yet random songs asked for earlier still replace it. */
  it('should not let the end of a song cancel random songs', async () => {
    const sut = setup();
    await sut.startPlaying();
    void sut.session.playRandom();
    sut.audio.end();
    expect(sut.state().current?.id).toBe('two');
    await sut.randoms[0]!.answer();

    expect(sut.state().current?.id).toBe('random-one');
  });
});

describe('changes made while a song is loading survive', () => {
  it('should load the next song paused when the listener paused meanwhile', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.session.next();
    sut.session.pause();
    await sut.plans[1]!.answer();

    expect(sut.state().current?.id).toBe('two');
    expect(sut.state().status).toBe('paused');
    expect(sut.audio.src).toContain('/two/');
    expect(sut.audio.play).toHaveBeenCalledTimes(1);

    sut.session.resume();
    expect(sut.audio.play).toHaveBeenCalledTimes(2);
  });

  it('should play the next song when pause was taken back before it loaded', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.session.next();
    sut.session.pause();
    sut.session.resume();
    expect(sut.audio.src).toContain('/one/');
    await sut.plans[1]!.answer();

    expect(sut.state().status).toBe('loading');
    expect(sut.audio.play).toHaveBeenCalledTimes(3);
  });

  it('should load random songs paused when the listener paused meanwhile', async () => {
    const sut = setup();
    await sut.startPlaying();
    void sut.session.playRandom();
    sut.session.pause();
    await sut.randoms[0]!.answer();

    expect(sut.state().current?.id).toBe('random-one');
    expect(sut.state().status).toBe('paused');
    expect(sut.audio.play).toHaveBeenCalledTimes(1);
  });

  /** Pressing play once the old song ran out waits for the pick instead of replaying the old song. */
  it('should keep the picked song when play is pressed after the old song ended', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.session.selectQueueSong(3);
    sut.audio.end();
    sut.session.resume();
    await sut.plans.at(-1)!.answer();

    expect(sut.plans.map((plan) => plan.id)).toEqual(['one', 'four']);
    expect(sut.state().current?.id).toBe('four');
  });

  it('should advance once per press of next', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.session.next();
    sut.session.next();
    await sut.plans.at(-1)!.answer();

    expect(sut.state().current?.id).toBe('three');
  });

  it('should return to the first song after next and previous', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.audio.playTo(37);
    sut.session.next();
    sut.session.previous();
    await sut.plans.at(-1)!.answer();

    expect(sut.state().current?.id).toBe('one');
    expect(sut.state().currentTime).toBe(0);
  });

  it('should keep repeat and added songs', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.session.next();
    sut.session.cycleRepeat();
    sut.session.appendSongs([song('added')]);
    await sut.plans[1]!.answer();

    expect(sut.state().current?.id).toBe('two');
    expect(sut.state().queue?.repeat).toBe('one');
    expect(sut.queueIds()).toEqual(['one', 'two', 'three', 'four', 'added']);
  });

  /** The pause between a refused economy plan and the explicit original choice. */
  it('should keep repeat and added songs until the original is requested', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.session.next();
    await sut.plans[1]!.answer(unsupported('two'));
    expect(sut.quality()).toMatchObject({ reason: 'metadata_unknown', canRetryOriginal: true });
    sut.session.cycleRepeat();
    sut.session.appendSongs([song('added')]);
    sut.session.retryOriginal();
    await sut.plans[2]!.answer();

    expect(sut.plans[2]!.quality).toBe('original');
    expect(sut.state().current?.id).toBe('two');
    expect(sut.state().queue?.repeat).toBe('one');
    expect(sut.queueIds()).toContain('added');
  });

  /** Next past the end means "stop at the last song", also for one that is still loading. */
  it('should load the last song paused when next is pressed past it', async () => {
    const sut = setup('economy');
    await sut.startPlaying(songs.slice(0, 2));
    sut.session.next();
    sut.session.next();
    expect(sut.audio.paused).toBe(true);
    await sut.plans[1]!.answer();

    expect(sut.state()).toMatchObject({ status: 'paused', currentTime: 0 });
    expect(sut.state().current?.id).toBe('two');
    expect(sut.audio.play).toHaveBeenCalledTimes(1);
  });

  it('should keep songs added before the first song has loaded', async () => {
    const sut = setup('economy');
    sut.activate('one');
    sut.session.appendSongs([song('added')]);
    await sut.plans[0]!.answer();

    expect(sut.state().current?.id).toBe('one');
    expect(sut.queueIds()).toEqual(['one', 'two', 'three', 'four', 'added']);
  });

  it('should keep refreshed song information in a list that is loading', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.activate('two');
    sut.session.refreshSong('two', { ...song('two'), title: 'Corrected' });
    await sut.plans[1]!.answer();

    expect(sut.state().current?.title).toBe('Corrected');
  });

  it('should shuffle around a song that is loading without skipping any other', async () => {
    const sut = setup('economy');
    vi.spyOn(Math, 'random').mockReturnValue(0);
    await sut.startPlaying();
    sut.session.selectQueueSong(3);
    sut.session.toggleShuffle();
    await sut.plans[1]!.answer();

    expect(sut.state().queue?.shuffled).toBe(true);
    expect(sut.state().queue?.position).toBe(1);
    expect(sut.queueIds()?.slice(0, 2)).toEqual(['one', 'four']);
    expect(new Set(sut.queueIds())).toEqual(new Set(['one', 'two', 'three', 'four']));
  });

  /** A list that is about to replace the queue receives the same edits the listener sees. */
  it('should carry repeat, shuffle and added songs into a new list', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.activate('other-two', [song('other-one'), song('other-two')]);
    sut.session.cycleRepeat();
    sut.session.toggleShuffle();
    sut.session.appendSongs([song('added')]);
    await sut.plans[1]!.answer();

    expect(sut.state().current?.id).toBe('other-two');
    expect(sut.state().queue).toMatchObject({ repeat: 'one', shuffled: true });
    expect(sut.queueIds()).toEqual(['other-two', 'other-one', 'added']);
  });

  it('should carry repeat and added songs into random songs', async () => {
    const sut = setup();
    await sut.startPlaying();
    void sut.session.playRandom();
    sut.session.cycleRepeat();
    sut.session.appendSongs([song('added')]);
    await sut.randoms[0]!.answer();

    expect(sut.state().queue?.repeat).toBe('one');
    expect(sut.queueIds()).toEqual(['random-one', 'random-two', 'added']);
  });

  it('should seek the song that is heard and keep the pick', async () => {
    const sut = setup('original');
    await sut.startPlaying();
    sut.session.next();
    sut.session.seek(30);
    expect(sut.audio.currentTime).toBe(30);
    expect(sut.state().current?.id).toBe('one');
    expect(sut.quality().resolving).toBe(true);
    await sut.plans[1]!.answer();

    expect(sut.state().current?.id).toBe('two');
    expect(sut.state().currentTime).toBe(0);
    expect(sut.quality()).toMatchObject({ resolving: false, reason: null, error: false });
  });

  it('should seek an economy song that is heard and keep the pick', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.session.next();
    sut.session.seek(90);
    expect(sut.audio.src).toContain('/one/stream?quality=economy&offset=90');
    expect(sut.quality().resolving).toBe(true);
    await sut.plans[1]!.answer();

    expect(sut.state().current?.id).toBe('two');
    expect(sut.quality().resolving).toBe(false);
  });

  /** The browser knows no length yet; the position restored afterwards is the newest one. */
  it('should keep a position chosen before the media metadata arrives', async () => {
    const sut = setup('original');
    sut.activate('one');
    await sut.plans[0]!.answer();
    sut.session.seek(42);
    sut.audio.emit('loadedmetadata');

    expect(sut.audio.currentTime).toBe(42);
  });
});

describe('a song that must be fetched first', () => {
  const selection = (id: string) => ({ song: song(id), songs: [song(id)], source: 'page' });

  it('should play the found song when nothing newer was chosen', async () => {
    const sut = setup();
    await sut.session.playFrom(async () => selection('found'));

    expect(sut.state().current?.id).toBe('found');
    expect(sut.audio.play).toHaveBeenCalledTimes(1);
  });

  it('should drop the found song and its late failure once another song was picked', async () => {
    const sut = setup();
    const finds: Held<ReturnType<typeof selection>>[] = [];
    const press = () => sut.session.playFrom((signal) => hold(signal, finds, selection('found')));
    const first = press();
    sut.activate('two');
    await finds[0]!.answer();
    await expect(first).resolves.toBeUndefined();
    const second = press();
    sut.session.next();
    await finds[1]!.fail();
    await expect(second).resolves.toBeUndefined();

    expect(finds.every((find) => find.signal.aborted)).toBe(true);
    expect(sut.state().current?.id).toBe('three');
  });

  it('should replace random songs asked for earlier', async () => {
    const sut = setup();
    void sut.session.playRandom();
    await sut.session.playFrom(async () => selection('found'));
    await sut.randoms[0]!.answer();

    expect(sut.state().current?.id).toBe('found');
    expect(sut.state().randomStatus).toBe('idle');
  });

  it('should report a failure to its page and stop when the page is left', async () => {
    const sut = setup();
    await sut.startPlaying();
    await expect(
      sut.session.playFrom(async () => {
        throw new Error('not_found');
      }),
    ).rejects.toThrow('not_found');

    const page = new AbortController();
    const finds: Held<ReturnType<typeof selection>>[] = [];
    const press = sut.session.playFrom(
      (signal) => hold(signal, finds, selection('found')),
      page.signal,
    );
    page.abort();
    await finds[0]!.answer();
    await press;
    expect(finds[0]!.signal.aborted).toBe(true);
    expect(sut.state().current?.id).toBe('one');
  });
});

describe('source position', () => {
  it('should rewind an economy song at the end of the queue', async () => {
    const sut = setup('economy');
    await sut.startPlaying([song('one')]);
    sut.session.seek(90);
    sut.audio.duration = 90;
    sut.audio.playTo(5);
    expect(sut.state().currentTime).toBe(95);
    sut.session.next();
    expect(sut.state()).toMatchObject({ currentTime: 0, duration: 180, status: 'paused' });
    const plays = sut.audio.play.mock.calls.length;

    sut.session.resume();
    expect(sut.audio.play).toHaveBeenCalledTimes(plays + 1);
    sut.audio.playTo(2);
    expect(sut.state()).toMatchObject({ currentTime: 2, duration: 180, status: 'playing' });
    expect(sut.audio.src).not.toContain('offset=90');
  });

  it('should stay paused when seeking after the end of the queue was reached', async () => {
    const sut = setup('economy');
    await sut.startPlaying([song('one')]);
    sut.session.next();
    const plays = sut.audio.play.mock.calls.length;
    sut.session.seek(20);

    expect(sut.state()).toMatchObject({ currentTime: 20, status: 'paused' });
    expect(sut.audio.play).toHaveBeenCalledTimes(plays);
  });
});

describe('documented behaviour', () => {
  it('should keep the old song playing until the new plan succeeds', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.audio.playTo(37);
    sut.session.next();
    expect(sut.audio.src).toContain('/one/');
    expect(sut.state()).toMatchObject({ status: 'playing', currentTime: 37 });
    await sut.plans[1]!.fail();

    expect(sut.audio.src).toContain('/one/');
    expect(sut.state()).toMatchObject({ status: 'playing', currentTime: 37 });
    expect(sut.state().current?.id).toBe('one');
    expect(sut.quality()).toMatchObject({ resolving: false, error: true, canRetryOriginal: true });
  });

  /** The song goes on, so what is said about it must follow the song and not the refused retry. */
  it('should drop the notice of a refused original retry once the song plays again', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.audio.emit('error');
    await settle();
    expect(sut.quality().canRetryOriginal).toBe(true);
    sut.session.retryOriginal();
    await sut.plans.at(-1)!.fail();
    expect(sut.quality()).toMatchObject({ resolving: false, error: true });

    sut.session.seek(20);
    sut.audio.emit('playing');
    expect(sut.quality()).toMatchObject({ error: false, canRetryOriginal: false });
    sut.audio.emit('error');
    await settle();
    expect(sut.quality().canRetryOriginal).toBe(true);
  });

  it('should keep offering the original of a broken song when a later choice offers nothing', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.session.setQuality({ enabled: true, value: 'original', scope: 'account' });
    sut.session.next();
    await sut.plans.at(-1)!.fail();
    expect(sut.quality()).toMatchObject({ error: true, canRetryOriginal: false });
    sut.audio.emit('error');
    expect(sut.quality().canRetryOriginal).toBe(true);
    sut.session.retryOriginal();
    expect(sut.plans.at(-1)).toMatchObject({ id: 'one', quality: 'original' });
  });

  it('should keep the recovery offer of a broken last song when next is pressed', async () => {
    const sut = setup('economy');
    await sut.startPlaying(songs.slice(0, 1));
    sut.audio.emit('error');
    sut.session.next();
    expect(sut.state().error).toBe('media_unavailable');
    expect(sut.quality().canRetryOriginal).toBe(true);
    sut.session.resume();
    sut.audio.emit('playing');
    expect(sut.quality()).toMatchObject({ error: false, canRetryOriginal: false });
  });

  /** Without a quality choice, play() stays inside the click that asked for it. */
  it('should call play synchronously when no plan is needed', () => {
    const sut = setup();
    sut.activate('one');
    expect(sut.audio.play).toHaveBeenCalledTimes(1);
    sut.session.next();
    expect(sut.audio.play).toHaveBeenCalledTimes(2);
  });

  /** The server judges a listen by the catalog duration; the browser's own measurement differs. */
  it('should report the newest catalog duration, or none when the catalog has none', async () => {
    const planned = setup('economy');
    await planned.startPlaying([{ ...song('one'), duration: 240 }]);
    expect(planned.listening.start.mock.calls).toEqual([['one', 180]]);

    const bare = setup();
    await bare.startPlaying([{ id: 'bare', title: 'bare', isDir: false }]);
    expect(bare.listening.start.mock.calls).toEqual([['bare', undefined]]);
  });

  /** A new song is one listening occurrence; moving and retrying inside it are not. */
  it('should start one listening occurrence per song across seek and retry', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.session.seek(37);
    sut.audio.emit('playing');
    sut.audio.emit('error');
    sut.session.resume();
    sut.audio.emit('error');
    sut.session.retryOriginal();
    sut.session.seek(60);
    await sut.plans.at(-1)!.answer();
    expect(sut.audio.src).toContain('quality=original');
    expect(sut.audio.currentTime).toBe(60);
    expect(sut.listening.start.mock.calls).toEqual([['one', 180]]);

    sut.session.next();
    await sut.plans.at(-1)!.answer();
    expect(sut.listening.start).toHaveBeenLastCalledWith('two', 180);
    expect(sut.listening.start).toHaveBeenCalledTimes(2);
  });

  it('should drop waiting songs of another account but not of a first quality choice', async () => {
    const sut = setup();
    void sut.session.playRandom();
    sut.session.setQuality({ enabled: true, value: 'economy', scope: 'first' });
    expect(sut.randoms[0]!.signal.aborted).toBe(false);
    await sut.randoms[0]!.answer();
    expect(sut.quality().resolving).toBe(true);
    void sut.session.playRandom();
    sut.session.setQuality({ enabled: true, value: 'economy', scope: 'second' });
    await sut.plans[0]!.answer();
    await sut.randoms[1]!.answer();

    expect(sut.plans[0]!.signal.aborted).toBe(true);
    expect(sut.randoms[1]!.signal.aborted).toBe(true);
    expect(sut.quality().resolving).toBe(false);
    expect(sut.state()).toMatchObject({ current: null, randomStatus: 'idle' });
  });

  /** An answer that an unmounted page still holds must not start audio again. */
  it('should ignore commands after it was disconnected and work again when reconnected', async () => {
    const sut = setup();
    sut.disconnect();
    sut.activate('one');
    void sut.session.playRandom();
    expect(sut.audio.src).toBe('');
    expect(sut.randoms).toHaveLength(0);

    cleanups.push(sut.session.connect());
    await sut.startPlaying();
    expect(sut.state().status).toBe('playing');
  });

  it('should stop audio and cancel every request when it is disconnected', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.session.next();
    void sut.session.playRandom();
    sut.disconnect();
    await sut.plans[1]!.answer();
    await sut.randoms[0]!.answer();

    expect(sut.plans[1]!.signal.aborted).toBe(true);
    expect(sut.randoms[0]!.signal.aborted).toBe(true);
    expect(sut.audio.src).toBe('');
    expect(sut.audio.paused).toBe(true);
    expect(sut.audio.play).toHaveBeenCalledTimes(1);
  });
});

/** Organizing moves the file, and gonic then knows the same song only under another ID. */
describe('a song that moved while it is in the queue', () => {
  const moved = { ...song('moved'), title: 'one' };

  it('should go on playing and stay the current song', async () => {
    const sut = setup();
    await sut.startPlaying();
    const { src } = sut.audio;
    sut.session.refreshSong('one', moved);
    expect(sut.state()).toMatchObject({ status: 'playing', currentTime: 1 });
    expect(sut.state().current?.id).toBe('moved');
    expect(sut.queueIds()).toEqual(['moved', 'two', 'three', 'four']);
    expect(sut.audio.src).toBe(src);
    expect(sut.audio.load).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, 'original', 'economy'] as const)(
    'should resume from the same position with quality %s',
    async (quality) => {
      const sut = setup(quality);
      await sut.startPlaying();
      const position = sut.state().currentTime;
      sut.session.pause();
      sut.session.refreshSong('one', moved);
      sut.session.resume();
      expect(sut.audio.src).toContain('/songs/moved/stream');
      expect(sut.state().currentTime).toBe(position);
      expect(sut.listening.start).toHaveBeenCalledTimes(1);
    },
  );

  it('should continue when the old stream breaks', async () => {
    const sut = setup();
    await sut.startPlaying();
    sut.audio.playTo(42);
    sut.session.refreshSong('one', moved);
    sut.audio.emit('error');
    expect(sut.audio.src).toContain('/songs/moved/stream');
    expect(sut.state()).toMatchObject({ status: 'loading', currentTime: 42, error: null });
    sut.audio.emit('error');
    expect(sut.state().status).toBe('error');
    expect(sut.audio.load).toHaveBeenCalledTimes(2);
  });

  /** The news may come much later, for example when a hidden tab is opened again. */
  it('should leave a broken song to the listener and then continue where it stopped', async () => {
    const sut = setup();
    await sut.startPlaying();
    sut.audio.playTo(42);
    sut.audio.emit('error');
    sut.audio.play.mockClear();
    sut.session.refreshSong('one', moved);
    expect(sut.state().status).toBe('error');
    expect(sut.audio.play).not.toHaveBeenCalled();
    sut.session.resume();
    expect(sut.audio.src).toContain('/songs/moved/stream');
    expect(sut.state()).toMatchObject({ status: 'loading', currentTime: 42 });
  });

  it('should record the listening under the new ID', async () => {
    const sut = setup();
    await sut.startPlaying();
    sut.session.refreshSong('two', { ...song('two'), id: 'other' });
    expect(sut.listening.follow).not.toHaveBeenCalled();
    sut.session.refreshSong('one', moved);
    expect(sut.listening.follow.mock.calls).toEqual([['moved']]);
  });

  it('should ask again for the plan of a chosen song that moves while it loads', async () => {
    const sut = setup('economy');
    await sut.startPlaying();
    sut.activate('two');
    sut.session.refreshSong('two', { ...song('two'), id: 'moved' });
    expect(sut.plans[1]!.signal.aborted).toBe(true);
    await sut.plans[2]!.answer();
    expect(sut.plans[2]!.id).toBe('moved');
    expect(sut.audio.src).toContain('/songs/moved/stream');
    expect(sut.state().current?.id).toBe('moved');
  });
});
