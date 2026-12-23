import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '../../../tests/support/session-storage-harness.js';
import { SubsonicError } from '../src/subsonic/errors.js';
import { createLibraryVisibility } from '../src/subsonic/library-visibility.js';

let cleanup: (() => unknown) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

const library = { relativeRoot: 'music', musicFolderId: '0' };
const key = 'music/album/song.mp3';

/** Real scan lease; gonic is scripted per status request and shows the file from `visibleAt` on. */
async function setup() {
  const c = await createTestContext();
  cleanup = c.cleanup;
  const gonic = { now: 1_000, scanning: [] as boolean[], visibleAt: 0, scans: 0, copies: 1 };
  const visibility = createLibraryVisibility({
    database: c.db,
    clock: () => gonic.now,
    timeoutMs: 1_000,
    pollMs: 100,
    retryMs: 5_000,
    wait: async (ms) => {
      gonic.now += ms;
    },
    scanClient: {
      getScanStatus: async () => ({ scanning: gonic.scanning.shift() ?? false, count: 0 }),
      startScan: async () => {
        gonic.scans += 1;
        return { scanning: true, count: 0 };
      },
      indexes: async () => ({
        index: [{ name: 'M', artist: [{ id: 'root', name: 'music' }] }],
      }),
      registrationDirectory: async (id: string) => ({
        id,
        child:
          id === 'root'
            ? [{ id: 'album', name: 'album', isDir: true, path: '' }]
            : gonic.now >= gonic.visibleAt
              ? Array.from({ length: gonic.copies }, (_, n) => ({
                  id: `song-${n}`,
                  name: 'song',
                  isDir: false,
                  path: key,
                }))
              : [],
      }),
    } as never,
  });
  const turn = (signal?: AbortSignal) => visibility.turn({ expired: 'too_late', signal });
  const lease = () =>
    c.db.connection
      .prepare('SELECT owner,next_scan_at FROM registration_cycle WHERE singleton=1')
      .get();
  return { c, gonic, visibility, turn, lease };
}

describe('library visibility', () => {
  it('should scan once and wait until gonic shows the file', async () => {
    const s = await setup();
    s.gonic.scanning = [false, true, true];
    s.gonic.visibleAt = 1_500;
    const turn = s.turn();
    expect(turn.acquire()).toBe(true);
    const seen: (string | undefined)[] = [];
    await turn.scanUntil(async (find) => {
      seen.push(await find(library, key));
      return seen.at(-1) !== undefined;
    });
    turn.release(false);
    expect(s.gonic.scans).toBe(1);
    expect(seen).toEqual([undefined, undefined, undefined, 'song-0']);
    expect(s.lease()).toEqual({ owner: null, next_scan_at: 1_500 });
  });

  it('should use a scan that gonic is already running', async () => {
    const s = await setup();
    s.gonic.scanning = [true, true];
    const turn = s.turn();
    turn.acquire();
    await turn.scanUntil(async (find) => (await find(library, key)) !== undefined);
    expect(s.gonic.scans).toBe(0);
  });

  it('should look without scanning while another turn holds the scan', async () => {
    const s = await setup();
    const other = s.turn();
    other.acquire();
    expect(s.visibility.available()).toBe(false);
    const turn = s.turn();
    expect(turn.acquire()).toBe(false);
    expect(await turn.look(async (find) => (await find(library, key)) === 'song-0')).toBe(true);
    turn.release(true);
    expect(s.gonic.scans).toBe(0);
    expect(s.lease()).toMatchObject({ owner: other.owner });
  });

  it('should give up after its time and keep others away for a while', async () => {
    const s = await setup();
    s.gonic.visibleAt = Infinity;
    const turn = s.turn();
    turn.acquire();
    await expect(turn.scanUntil(async (find) => !!(await find(library, key)))).rejects.toThrow(
      'too_late',
    );
    turn.release(true);
    expect(s.visibility.available()).toBe(false);
    s.gonic.now += 5_000;
    expect(s.visibility.available()).toBe(true);
  });

  /** Another path with the same name, or two songs at one path, will not change by waiting. */
  it('should report an ambiguous path at once', async () => {
    const s = await setup();
    s.gonic.copies = 2;
    const turn = s.turn();
    turn.acquire();
    await expect(turn.scanUntil(async (find) => !!(await find(library, key)))).rejects.toThrow(
      'registration_ambiguous',
    );
    expect(s.gonic.now).toBe(1_000);
  });

  it('should stop when the scan was taken away and leave it to its new owner', async () => {
    const s = await setup();
    const turn = s.turn();
    turn.acquire();
    await expect(
      turn.scanUntil(async () => {
        s.c.db.connection.exec("UPDATE registration_cycle SET owner='other' WHERE singleton=1");
        turn.assertOwned();
        return true;
      }),
    ).rejects.toThrow('too_late');
    turn.release(true);
    expect(s.lease()).toMatchObject({ owner: 'other' });
  });

  it('should stop when the caller lost its work or stops', async () => {
    const s = await setup();
    const lost = s.visibility.turn({
      expired: 'too_late',
      assertClaim: () => {
        throw new Error('conflict');
      },
    });
    lost.acquire();
    await expect(lost.scanUntil(async () => true)).rejects.toThrow('conflict');
    lost.release(false);
    const controller = new AbortController();
    const stopped = s.turn(controller.signal);
    stopped.acquire();
    controller.abort();
    await expect(stopped.scanUntil(async () => true)).rejects.toMatchObject({ name: 'AbortError' });
    expect(s.gonic.scans).toBe(0);
  });

  it('should pass on an answer from gonic that is not about visibility', async () => {
    const s = await setup();
    const turn = s.turn();
    turn.acquire();
    await expect(
      turn.scanUntil(async () => {
        throw new SubsonicError('forbidden');
      }),
    ).rejects.toMatchObject({ kind: 'forbidden' });
  });
});
