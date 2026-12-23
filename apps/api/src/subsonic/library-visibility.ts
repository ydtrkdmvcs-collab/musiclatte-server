import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ManagementDatabase } from '../storage/database.js';
import type { SubsonicClient } from './client.js';
import { createExactPathLookup, ExactPathFailure } from './exact-path-lookup.js';
import { createScanCoordinator } from './scan-coordinator.js';

export interface LibraryVisibilityOptions {
  database: ManagementDatabase;
  scanClient: Pick<
    SubsonicClient,
    'getScanStatus' | 'startScan' | 'indexes' | 'registrationDirectory'
  >;
  clock(): number;
  /** How long one turn may take in all. */
  timeoutMs: number;
  pollMs: number;
  /** How long everybody leaves gonic alone after a turn that did not reach its goal. */
  retryMs: number;
  wait?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
}

/** The song at exactly this path, or `undefined` while gonic does not show it yet. */
export type FindSong = (
  library: { relativeRoot: string; musicFolderId: string },
  relativeFileKey: string,
) => Promise<string | undefined>;
/** Runs whenever gonic is idle and may show new files. Returns whether everything is done. */
export type Attempt = (find: FindSong) => Promise<boolean>;

/**
 * Makes files on disk visible in gonic. Only one turn on the whole server scans at a time; a turn
 * ends when its goal is reached, its time is over, or somebody else holds the scan.
 */
export function createLibraryVisibility(options: LibraryVisibilityOptions) {
  const { scanClient, timeoutMs, pollMs } = options;
  const coordinator = createScanCoordinator(options);
  const wait = options.wait ?? ((ms, signal) => delay(ms, undefined, { signal }));
  return {
    /** Whether a turn could scan now. Ask before taking work that needs it. */
    available: () => coordinator.available(),
    turn(input: {
      /** The error message when the time is over or the scan was taken away. */
      expired: string;
      signal?: AbortSignal | undefined;
      /** Throws when the caller no longer owns the work this turn is for. */
      assertClaim?: () => void;
    }) {
      const owner = randomUUID();
      const limit = AbortSignal.timeout(timeoutMs);
      const signal = input.signal ? AbortSignal.any([input.signal, limit]) : limit;
      const deadline = options.clock() + timeoutMs;
      let held = false;
      const assertOwned = () => {
        input.signal?.throwIfAborted();
        input.assertClaim?.();
        if (limit.aborted || options.clock() >= deadline || (held && !coordinator.owns(owner)))
          throw new Error(input.expired);
      };
      const look = async (attempt: Attempt) => {
        const lookup = createExactPathLookup(scanClient, { signal, assertOwned });
        return attempt(async (library, relativeFileKey) => {
          try {
            return await lookup(library, relativeFileKey);
          } catch (error) {
            if (error instanceof ExactPathFailure && error.code === 'registration_pending')
              return undefined;
            throw error;
          }
        });
      };
      /** A request that the time limit cut off failed because of the limit. */
      const limited = async <T>(work: () => Promise<T>) => {
        try {
          return await work();
        } catch (error) {
          if (limit.aborted && !input.signal?.aborted) throw new Error(input.expired);
          throw error;
        }
      };
      return {
        owner,
        signal,
        assertOwned,
        /** Takes the scan. The caller may do this inside the transaction that claims its work. */
        acquire() {
          held = coordinator.acquire(owner);
          return held;
        },
        /** One attempt with what gonic shows now, without a scan. */
        look: (attempt: Attempt) => limited(() => look(attempt)),
        /** Scans, unless gonic already does, and attempts until done. Needs the acquired scan. */
        scanUntil: (attempt: Attempt) =>
          limited(async () => {
            assertOwned();
            if (!(await scanClient.getScanStatus({ signal })).scanning) {
              assertOwned();
              await scanClient.startScan({ signal });
            }
            for (let round = 0; round <= Math.ceil(timeoutMs / pollMs); round++) {
              assertOwned();
              if (!(await scanClient.getScanStatus({ signal })).scanning && (await look(attempt)))
                return;
              await wait(Math.min(pollMs, Math.max(1, deadline - options.clock())), signal);
            }
            throw new Error(input.expired);
          }),
        /** Ends the turn. After a failure others wait before they scan again. */
        release(retry: boolean) {
          if (held) coordinator.release(owner, retry);
          held = false;
        },
      };
    },
  };
}
