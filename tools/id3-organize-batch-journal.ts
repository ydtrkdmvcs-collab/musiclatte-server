import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import type {
  OrganizationSelection,
  OrganizationSelectionSource,
  UnorganizedSelectionItem,
} from '@musiclatte/contracts';
import {
  adoptId3DeletedDuplicate,
  beginId3Item,
  blockId3Item,
  canReopenId3Item,
  finishId3LiveCheck,
  id3OrganizationBatchItemStates,
  id3OrganizationBatchSkipReasons,
  recordId3Cover,
  recordId3Metadata,
  recordId3Organization,
  reopenId3Item,
  shareId3Successor,
  skipId3DestinationConflict,
  skipId3Item,
  terminalId3OrganizationBatchState as terminal,
  validId3OrganizationItem,
  wasId3ItemReopened,
  type Id3OrganizationBatchItem,
  type Id3OrganizationBatchItemState,
  type Id3OrganizationJobResult,
  type Id3OrganizationMetadataResult,
  type Id3OrganizationMetadataStep,
  type Id3OrganizationSource,
  type Id3OrganizationSweepOutcome,
} from './id3-organize-item-progress.js';

export const id3OrganizationBatchSystemFailures = [
  'unauthenticated',
  'forbidden',
  'upstream_unavailable',
  'policy_changed',
  'scope_changed',
] as const;

export interface Id3OrganizationBatchJournal {
  schemaVersion: 2 | 3;
  apiFingerprint: string;
  credentialFingerprint: string;
  selectionRevision: string;
  source: Id3OrganizationSource;
  stopped: boolean;
  stopCode: string | null;
  items: Id3OrganizationBatchItem[];
}

type CrashPoint = 'before_write' | 'after_temp_fsync' | 'after_rename';

export type Id3OrganizationBatchCrashPoint = CrashPoint;

function failure(code: string): never {
  throw new Error(`client_failed:${code}`);
}
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const nonempty = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 4096 && /\S/.test(value);
const opaque = (value: unknown): value is string => nonempty(value) && value.length <= 2048;
const nullableOpaque = (value: unknown): value is string | null => value === null || opaque(value);

function decodeSource(value: unknown): OrganizationSelectionSource {
  if (!object(value)) failure('journal_invalid');
  if (value.kind === 'favorites') {
    if (!exact(value, ['kind'])) failure('journal_invalid');
    return { kind: 'favorites' };
  }
  if (
    value.kind !== 'playlist' ||
    !exact(value, ['kind', 'playlistId', 'name']) ||
    !opaque(value.playlistId) ||
    !nonempty(value.name)
  )
    failure('journal_invalid');
  return { kind: 'playlist', playlistId: value.playlistId, name: value.name };
}

function decodeUnorganizedSource(value: unknown) {
  if (
    !object(value) ||
    !exact(value, ['kind', 'selectionId']) ||
    value.kind !== 'unorganized' ||
    !opaque(value.selectionId)
  )
    failure('journal_invalid');
  return { kind: 'unorganized' as const, selectionId: value.selectionId };
}

function decodeMetadataStep(value: unknown): Id3OrganizationMetadataStep {
  if (
    !object(value) ||
    !exact(value, ['operationId', 'jobId', 'resultRevision', 'serverStage']) ||
    !opaque(value.operationId) ||
    !nullableOpaque(value.jobId) ||
    !nullableOpaque(value.resultRevision) ||
    !nullableOpaque(value.serverStage) ||
    (value.jobId === null && (value.resultRevision !== null || value.serverStage !== null)) ||
    (value.jobId !== null && value.serverStage === null)
  )
    failure('journal_invalid');
  return value as unknown as Id3OrganizationMetadataStep;
}

const itemKeys = [
  'trackId',
  'title',
  'artist',
  'album',
  'occurrenceIndexes',
  'state',
  'errorCode',
  'operations',
  'coverUploadId',
  'metadataSteps',
  'organizationJobId',
  'newTrackId',
  'serverStage',
] as const;

