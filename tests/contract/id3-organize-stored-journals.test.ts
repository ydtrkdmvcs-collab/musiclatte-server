import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  id3OrganizationBatchStatus,
  readId3OrganizationBatchJournal,
} from '../../tools/id3-organize-batch-journal.js';
import { readId3ReferenceSnapshot } from '../../tools/id3-organize-reference-guard.js';

// Synthetic copies of every shape a stored journal can hold. They are written out field by field
// on purpose: a change to the reader must not silently change these files with it.
const store = (value: unknown) => {
  const path = join(mkdtempSync(join(tmpdir(), 'musiclatte-stored-journal-')), 'journal.json');
  writeFileSync(path, JSON.stringify(value) + '\n', { mode: 0o600 });
  return path;
};
const journal = (schemaVersion: 1 | 2 | 3, source: unknown, items: unknown[]) => ({
  schemaVersion,
  apiFingerprint: '1'.repeat(64),
  credentialFingerprint: '2'.repeat(64),
  selectionRevision: '3'.repeat(64),
  source,
  stopped: false,
  stopCode: null,
  items,
});
const step = (operationId: string, job: [string, string | null, string] | null = null) => ({
  operationId,
  jobId: job?.[0] ?? null,
  resultRevision: job?.[1] ?? null,
  serverStage: job?.[2] ?? null,
});
type Fields = Partial<{
  state: string;
  errorCode: string;
  coverUploadId: string;
  required: [string, string | null, string];
  optional: [string, string | null, string];
  organizationJobId: string;
  newTrackId: string;
  serverStage: string;
}>;
const item = (id: string, index: number, fields: Fields) => ({
  trackId: id,
  title: `${id} title`,
  artist: 'Demo artist',
  album: null,
  occurrenceIndexes: [index],
  state: fields.state,
  errorCode: fields.errorCode ?? null,
  operations: { cover: `${id}-cover`, organization: `${id}-organization` },
  coverUploadId: fields.coverUploadId ?? null,
  metadataSteps: {
    required: step(`${id}-required`, fields.required),
    optional: step(`${id}-optional`, fields.optional),
  },
  organizationJobId: fields.organizationJobId ?? null,
  newTrackId: fields.newTrackId ?? null,
  serverStage: fields.serverStage ?? null,
});

const done: [string, string, string] = ['metadata-job', 'revision-2', 'succeeded'];
const collectionStates: Record<string, Fields> = {
  pending: { state: 'pending' },
  researching: { state: 'researching' },
  'researching-with-cover': { state: 'researching', coverUploadId: 'upload' },
  'required-queued': { state: 'metadata_accepted', required: ['required-job', null, 'queued'] },
  'required-failed': { state: 'metadata_accepted', required: ['required-job', null, 'failed'] },
  'optional-only-reflecting': {
    state: 'metadata_accepted',
    optional: ['optional-job', 'revision-2', 'reflecting'],
  },
  'both-steps': { state: 'metadata_accepted', required: done, optional: done },
  'organization-queued': {
    state: 'organization_accepted',
    optional: done,
    organizationJobId: 'organization-job',
    serverStage: 'queued',
  },
  'organization-failed': {
    state: 'organization_accepted',
    optional: done,
    organizationJobId: 'organization-job',
    serverStage: 'failed',
  },
  succeeded: {
    state: 'succeeded',
    required: done,
    organizationJobId: 'organization-job',
    newTrackId: 'moved',
    serverStage: 'succeeded',
  },
  'succeeded-untouched-shared': {
    state: 'succeeded',
    newTrackId: 'shared',
    serverStage: 'succeeded',
  },
  'succeeded-accepted-shared': {
    state: 'succeeded',
    optional: done,
    newTrackId: 'shared',
    serverStage: 'succeeded',
  },
  skipped: { state: 'skipped', errorCode: 'ambiguous_release' },
  blocked: { state: 'blocked', errorCode: 'unsupported_format' },
};
const sweepStates: Record<string, Fields> = {
  ...collectionStates,
  already: { state: 'already_organized', errorCode: 'already_organized' },
  'already-deleted-duplicate': {
    state: 'already_organized',
    errorCode: 'already_organized',
    required: done,
    newTrackId: 'existing',
  },
  processing: { state: 'deferred_processing', errorCode: 'deferred_processing' },
  attention: { state: 'deferred_attention', errorCode: 'deferred_attention' },
  identity: { state: 'blocked_identity', errorCode: 'blocked_identity' },
  'conflict-after-metadata': {
    state: 'skipped',
    errorCode: 'destination_conflict',
    coverUploadId: 'upload',
    optional: done,
  },
};
delete sweepStates['succeeded-accepted-shared'];

