import {
  mapOrganizationState,
  organizationStages,
  type OrganizationStateFacts,
  type OrganizationStatusItem,
  type OrganizationStage,
} from '@musiclatte/contracts';

export { organizationStages };
export type { OrganizationStage };
export type OrganizationRecoveryOwner = 'filesystem' | 'gonic' | 'references' | 'verification';
export const organizationPathDrivingFields = [
  'title',
  'album',
  'albumArtist',
  'artist',
  'trackNumber',
] as const;
export interface OrganizationState {
  stage: OrganizationStage;
  errorCode?: string | null;
  nextOwner?: OrganizationRecoveryOwner | null;
}

/** The four kinds of work an accepted organization needs, in the order the worker prefers them. */
export const organizationWorks = ['recover', 'register', 'references', 'move'] as const;
export type OrganizationWork = (typeof organizationWorks)[number];

interface StageRule {
  next?: OrganizationStage;
  work: OrganizationWork;
  /** Who recovers a failure here. `null`: nothing was moved yet, so the operation simply ends. */
  recovery: OrganizationRecoveryOwner | null;
  /** The stage is only held while its work runs; finding it unclaimed means the worker died. */
  running?: true;
}
/** Every stage rule lives here. Finished stages and `recovery_required` have none. */
const rules: Partial<Record<OrganizationStage, StageRule>> = {
  queued: { next: 'validating', work: 'move', recovery: null },
  validating: { next: 'references_captured', work: 'move', recovery: null },
  references_captured: { next: 'moving', work: 'move', recovery: null },
  moving: { next: 'moved', work: 'recover', recovery: 'filesystem', running: true },
  moved: { next: 'scanning', work: 'register', recovery: 'filesystem' },
  scanning: { next: 'rebound', work: 'register', recovery: 'gonic', running: true },
  rebound: { next: 'migrating_references', work: 'references', recovery: 'references' },
  migrating_references: {
    next: 'verifying',
    work: 'references',
    recovery: 'references',
    running: true,
  },
  verifying: { next: 'succeeded', work: 'references', recovery: 'verification', running: true },
};
const recoveryWork: Record<OrganizationRecoveryOwner, OrganizationWork> = {
  filesystem: 'recover',
  gonic: 'register',
  references: 'references',
  verification: 'references',
};

/** What the worker has to do next, or `null` when the operation is finished. */
export function organizationWorkFor(state: OrganizationState): OrganizationWork | null {
  if (state.stage === 'recovery_required')
    return state.nextOwner ? recoveryWork[state.nextOwner] : null;
  return rules[state.stage]?.work ?? null;
}

/** Whether the source file is still where it was accepted. */
export function organizationNotMoved(stage: OrganizationStage): boolean {
  return rules[stage]?.recovery === null;
}

export function advanceOrganizationState(
  state: OrganizationState,
  stage: OrganizationStage,
): OrganizationState {
  if (rules[state.stage]?.next !== stage) throw new Error('invalid_transition');
  return { stage, errorCode: null, nextOwner: null };
}

/** Takes back a stored move that was proven not to have touched the file. */
export function withdrawOrganizationMove(state: OrganizationState): OrganizationState {
  if (state.stage !== 'recovery_required' || state.nextOwner !== 'filesystem')
    throw new Error('invalid_transition');
  return { stage: 'references_captured', errorCode: null, nextOwner: null };
}

/** The state in which a new owner takes over work that nobody holds. */
export function claimOrganizationState(state: OrganizationState): OrganizationState {
  if (state.stage === 'queued') return advanceOrganizationState(state, 'validating');
  return rules[state.stage]?.running ? failOrganizationState(state, 'worker_interrupted') : state;
}

export function failOrganizationState(
  state: OrganizationState,
  errorCode: string,
): Required<OrganizationState> {
  if (state.stage === 'recovery_required' && state.nextOwner && errorCode)
    return { stage: 'recovery_required', errorCode, nextOwner: state.nextOwner };
  const rule = rules[state.stage];
  if (!errorCode || !rule) throw new Error('invalid_transition');
  if (!rule.recovery)
    return {
      stage: errorCode === 'destination_conflict' ? 'conflict' : 'failed',
      errorCode,
      nextOwner: null,
    };
  return { stage: 'recovery_required', errorCode, nextOwner: rule.recovery };
}

/** The state of an operation in a restored backup, where no worker and no grant is left. */
export function restoreOrganizationState(state: OrganizationState): OrganizationState {
  if (organizationWorkFor(state) === null || state.stage === 'recovery_required') return state;
  if (organizationNotMoved(state.stage)) return { ...state, stage: 'queued' };
  return failOrganizationState(state, organizationRestored);
}
/** Marks attempts and operations that a restore interrupted. */
export const organizationRestored = 'offline_restore';

/**
 * SQL for an operation that nobody can finish: only its owner may move the references, and the
 * grant to do so is gone. The file and its track are settled, so it no longer holds either.
 */
export const organizationAbandoned =
  "(stage='recovery_required' AND next_owner IN ('references','verification') AND error_code IS 'permission_changed' AND encrypted_job_grant IS NULL)";

/** Collapse private persistence facts into the bounded public organization-state contract. */
export function projectOrganizationState(
  facts: OrganizationStateFacts,
): Pick<OrganizationStatusItem, 'state' | 'reason'> {
  return mapOrganizationState(facts);
}
