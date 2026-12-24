import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import * as contracts from '@musiclatte/contracts';
import {
  metadataFields,
  organizationEvidenceKinds,
  type MetadataField,
  type MetadataPatch,
  type OrganizationJob,
  type OrganizationSourceEvidence,
} from '@musiclatte/contracts';
import {
  blockId3OrganizationBatchItem,
  checkpointId3OrganizationBatch,
  completeDeletedId3OrganizationDuplicate,
  completeId3OrganizationBatchSharedItem,
  createId3OrganizationBatchJournal,
  finalizeId3OrganizationSweepItem,
  id3OrganizationBatchBinding,
  id3OrganizationBatchStatus,
  nextId3OrganizationBatchItem,
  reopenId3OrganizationSkippedItem,
  reopenNeedsId3Read,
  skipId3OrganizationBatchDestinationConflict,
  skipId3OrganizationBatchItem,
  stopId3OrganizationBatch,
  verifyId3OrganizationBatchContext,
  type Id3OrganizationBatchCheckpoint,
} from './id3-organize-batch-journal.js';
import {
  canStillEditId3File,
  canStillMoveId3File,
  id3MetadataJobEnded,
  id3OrganizationJobEnded,
  planId3Block,
  planId3CoverUpload,
  planId3CurrentTrack,
  planId3DeletedDuplicate,
  planId3DestinationConflict,
  planId3MetadataRecovery,
  planId3MetadataStatus,
  planId3MetadataSubmit,
  planId3Organization,
  planId3OrganizationStatus,
  planId3SharedSuccessor,
  planId3Skip,
  planId3TargetReplacement,
  type Id3OrganizationBatchItem,
  type Id3OrganizationMetadataStepKind,
} from './id3-organize-item-progress.js';
import {
  appendId3OrganizationSweepPage,
  blockId3OrganizationSweep,
  createId3OrganizationSweepJournal,
  id3OrganizationSweepStatus,
  nextId3OrganizationSweepItem,
  verifyId3OrganizationSweepContext,
} from './id3-organize-sweep-journal.js';
import {
  checkpointId3ReferenceRestore,
  createId3ReferenceSnapshot,
  verifyId3ReferenceContext,
} from './id3-organize-reference-guard.js';
import { id3PrivateStateLimits } from './id3-organize-private-state.js';

type MetadataValues = Partial<{
  title: string;
  artist: string[];
  album: string;
  albumArtist: string[];
  trackNumber: string;
  year: string;
  genre: string[];
}>;

export interface Id3OrganizationManifest {
  schemaVersion: 1;
  metadata: MetadataValues;
  sourceEvidence: OrganizationSourceEvidence[];
  cover?: { path: string; usageBasis: string };
}

export interface Id3OrganizationReplacementManifest {
  schemaVersion: 1;
  displacedTrackId: string;
  backupReceiptPath: string;
  referenceSnapshotPaths: string[];
}

type PollOptions = { attempts: number; intervalMs: number; recoveryRetries: number };

export interface Id3OrganizeCommandOptions {
  api: string;
  tokenFile: string;
  command:
    | 'candidates'
    | 'inspect'
    | 'metadata-preview'
    | 'cover-upload'
    | 'metadata-submit'
    | 'metadata-status'
    | 'metadata-recheck'
    | 'metadata-retry'
    | 'organization-preview'
    | 'organization-replacement-approve'
    | 'organization-submit'
    | 'organization-adopt-no-op'
    | 'status'
    | 'retry'
    | 'batch-start'
    | 'batch-next'
    | 'batch-skip'
    | 'batch-block'
    | 'batch-reopen-skipped'
    | 'batch-skip-destination-conflict'
    | 'batch-status'
    | 'scan-start'
    | 'scan-status'
    | 'sweep-start'
    | 'sweep-next'
    | 'sweep-status'
    | 'references-snapshot'
    | 'references-restore'
    | 'batch-adopt-successor'
    | 'batch-reconcile-shared-successor'
    | 'batch-reconcile-deleted-duplicate';
  title?: string;
  libraryId?: string;
  trackId?: string;
  revision?: string;
  jobId?: string;
  metadataJobId?: string;
  operationId?: string;
  manifest?: Id3OrganizationManifest;
  replacementManifest?: Id3OrganizationReplacementManifest;
  requiredManifest?: Id3OrganizationManifest;
  sourceEvidence?: OrganizationSourceEvidence[];
  coverUploadId?: string;
  stateFile?: string;
  backupFile?: string;
  source?: 'favorites' | 'playlist';
  playlistId?: string;
  skipReason?: string;
  referenceFile?: string;
  replacementReferenceFile?: string;
  newTrackId?: string;
  poll?: PollOptions;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

function fail(code: string): never {
  throw new Error(`client_failed:${code}`);
}
/** A response that breaks its contract is a response failure, not an unknown one. */
const response =
  <T>(decode: (value: unknown) => T) =>
  (value: unknown): T => {
    try {
      return decode(value);
    } catch {
      return fail('response');
    }
  };
const decodeAutomationJobResponse = response(contracts.decodeAutomationJobResponse);
const decodeCurationDetail = response(contracts.decodeCurationDetail);
const decodeCurationClaimResult = response(contracts.decodeCurationClaimResult);
const decodeMetadataCoverUpload = response(contracts.decodeMetadataCoverUpload);
const decodeMetadataJob = response(contracts.decodeMetadataJob);
const decodeMetadataPreview = response(contracts.decodeMetadataPreview);
const decodeMetadataSnapshot = response(contracts.decodeMetadataSnapshot);
const decodeOrganizationCandidates = response(contracts.decodeOrganizationCandidates);
const decodeOrganizationJobResponse = response(contracts.decodeOrganizationJobResponse);
const decodeOrganizationPreview = response(contracts.decodeOrganizationPreview);
const decodeOrganizationSelection = response(contracts.decodeOrganizationSelection);
const decodeOrganizationStatusResponse = response(contracts.decodeOrganizationStatusResponse);
const decodeUnorganizedSelectionPage = response(contracts.decodeUnorganizedSelectionPage);

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const text = (value: unknown, max = 4096): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && /\S/.test(value);
const strings = (value: unknown, max = 32): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.length <= max && value.every((v) => text(v));

function privateFile(path: string, maxBytes: number, code: string) {
  try {
    if (!isAbsolute(path)) fail(code);
    const stat = lstatSync(path);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      stat.size > maxBytes ||
      stat.size < 1 ||
      (stat.mode & 0o077) !== 0 ||
      stat.uid !== process.getuid?.()
    )
      fail(code);
    return readFileSync(path);
  } catch (error) {
    if (error instanceof Error && error.message === `client_failed:${code}`) throw error;
    return fail(code);
  }
}

export function readPrivateToken(path: string): string {
  const token = privateFile(path, 8192, 'private_token').toString('utf8').trim();
  if (!/^mlpat_[A-Za-z0-9_-]{32,}$/.test(token)) fail('private_token');
  return token;
}

function decodeEvidence(value: unknown): OrganizationSourceEvidence[] {
  if (!Array.isArray(value) || !value.length || value.length > 8) fail('manifest');
  return value.map((entry) => {
    if (!object(entry) || !exact(entry, ['url', 'kind', 'fields'])) fail('manifest');
    let url: URL;
    try {
      url = new URL(String(entry.url));
    } catch {
      return fail('manifest');
    }
    if (
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      !organizationEvidenceKinds.includes(entry.kind as never) ||
      !Array.isArray(entry.fields) ||
      !entry.fields.length ||
      new Set(entry.fields).size !== entry.fields.length ||
      !entry.fields.every((field) => metadataFields.includes(field as never))
    )
      fail('manifest');
    return {
      url: String(entry.url),
      kind: entry.kind as OrganizationSourceEvidence['kind'],
      fields: entry.fields as MetadataField[],
    };
  });
}

