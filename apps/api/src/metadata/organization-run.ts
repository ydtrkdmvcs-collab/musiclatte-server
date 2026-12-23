import type {
  createOrganizationRepository,
  OrganizationClaim,
} from '../storage/organization-repository.js';
import { retryOnContention, transientSqliteContention } from '../storage/sqlite-contention.js';
import { isUpstreamOutage } from '../subsonic/errors.js';
import type { OrganizationWork } from './organization-state.js';

type Step = (claim: OrganizationClaim, signal: AbortSignal) => Promise<unknown>;

const unanswered = new Set([
  'file_busy',
  'file_conflict',
  'helper_unavailable',
  'process_aborted',
  'worker_interrupted',
]);
/** The step learned nothing about the file or its owner; the same step may succeed later. */
const learnedNothing = (error: unknown) =>
  isUpstreamOutage(error) ||
  transientSqliteContention(error) ||
  (error instanceof Error && unanswered.has(error.message));

/**
 * Carries accepted organizations forward, one step per call. A step only does its work and throws;
 * what a failure means, who continues and when is decided here and in the stored stage.
 */
export function createOrganizationRun(options: {
  repository: Pick<ReturnType<typeof createOrganizationRepository>, 'claimNext' | 'renew' | 'fail'>;
  workerId: string;
  leaseDurationMs: number;
  /** Listed in order of preference: finish what already moved before moving another file. */
  steps: Partial<Record<OrganizationWork, Step>>;
  /** Whether a step could do something now. Work that has to wait is not an attempt. */
  ready?(work: OrganizationWork): boolean;
}) {
  const { repository, steps } = options;
  const works = (['recover', 'register', 'references', 'move'] as const).filter(
    (work) => steps[work],
  );
  return {
    /** Whether there was anything to do. */
    async advance(signal: AbortSignal): Promise<boolean> {
      if (signal.aborted) return false;
      const claim = repository.claimNext({
        workerId: options.workerId,
        leaseDurationMs: options.leaseDurationMs,
        works: works.filter((work) => options.ready?.(work) ?? true),
      });
      if (!claim) return false;
      const renewal = setInterval(
        () => {
          try {
            repository.renew(claim, options.leaseDurationMs);
          } catch {
            // The next renewal tries again; a lease that is really lost stops every later write.
          }
        },
        Math.max(1, Math.floor(options.leaseDurationMs / 3)),
      );
      try {
        await steps[claim.work]!(claim, signal);
      } catch (cause) {
        const errorCode =
          cause instanceof Error && /^[a-z][a-z0-9_]{0,63}$/.test(cause.message)
            ? cause.message
            : 'worker_interrupted';
        const wait = learnedNothing(cause) || signal.aborted;
        await retryOnContention(() => repository.fail({ ...claim, errorCode, wait })).catch(() => {
          // Another owner has the operation, or it stays leased until this claim expires.
        });
      } finally {
        clearInterval(renewal);
      }
      return true;
    },
  };
}