describe('stored ID3 journals', () => {
  it('reads every stored version 2 item unchanged', () => {
    const items = Object.entries(collectionStates).map(([id, fields], index) =>
      item(id, index, fields),
    );
    const stored = journal(2, { kind: 'favorites' }, items);
    const path = store(stored);
    expect(readId3OrganizationBatchJournal(path)).toEqual(stored);
    expect(id3OrganizationBatchStatus(path)).toMatchObject({
      total: 14,
      succeeded: 3,
      skipped: 1,
      blocked: 1,
      pending: 9,
      current: { trackId: 'pending' },
    });
  });

  it('reads every stored version 3 item unchanged', () => {
    const items = Object.entries(sweepStates).map(([id, fields], index) => ({
      mediaLinkId: `${id}-link`,
      ...item(id, index, fields),
    }));
    const stored = journal(3, { kind: 'unorganized', selectionId: 'selection' }, items);
    const path = store(stored);
    expect(readId3OrganizationBatchJournal(path)).toEqual(stored);
    expect(id3OrganizationBatchStatus(path)).toMatchObject({
      total: 19,
      succeeded: 2,
      skipped: 2,
      blocked: 1,
      alreadyOrganized: 2,
      deferredProcessing: 1,
      deferredAttention: 1,
      blockedIdentity: 1,
      pending: 9,
    });
  });

  it('normalizes every stored version 1 item without rewriting the file', () => {
    const legacy = (id: string, index: number, fields: Record<string, unknown>) => ({
      trackId: id,
      title: `${id} title`,
      artist: null,
      album: null,
      occurrenceIndexes: [index],
      state: 'pending',
      errorCode: null,
      operations: {
        cover: `${id}-cover`,
        metadata: `${id}-metadata`,
        organization: `${id}-organization`,
      },
      coverUploadId: null,
      metadataJobId: null,
      resultRevision: null,
      organizationJobId: null,
      newTrackId: null,
      serverStage: null,
      ...fields,
    });
    const accepted = { metadataJobId: 'metadata-job', resultRevision: 'revision-2' };
    const path = store(
      journal(1, { kind: 'playlist', playlistId: 'playlist', name: 'Demo playlist' }, [
        legacy('pending', 0, {}),
        legacy('researching', 1, { state: 'researching', coverUploadId: 'upload' }),
        legacy('accepted', 2, {
          state: 'metadata_accepted',
          ...accepted,
          serverStage: 'succeeded',
        }),
        legacy('organizing', 3, {
          state: 'organization_accepted',
          ...accepted,
          organizationJobId: 'organization-job',
          serverStage: 'moving',
        }),
        legacy('succeeded', 4, {
          state: 'succeeded',
          ...accepted,
          organizationJobId: 'organization-job',
          newTrackId: 'moved',
          serverStage: 'succeeded',
        }),
        legacy('skipped', 5, { state: 'skipped', errorCode: 'metadata_incomplete' }),
        legacy('blocked', 6, { state: 'blocked', errorCode: 'destination_conflict' }),
      ]),
    );
    const before = readFileSync(path, 'utf8');
    const read = readId3OrganizationBatchJournal(path);
    expect(read.schemaVersion).toBe(2);
    expect(
      read.items.map(({ state, metadataSteps, serverStage }) => [
        state,
        metadataSteps.optional.operationId,
        metadataSteps.optional.jobId,
        metadataSteps.optional.serverStage,
        serverStage,
      ]),
    ).toEqual([
      ['pending', 'pending-metadata', null, null, null],
      ['researching', 'researching-metadata', null, null, null],
      ['metadata_accepted', 'accepted-metadata', 'metadata-job', 'succeeded', null],
      ['organization_accepted', 'organizing-metadata', 'metadata-job', 'succeeded', 'moving'],
      ['succeeded', 'succeeded-metadata', 'metadata-job', 'succeeded', 'succeeded'],
      ['skipped', 'skipped-metadata', null, null, null],
      ['blocked', 'blocked-metadata', null, null, null],
    ]);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  it.each([
    ['a job before research', { state: 'researching', required: done }],
    ['accepted metadata without a job', { state: 'metadata_accepted' }],
    [
      'a failed step below a later step',
      {
        state: 'metadata_accepted',
        required: ['required-job', null, 'failed'],
        optional: done,
      },
    ],
    [
      'organization without a usable revision',
      {
        state: 'organization_accepted',
        optional: ['optional-job', null, 'queued'],
        organizationJobId: 'organization-job',
      },
    ],
    ['success without a successor', { state: 'succeeded', serverStage: 'succeeded' }],
    ['a skip without its reason', { state: 'skipped' }],
    [
      'an ordinary skip of accepted metadata',
      {
        state: 'skipped',
        errorCode: 'ambiguous_release',
        optional: done,
      },
    ],
    [
      'a sweep outcome in a collection',
      {
        state: 'already_organized',
        errorCode: 'already_organized',
      },
    ],
  ] as [string, Fields][])('rejects %s', (_name, fields) => {
    const path = store(journal(2, { kind: 'favorites' }, [item('A', 0, fields)]));
    expect(() => readId3OrganizationBatchJournal(path)).toThrow('client_failed:journal_invalid');
  });

  it('reads a stored reference snapshot with its unused restore plan fields', () => {
    const snapshot = {
      schemaVersion: 1,
      apiFingerprint: '1'.repeat(64),
      credentialFingerprint: '2'.repeat(64),
      trackId: 'old',
      starred: true,
      favoriteRestoredTo: null,
      playlists: [
        {
          id: 'playlist',
          name: 'Demo playlist',
          owner: 'demo-user',
          revision: '4'.repeat(64),
          songIds: ['old', 'other', 'old'],
          appendOperationId: 'append',
          reorderOperationId: 'reorder',
          restoredTo: null,
        },
      ],
    };
    expect(readId3ReferenceSnapshot(store(snapshot))).toEqual(snapshot);
  });
});