export function decodeId3OrganizationManifest(value: unknown): Id3OrganizationManifest {
  if (!object(value)) fail('manifest');
  const keys = ['schemaVersion', 'metadata', 'sourceEvidence'];
  if (Object.hasOwn(value, 'cover')) keys.push('cover');
  if (!exact(value, keys) || value.schemaVersion !== 1 || !object(value.metadata)) fail('manifest');
  const allowed = ['title', 'artist', 'album', 'albumArtist', 'trackNumber', 'year', 'genre'];
  if (
    Object.keys(value.metadata).some((key) => !allowed.includes(key)) ||
    !Object.keys(value.metadata).length
  )
    fail('manifest');
  const metadata = value.metadata as Record<string, unknown>;
  if (
    ['title', 'album'].some((key) => metadata[key] !== undefined && !text(metadata[key])) ||
    (metadata.trackNumber !== undefined &&
      (typeof metadata.trackNumber !== 'string' ||
        !/^[1-9][0-9]*(\/[1-9][0-9]*)?$/.test(metadata.trackNumber))) ||
    (metadata.year !== undefined &&
      (typeof metadata.year !== 'string' || !/^[0-9]{4}$/.test(metadata.year))) ||
    ['artist', 'albumArtist', 'genre'].some(
      (key) => metadata[key] !== undefined && !strings(metadata[key]),
    )
  )
    fail('manifest');
  let cover: Id3OrganizationManifest['cover'];
  if (value.cover !== undefined) {
    if (
      !object(value.cover) ||
      !exact(value.cover, ['path', 'usageBasis']) ||
      !text(value.cover.path) ||
      !isAbsolute(value.cover.path) ||
      !text(value.cover.usageBasis)
    )
      fail('manifest');
    cover = { path: value.cover.path, usageBasis: value.cover.usageBasis };
  }
  return {
    schemaVersion: 1,
    metadata: metadata as MetadataValues,
    sourceEvidence: decodeEvidence(value.sourceEvidence),
    ...(cover ? { cover } : {}),
  };
}

export function readPrivateManifest(path: string) {
  try {
    return decodeId3OrganizationManifest(
      JSON.parse(privateFile(path, 65536, 'private_manifest').toString('utf8')),
    );
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('client_failed:')) throw error;
    return fail('manifest');
  }
}

export function readPrivateReplacementManifest(path: string): Id3OrganizationReplacementManifest {
  try {
    const value = JSON.parse(
      privateFile(path, 65536, 'private_replacement_manifest').toString('utf8'),
    ) as unknown;
    if (
      !object(value) ||
      !exact(value, [
        'schemaVersion',
        'displacedTrackId',
        'backupReceiptPath',
        'referenceSnapshotPaths',
      ]) ||
      value.schemaVersion !== 1 ||
      !text(value.displacedTrackId, 2048) ||
      !text(value.backupReceiptPath) ||
      !isAbsolute(value.backupReceiptPath) ||
      !Array.isArray(value.referenceSnapshotPaths) ||
      value.referenceSnapshotPaths.length < 1 ||
      value.referenceSnapshotPaths.length > 16 ||
      new Set(value.referenceSnapshotPaths).size !== value.referenceSnapshotPaths.length ||
      !value.referenceSnapshotPaths.every(
        (referencePath) => text(referencePath) && isAbsolute(referencePath),
      )
    )
      fail('replacement_manifest');
    return {
      schemaVersion: 1,
      displacedTrackId: value.displacedTrackId,
      backupReceiptPath: value.backupReceiptPath,
      referenceSnapshotPaths: value.referenceSnapshotPaths as string[],
    };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('client_failed:')) throw error;
    return fail('replacement_manifest');
  }
}

function patchFor(manifest: Id3OrganizationManifest, coverUploadId?: string): MetadataPatch {
  const patch = Object.fromEntries(
    Object.entries(manifest.metadata).map(([key, value]) => [key, { op: 'set', value }]),
  ) as MetadataPatch;
  if (coverUploadId) patch.cover = { op: 'replaceAll', uploadId: coverUploadId };
  return patch;
}

function metadataValuesMatch(
  expected: MetadataValues,
  actual: ReturnType<typeof decodeMetadataSnapshot>['values'],
) {
  return Object.entries(expected).every(
    ([field, value]) =>
      JSON.stringify(actual[field as keyof MetadataValues]) === JSON.stringify(value),
  );
}

function decodeMetadataJobDetail(value: unknown) {
  if (!object(value) || value.schemaVersion !== 1 || !Object.hasOwn(value, 'job')) fail('response');
  if (Object.hasOwn(value, 'admissionResults')) {
    const decoded = decodeAutomationJobResponse(value);
    if (!decoded.job) fail('response');
    return { schemaVersion: 1 as const, job: decoded.job };
  }
  if (!exact(value, ['schemaVersion', 'job'])) fail('response');
  return { schemaVersion: 1 as const, job: decodeMetadataJob(value.job) };
}

function metadataJobItem(job: ReturnType<typeof decodeMetadataJob>, trackId: string) {
  const matches = job.items.filter(
    (item) => item.originalTrackId === trackId || item.currentTrackId === trackId,
  );
  if (matches.length !== 1) fail('response');
  return matches[0]!;
}

/** A refusal that the caller asked for with `expected`, instead of the endpoint's own response. */
const refusedBody = (value: unknown): value is { error: Record<string, unknown> } =>
  object(value) && object(value.error);
const refusedAs = (value: unknown, code: contracts.ApiErrorCode) =>
  refusedBody(value) && value.error.code === code;

function decodeMetadataJobList(value: unknown) {
  if (
    !object(value) ||
    value.schemaVersion !== 1 ||
    !Array.isArray(value.jobs) ||
    !(value.nextCursor === null || text(value.nextCursor, 4096))
  )
    fail('response');
  return { jobs: value.jobs.map(decodeMetadataJob), nextCursor: value.nextCursor };
}

const metadataCheckpoint = (
  step: Id3OrganizationMetadataStepKind,
  jobId: string,
  item: ReturnType<typeof metadataJobItem>,
) => ({
  kind: 'metadata' as const,
  step,
  jobId,
  resultRevision: item.resultRevision,
  serverStage: item.stage,
  currentTrackId: item.currentTrackId,
});
const organizationCheckpoint = (job: OrganizationJob) => ({
  kind: 'organization' as const,
  jobId: job.id,
  newTrackId: job.newTrackId,
  serverStage: job.stage,
});

function required(value: string | undefined, code: string): string {
  if (!text(value, 4096)) fail(code);
  return value;
}

function apiRoot(raw: string) {
  try {
    const url = new URL(raw);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      fail('api');
    return url.toString().replace(/\/$/, '');
  } catch (error) {
    if (error instanceof Error && error.message === 'client_failed:api') throw error;
    return fail('api');
  }
}

