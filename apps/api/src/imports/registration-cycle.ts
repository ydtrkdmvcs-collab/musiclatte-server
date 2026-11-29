import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ManagementDatabase } from '../storage/database.js';
import type { SubsonicClient } from '../subsonic/client.js';
import {
  createExactPathLookup,
  ExactPathFailure,
  type PathFailure,
} from '../subsonic/exact-path-lookup.js';
import { createScanCoordinator } from '../subsonic/scan-coordinator.js';
import { validateRelativeKey } from './policy.js';

export interface RegistrationCycleOptions {
  database: ManagementDatabase;
  /** A fixed worker credential, independent of the user's session. */
  scanClient: Pick<
    SubsonicClient,
    'getScanStatus' | 'startScan' | 'indexes' | 'registrationDirectory'
  >;
  libraries: readonly { id: string; musicFolderId: string; relativeRoot: string }[];
  clock(): number;
  pollMs?: number;
  timeoutMs?: number;
  retryMs?: number;
  wait?: (ms: number, signal: AbortSignal) => Promise<void>;
}
type Failure =
  | PathFailure
  | 'registration_conflict'
  | 'registration_timeout'
  | 'registration_cancelled'
  | 'registration_upstream';
export class RegistrationFailure extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}
interface Target {
  libraryId: string;
  relativeFileKey: string;
  attempt: number;
}
export interface RegistrationWorkSource<T extends Target> {
  claim(lease: {
    owner: string;
    at: number;
    durationMs: number;
    initialRetryAt: number;
    acquire(): boolean;
  }): T[];
  complete(target: T, songId: string, owner: string, assertOwned: () => void): void | Promise<void>;
  retry(target: T, owner: string, failure: Failure, nextAttemptAt: number): void;
}

/** One bounded visibility cycle. Each source claims and commits its own durable work. */
export function createRegistrationCycle(
  options: RegistrationCycleOptions,
  source: 'registration' | 'external_registration',
) {
  const { database, scanClient } = options;
  const timeout = options.timeoutMs ?? 120_000;
  const poll = options.pollMs ?? 1000;
  const retry = options.retryMs ?? 30_000;
  const configError = 'invalid_' + source + '_config';
  for (const ms of [timeout, poll, retry])
    if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 3_600_000) throw new Error(configError);
  if (poll > timeout) throw new Error(configError);
  const libraries = new Map(
    options.libraries.map((library) => {
      validateRelativeKey(library.relativeRoot);
      if (!library.id || !library.musicFolderId) throw new Error(configError);
      return [library.id, { ...library }] as const;
    }),
  );
  if (libraries.size !== options.libraries.length) throw new Error(configError);
  const now = () => {
    const at = options.clock();
    if (!Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(at + 10_000_000))
      throw new Error('invalid_' + source + '_clock');
    return at;
  };
  const coordinator = createScanCoordinator({
    database,
    clock: now,
    timeoutMs: timeout,
    retryMs: retry,
  });
  const wait = options.wait ?? ((ms, signal) => delay(ms, undefined, { signal }));

  async function run<T extends Target>(
    work: RegistrationWorkSource<T>,
    external?: AbortSignal,
  ): Promise<T[]> {
    if (external?.aborted || !coordinator.available()) return [];
    const owner = randomUUID();
    const at = now();
    const durationMs = timeout + 1000;
    let acquired = false;
    const acquire = () => {
      acquired = coordinator.acquire(owner);
      return acquired;
    };
    const pending = new Map<T, Failure | undefined>();
    try {
      const items = work.claim({
        owner,
        at,
        durationMs,
        initialRetryAt: at + durationMs + retry,
        acquire,
      });
      if (!items.length) return [];
      for (const item of items) pending.set(item, undefined);
      const controller = new AbortController();
      const signal = external ? AbortSignal.any([external, controller.signal]) : controller.signal;
      const deadline = now() + timeout;
      const assertOwned = () => {
        signal.throwIfAborted();
        if (now() >= deadline || !coordinator.owns(owner))
          throw new RegistrationFailure('registration_timeout');
      };
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        assertOwned();
        if (!(await scanClient.getScanStatus({ signal })).scanning) {
          assertOwned();
          await scanClient.startScan({ signal });
        }
        for (let round = 0; pending.size && round <= Math.ceil(timeout / poll); round++) {
          assertOwned();
          if (!(await scanClient.getScanStatus({ signal })).scanning) {
            const lookup = createExactPathLookup(scanClient, { signal, assertOwned });
            for (const item of pending.keys()) {
              try {
                assertOwned();
                const library = libraries.get(item.libraryId);
                if (!library) throw new RegistrationFailure('registration_path');
                const songId = await lookup(library, item.relativeFileKey);
                assertOwned();
                await work.complete(item, songId, owner, assertOwned);
                pending.delete(item);
              } catch (error) {
                pending.set(
                  item,
                  error instanceof RegistrationFailure || error instanceof ExactPathFailure
                    ? error.code
                    : 'registration_upstream',
                );
              }
            }
          }
          if (pending.size) await wait(Math.min(poll, Math.max(1, deadline - now())), signal);
        }
      } catch (error) {
        const code = external?.aborted
          ? 'registration_cancelled'
          : signal.aborted || now() >= deadline
            ? 'registration_timeout'
            : error instanceof RegistrationFailure
              ? error.code
              : 'registration_upstream';
        for (const [item, failure] of pending) if (!failure) pending.set(item, code);
      } finally {
        clearTimeout(timer);
      }
      return items;
    } finally {
      if (acquired)
        database.transaction(() => {
          const ended = now();
          for (const [item, failure] of pending) {
            const backoff = Math.min(3_600_000, retry * 2 ** Math.min(7, item.attempt - 1));
            work.retry(item, owner, failure ?? 'registration_timeout', ended + backoff);
          }
          coordinator.release(owner, pending.size > 0);
        });
    }
  }
  return { run, now };
}