function decodeItem(value: unknown): Id3OrganizationBatchItem {
  if (
    !object(value) ||
    !exact(value, Object.hasOwn(value, 'mediaLinkId') ? ['mediaLinkId', ...itemKeys] : itemKeys) ||
    !(value.mediaLinkId === undefined || opaque(value.mediaLinkId)) ||
    !opaque(value.trackId) ||
    !nonempty(value.title) ||
    !(value.artist === null || nonempty(value.artist)) ||
    !(value.album === null || nonempty(value.album)) ||
    !Array.isArray(value.occurrenceIndexes) ||
    !value.occurrenceIndexes.length ||
    value.occurrenceIndexes.length > 1000 ||
    value.occurrenceIndexes.some(
      (index, position) =>
        !Number.isSafeInteger(index) ||
        Number(index) < 0 ||
        (position > 0 &&
          Number(index) <= Number((value.occurrenceIndexes as unknown[])[position - 1])),
    ) ||
    !id3OrganizationBatchItemStates.includes(value.state as never) ||
    !(value.errorCode === null || nonempty(value.errorCode)) ||
    !object(value.operations) ||
    !exact(value.operations, ['cover', 'organization']) ||
    !opaque(value.operations.cover) ||
    !opaque(value.operations.organization) ||
    !nullableOpaque(value.coverUploadId) ||
    !object(value.metadataSteps) ||
    !exact(value.metadataSteps, ['required', 'optional']) ||
    !nullableOpaque(value.organizationJobId) ||
    !nullableOpaque(value.newTrackId) ||
    !nullableOpaque(value.serverStage)
  )
    failure('journal_invalid');
  decodeMetadataStep(value.metadataSteps.required);
  decodeMetadataStep(value.metadataSteps.optional);
  return value as unknown as Id3OrganizationBatchItem;
}

function normalizeV1Item(value: unknown): Id3OrganizationBatchItem {
  if (
    !object(value) ||
    !exact(value, [
      'trackId',
      'title',
      'artist',
      'album',
      'occurrenceIndexes',
      'state',
      'errorCode',
      'operations',
      'coverUploadId',
      'metadataJobId',
      'resultRevision',
      'organizationJobId',
      'newTrackId',
      'serverStage',
    ]) ||
    !object(value.operations) ||
    !exact(value.operations, ['cover', 'metadata', 'organization']) ||
    !opaque(value.operations.cover) ||
    !opaque(value.operations.metadata) ||
    !opaque(value.operations.organization)
  )
    failure('journal_invalid');
  const normalized: Record<string, unknown> = {
    ...value,
    operations: { cover: value.operations.cover, organization: value.operations.organization },
    metadataSteps: {
      required: {
        operationId: `required-${fingerprint(['v1-metadata', value.operations.metadata])}`,
        jobId: null,
        resultRevision: null,
        serverStage: null,
      },
      optional: {
        operationId: value.operations.metadata,
        jobId: value.metadataJobId,
        resultRevision: value.resultRevision,
        serverStage:
          value.metadataJobId === null
            ? null
            : value.organizationJobId === null
              ? value.serverStage
              : 'succeeded',
      },
    },
  };
  delete normalized.metadataJobId;
  delete normalized.resultRevision;
  if (normalized.organizationJobId === null) normalized.serverStage = null;
  return decodeItem(normalized);
}

export function decodeId3OrganizationBatchJournal(value: unknown): Id3OrganizationBatchJournal {
  if (
    !object(value) ||
    !exact(value, [
      'schemaVersion',
      'apiFingerprint',
      'credentialFingerprint',
      'selectionRevision',
      'source',
      'stopped',
      'stopCode',
      'items',
    ]) ||
    ![1, 2, 3].includes(value.schemaVersion as number) ||
    typeof value.apiFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.apiFingerprint) ||
    typeof value.credentialFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.credentialFingerprint) ||
    typeof value.selectionRevision !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.selectionRevision) ||
    typeof value.stopped !== 'boolean' ||
    !(value.stopCode === null || nonempty(value.stopCode)) ||
    value.stopped !== (value.stopCode !== null) ||
    !Array.isArray(value.items) ||
    value.items.length > 1000
  )
    failure('journal_invalid');
  const source =
    value.schemaVersion === 3 ? decodeUnorganizedSource(value.source) : decodeSource(value.source);
  const items = value.items.map(value.schemaVersion === 1 ? normalizeV1Item : decodeItem);
  if (
    items.some(
      (item) =>
        (item.mediaLinkId !== undefined) !== (source.kind === 'unorganized') ||
        !validId3OrganizationItem(item, source),
    )
  )
    failure('journal_invalid');
  // Gonic can give a song the ID that a finished song used to have, so only unfinished IDs clash.
  const identified =
    source.kind === 'unorganized' ? items : items.filter((item) => !terminal(item.state));
  const identities = new Set(
    identified.map((item) => (source.kind === 'unorganized' ? item.mediaLinkId : item.trackId)),
  );
  const operations = items.flatMap((item) => [
    ...Object.values(item.operations),
    item.metadataSteps.required.operationId,
    item.metadataSteps.optional.operationId,
  ]);
  if (identities.size !== identified.length || new Set(operations).size !== operations.length)
    failure('journal_invalid');
  return {
    schemaVersion: value.schemaVersion === 3 ? 3 : 2,
    apiFingerprint: value.apiFingerprint,
    credentialFingerprint: value.credentialFingerprint,
    selectionRevision: value.selectionRevision,
    source,
    stopped: value.stopped,
    stopCode: value.stopCode as string | null,
    items,
  };
}

