import {
  engineFailureCodes,
  type EngineFailure,
  type createEngineRepository,
} from '../storage/engine-repository.js';
import { retryOnContention } from '../storage/sqlite-contention.js';
import type { EngineCandidate, EngineStore } from './engine-store.js';
import type { EngineUpdater } from './updater.js';

export function engineFailure(error: unknown, fallback: EngineFailure): EngineFailure {
  return error instanceof Error && engineFailureCodes.some((code) => code === error.message)
    ? (error.message as EngineFailure)
    : fallback;
}
/** The caller owns scheduling/timer lifetime; persisted claims collapse missed intervals to one attempt. */
export function createEngineScheduler(options: {
  repository: ReturnType<typeof createEngineRepository>;
  store: EngineStore;
  updater: EngineUpdater;
}) {
  const { repository, store, updater } = options;
  return {
    async checkDue(signal?: AbortSignal): Promise<boolean> {
      signal?.throwIfAborted();
      const token = repository.claim('check');
      if (!token) return false;
      let candidate: EngineCandidate | null = null;
      let retained = false;
      try {
        const pointer = store.readPointer();
        if (!pointer) throw new Error('invalid_executable');
        candidate = await updater.prepareCandidate(pointer.active, signal);
        const found = candidate;
        repository.assertOwned(token);
        // Losing a result would leave the engine in `checking` until the next daily check.
        await retryOnContention(() => repository.finishCheck(token, found ?? undefined));
        retained = found !== null;
        return true;
      } catch (error) {
        const code = engineFailure(error, 'update_failed');
        // A stale process may clean only its own candidate; it cannot publish a result.
        repository.assertOwned(token);
        await retryOnContention(() =>
          repository.fail(
            token,
            code === 'update_failed' ? 'update_failed' : 'validation_failed',
            code,
          ),
        );
        return true;
      } finally {
        try {
          if (candidate && !retained) store.removeCandidate(candidate.key);
        } finally {
          await retryOnContention(() => repository.unlock(token));
        }
      }
    },
  };
}