export async function runId3OrganizeCommand(options: Id3OrganizeCommandOptions): Promise<any> {
  const request = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  const token = readPrivateToken(options.tokenFile);
  const base = apiRoot(options.api);
  const headers = { authorization: `Bearer ${token}` };
  const stopBoundBatch = (code: string) => {
    if (options.stateFile && options.trackId)
      stopId3OrganizationBatch(options.stateFile, options.trackId, code);
  };
  const send = async (
    path: string,
    init: RequestInit = {},
    expected: readonly number[] = [200],
    replayLost = false,
  ) => {
    const execute = () =>
      request(base + path, { ...init, headers: { ...headers, ...(init.headers ?? {}) } });
    let response: Response;
    try {
      response = await execute();
    } catch {
      if (!replayLost) {
        stopBoundBatch('upstream_unavailable');
        return fail('network');
      }
      try {
        response = await execute();
      } catch {
        stopBoundBatch('upstream_unavailable');
        return fail('network');
      }
    }
    if (!expected.includes(response.status)) {
      if (response.status === 401) stopBoundBatch('unauthenticated');
      else if (response.status === 403) stopBoundBatch('forbidden');
      else if ([502, 503, 504].includes(response.status)) stopBoundBatch('upstream_unavailable');
      fail(`http_${response.status}`);
    }
    return response;
  };
  const call = async (...request: Parameters<typeof send>) => {
    const response = await send(...request);
    if (response.status === 204) return undefined;
    try {
      return await response.json();
    } catch {
      return fail('response');
    }
  };
  const jsonPost = (path: string, body: unknown, expected: readonly number[], replay = false) =>
    call(
      path,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
      expected,
      replay,
    );
  const target = () => ({
    trackId: required(options.trackId, 'target'),
    expectedRevision: required(options.revision, 'target'),
  });

  const requestPreview = (
    body: { trackId: string; expectedRevision: string },
    expected: readonly number[],
  ) =>
    jsonPost(
      '/metadata-organization/previews',
      { ...body, destinationPolicy: 'id3-managed-v1' },
      expected,
    );
  const previewOrganization = async (body: { trackId: string; expectedRevision: string }) =>
    decodeOrganizationPreview(await requestPreview(body, [200]));

  const sweepCall = async (path: string, init: RequestInit = {}) => {
    let response: Response;
    try {
      response = await request(base + path, {
        ...init,
        headers: { ...headers, ...(init.headers ?? {}) },
      });
    } catch {
      return fail('network');
    }
    if (response.status !== 200) {
      let code: unknown;
      try {
        const body = (await response.json()) as { error?: { code?: unknown } };
        code = body.error?.code;
      } catch {
        // Error bodies are intentionally not reflected into stderr.
      }
      if (
        typeof code === 'string' &&
        [
          'snapshot_expired',
          'snapshot_scope_changed',
          'snapshot_capacity',
          'inventory_incomplete',
          'selection_too_large',
        ].includes(code)
      )
        fail(code);
      if (response.status === 401) fail('unauthenticated');
      if (response.status === 403) fail('forbidden');
      if ([502, 503, 504].includes(response.status)) fail('upstream_unavailable');
      fail(`http_${response.status}`);
    }
    try {
      return await response.json();
    } catch {
      return fail('response');
    }
  };

  if (options.command === 'scan-start') {
    const response = await jsonPost('/scan', {}, [200]);
    if (
      !object(response) ||
      !exact(response, ['schemaVersion', 'accepted']) ||
      response.schemaVersion !== 1 ||
      response.accepted !== true
    )
      fail('response');
    return { schemaVersion: 1 as const, accepted: true as const };
  }
  if (options.command === 'scan-status') {
    const response = await call('/scan');
    if (
      !object(response) ||
      !exact(response, ['schemaVersion', 'scanning', 'count']) ||
      response.schemaVersion !== 1 ||
      typeof response.scanning !== 'boolean' ||
      !Number.isSafeInteger(response.count) ||
      Number(response.count) < 0
    )
      fail('response');
    return {
      schemaVersion: 1 as const,
      scanning: response.scanning,
      count: Number(response.count),
    };
  }

  if (options.command === 'sweep-start') {
    const stateFile = required(options.stateFile, 'state_file');
    const capture = async (pageValue: unknown) => {
      const page = decodeUnorganizedSelectionPage(pageValue);
      if (!existsSync(stateFile)) {
        createId3OrganizationSweepJournal({ path: stateFile, api: base, token, page });
        return;
      }
      appendId3OrganizationSweepPage(stateFile, base, token, page);
    };
    try {
      if (!existsSync(stateFile)) {
        await capture(
          await sweepCall('/metadata-organization/unorganized-selections', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ schemaVersion: 1 }),
          }),
        );
      } else {
        verifyId3OrganizationSweepContext(stateFile, base, token);
      }
      while (true) {
        const journal = verifyId3OrganizationSweepContext(stateFile, base, token);
        if (journal.state !== 'capturing') break;
        if (Date.now() >= journal.expiresAt) fail('snapshot_expired');
        if (journal.nextCursor === null) fail('capture_checkpoint_missing');
        const query = new URLSearchParams({ cursor: journal.nextCursor, limit: '100' });
        await capture(
          await sweepCall(
            '/metadata-organization/unorganized-selections/' +
              encodeURIComponent(journal.selectionId) +
              '/pages?' +
              query.toString(),
          ),
        );
      }
    } catch (error) {
      const code =
        error instanceof Error && error.message.startsWith('client_failed:')
          ? error.message.slice('client_failed:'.length)
          : 'unknown';
      if (
        existsSync(stateFile) &&
        [
          'snapshot_expired',
          'snapshot_scope_changed',
          'selection_too_large',
          'capture_checkpoint_missing',
        ].includes(code)
      ) {
        const journal = verifyId3OrganizationSweepContext(stateFile, base, token);
        if (journal.state === 'capturing') blockId3OrganizationSweep(stateFile, code);
      } else {
        throw error;
      }
    }
    return id3OrganizationSweepStatus(stateFile);
  }
  if (options.command === 'sweep-next') {
    const stateFile = required(options.stateFile, 'state_file');
    verifyId3OrganizationSweepContext(stateFile, base, token);
    const targetItem = nextId3OrganizationSweepItem(stateFile);
    if (!targetItem) return null;
    const childPath = join(dirname(stateFile), targetItem.childFile);
    if (!targetItem.needsLiveCheck) {
      const item = nextId3OrganizationBatchItem(childPath);
      return item
        ? { ...item, mediaLinkId: targetItem.mediaLinkId, childFile: targetItem.childFile }
        : null;
    }
    const statuses = decodeOrganizationStatusResponse(
      await jsonPost(
        '/metadata-organization/statuses',
        {
          schemaVersion: 1,
          targets: [{ kind: 'media_link', mediaLinkId: targetItem.mediaLinkId }],
        },
        [200],
      ),
    );
    const status = statuses.items[0];
    if (
      statuses.items.length !== 1 ||
      status?.target.kind !== 'media_link' ||
      status.target.mediaLinkId !== targetItem.mediaLinkId
    )
      fail('response');
    if (status.state === 'needs_organization') {
      const item = nextId3OrganizationBatchItem(childPath);
      return item
        ? { ...item, mediaLinkId: targetItem.mediaLinkId, childFile: targetItem.childFile }
        : null;
    }
    const outcome =
      status.state === 'organized'
        ? 'already_organized'
        : status.state === 'processing'
          ? 'deferred_processing'
          : status.state === 'attention'
            ? 'deferred_attention'
            : 'blocked_identity';
    finalizeId3OrganizationSweepItem(childPath, targetItem.mediaLinkId, outcome);
    const refreshed = id3OrganizationSweepStatus(stateFile);
    return {
      schemaVersion: 1 as const,
      mediaLinkId: targetItem.mediaLinkId,
      outcome,
      aggregate: refreshed.aggregate,
    };
  }
  if (options.command === 'sweep-status') {
    const stateFile = required(options.stateFile, 'state_file');
    verifyId3OrganizationSweepContext(stateFile, base, token);
    return id3OrganizationSweepStatus(stateFile);
  }

  if (options.command === 'batch-start') {
    const stateFile = required(options.stateFile, 'state_file');
    const source = options.source;
    if (!source || (source === 'playlist' && !options.playlistId)) fail('source');
    const selection = decodeOrganizationSelection(
      await jsonPost(
        '/metadata-organization/selections',
        {
          source:
            source === 'favorites'
              ? { kind: 'favorites' }
              : { kind: 'playlist', playlistId: options.playlistId },
        },
        [200],
      ),
    );
    createId3OrganizationBatchJournal({ path: stateFile, api: base, token, selection });
    return id3OrganizationBatchStatus(stateFile);
  }
  if (options.command === 'batch-next') {
    const stateFile = required(options.stateFile, 'state_file');
    verifyId3OrganizationBatchContext(stateFile, base, token);
    return nextId3OrganizationBatchItem(stateFile);
  }
  if (options.command === 'batch-skip') {
    const stateFile = required(options.stateFile, 'state_file');
    const trackId = required(options.trackId, 'target');
    const reason = required(options.skipReason, 'skip_reason');
    const item = boundItem(stateFile, trackId);
    planId3Skip(item);
    await refuseUnfinishedWork(item);
    skipId3OrganizationBatchItem(stateFile, trackId, reason);
    return id3OrganizationBatchStatus(stateFile);
  }
  if (options.command === 'batch-reopen-skipped') {
    const stateFile = required(options.stateFile, 'state_file');
    const trackId = required(options.trackId, 'target');
    const journal = verifyId3OrganizationBatchContext(stateFile, base, token);
    if (reopenNeedsId3Read(journal, trackId)) {
      const current = decodeMetadataSnapshot(
        await call('/tracks/' + encodeURIComponent(trackId) + '/metadata'),
      );
      if (
        current.trackId !== trackId ||
        !current.editable ||
        current.fileRevision !== required(options.revision, 'revision')
      )
        fail('journal_binding');
    }
    reopenId3OrganizationSkippedItem(
      stateFile,
      trackId,
      required(options.operationId, 'operation_id'),
      required(options.backupFile, 'backup_file'),
    );
    return id3OrganizationBatchStatus(stateFile);
  }
  if (options.command === 'batch-skip-destination-conflict') {
    const stateFile = required(options.stateFile, 'state_file');
    const trackId = required(options.trackId, 'target');
    const item = boundItem(stateFile, trackId);
    const { revision } = planId3DestinationConflict(item);
    const preview = await previewOrganization({ trackId, expectedRevision: revision });
    if (
      preview.trackId !== trackId ||
      preview.currentRevision !== revision ||
      preview.status !== 'error' ||
      preview.code !== 'destination_conflict' ||
      preview.targetKey !== null
    )
      fail('destination_conflict');
    await refuseUnfinishedWork(item);
    skipId3OrganizationBatchDestinationConflict(stateFile, trackId);
    return {
      schemaVersion: 1 as const,
      status: 'skipped' as const,
      reason: 'destination_conflict' as const,
    };
  }
  if (options.command === 'batch-block') {
    const stateFile = required(options.stateFile, 'state_file');
    const trackId = required(options.trackId, 'target');
    const bound = boundItem(stateFile, trackId);
    const plan = planId3Block(bound);
    const block = async (reason: string, checkpoint?: Id3OrganizationBatchCheckpoint) => {
      await refuseUnfinishedWork(bound);
      blockId3OrganizationBatchItem(stateFile, trackId, reason, checkpoint);
      return { schemaVersion: 1 as const, status: 'blocked' as const, reason };
    };
    if (plan.check === 'preview') {
      // A 422 comes after the revision matched: the unchanged file could not be read just now.
      const found = await requestPreview(
        { trackId, expectedRevision: plan.revision },
        [200, 404, 409],
      );
      if (refusedBody(found)) return await block(await refusedPreviewReason(trackId, plan, found));
      const preview = decodeOrganizationPreview(found);
      if (preview.trackId !== trackId || preview.currentRevision !== plan.revision)
        fail('response');
      if (preview.status === 'error') return await block(preview.code);
      // This preview has just read the file and found it unchanged.
      if (await isUnconfirmedTooLong(plan.jobId, trackId))
        return await block('reflection_unavailable');
      return fail('not_blocked');
    }
    if (plan.check === 'metadata') {
      const { job, item } = await readMetadataJob(plan.target.jobId, trackId);
      if (!id3MetadataJobEnded(item.stage)) fail('not_blocked');
      const reason =
        item.stage === 'recovery_required' ? item.stage : (item.errorCode ?? item.stage);
      return await block(reason, metadataCheckpoint(plan.step, job.id, item));
    }
    const { job } = decodeOrganizationJobResponse(
      await call('/metadata-organization-jobs/' + encodeURIComponent(plan.jobId)),
    );
    if (job.id !== plan.jobId) fail('response');
    if (!id3OrganizationJobEnded(job.stage)) fail('not_blocked');
    return await block(job.errorCode ?? job.stage, organizationCheckpoint(job));
  }
  if (options.command === 'batch-status') {
    const stateFile = required(options.stateFile, 'state_file');
    verifyId3OrganizationBatchContext(stateFile, base, token);
    return id3OrganizationBatchStatus(stateFile);
  }
  if (
    options.command === 'batch-adopt-successor' ||
    options.command === 'batch-reconcile-shared-successor'
  ) {
    if (!options.manifest) fail('manifest');
    const stateFile = required(options.stateFile, 'state_file');
    const oldTrackId = required(options.trackId, 'target');
    const newTrackId = required(options.newTrackId, 'target');
    const journal = verifyId3OrganizationBatchContext(stateFile, base, token);
    const binding = id3OrganizationBatchBinding(stateFile, oldTrackId);
    const acceptedMetadata = options.command === 'batch-reconcile-shared-successor';
    planId3SharedSuccessor(binding, journal.source, acceptedMetadata);
    const expectedTitle = options.manifest.metadata.title ?? binding.title;
    const query = new URLSearchParams({ title: expectedTitle });
    const candidates = decodeOrganizationCandidates(
      await call('/metadata-organization/candidates?' + query.toString()),
    );
    if (
      candidates.candidates.filter((candidate) => candidate.trackId === newTrackId).length !== 1 ||
      (acceptedMetadata &&
        candidates.candidates.some((candidate) => candidate.trackId === oldTrackId))
    )
      fail('shared_successor');
    const inspected = decodeMetadataSnapshot(
      await call('/tracks/' + encodeURIComponent(newTrackId) + '/metadata'),
    );
    for (const [field, expected] of Object.entries(options.manifest.metadata)) {
      const actual = inspected.values[field as keyof typeof inspected.values];
      if (JSON.stringify(actual) !== JSON.stringify(expected)) fail('shared_successor');
    }
    if (
      options.manifest.cover &&
      inspected.coverFrames.filter(
        (frame) => frame.pictureType === 3 && frame.mimeType === 'image/jpeg',
      ).length !== 1
    )
      fail('shared_successor');
    const successorReferences = verifyId3ReferenceContext(
      required(options.referenceFile, 'reference_file'),
      base,
      token,
    );
    const restoredOriginalSnapshot =
      successorReferences.trackId === oldTrackId &&
      successorReferences.starred &&
      successorReferences.favoriteRestoredTo === newTrackId &&
      successorReferences.playlists.every(
        ({ songIds, restoredTo }) => songIds.includes(oldTrackId) && restoredTo === newTrackId,
      );
    const currentSuccessorSnapshot =
      successorReferences.trackId === newTrackId &&
      successorReferences.starred &&
      successorReferences.favoriteRestoredTo === null &&
      successorReferences.playlists.every(
        ({ songIds, restoredTo }) => songIds.includes(newTrackId) && restoredTo === null,
      );
    if (
      (acceptedMetadata && !restoredOriginalSnapshot) ||
      (!acceptedMetadata && !restoredOriginalSnapshot && !currentSuccessorSnapshot)
    )
      fail('reference_context');
    const playlists = successorReferences.playlists.map(({ id, name, owner, songIds }) => ({
      id,
      name,
      owner,
      songIds,
    }));
    const restored = decodeReferenceRestore(
      await jsonPost(
        '/metadata-organization/reference-restores',
        { trackId: oldTrackId, newTrackId, starred: true, playlists },
        [200],
      ),
    );
    if (
      restored.trackId !== oldTrackId ||
      restored.newTrackId !== newTrackId ||
      !restored.starred ||
      restored.playlistsRestored !== playlists.length
    )
      fail('reference_conflict');
    completeId3OrganizationBatchSharedItem(stateFile, oldTrackId, newTrackId, acceptedMetadata);
    return { schemaVersion: 1 as const, status: 'succeeded' as const, favoriteRestored: true };
  }
  if (options.command === 'batch-reconcile-deleted-duplicate') {
    if (!options.manifest || !options.requiredManifest) fail('manifest');
    const stateFile = required(options.stateFile, 'state_file');
    const oldTrackId = required(options.trackId, 'target');
    const existingTrackId = required(options.newTrackId, 'target');
    const journal = verifyId3OrganizationBatchContext(stateFile, base, token);
    const binding = id3OrganizationBatchBinding(stateFile, oldTrackId);
    planId3DeletedDuplicate(binding, journal.source, existingTrackId);
    const references = verifyId3ReferenceContext(
      required(options.referenceFile, 'reference_file'),
      base,
      token,
    );
    if (
      references.trackId !== oldTrackId ||
      references.starred ||
      references.favoriteRestoredTo !== null ||
      references.playlists.length !== 0
    )
      fail('reference_context');
    const expectedMetadata = {
      ...options.requiredManifest.metadata,
      ...options.manifest.metadata,
    };
    const expectedTitle = expectedMetadata.title ?? binding.title;
    const query = new URLSearchParams({ title: expectedTitle });
    const candidates = decodeOrganizationCandidates(
      await call('/metadata-organization/candidates?' + query.toString()),
    );
    if (
      candidates.candidates.some((candidate) => candidate.trackId === oldTrackId) ||
      candidates.candidates.filter((candidate) => candidate.trackId === existingTrackId).length !==
        1
    )
      fail('shared_successor');
    const inspected = decodeMetadataSnapshot(
      await call('/tracks/' + encodeURIComponent(existingTrackId) + '/metadata'),
    );
    for (const [field, expected] of Object.entries(expectedMetadata)) {
      const actual = inspected.values[field as keyof typeof inspected.values];
      if (JSON.stringify(actual) !== JSON.stringify(expected)) fail('shared_successor');
    }
    const expectedCover = options.manifest.cover ?? options.requiredManifest.cover;
    if (
      expectedCover &&
      inspected.coverFrames.filter(
        (frame) => frame.pictureType === 3 && frame.mimeType === 'image/jpeg',
      ).length !== 1
    )
      fail('shared_successor');
    completeDeletedId3OrganizationDuplicate(stateFile, oldTrackId, existingTrackId);
    return {
      schemaVersion: 1 as const,
      status: 'already_organized' as const,
      duplicateDeleted: true as const,
    };
  }
  if (options.command === 'references-snapshot') {
    const referenceFile = required(options.referenceFile, 'reference_file');
    const trackId = required(options.trackId, 'target');
    const references = decodeReferenceSnapshot(
      await jsonPost('/metadata-organization/reference-snapshots', { trackId }, [200]),
    );
    const snapshot = createId3ReferenceSnapshot({
      path: referenceFile,
      api: base,
      token,
      trackId,
      starred: references.starred,
      playlists: references.playlists,
    });
    return {
      schemaVersion: 1 as const,
      starred: snapshot.starred,
      playlistCount: snapshot.playlists.length,
    };
  }
  if (options.command === 'references-restore') {
    const referenceFile = required(options.referenceFile, 'reference_file');
    const newTrackId = required(options.newTrackId, 'target');
    const snapshot = verifyId3ReferenceContext(referenceFile, base, token);
    if (options.trackId !== undefined && options.trackId !== snapshot.trackId)
      fail('reference_context');
    const replacementFile = options.replacementReferenceFile;
    const replacement = replacementFile
      ? verifyId3ReferenceContext(replacementFile, base, token)
      : undefined;
    if (
      replacement &&
      (replacementFile === referenceFile ||
        replacement.trackId !== newTrackId ||
        replacement.trackId === snapshot.trackId)
    )
      fail('reference_context');
    const playlists = new Map<
      string,
      { id: string; name: string; owner: string; songIds: string[] }
    >();
    for (const current of [snapshot, ...(replacement ? [replacement] : [])])
      for (const { id, name, owner, songIds } of current.playlists) {
        const entry = { id, name, owner, songIds };
        const existing = playlists.get(id);
        if (existing && JSON.stringify(existing) !== JSON.stringify(entry))
          fail('reference_context');
        playlists.set(id, entry);
      }
    if (playlists.size > 1000) fail('reference_context');
    const combinedPlaylists = [...playlists.values()].sort((left, right) =>
      left.id.localeCompare(right.id),
    );
    if (combinedPlaylists.reduce((total, entry) => total + entry.songIds.length, 0) > 100000)
      fail('reference_context');
    const starred = snapshot.starred || replacement?.starred === true;
    const restored = decodeReferenceRestore(
      await jsonPost(
        '/metadata-organization/reference-restores',
        {
          trackId: snapshot.trackId,
          newTrackId,
          starred,
          playlists: combinedPlaylists,
        },
        [200],
      ),
    );
    if (
      restored.trackId !== snapshot.trackId ||
      restored.newTrackId !== newTrackId ||
      restored.starred !== starred ||
      restored.playlistsRestored !== combinedPlaylists.length
    )
      fail('reference_conflict');
    const checkpoints = [{ path: referenceFile, snapshot }];
    if (replacement && replacementFile)
      checkpoints.push({ path: replacementFile, snapshot: replacement });
    for (const { path, snapshot: current } of checkpoints) {
      checkpointId3ReferenceRestore(path, { kind: 'favorite', newTrackId });
      for (const saved of current.playlists)
        checkpointId3ReferenceRestore(path, {
          kind: 'playlist',
          playlistId: saved.id,
          newTrackId,
        });
    }
    return {
      schemaVersion: 1 as const,
      favoriteRestored: starred,
      playlistsRestored: combinedPlaylists.length,
    };
  }

  const batchBinding = () =>
    options.stateFile
      ? boundItem(options.stateFile, required(options.trackId, 'target'))
      : undefined;
  const recordResult = (trackId: string, checkpoint: Id3OrganizationBatchCheckpoint) => {
    if (options.stateFile) checkpointId3OrganizationBatch(options.stateFile, trackId, checkpoint);
  };

  if (options.command === 'candidates') {
    const query = new URLSearchParams({ title: required(options.title, 'title') });
    if (options.libraryId) query.set('libraryId', options.libraryId);
    return decodeOrganizationCandidates(
      await call('/metadata-organization/candidates?' + query.toString()),
    );
  }
  if (options.command === 'inspect')
    return decodeMetadataSnapshot(
      await call(
        '/tracks/' + encodeURIComponent(required(options.trackId, 'target')) + '/metadata',
      ),
    );
  if (options.command === 'organization-preview') return await previewOrganization(target());
  if (options.command === 'organization-replacement-approve') {
    const binding = batchBinding();
    const replacement = options.replacementManifest;
    if (!binding || !replacement) fail('journal_binding');
    const plan = planId3TargetReplacement(binding);
    const digest = (filePath: string) =>
      createHash('sha256')
        .update(privateFile(filePath, id3PrivateStateLimits.read, 'replacement_evidence'))
        .digest('hex');
    const backupReceiptDigest = digest(replacement.backupReceiptPath);
    const referenceSnapshotDigests = replacement.referenceSnapshotPaths.map(digest);
    if (new Set(referenceSnapshotDigests).size !== referenceSnapshotDigests.length)
      fail('replacement_evidence');
    const operationId = plan.operationId([
      replacement.displacedTrackId,
      backupReceiptDigest,
      referenceSnapshotDigests,
    ]);
    return decodeOrganizationJobResponse(
      await jsonPost(
        '/metadata-organization-jobs/' + encodeURIComponent(plan.jobId) + '/target-replacements',
        {
          operationId,
          displacedTrackId: replacement.displacedTrackId,
          backupReceiptDigest,
          referenceSnapshotDigests,
        },
        [200],
        true,
      ),
    );
  }
  if (options.command === 'metadata-preview') {
    if (!options.manifest) fail('manifest');
    return decodeMetadataPreview(
      await jsonPost(
        '/metadata-previews',
        { targets: [target()], patch: patchFor(options.manifest, options.coverUploadId) },
        [200],
      ),
    );
  }
  if (options.command === 'cover-upload') {
    if (!options.manifest?.cover) fail('cover');
    const image = privateFile(options.manifest.cover.path, 8 * 1024 * 1024, 'cover');
    if (!(image[0] === 0xff && image[1] === 0xd8 && image.at(-2) === 0xff && image.at(-1) === 0xd9))
      fail('cover');
    const binding = batchBinding();
    const plan =
      binding &&
      planId3CoverUpload(
        binding,
        createHash('sha256').update(image).digest('hex'),
        options.operationId,
      );
    const upload = (operationId: string, expected: readonly number[]) =>
      call(
        '/metadata-covers',
        {
          method: 'POST',
          headers: {
            'content-type': 'image/jpeg',
            'x-operation-id': operationId,
            'x-metadata-library-id': required(options.libraryId, 'library'),
          },
          body: image,
        },
        expected,
        true,
      );
    const recorded = binding?.coverUploadId;
    if (recorded && (await isUploadOf(recorded, image)))
      return {
        schemaVersion: 1 as const,
        uploadId: recorded,
        libraryId: required(options.libraryId, 'library'),
        mimeType: 'image/jpeg' as const,
        size: image.length,
        previewUrl: '/api/v1/metadata-covers/' + encodeURIComponent(recorded),
      };
    const operationId = plan?.operationId ?? options.operationId ?? randomUUID();
    let answer = await upload(operationId, plan ? [201, 404] : [201]);
    if (plan && refusedBody(answer)) answer = await upload(plan.renewedOperationId, [201]);
    const uploaded = decodeMetadataCoverUpload(answer);
    if (binding) recordResult(binding.trackId, { kind: 'cover', uploadId: uploaded.uploadId });
    return uploaded;
  }
  if (options.command === 'metadata-submit') {
    const manifest = options.manifest;
    if (!manifest) fail('manifest');
    const patch = patchFor(manifest, options.coverUploadId);
    const fields = Object.keys(patch) as MetadataField[];
    const requiredFields = fields.filter((field) => ['title', 'artist'].includes(field));
    const optionalFields = fields.filter((field) => !['title', 'artist'].includes(field));
    if (requiredFields.length && optionalFields.length) fail('mixed_claim_purpose');
    const purpose = requiredFields.length ? 'required_review' : 'optional_enrichment';
    const binding = batchBinding();
    const step: Id3OrganizationMetadataStepKind = requiredFields.length ? 'required' : 'optional';
    const plan =
      binding &&
      planId3MetadataSubmit(binding, {
        step,
        revision: options.revision,
        hasCover: manifest.cover !== undefined,
        coverUploadId: options.coverUploadId,
        operationId: options.operationId,
      });
    const operationId = plan?.operationId ?? options.operationId;
    const submission = (claim: { id: string; generation: number }) => ({
      operationId: operationId ?? randomUUID(),
      targets: [target()],
      patch,
      automation: {
        claimId: claim.id,
        claimGeneration: claim.generation,
        purpose,
        sourceNotes: 'Verified source manifest',
      },
      dryRun: false,
      ...(manifest.sourceEvidence[0] ? { sourceReference: manifest.sourceEvidence[0].url } : {}),
      ...(manifest.cover ? { usageBasis: manifest.cover.usageBasis } : {}),
    });
    const checkpointAccepted = async (value: unknown) => {
      const accepted = decodeAutomationJobResponse(value);
      if (!accepted.job || accepted.admissionResults[0]?.status !== 'accepted') fail('admission');
      const replacement = plan?.replacedBy(accepted.job.id);
      if (binding && replacement) {
        const { job, item } = await readMetadataJob(replacement, binding.trackId);
        recordResult(binding.trackId, metadataCheckpoint(step, job.id, item));
        return { schemaVersion: 1 as const, job };
      }
      if (binding)
        recordResult(
          binding.trackId,
          metadataCheckpoint(step, accepted.job.id, metadataJobItem(accepted.job, binding.trackId)),
        );
      return accepted;
    };
    /**
     * An earlier run of this operation may already own the file, so its lost response cannot be
     * replayed under a new claim. A claim ID nobody was issued can only look that job up: the
     * server admits nothing under it and records nothing.
     */
    const recoverAccepted = async () => {
      if (operationId === undefined) return undefined;
      const found = await jsonPost(
        '/metadata-jobs',
        submission({ id: randomUUID(), generation: 1 }),
        [202, 409, 422],
        true,
      );
      return object(found) && object(found.job) ? await checkpointAccepted(found) : undefined;
    };
    if (binding && plan?.provesRequired) {
      const requiredManifest = options.requiredManifest;
      if (
        !requiredManifest ||
        requiredManifest.cover !== undefined ||
        Object.keys(requiredManifest.metadata).some((field) => !['title', 'artist'].includes(field))
      )
        fail('journal_binding');
      const current = decodeMetadataSnapshot(
        await call('/tracks/' + encodeURIComponent(binding.trackId) + '/metadata'),
      );
      if (
        current.trackId !== binding.trackId ||
        !metadataValuesMatch(requiredManifest.metadata, current.values)
      )
        fail('journal_binding');
      // The file moved on: only this operation's own accepted job explains it.
      if (current.fileRevision !== options.revision)
        return (await recoverAccepted()) ?? fail('journal_binding');
    }
    const requested = await jsonPost(
      '/curation-claims',
      { operationId: randomUUID(), purpose, fields, targets: [target()] },
      [200, 409],
      true,
    );
    // 409: this account's own earlier reservation is still live.
    if (refusedBody(requested)) return (await recoverAccepted()) ?? fail('http_409');
    const claim = decodeCurationClaimResult(requested);
    if (!claim.claimId || claim.results[0]?.status !== 'granted')
      return (await recoverAccepted()) ?? fail('claim');
    const claimId = claim.claimId;
    try {
      return await checkpointAccepted(
        await jsonPost(
          '/metadata-jobs',
          submission({ id: claimId, generation: claim.generation! }),
          [202],
          true,
        ),
      );
    } finally {
      await call(
        '/curation-claims/' + encodeURIComponent(claimId),
        { method: 'DELETE' },
        [204],
        true,
      );
    }
  }
  if (options.command === 'metadata-status') {
    const binding = batchBinding();
    if (!binding) {
      const jobId = required(options.jobId, 'metadata_job');
      const trackId = required(options.trackId, 'target');
      const { job } = await readMetadataJob(jobId, trackId);
      return { schemaVersion: 1 as const, job };
    }
    const { step, target: accepted } = planId3MetadataStatus(binding);
    const { job, item } = await readMetadataJob(accepted.jobId, binding.trackId);
    recordResult(binding.trackId, metadataCheckpoint(step, job.id, item));
    return { schemaVersion: 1 as const, job };
  }
  if (options.command === 'metadata-recheck') {
    const binding = batchBinding();
    if (!binding) fail('journal_binding');
    const plan = planId3MetadataRecovery(binding);
    const { job: parent, item: reflecting } = await readMetadataJob(plan.jobId, binding.trackId);
    if (
      !['file_saved', 'reflecting'].includes(reflecting.stage) ||
      reflecting.fileSavedAt === null ||
      reflecting.resultRevision === null ||
      reflecting.resultRevision !== plan.resultRevision
    )
      fail('metadata_recheck');
    const rechecked = decodeMetadataJobDetail(
      await jsonPost(
        '/metadata-jobs/' + encodeURIComponent(parent.id) + '/rechecks',
        {
          operationId: plan.recheckOperationId(reflecting.itemId),
          itemIds: [reflecting.itemId],
        },
        [202],
        true,
      ),
    );
    if (rechecked.job.id !== parent.id) fail('response');
    recordResult(
      binding.trackId,
      metadataCheckpoint(
        plan.step,
        rechecked.job.id,
        metadataJobItem(rechecked.job, binding.trackId),
      ),
    );
    return rechecked;
  }
  if (options.command === 'metadata-retry') {
    const binding = batchBinding();
    if (!binding) fail('journal_binding');
    const plan = planId3MetadataRecovery(binding);
    const { job: parent, item: failed } = await readMetadataJob(plan.jobId, binding.trackId);
    if (
      !id3OrganizationJobEnded(failed.stage) ||
      failed.fileSavedAt !== null ||
      !failed.recoveryActions.includes('retry')
    )
      fail('metadata_retry');
    const retried = decodeMetadataJobDetail(
      await jsonPost(
        '/metadata-jobs/' + encodeURIComponent(parent.id) + '/retries',
        {
          operationId: plan.retryOperationId,
          items: [{ itemId: failed.itemId, expectedRevision: failed.previousRevision }],
        },
        [202],
        true,
      ),
    );
    recordResult(
      binding.trackId,
      metadataCheckpoint(plan.step, retried.job.id, metadataJobItem(retried.job, binding.trackId)),
    );
    return retried;
  }
  if (options.command === 'organization-submit') {
    const binding = batchBinding();
    const plan = binding && planId3Organization(binding, options, 'submit');
    const evidence = decodeEvidence(options.sourceEvidence ?? options.manifest?.sourceEvidence);
    const accepted = decodeOrganizationJobResponse(
      await jsonPost(
        '/metadata-organization-jobs',
        {
          ...target(),
          destinationPolicy: 'id3-managed-v1',
          operationId: plan?.operationId ?? options.operationId ?? randomUUID(),
          metadataJobId: required(options.metadataJobId, 'metadata_job'),
          sourceEvidence: evidence,
        },
        [202],
        true,
      ),
    );
    const record = (job: OrganizationJob) => {
      if (binding) recordResult(binding.trackId, organizationCheckpoint(job));
    };
    record(accepted.job);
    if (!options.poll) return accepted;
    return {
      schemaVersion: 1,
      job: await pollOrganization(accepted.job, options.poll, record),
    };
  }
  if (options.command === 'organization-adopt-no-op') {
    const binding = batchBinding();
    const plan = binding && planId3Organization(binding, options, 'adopt_no_op');
    const evidence = decodeEvidence(options.sourceEvidence ?? options.manifest?.sourceEvidence);
    const adopted = decodeOrganizationJobResponse(
      await jsonPost(
        '/metadata-organization-no-op-jobs',
        {
          ...target(),
          destinationPolicy: 'id3-managed-v1',
          operationId: plan?.operationId ?? options.operationId ?? randomUUID(),
          metadataJobId: required(options.metadataJobId, 'metadata_job'),
          sourceEvidence: evidence,
        },
        [202],
        true,
      ),
    );
    const trackId = required(options.trackId, 'track');
    if (
      adopted.job.stage !== 'succeeded' ||
      adopted.job.trackId !== trackId ||
      adopted.job.trackId !== adopted.job.newTrackId ||
      adopted.job.errorCode !== null ||
      adopted.job.nextOwner !== null
    )
      fail('response');
    if (binding) recordResult(binding.trackId, organizationCheckpoint(adopted.job));
    return adopted;
  }
  if (options.command === 'status') {
    const binding = batchBinding();
    if (binding) planId3OrganizationStatus(binding, options.jobId);
    const first = decodeOrganizationJobResponse(
      await call(
        '/metadata-organization-jobs/' + encodeURIComponent(required(options.jobId, 'job')),
      ),
    );
    const record = (job: OrganizationJob) => {
      if (binding) recordResult(binding.trackId, organizationCheckpoint(job));
    };
    record(first.job);
    if (!options.poll) return first;
    return {
      schemaVersion: 1 as const,
      job: await pollOrganization(first.job, options.poll, record),
    };
  }
  if (options.command === 'retry')
    return decodeOrganizationJobResponse(
      await jsonPost(
        '/metadata-organization-jobs/' +
          encodeURIComponent(required(options.jobId, 'job')) +
          '/retries',
        { operationId: options.operationId ?? randomUUID() },
        [202],
        true,
      ),
    );
  return fail('command');

  function boundItem(stateFile: string, trackId: string) {
    verifyId3OrganizationBatchContext(stateFile, base, token);
    return id3OrganizationBatchBinding(stateFile, trackId);
  }

  async function readMetadataJob(jobId: string, trackId: string) {
    const { job } = decodeMetadataJobDetail(
      await call('/metadata-jobs/' + encodeURIComponent(jobId)),
    );
    if (job.id !== jobId) fail('response');
    return { job, item: metadataJobItem(job, trackId) };
  }

  /**
   * The one condition for ending a song: no job on the server, whoever submitted it, can still
   * change its file. A job whose response was lost is recorded by running its own command again.
   */
  async function refuseUnfinishedWork(item: Id3OrganizationBatchItem) {
    const submittedJobId = planId3CurrentTrack(item);
    const trackId = submittedJobId
      ? (await readMetadataJob(submittedJobId, item.trackId)).item.currentTrackId
      : item.trackId;
    if (await hasUnfinishedEdit(trackId, submittedJobId)) fail('unfinished_work');
    const { organization } = await readOrganizationStatus(trackId);
    if (canStillMoveId3File(item, organization)) fail('unfinished_work');
  }

  async function readOrganizationStatus(trackId: string) {
    const { capturedAt, items } = decodeOrganizationStatusResponse(
      await jsonPost(
        '/metadata-organization/statuses',
        { schemaVersion: 1, targets: [{ kind: 'track', trackId }] },
        [200],
      ),
    );
    const organization = items[0];
    if (
      items.length !== 1 ||
      organization?.target.kind !== 'track' ||
      organization.target.trackId !== trackId
    )
      fail('response');
    return { capturedAt, organization };
  }

  /**
   * The inventory names every account's work, but only for a file that it can identify. This token's
   * own jobs, newest first, also show a lost job on a file that the inventory lost sight of.
   */
  async function hasUnfinishedEdit(trackId: string, submittedJobId: string | null) {
    const curation = await call(
      '/tracks/' + encodeURIComponent(trackId) + '/curation',
      {},
      [200, 404, 409],
    );
    if (
      !refusedBody(curation) &&
      decodeCurationDetail(curation).activeWork.some(({ stage }) => canStillEditId3File(stage))
    )
      return true;
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({ limit: '100', ...(cursor ? { cursor } : {}) });
      const page = decodeMetadataJobList(await call('/metadata-jobs?' + query.toString()));
      const edits = page.jobs
        .flatMap((job) => job.items)
        .filter((item) => [item.originalTrackId, item.currentTrackId].includes(trackId));
      if (edits.some(({ stage }) => canStillEditId3File(stage))) return true;
      // The server took the recorded job only because the file had no unfinished one before it.
      if (page.jobs.some(({ id }) => id === submittedJobId)) return false;
      if (page.nextCursor !== null && page.nextCursor === cursor) fail('response');
      cursor = page.nextCursor;
    } while (cursor !== null);
    return false;
  }

  /**
   * Whether the server saved this edit at least an hour ago, by its own clock, and still could not
   * look it up in gonic. Until then a scan or a short outage may explain it.
   */
  async function isUnconfirmedTooLong(jobId: string, trackId: string) {
    const { item } = await readMetadataJob(jobId, trackId);
    if (item.stage !== 'reflecting' || item.errorCode !== 'reflection_unavailable') return false;
    const { capturedAt } = await readOrganizationStatus(item.currentTrackId);
    return item.fileSavedAt !== null && capturedAt - item.fileSavedAt >= 60 * 60 * 1000;
  }

  /**
   * Why a refused preview is final. A fresh read shows another revision, or no track at all. When
   * the read is refused too, the track ID names another file than the one that was edited, or a
   * file that is not readable audio any more. When only the preview conflicts, gonic was scanned
   * and still shows other values than the saved file.
   */
  async function refusedPreviewReason(
    trackId: string,
    { jobId, revision }: { jobId: string; revision: string },
    refusal: unknown,
  ) {
    const conflicts = refusedAs(refusal, 'conflict');
    const found = await call('/tracks/' + encodeURIComponent(trackId) + '/metadata', {}, [
      200,
      404,
      ...(conflicts ? [409, 422] : []),
    ]);
    if (refusedAs(found, 'conflict') || refusedAs(found, 'invalid_request')) return 'file_changed';
    if (refusedBody(found)) return 'track_missing';
    const current = decodeMetadataSnapshot(found);
    if (current.trackId !== trackId) fail('response');
    if (current.fileRevision !== revision) return 'file_changed';
    const { item } = await readMetadataJob(jobId, trackId);
    if (!conflicts || item.stage !== 'reflecting' || item.errorCode !== 'reflection_mismatch')
      fail('not_blocked');
    // The server previews a file whose album alone waits, so only a lasting conflict is final.
    const repeated = await requestPreview({ trackId, expectedRevision: revision }, [200, 409]);
    return refusedAs(repeated, 'conflict') ? 'reflection_mismatch' : fail('not_blocked');
  }

  /** Whether the server still has this upload and it is this image, whichever operation made it. */
  async function isUploadOf(uploadId: string, image: Buffer) {
    const found = await send(
      '/metadata-covers/' + encodeURIComponent(uploadId),
      {},
      [200, 404],
      true,
    );
    return found.status === 200 && image.equals(Buffer.from(await found.arrayBuffer()));
  }

  /** Reports each change it sees, so a job that ends in failure is recorded before it throws. */
  async function pollOrganization(
    initial: OrganizationJob,
    poll: PollOptions,
    record: (job: OrganizationJob) => void,
  ) {
    if (
      !Number.isSafeInteger(poll.attempts) ||
      poll.attempts < 1 ||
      poll.attempts > 600 ||
      !Number.isSafeInteger(poll.intervalMs) ||
      poll.intervalMs < 0 ||
      poll.intervalMs > 60000 ||
      !Number.isSafeInteger(poll.recoveryRetries) ||
      poll.recoveryRetries < 0 ||
      poll.recoveryRetries > 3
    )
      fail('poll');
    let job = initial;
    const observe = (next: OrganizationJob) => {
      const changed = next.stage !== job.stage || next.newTrackId !== job.newTrackId;
      job = next;
      if (changed) record(job);
    };
    const retriedOwners = new Set<string>();
    for (let attempt = 0; attempt < poll.attempts; attempt++) {
      if (job.stage === 'succeeded') return job;
      if (id3OrganizationJobEnded(job.stage)) fail('job_terminal');
      if (job.stage === 'recovery_required') {
        if (!job.nextOwner) fail('recovery_required');
        if (!retriedOwners.has(job.nextOwner)) {
          if (retriedOwners.size >= poll.recoveryRetries) fail('recovery_required');
          retriedOwners.add(job.nextOwner);
          observe(
            decodeOrganizationJobResponse(
              await jsonPost(
                '/metadata-organization-jobs/' + encodeURIComponent(job.id) + '/retries',
                { operationId: randomUUID() },
                [202],
                true,
              ),
            ).job,
          );
        }
      }
      await sleep(poll.intervalMs);
      observe(
        decodeOrganizationJobResponse(
          await call('/metadata-organization-jobs/' + encodeURIComponent(job.id)),
        ).job,
      );
    }
    return fail('job_timeout');
  }
}