function validateParent(path: string) {
  if (!isAbsolute(path)) failure('journal_private');
  try {
    const parent = lstatSync(dirname(path));
    if (
      parent.isSymbolicLink() ||
      !parent.isDirectory() ||
      (parent.mode & 0o777) !== 0o700 ||
      parent.uid !== process.getuid?.()
    )
      failure('journal_private');
  } catch (error) {
    if (error instanceof Error && error.message === 'client_failed:journal_private') throw error;
    failure('journal_private');
  }
}

function validatePrivateState(path: string) {
  validateParent(path);
  try {
    const stat = lstatSync(path);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.nlink !== 1 ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.uid !== process.getuid?.() ||
      stat.size < 2 ||
      stat.size > 2 * 1024 * 1024
    )
      failure('journal_private');
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('client_failed:')) throw error;
    failure('journal_private');
  }
}

function syncDirectory(path: string) {
  const fd = openSync(dirname(path), 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function acquireId3OrganizationBatchLock(path: string): () => void {
  validateParent(path);
  const lock = path + '.lock';
  let fd: number;
  try {
    fd = openSync(lock, 'wx', 0o600);
    writeFileSync(fd, String(process.pid) + '\n');
    fsyncSync(fd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') failure('journal_locked');
    try {
      const stat = lstatSync(lock);
      if (
        stat.isSymbolicLink() ||
        !stat.isFile() ||
        (stat.mode & 0o777) !== 0o600 ||
        stat.uid !== process.getuid?.()
      )
        failure('journal_locked');
      const pid = Number(readFileSync(lock, 'utf8').trim());
      if (!Number.isSafeInteger(pid) || pid < 1) failure('journal_locked');
      try {
        process.kill(pid, 0);
        failure('journal_locked');
      } catch (probe) {
        if ((probe as NodeJS.ErrnoException).code !== 'ESRCH') throw probe;
      }
      unlinkSync(lock);
      fd = openSync(lock, 'wx', 0o600);
      writeFileSync(fd, String(process.pid) + '\n');
      fsyncSync(fd);
    } catch (staleError) {
      if (staleError instanceof Error && staleError.message.startsWith('client_failed:'))
        throw staleError;
      failure('journal_locked');
    }
  }
  return () => {
    try {
      closeSync(fd);
    } finally {
      try {
        unlinkSync(lock);
      } catch {
        failure('journal_locked');
      }
    }
  };
}

function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export function createId3OrganizationBatchJournal(input: {
  path: string;
  api: string;
  token: string;
  selection: OrganizationSelection;
}): Id3OrganizationBatchJournal {
  validateParent(input.path);
  const release = acquireId3OrganizationBatchLock(input.path);
  try {
    const journal: Id3OrganizationBatchJournal = {
      schemaVersion: 2,
      apiFingerprint: fingerprint(['api', input.api]),
      credentialFingerprint: fingerprint(['credential', input.token]),
      selectionRevision: input.selection.selectionRevision,
      source: input.selection.source,
      stopped: false,
      stopCode: null,
      items: input.selection.items.map((item) => ({
        trackId: item.trackId,
        title: item.title,
        artist: item.artist,
        album: item.album,
        occurrenceIndexes: [...item.occurrenceIndexes],
        state: 'pending',
        errorCode: null,
        operations: {
          cover: randomUUID(),
          organization: randomUUID(),
        },
        coverUploadId: null,
        metadataSteps: {
          required: {
            operationId: randomUUID(),
            jobId: null,
            resultRevision: null,
            serverStage: null,
          },
          optional: {
            operationId: randomUUID(),
            jobId: null,
            resultRevision: null,
            serverStage: null,
          },
        },
        organizationJobId: null,
        newTrackId: null,
        serverStage: null,
      })),
    };
    decodeId3OrganizationBatchJournal(journal);
    try {
      const fd = openSync(input.path, 'wx', 0o600);
      try {
        writeFileSync(fd, JSON.stringify(journal) + '\n');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      syncDirectory(input.path);
    } catch {
      failure('journal_exists');
    }
    return journal;
  } finally {
    release();
  }
}

export function readId3OrganizationBatchJournal(path: string): Id3OrganizationBatchJournal {
  validatePrivateState(path);
  try {
    return decodeId3OrganizationBatchJournal(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('client_failed:')) throw error;
    return failure('journal_invalid');
  }
}

function atomicWrite(path: string, journal: Id3OrganizationBatchJournal, crashAt?: CrashPoint) {
  const temporary = path + '.tmp';
  const injected = (point: CrashPoint) => {
    if (crashAt === point) failure(`injected_${point}`);
  };
  let temporaryCreated = false;
  try {
    injected('before_write');
    try {
      const stale = lstatSync(temporary);
      if (
        stale.isSymbolicLink() ||
        !stale.isFile() ||
        stale.nlink !== 1 ||
        (stale.mode & 0o777) !== 0o600 ||
        stale.uid !== process.getuid?.()
      )
        failure('journal_private');
      unlinkSync(temporary);
      syncDirectory(path);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('client_failed:')) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') failure('journal_private');
    }
    const fd = openSync(temporary, 'wx', 0o600);
    temporaryCreated = true;
    try {
      writeFileSync(fd, JSON.stringify(journal) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    injected('after_temp_fsync');
    renameSync(temporary, path);
    temporaryCreated = false;
    injected('after_rename');
    syncDirectory(path);
  } finally {
    if (temporaryCreated) {
      try {
        unlinkSync(temporary);
      } catch {
        // A failed cleanup leaves the previous valid state authoritative and the next write fails closed.
      }
    }
  }
}

export function createId3OrganizationSweepChildJournal(input: {
  path: string;
  api: string;
  token: string;
  selectionId: string;
  selectionRevision: string;
  items: Array<{ ordinal: number; item: UnorganizedSelectionItem }>;
}): Id3OrganizationBatchJournal {
  validateParent(input.path);
  if (!opaque(input.selectionId) || !/^[a-f0-9]{64}$/.test(input.selectionRevision))
    failure('journal_invalid');
  const journal: Id3OrganizationBatchJournal = {
    schemaVersion: 3,
    apiFingerprint: fingerprint(['api', input.api]),
    credentialFingerprint: fingerprint(['credential', input.token]),
    selectionRevision: input.selectionRevision,
    source: { kind: 'unorganized', selectionId: input.selectionId },
    stopped: false,
    stopCode: null,
    items: input.items.map(({ ordinal, item }) =>
      sweepItem(input.selectionRevision, ordinal, item),
    ),
  };
  decodeId3OrganizationBatchJournal(journal);
  try {
    const fd = openSync(input.path, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify(journal) + '\n');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    syncDirectory(input.path);
  } catch {
    failure('journal_exists');
  }
  return journal;
}

function sweepItem(
  selectionRevision: string,
  ordinal: number,
  item: UnorganizedSelectionItem,
): Id3OrganizationBatchItem {
  if (!Number.isSafeInteger(ordinal) || ordinal < 0) failure('journal_invalid');
  const operation = (step: string) =>
    `${step}-${fingerprint(['unorganized', selectionRevision, item.mediaLinkId, step])}`;
  return {
    mediaLinkId: item.mediaLinkId,
    trackId: item.trackId,
    title: item.title,
    artist: item.artist,
    album: item.album,
    occurrenceIndexes: [ordinal],
    state: 'pending',
    errorCode: null,
    operations: { cover: operation('cover'), organization: operation('organization') },
    coverUploadId: null,
    metadataSteps: {
      required: {
        operationId: operation('required'),
        jobId: null,
        resultRevision: null,
        serverStage: null,
      },
      optional: {
        operationId: operation('optional'),
        jobId: null,
        resultRevision: null,
        serverStage: null,
      },
    },
    organizationJobId: null,
    newTrackId: null,
    serverStage: null,
  };
}

export function appendId3OrganizationSweepChildItems(
  path: string,
  items: Array<{ ordinal: number; item: UnorganizedSelectionItem }>,
  options: { crashAt?: CrashPoint } = {},
) {
  return updateJournal(
    path,
    (journal) => {
      if (journal.schemaVersion !== 3 || journal.source.kind !== 'unorganized')
        failure('journal_binding');
      for (const entry of items) {
        const existing = journal.items.find(
          ({ mediaLinkId }) => mediaLinkId === entry.item.mediaLinkId,
        );
        if (existing) {
          if (
            existing.occurrenceIndexes[0] !== entry.ordinal ||
            existing.trackId !== entry.item.trackId
          )
            failure('journal_binding');
          continue;
        }
        if (journal.items.length >= 1000) failure('journal_capacity');
        journal.items.push(sweepItem(journal.selectionRevision, entry.ordinal, entry.item));
      }
    },
    options.crashAt,
  );
}

export function finalizeId3OrganizationSweepItem(
  path: string,
  mediaLinkId: string,
  outcome: Id3OrganizationSweepOutcome,
) {
  return updateJournal(path, (journal) => {
    if (journal.schemaVersion !== 3 || journal.source.kind !== 'unorganized')
      failure('journal_binding');
    const item = journal.items.find((candidate) => candidate.mediaLinkId === mediaLinkId);
    if (!item || currentItem(journal) !== item) failure('journal_transition');
    finishId3LiveCheck(item, outcome);
  });
}

function updateJournal(
  path: string,
  update: (journal: Id3OrganizationBatchJournal) => void,
  crashAt?: CrashPoint,
) {
  const release = acquireId3OrganizationBatchLock(path);
  try {
    const journal = readId3OrganizationBatchJournal(path);
    update(journal);
    decodeId3OrganizationBatchJournal(journal);
    atomicWrite(path, journal, crashAt);
    return journal;
  } finally {
    release();
  }
}

function currentItem(journal: Id3OrganizationBatchJournal) {
  return journal.items.find((item) => !terminal(item.state));
}

function currentBoundItem(journal: Id3OrganizationBatchJournal, trackId: string) {
  const item = currentItem(journal);
  if (!item || item.trackId !== trackId) failure('journal_binding');
  return item;
}

export function nextId3OrganizationBatchItem(path: string, options: { crashAt?: CrashPoint } = {}) {
  let current = readId3OrganizationBatchJournal(path);
  if (current.stopped)
    current = updateJournal(path, (journal) => {
      journal.stopped = false;
      journal.stopCode = null;
    });
  const unfinished = currentItem(current);
  if (!unfinished) return null;
  const journal =
    unfinished.state === 'pending'
      ? updateJournal(
          path,
          (fresh) => {
            if (fresh.stopped) failure('batch_stopped');
            beginId3Item(currentBoundItem(fresh, unfinished.trackId));
          },
          options.crashAt,
        )
      : current;
  const item = currentItem(journal)!;
  return {
    trackId: item.trackId,
    title: item.title,
    artist: item.artist,
    album: item.album,
    occurrenceCount: item.occurrenceIndexes.length,
    state: item.state,
    checkpoint: {
      coverUploadId: item.coverUploadId,
      metadataSteps: item.metadataSteps,
      organizationJobId: item.organizationJobId,
      newTrackId: item.newTrackId,
      serverStage: item.serverStage,
    },
  };
}

export function skipId3OrganizationBatchItem(path: string, trackId: string, reason: string) {
  if (!id3OrganizationBatchSkipReasons.includes(reason as never)) failure('skip_reason');
  return updateJournal(path, (journal) => {
    if (journal.stopped) failure('batch_stopped');
    skipId3Item(currentBoundItem(journal, trackId), reason);
  });
}

/** Explicit reconsideration of an unmutated collection skip; never replay accepted work. */
export function reopenId3OrganizationSkippedItem(
  path: string,
  trackId: string,
  retryId: string,
  backupPath: string,
  crashAt?: CrashPoint,
) {
  if (!opaque(retryId)) failure('operation_id');
  if (
    dirname(backupPath) !== dirname(path) ||
    [path, path + '.tmp', path + '.lock'].includes(backupPath)
  )
    failure('journal_private');
  validateParent(backupPath);
  const release = acquireId3OrganizationBatchLock(path);
  try {
    const journal = readId3OrganizationBatchJournal(path);
    const named = journal.items.filter((entry) => entry.trackId === trackId);
    if (!named.length) failure('journal_binding');
    // A lost response can be replayed even after batch-next or an accepted write.
    if (named.some((entry) => wasId3ItemReopened(entry, retryId))) {
      const backup = readId3OrganizationBatchJournal(backupPath);
      if (
        backup.apiFingerprint !== journal.apiFingerprint ||
        backup.credentialFingerprint !== journal.credentialFingerprint ||
        backup.selectionRevision !== journal.selectionRevision ||
        !backup.items.some((entry) => entry.trackId === trackId && canReopenId3Item(entry))
      )
        failure('journal_binding');
      return journal;
    }
    const item = named.find(canReopenId3Item);
    if (
      !item ||
      journal.source.kind === 'unorganized' ||
      journal.stopped ||
      currentItem(journal) !== undefined
    )
      failure('journal_transition');
    const before = readFileSync(path);
    try {
      const fd = openSync(backupPath, 'wx', 0o600);
      try {
        writeFileSync(fd, before);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      syncDirectory(backupPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') failure('journal_private');
    }
    validatePrivateState(backupPath);
    if (!readFileSync(backupPath).equals(before)) failure('journal_binding');
    reopenId3Item(item, retryId);
    decodeId3OrganizationBatchJournal(journal);
    atomicWrite(path, journal, crashAt);
    return journal;
  } finally {
    release();
  }
}

/** Whether reopening must first prove the song's current revision; a stored replay does not. */
export function reopenNeedsId3Read(journal: Id3OrganizationBatchJournal, trackId: string) {
  const named = journal.items.filter((entry) => entry.trackId === trackId);
  if (!named.length) failure('journal_binding');
  return named.some(({ state }) => state === 'skipped');
}

export function skipId3OrganizationBatchDestinationConflict(path: string, trackId: string) {
  return updateJournal(path, (journal) => {
    if (journal.stopped) failure('journal_binding');
    skipId3DestinationConflict(currentBoundItem(journal, trackId));
  });
}

/**
 * Ends accepted work that the server says cannot finish. The final job result and the reason are
 * stored in one write.
 */
export function blockId3OrganizationBatchItem(
  path: string,
  trackId: string,
  reason: string,
  checkpoint?: Id3OrganizationBatchCheckpoint,
) {
  if (!nonempty(reason)) failure('journal_invalid');
  return updateJournal(path, (journal) => {
    if (journal.stopped) failure('batch_stopped');
    const item = currentBoundItem(journal, trackId);
    if (checkpoint) recordCheckpoint(journal, item, checkpoint);
    blockId3Item(item, reason);
  });
}

/** Records that another account's job already organized this song's file. */
export function completeId3OrganizationBatchSharedItem(
  path: string,
  trackId: string,
  newTrackId: string,
  accepted = false,
) {
  if (!opaque(newTrackId) || newTrackId === trackId) failure('journal_binding');
  return updateJournal(path, (journal) => {
    if (journal.stopped) failure('journal_binding');
    shareId3Successor(currentBoundItem(journal, trackId), journal.source, newTrackId, accepted);
  });
}

export function completeDeletedId3OrganizationDuplicate(
  path: string,
  trackId: string,
  existingTrackId: string,
) {
  if (!opaque(existingTrackId)) failure('journal_binding');
  return updateJournal(path, (journal) => {
    if (journal.stopped) failure('journal_binding');
    adoptId3DeletedDuplicate(currentBoundItem(journal, trackId), journal.source, existingTrackId);
  });
}

/** Stops the batch for a system failure of its current song; other songs do not concern it. */
export function stopId3OrganizationBatch(path: string, trackId: string, code: string) {
  if (currentItem(readId3OrganizationBatchJournal(path))?.trackId === trackId)
    recordId3OrganizationBatchFailure(path, trackId, code);
}

export function recordId3OrganizationBatchFailure(path: string, trackId: string, code: string) {
  if (!nonempty(code)) failure('journal_invalid');
  return updateJournal(path, (journal) => {
    const item = currentBoundItem(journal, trackId);
    if (id3OrganizationBatchSystemFailures.includes(code as never)) {
      journal.stopped = true;
      journal.stopCode = code;
      return;
    }
    if (!id3OrganizationBatchSkipReasons.includes(code as never)) failure('failure_code');
    blockId3Item(item, code);
  });
}

export type Id3OrganizationBatchCheckpoint =
  | { kind: 'cover'; uploadId: string }
  | ({ kind: 'metadata'; currentTrackId?: string } & Id3OrganizationMetadataResult)
  | ({ kind: 'organization' } & Id3OrganizationJobResult);

export function checkpointId3OrganizationBatch(
  path: string,
  trackId: string,
  checkpoint: Id3OrganizationBatchCheckpoint,
) {
  return updateJournal(path, (journal) => {
    if (journal.stopped) failure('batch_stopped');
    recordCheckpoint(journal, currentBoundItem(journal, trackId), checkpoint);
  });
}

function recordCheckpoint(
  journal: Id3OrganizationBatchJournal,
  item: Id3OrganizationBatchItem,
  checkpoint: Id3OrganizationBatchCheckpoint,
) {
  if (checkpoint.kind === 'cover') {
    if (!opaque(checkpoint.uploadId)) failure('journal_transition');
    recordId3Cover(item, checkpoint.uploadId);
    return;
  }
  if (!opaque(checkpoint.jobId) || !opaque(checkpoint.serverStage)) failure('journal_transition');
  if (checkpoint.kind === 'organization') {
    if (!nullableOpaque(checkpoint.newTrackId)) failure('journal_transition');
    recordId3Organization(item, checkpoint);
    return;
  }
  const { currentTrackId } = checkpoint;
  if (
    !nullableOpaque(checkpoint.resultRevision) ||
    !(currentTrackId === undefined || opaque(currentTrackId))
  )
    failure('journal_transition');
  const { settled } = recordId3Metadata(item, checkpoint);
  if (!settled || currentTrackId === undefined || currentTrackId === item.trackId) return;
  // A finished song keeps the ID it had then, and Gonic may give that ID to another song.
  if (journal.items.some((other) => other.trackId === currentTrackId && !terminal(other.state)))
    failure('journal_binding');
  item.trackId = currentTrackId;
}

export function id3OrganizationBatchBinding(path: string, trackId: string) {
  const journal = readId3OrganizationBatchJournal(path);
  if (journal.stopped) failure('batch_stopped');
  return currentBoundItem(journal, trackId);
}

export function verifyId3OrganizationBatchContext(
  path: string,
  api: string,
  token: string,
): Id3OrganizationBatchJournal {
  const journal = readId3OrganizationBatchJournal(path);
  if (
    journal.apiFingerprint !== fingerprint(['api', api]) ||
    journal.credentialFingerprint !== fingerprint(['credential', token])
  )
    failure('journal_binding');
  return journal;
}

export function id3OrganizationBatchStatus(path: string) {
  const journal = readId3OrganizationBatchJournal(path);
  const count = (state: Id3OrganizationBatchItemState) =>
    journal.items.filter((item) => item.state === state).length;
  return {
    schemaVersion: 1,
    total: journal.items.length,
    succeeded: count('succeeded'),
    skipped: count('skipped'),
    blocked: count('blocked'),
    alreadyOrganized: count('already_organized'),
    deferredProcessing: count('deferred_processing'),
    deferredAttention: count('deferred_attention'),
    blockedIdentity: count('blocked_identity'),
    pending: journal.items.filter((item) => !terminal(item.state)).length,
    stopped: journal.stopped,
    stopCode: journal.stopCode,
    current: nextSafeCurrent(journal),
  };
}

function nextSafeCurrent(journal: Id3OrganizationBatchJournal) {
  const item = currentItem(journal);
  return item
    ? {
        trackId: item.trackId,
        state: item.state,
        serverStage: item.serverStage,
        occurrenceCount: item.occurrenceIndexes.length,
      }
    : null;
}
