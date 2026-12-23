import { createHash } from 'node:crypto';
import type { OrganizationSelectionSource, OrganizationStatusItem } from '@musiclatte/contracts';

/**
 * How one song moves through ID3 organization. This is the only module that reads combinations of an
 * item's fields: which command may run on it, which IDs that command uses, what its result changes,
 * and which stored combinations are valid. The journal stores the item; the client asks for a plan.
 */

export const id3OrganizationBatchItemStates = [
  'pending',
  'researching',
  'metadata_accepted',
  'organization_accepted',
  'succeeded',
  'skipped',
  'blocked',
  'already_organized',
  'deferred_processing',
  'deferred_attention',
  'blocked_identity',
] as const;
export type Id3OrganizationBatchItemState = (typeof id3OrganizationBatchItemStates)[number];
export type Id3OrganizationMetadataStepKind = 'required' | 'optional';

export const id3OrganizationBatchSkipReasons = [
  'ambiguous_release',
  'official_evidence_missing',
  'unsupported_format',
  'metadata_incomplete',
  'destination_conflict',
] as const;
export type Id3OrganizationBatchSkipReason = (typeof id3OrganizationBatchSkipReasons)[number];

/** Outcomes of a sweep's live check. They end a song that this journal never worked on. */
export const id3OrganizationSweepOutcomes = [
  'already_organized',
  'deferred_processing',
  'deferred_attention',
  'blocked_identity',
] as const;
export type Id3OrganizationSweepOutcome = (typeof id3OrganizationSweepOutcomes)[number];

export interface Id3OrganizationMetadataStep {
  operationId: string;
  jobId: string | null;
  resultRevision: string | null;
  serverStage: string | null;
}

export interface Id3OrganizationBatchItem {
  mediaLinkId?: string;
  trackId: string;
  title: string;
  artist: string | null;
  album: string | null;
  occurrenceIndexes: number[];
  state: Id3OrganizationBatchItemState;
  errorCode: string | null;
  operations: { cover: string; organization: string };
  coverUploadId: string | null;
  metadataSteps: Record<Id3OrganizationMetadataStepKind, Id3OrganizationMetadataStep>;
  organizationJobId: string | null;
  newTrackId: string | null;
  serverStage: string | null;
}

export type Id3OrganizationSource =
  OrganizationSelectionSource | { kind: 'unorganized'; selectionId: string };

export type Id3OrganizationMetadataResult = {
  step?: Id3OrganizationMetadataStepKind;
  jobId: string;
  resultRevision: string | null;
  serverStage: string;
};
export type Id3OrganizationJobResult = {
  jobId: string;
  newTrackId: string | null;
  serverStage: string;
};

type Item = Id3OrganizationBatchItem;