function decodeReferenceSnapshot(response: unknown) {
  if (
    !object(response) ||
    !exact(response, ['schemaVersion', 'trackId', 'starred', 'playlists']) ||
    response.schemaVersion !== 1 ||
    !text(response.trackId, 2048) ||
    typeof response.starred !== 'boolean' ||
    !Array.isArray(response.playlists) ||
    response.playlists.length > 1000
  )
    fail('response');
  const playlists = response.playlists.map((entry) => {
    if (
      !object(entry) ||
      !exact(entry, ['id', 'name', 'owner', 'songIds']) ||
      !text(entry.id, 2048) ||
      !text(entry.name, 4096) ||
      !text(entry.owner, 2048) ||
      !Array.isArray(entry.songIds) ||
      entry.songIds.length > 100000 ||
      entry.songIds.some((id) => !text(id, 2048))
    )
      fail('response');
    return entry as unknown as { id: string; name: string; owner: string; songIds: string[] };
  });
  return {
    schemaVersion: 1 as const,
    trackId: response.trackId,
    starred: response.starred,
    playlists,
  };
}

function decodeReferenceRestore(response: unknown) {
  if (
    !object(response) ||
    !exact(response, ['schemaVersion', 'trackId', 'newTrackId', 'starred', 'playlistsRestored']) ||
    response.schemaVersion !== 1 ||
    !text(response.trackId, 2048) ||
    !text(response.newTrackId, 2048) ||
    typeof response.starred !== 'boolean' ||
    !Number.isSafeInteger(response.playlistsRestored) ||
    Number(response.playlistsRestored) < 0 ||
    Number(response.playlistsRestored) > 1000
  )
    fail('response');
  return response as unknown as {
    schemaVersion: 1;
    trackId: string;
    newTrackId: string;
    starred: boolean;
    playlistsRestored: number;
  };
}