function requireRule(allowed: boolean, code: 'journal_binding' | 'journal_transition') {
  if (!allowed) throw new Error(`client_failed:${code}`);
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// What a combination of fields means.

export const terminalId3OrganizationBatchState = (state: Id3OrganizationBatchItemState) =>
  !['pending', 'researching', 'metadata_accepted', 'organization_accepted'].includes(state);

const hasMetadata = (item: Item) =>
  Object.values(item.metadataSteps).some(({ jobId }) => jobId !== null);
const settled = (step: Id3OrganizationMetadataStep) =>
  step.serverStage === 'succeeded' && step.resultRevision !== null;
/** The last submitted step decides the revision that organization uses. */
const finalStep = ({ metadataSteps: { required, optional } }: Item) =>
  optional.jobId !== null ? optional : required;
/** Gonic may show the old album until the move, so a saved but reflecting result is usable. */
const canOrganize = (step: Id3OrganizationMetadataStep) =>
  step.resultRevision !== null && ['succeeded', 'reflecting'].includes(step.serverStage ?? '');
/** The optional step builds on a verified required result. */
const requiredAllowsOptional = ({ metadataSteps: { required } }: Item) =>
  required.jobId === null || settled(required);
const notOrganized = (item: Item) =>
  item.organizationJobId === null && item.newTrackId === null && item.serverStage === null;
const awaitingOrganization = (item: Item) =>
  hasMetadata(item) && canOrganize(finalStep(item)) && notOrganized(item);
/** Nothing on the server depends on this song: an uploaded cover alone expires unused. */
const unsubmitted = (item: Item) => !hasMetadata(item) && item.organizationJobId === null;
const untouched = (item: Item) => unsubmitted(item) && item.coverUploadId === null;
export const id3OrganizationJobEnded = (stage: string | null) =>
  stage === 'failed' || stage === 'conflict';
/**
 * The worker never resumes a metadata job at `recovery_required`. The server keeps later work off
 * the file while its bytes are uncertain, so this song may end. A half-moved file is different.
 */
export const id3MetadataJobEnded = (stage: string | null) =>
  id3OrganizationJobEnded(stage) || stage === 'recovery_required';

/** Whether a stored item is a combination that this module can have produced. */
export function validId3OrganizationItem(item: Item, source: Id3OrganizationSource) {
  if (item.metadataSteps.optional.jobId !== null && !requiredAllowsOptional(item)) return false;
  const sweepOutcome = id3OrganizationSweepOutcomes.includes(item.state as never);
  if (sweepOutcome) {
    if (source.kind !== 'unorganized' || item.errorCode !== item.state) return false;
  } else if (['skipped', 'blocked'].includes(item.state) !== (item.errorCode !== null))
    return false;
  switch (item.state) {
    case 'pending':
    case 'researching':
      return unsubmitted(item);
    case 'metadata_accepted':
      return hasMetadata(item);
    case 'organization_accepted':
      return hasMetadata(item) && item.organizationJobId !== null && canOrganize(finalStep(item));
    case 'succeeded':
      if (item.serverStage !== 'succeeded') return false;
      if (item.organizationJobId !== null) return hasMetadata(item);
      // Another account's job already organized a shared file.
      return (
        item.newTrackId !== null &&
        (!hasMetadata(item) || (source.kind === 'favorites' && canOrganize(finalStep(item))))
      );
    case 'skipped':
      return (
        unsubmitted(item) ||
        (item.errorCode === 'destination_conflict' && awaitingOrganization(item))
      );
    case 'blocked':
      return true;
    default:
      return (
        (untouched(item) && notOrganized(item)) ||
        (item.state === 'already_organized' &&
          item.newTrackId !== null &&
          item.newTrackId !== item.trackId &&
          awaitingOrganization({ ...item, newTrackId: null }))
      );
  }
}

// Whether a command may run now, and with which IDs. A refusal is `journal_binding`.

const ownOperation = (requested: string | undefined, operationId: string) =>
  requested === undefined || requested === operationId;

/**
 * One image is one operation, so running the upload again returns the upload that an accepted
 * submission already names. The second operation is only for an upload that the server no longer has.
 */
export function planId3CoverUpload(item: Item, imageDigest: string, requestedOperation?: string) {
  requireRule(
    acceptsCover(item) && ownOperation(requestedOperation, item.operations.cover),
    'journal_binding',
  );
  return {
    operationId: 'cover-' + digest([item.operations.cover, imageDigest]),
    renewedOperationId: 'cover-' + digest([item.operations.cover, imageDigest, item.coverUploadId]),
  };
}
const acceptsCover = (item: Item) =>
  item.state === 'researching' ||
  (item.state === 'metadata_accepted' &&
    settled(item.metadataSteps.required) &&
    item.metadataSteps.optional.jobId === null &&
    item.organizationJobId === null);

export function planId3MetadataSubmit(
  item: Item,
  request: {
    step: Id3OrganizationMetadataStepKind;
    revision: string | undefined;
    hasCover: boolean;
    coverUploadId: string | undefined;
    operationId: string | undefined;
  },
) {
  const { operationId } = item.metadataSteps[request.step];
  requireRule(
    ['researching', 'metadata_accepted'].includes(item.state) &&
      acceptsStep(item, request.step) &&
      ownOperation(request.operationId, operationId) &&
      (!request.hasCover ||
        (item.coverUploadId !== null && item.coverUploadId === request.coverUploadId)),
    'journal_binding',
  );
  const { required } = item.metadataSteps;
  const recorded = item.metadataSteps[request.step].jobId;
  return {
    operationId,
    /** One operation has one job, so another recorded job is the retry that replaced it. */
    replacedBy: (jobId: string) => (recorded === null || recorded === jobId ? null : recorded),
    /** The file changed after the required result, so its values must be proven again. */
    provesRequired:
      request.step === 'optional' &&
      required.jobId !== null &&
      required.resultRevision !== request.revision,
  };
}
const acceptsStep = (item: Item, step: Id3OrganizationMetadataStepKind) =>
  step === 'required' ? item.metadataSteps.optional.jobId === null : requiredAllowsOptional(item);

type SubmittedStep = Id3OrganizationMetadataStep & { jobId: string };
const submittedStep = (item: Item, steps: readonly Id3OrganizationMetadataStepKind[]) => {
  const step = steps.find((kind) => item.metadataSteps[kind].jobId !== null);
  return step && { step, target: item.metadataSteps[step] as SubmittedStep };
};
const unsettledStep = (item: Item) => {
  const step = (['required', 'optional'] as const).find(
    (kind) => item.metadataSteps[kind].jobId !== null && !settled(item.metadataSteps[kind]),
  );
  return step && { step, target: item.metadataSteps[step] as SubmittedStep };
};

/** The accepted job to read: the first unsettled one, else the last one submitted. */
export function planId3MetadataStatus(item: Item) {
  const plan = unsettledStep(item) ?? submittedStep(item, ['optional', 'required']);
  requireRule(item.state === 'metadata_accepted' && plan !== undefined, 'journal_binding');
  return plan!;
}

/** The unsettled job that a recheck or retry may recover, with one stable operation per attempt. */
export function planId3MetadataRecovery(item: Item) {
  const plan = unsettledStep(item);
  requireRule(item.state === 'metadata_accepted' && plan !== undefined, 'journal_binding');
  const { step, target } = plan!;
  return {
    step,
    jobId: target.jobId,
    resultRevision: target.resultRevision,
    recheckOperationId: (itemId: string) =>
      'metadata-recheck-' + digest([step, target.operationId, target.jobId, itemId]),
    retryOperationId: 'metadata-retry-' + digest([step, target.operationId, target.jobId]),
  };
}

type OrganizationRequest = { metadataJobId?: string; revision?: string; operationId?: string };
const matchesFinalStep = (item: Item, request: OrganizationRequest) => {
  const target = finalStep(item);
  return (
    target.jobId !== null &&
    canOrganize(target) &&
    target.jobId === request.metadataJobId &&
    target.resultRevision === request.revision &&
    ownOperation(request.operationId, item.operations.organization)
  );
};
export function planId3Organization(
  item: Item,
  request: OrganizationRequest,
  kind: 'submit' | 'adopt_no_op',
) {
  requireRule(
    (item.state === 'metadata_accepted' ||
      (kind === 'submit' && item.state === 'organization_accepted')) &&
      matchesFinalStep(item, request),
    'journal_binding',
  );
  return { operationId: item.operations.organization };
}
export function planId3OrganizationStatus(item: Item, jobId: string | undefined) {
  requireRule(item.organizationJobId === jobId, 'journal_binding');
}

/** Only an accepted move can need its displaced target approved. */
export function planId3TargetReplacement(item: Item) {
  requireRule(
    item.state === 'organization_accepted' && item.organizationJobId !== null,
    'journal_binding',
  );
  return {
    jobId: item.organizationJobId!,
    operationId: (evidence: readonly unknown[]) =>
      'target-replacement-' + digest([item.operations.organization, ...evidence]),
  };
}

/** The revision whose organization preview must still report the destination conflict. */
export function planId3DestinationConflict(item: Item) {
  requireRule(endsWithoutJob(item), 'journal_binding');
  return { revision: finalStep(item).resultRevision! };
}
const endsWithoutJob = (item: Item) =>
  item.state === 'metadata_accepted' && awaitingOrganization(item);

const sharesFile = (item: Item, source: Id3OrganizationSource, accepted: boolean) =>
  source.kind === 'favorites' &&
  (accepted ? endsWithoutJob(item) : item.state === 'researching' && untouched(item));
export function planId3SharedSuccessor(
  item: Item,
  source: Id3OrganizationSource,
  accepted: boolean,
) {
  requireRule(sharesFile(item, source, accepted), 'journal_binding');
}

const lostDuplicate = (item: Item, source: Id3OrganizationSource, existingTrackId: string) =>
  source.kind === 'unorganized' && endsWithoutJob(item) && existingTrackId !== item.trackId;
export function planId3DeletedDuplicate(
  item: Item,
  source: Id3OrganizationSource,
  existingTrackId: string,
) {
  requireRule(lostDuplicate(item, source, existingTrackId), 'journal_binding');
}

/** What the server must confirm before accepted work ends as blocked. */
export function planId3Block(item: Item) {
  if (item.state === 'organization_accepted')
    return { check: 'organization' as const, jobId: item.organizationJobId! };
  requireRule(item.state === 'metadata_accepted', 'journal_binding');
  if (endsWithoutJob(item))
    return {
      check: 'preview' as const,
      jobId: finalStep(item).jobId!,
      revision: finalStep(item).resultRevision!,
    };
  return { check: 'metadata' as const, ...planId3MetadataStatus(item) };
}

/** The job that knows which track the song's file is now, also after a move. */
export const planId3CurrentTrack = (item: Item) =>
  submittedStep(item, ['optional', 'required'])?.target.jobId ?? null;

/**
 * Whether a metadata job, recorded here or not, can still change the song's file. An edit that is
 * already saved cannot, and it may be waiting for the move.
 */
export const canStillEditId3File = (metadataStage: string) =>
  ['queued', 'preparing', 'backed_up', 'prepared'].includes(metadataStage);
/**
 * Whether the server can still move the song's file. A half-moved file belongs to the server's
 * recovery, unless this song never got far enough to have moved it.
 */
export function canStillMoveId3File(
  item: Item,
  organization: Pick<OrganizationStatusItem, 'state' | 'reason'>,
) {
  return (
    organization.state === 'processing' ||
    (organization.reason === 'recovery_required' && hasMetadata(item))
  );
}

/** A song that this journal has not started is checked live before a sweep works on it. */
export const needsId3LiveCheck = (item: Item) => item.state === 'pending';

// What a result changes. A refusal is `journal_transition`.

export function beginId3Item(item: Item) {
  requireRule(item.state === 'pending', 'journal_transition');
  item.state = 'researching';
}

function end(item: Item, state: Id3OrganizationBatchItemState, reason: string) {
  item.state = state;
  item.errorCode = reason;
}

/** The command asks before it reads the server; the journal asks again when it records the skip. */
export function planId3Skip(item: Item) {
  requireRule(
    ['pending', 'researching'].includes(item.state) && unsubmitted(item),
    'journal_transition',
  );
}
export function skipId3Item(item: Item, reason: string) {
  planId3Skip(item);
  end(item, 'skipped', reason);
}
export function skipId3DestinationConflict(item: Item) {
  requireRule(endsWithoutJob(item), 'journal_transition');
  end(item, 'skipped', 'destination_conflict');
}
export function finishId3LiveCheck(item: Item, outcome: Id3OrganizationSweepOutcome) {
  requireRule(needsId3LiveCheck(item), 'journal_transition');
  end(item, outcome, outcome);
}

/** Accepted work is never undone: its jobs and stages stay beside the reason it cannot finish. */
export function blockId3Item(item: Item, reason: string) {
  const jobEnded =
    item.state === 'organization_accepted'
      ? id3OrganizationJobEnded(item.serverStage)
      : id3MetadataJobEnded(unsettledStep(item)?.target.serverStage ?? null);
  requireRule(
    !terminalId3OrganizationBatchState(item.state) &&
      (unsubmitted(item) || endsWithoutJob(item) || jobEnded),
    'journal_transition',
  );
  end(item, 'blocked', reason);
}

export function shareId3Successor(
  item: Item,
  source: Id3OrganizationSource,
  newTrackId: string,
  accepted: boolean,
) {
  requireRule(sharesFile(item, source, accepted), 'journal_transition');
  item.state = 'succeeded';
  item.newTrackId = newTrackId;
  item.serverStage = 'succeeded';
}
export function adoptId3DeletedDuplicate(
  item: Item,
  source: Id3OrganizationSource,
  existingTrackId: string,
) {
  requireRule(lostDuplicate(item, source, existingTrackId), 'journal_transition');
  end(item, 'already_organized', 'already_organized');
  item.newTrackId = existingTrackId;
}

export function recordId3Cover(item: Item, uploadId: string) {
  requireRule(acceptsCover(item), 'journal_transition');
  item.coverUploadId = uploadId;
}
export function recordId3Metadata(item: Item, result: Id3OrganizationMetadataResult) {
  const step = result.step ?? 'optional';
  requireRule(
    ['researching', 'metadata_accepted'].includes(item.state) && acceptsStep(item, step),
    'journal_transition',
  );
  const target = item.metadataSteps[step];
  item.state = 'metadata_accepted';
  target.jobId = result.jobId;
  target.resultRevision = result.resultRevision;
  target.serverStage = result.serverStage;
  return { settled: settled(target) };
}
export function recordId3Organization(item: Item, result: Id3OrganizationJobResult) {
  requireRule(
    ['metadata_accepted', 'organization_accepted'].includes(item.state),
    'journal_transition',
  );
  item.state = result.serverStage === 'succeeded' ? 'succeeded' : 'organization_accepted';
  item.organizationJobId = result.jobId;
  item.newTrackId = result.newTrackId;
  item.serverStage = result.serverStage;
}

/** A skipped song that left nothing behind can be researched again under new operations. */
export const canReopenId3Item = (item: Item) =>
  item.state === 'skipped' && untouched(item) && notOrganized(item);
const reopenedOperations = (item: Item, retryId: string) => {
  const operation = (step: string) => digest(['reconsider', retryId, item.trackId, step]);
  return {
    cover: operation('cover'),
    organization: operation('organization'),
    required: operation('required'),
    optional: operation('optional'),
  };
};
export function reopenId3Item(item: Item, retryId: string) {
  requireRule(canReopenId3Item(item), 'journal_transition');
  const operations = reopenedOperations(item, retryId);
  item.state = 'pending';
  item.errorCode = null;
  item.operations = { cover: operations.cover, organization: operations.organization };
  item.metadataSteps.required.operationId = operations.required;
  item.metadataSteps.optional.operationId = operations.optional;
}
/** True once this exact reopening was stored, whatever the song did afterwards. */
export function wasId3ItemReopened(item: Item, retryId: string) {
  const operations = reopenedOperations(item, retryId);
  return (
    item.operations.organization === operations.organization &&
    item.metadataSteps.required.operationId === operations.required &&
    item.metadataSteps.optional.operationId === operations.optional
  );
}