function parseArgs(argv: string[]) {
  const command = argv[0] as Id3OrganizeCommandOptions['command'];
  const values = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith('--') || value === undefined) fail('arguments');
    values.set(key.slice(2), value);
  }
  const manifest = values.get('manifest')
    ? readPrivateManifest(resolve(values.get('manifest')!))
    : undefined;
  const requiredManifest = values.get('required-manifest')
    ? readPrivateManifest(resolve(values.get('required-manifest')!))
    : undefined;
  const replacementManifest = values.get('replacement-manifest')
    ? readPrivateReplacementManifest(resolve(values.get('replacement-manifest')!))
    : undefined;
  const result: Id3OrganizeCommandOptions = {
    command,
    api: required(values.get('api'), 'api'),
    tokenFile: resolve(required(values.get('token-file'), 'private_token')),
  };
  const optional = [
    ['title', 'title'],
    ['library-id', 'libraryId'],
    ['track-id', 'trackId'],
    ['revision', 'revision'],
    ['job-id', 'jobId'],
    ['metadata-job-id', 'metadataJobId'],
    ['operation-id', 'operationId'],
    ['cover-upload-id', 'coverUploadId'],
    ['state-file', 'stateFile'],
    ['backup-file', 'backupFile'],
    ['playlist-id', 'playlistId'],
    ['skip-reason', 'skipReason'],
    ['reference-file', 'referenceFile'],
    ['replacement-reference-file', 'replacementReferenceFile'],
    ['new-track-id', 'newTrackId'],
  ] as const;
  for (const [flag, property] of optional) {
    const value = values.get(flag);
    if (value) result[property] = value;
  }
  const source = values.get('source');
  if (source !== undefined) {
    if (!['favorites', 'playlist'].includes(source)) fail('source');
    result.source = source as 'favorites' | 'playlist';
  }
  if (manifest) result.manifest = manifest;
  if (requiredManifest) result.requiredManifest = requiredManifest;
  if (replacementManifest) result.replacementManifest = replacementManifest;
  if (values.get('poll-attempts'))
    result.poll = {
      attempts: Number(values.get('poll-attempts')),
      intervalMs: Number(values.get('poll-interval-ms') ?? 1000),
      recoveryRetries: Number(values.get('recovery-retries') ?? 1),
    };
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await runId3OrganizeCommand(parseArgs(process.argv.slice(2)));
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    process.stderr.write(
      /^client_failed:[a-z0-9_]+$/.test(message) ? message + '\n' : 'client_failed:unknown\n',
    );
    process.exitCode = 1;
  }
}
