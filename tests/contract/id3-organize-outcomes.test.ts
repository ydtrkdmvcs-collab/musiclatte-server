import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { curationFields, type OrganizationSelectionSource } from '@musiclatte/contracts';
import { describe, expect, it } from 'vitest';
import {
  checkpointId3OrganizationBatch,
  createId3OrganizationBatchJournal,
  createId3OrganizationSweepChildJournal,
  id3OrganizationBatchStatus,
  nextId3OrganizationBatchItem,
  readId3OrganizationBatchJournal,
  recordId3OrganizationBatchFailure,
  reopenId3OrganizationSkippedItem,
  skipId3OrganizationBatchItem,
} from '../../tools/id3-organize-batch-journal.js';
import {
  runId3OrganizeCommand,
  type Id3OrganizeCommandOptions,
} from '../../tools/id3-organize-client.js';

const api = 'https://music.example/api/v1';
const token = 'mlpat_' + 'o'.repeat(48);
const sourceEvidence = [
  { url: 'https://artist.example/release', kind: 'official_artist' as const, fields: ['album'] },
] as Id3OrganizeCommandOptions['sourceEvidence'] & object;

function files() {
  const root = mkdtempSync(join(tmpdir(), 'musiclatte-id3-outcome-'));
  const tokenFile = join(root, 'token');
  writeFileSync(tokenFile, token, { mode: 0o600 });
  return { root, tokenFile, stateFile: join(root, 'batch.json') };
}

/** What the server says about song A when none of its jobs is unfinished. */
function idleServer(path: string) {
  if (path === '/tracks/A/curation') return curation([]);
  if (path === '/metadata-organization/statuses')
    return organizationStatus('needs_organization', 'never_organized', null);
  if (path === '/metadata-jobs/metadata-job') return metadataJob('succeeded', null, []);
  if (path.startsWith('/metadata-jobs?')) return jobList([]);
  return undefined;
}
function answer(
  path: string,
  init: RequestInit,
  respond: (path: string, init: RequestInit) => Response | undefined,
) {
  const response = respond(path, init) ?? idleServer(path);
  if (!response) throw new Error(`unexpected request ${path}`);
  return response;
}
/** Answers one endpoint and leaves the rest to the idle server. */
const at = (endpoint: string, respond: () => Response) => (path: string) =>
  path.startsWith(endpoint) ? respond() : undefined;

/** A two-item journal whose first item is being researched, and a client bound to it. */
function batch(source: OrganizationSelectionSource | 'unorganized' = { kind: 'favorites' }) {
  const paths = files();
  const items = ['A', 'B'].map((trackId, index) => ({
    trackId,
    title: `${trackId} title`,
    artist: 'Demo artist',
    album: null,
    occurrenceIndexes: [index],
  }));
  if (source === 'unorganized')
    createId3OrganizationSweepChildJournal({
      path: paths.stateFile,
      api,
      token,
      selectionId: 'selection',
      selectionRevision: 'a'.repeat(64),
      items: items.map(({ occurrenceIndexes: _, ...entry }, ordinal) => ({
        ordinal,
        item: { mediaLinkId: `${entry.trackId}-link`, ...entry },
      })),
    });
  else
    createId3OrganizationBatchJournal({
      path: paths.stateFile,
      api,
      token,
      selection: {
        schemaVersion: 1,
        capturedAt: 1,
        source,
        selectionRevision: 'a'.repeat(64),
        occurrenceCount: 2,
        uniqueTrackCount: 2,
        items,
      },
    });
  nextId3OrganizationBatchItem(paths.stateFile);
  const run = (
    command: Id3OrganizeCommandOptions['command'],
    respond: (path: string, init: RequestInit) => Response | undefined = () => undefined,
    options: Partial<Id3OrganizeCommandOptions> = {},
  ) =>
    runId3OrganizeCommand({
      api,
      tokenFile: paths.tokenFile,
      stateFile: paths.stateFile,
      trackId: 'A',
      command,
      sleep: async () => {},
      fetch: (async (input: string, init: RequestInit = {}) =>
        answer(input.slice(api.length), init, respond)) as typeof fetch,
      ...options,
    });
  return {
    ...paths,
    run,
    first: () => readId3OrganizationBatchJournal(paths.stateFile).items[0]!,
    next: () => nextId3OrganizationBatchItem(paths.stateFile)?.trackId,
    metadata: (serverStage: string, resultRevision: string | null = 'revision-2') =>
      checkpointId3OrganizationBatch(paths.stateFile, 'A', {
        kind: 'metadata',
        step: 'optional',
        jobId: 'metadata-job',
        resultRevision,
        serverStage,
      }),
    organization: (serverStage: string) =>
      checkpointId3OrganizationBatch(paths.stateFile, 'A', {
        kind: 'organization',
        jobId: 'organization-job',
        newTrackId: null,
        serverStage,
      }),
  };
}

const curation = (activeWork: { jobId: string; stage: string }[]) => {
  const unknown = {
    status: 'unknown',
    evidenceRevision: null,
    lastAttemptAt: null,
    lastUpdatedAt: null,
    reason: null,
    sourceNotes: null,
    actorRef: null,
  };
  return Response.json({
    schemaVersion: 1,
    track: {
      trackId: 'A',
      libraryId: 'music',
      format: 'mp3',
      title: 'A title',
      artist: [],
      fileRevision: null,
      curationStatus: 'unreviewed',
      fieldStates: Object.fromEntries(curationFields.map((field) => [field, unknown])),
      lyricsState: 'unknown',
      validation: 'unknown',
      lastVerifiedAt: null,
      receipt: null,
    },
    coverage: [],
    activeClaim: null,
    activeWork: activeWork.map((work) => ({ itemId: 'work-item', ...work })),
    history: [],
    nextCursor: null,
  });
};
const organizationStatus = (state: string, reason: string, stage: string | null, trackId = 'A') =>
  Response.json({
    schemaVersion: 1,
    capturedAt: 1,
    items: [
      {
        target: { kind: 'track', trackId },
        state,
        reason,
        stage,
        changedAt: stage === null ? null : 1,
      },
    ],
  });
const refusalCodes: Record<number, string> = {
  401: 'unauthenticated',
  404: 'not_found',
  409: 'conflict',
  422: 'invalid_request',
  503: 'upstream_unavailable',
};
const refused = (status: number) =>
  Response.json({ schemaVersion: 1, error: { code: refusalCodes[status] } }, { status });
const organizationJob = (stage: string, errorCode: string | null = null, nextOwner = null as any) =>
  Response.json({
    schemaVersion: 1,
    job: {
      id: 'organization-job',
      itemId: 'organization-item',
      libraryId: 'music',
      trackId: 'A',
      newTrackId: null,
      stage,
      errorCode,
      nextOwner,
    },
  });
const metadataJobStatus = (stage: string) => {
  if (['failed', 'conflict', 'recovery_required'].includes(stage)) return 'failed';
  return stage === 'succeeded' ? stage : 'running';
};
const metadataJob = (
  stage: string,
  errorCode: string | null,
  recoveryActions: string[],
  options: { status?: number; accepted?: true; saved?: boolean; currentTrackId?: string } = {},
) => {
  const saved = options.saved ?? stage === 'succeeded';
  return Response.json(
    {
      ...(options.accepted
        ? { admissionResults: [{ trackId: 'A', status: 'accepted', jobItemId: 'metadata-item' }] }
        : {}),
      schemaVersion: 1,
      job: {
        id: 'metadata-job',
        libraryId: 'music',
        createdAt: 1,
        status: metadataJobStatus(stage),
        kind: 'edit',
        parentJobId: null,
        items: [
          {
            itemId: 'metadata-item',
            originalTrackId: 'A',
            currentTrackId: options.currentTrackId ?? 'A',
            stage,
            fileSavedAt: saved ? 1 : null,
            reflectedAt: stage === 'succeeded' ? 1 : null,
            previousRevision: 'revision-1',
            resultRevision: saved ? 'revision-2' : null,
            changedFields: [],
            errorCode,
            recoveryActions,
            restoreAvailable: false,
          },
        ],
      },
    },
    { status: options.status ?? 200 },
  );
};
const snapshot = (fileRevision: string, title: string) =>
  Response.json({
    schemaVersion: 1,
    trackId: 'A',
    editable: true,
    reason: null,
    format: 'mp3',
    supportedFields: [
      'title',
      'artist',
      'album',
      'albumArtist',
      'trackNumber',
      'year',
      'genre',
      'cover',
      'lyrics',
    ],
    fileRevision,
    values: {
      title,
      artist: [],
      album: null,
      albumArtist: [],
      trackNumber: null,
      year: null,
      genre: [],
    },
    coverFrames: [],
    lyricsFrames: [],
    lastVerifiedAt: 1,
  });
const jobList = (jobs: Response[], nextCursor: string | null = null) =>
  Object.assign(new Response(null), {
    json: async () => ({
      schemaVersion: 1,
      jobs: await Promise.all(
        jobs.map(async (job) => ((await job.json()) as { job: unknown }).job),
      ),
      nextCursor,
    }),
  });
const preview = (code: string | null) =>
  Response.json({
    schemaVersion: 1,
    trackId: 'A',
    libraryId: 'music',
    currentRevision: 'revision-2',
    currentKey: 'legacy/a.mp3',
    targetKey: code ? null : 'managed/a.mp3',
    writeGuaranteed: false,
    status: code ? 'error' : 'ready',
    code,
  });

describe('every unfinished song can be ended', () => {
  it('skips a song whose cover was uploaded before any metadata', async () => {
    const s = batch();
    checkpointId3OrganizationBatch(s.stateFile, 'A', { kind: 'cover', uploadId: 'upload' });
    await s.run('batch-skip', undefined, { skipReason: 'metadata_incomplete' });
    expect(s.first()).toMatchObject({
      state: 'skipped',
      errorCode: 'metadata_incomplete',
      coverUploadId: 'upload',
    });
    expect(s.next()).toBe('B');
  });

  it.each([
    { kind: 'favorites' as const },
    { kind: 'playlist' as const, playlistId: 'playlist', name: 'Demo playlist' },
  ])('skips a destination conflict found after metadata in $kind', async (source) => {
    const s = batch(source);
    s.metadata('succeeded');
    await s.run(
      'batch-skip-destination-conflict',
      at('/metadata-organization/previews', () => preview('destination_conflict')),
    );
    expect(s.first()).toMatchObject({
      state: 'skipped',
      errorCode: 'destination_conflict',
      metadataSteps: { optional: { jobId: 'metadata-job', serverStage: 'succeeded' } },
    });
    expect(id3OrganizationBatchStatus(s.stateFile)).toMatchObject({ skipped: 1, pending: 1 });
    expect(s.next()).toBe('B');
  });

  it.each([
    ['failed', { kind: 'favorites' as const }],
    ['conflict', 'unorganized' as const],
  ])('blocks an organization job that ended as %s', async (stage, source) => {
    const s = batch(source);
    s.metadata('succeeded');
    s.organization('queued');
    await expect(
      s.run(
        'batch-block',
        at('/metadata-organization-jobs/', () => organizationJob(stage, 'synthetic_reason')),
      ),
    ).resolves.toEqual({ schemaVersion: 1, status: 'blocked', reason: 'synthetic_reason' });
    expect(s.first()).toMatchObject({
      state: 'blocked',
      errorCode: 'synthetic_reason',
      serverStage: stage,
      organizationJobId: 'organization-job',
      metadataSteps: { optional: { jobId: 'metadata-job', serverStage: 'succeeded' } },
    });
    expect(id3OrganizationBatchStatus(s.stateFile)).toMatchObject({ blocked: 1, pending: 1 });
    expect(s.next()).toBe('B');
  });

  it('blocks a metadata job that ended without a saved file', async () => {
    const s = batch();
    s.metadata('queued', null);
    await s.run(
      'batch-block',
      at('/metadata-jobs/', () => metadataJob('conflict', 'revision_conflict', ['refresh'])),
    );
    expect(s.first()).toMatchObject({
      state: 'blocked',
      errorCode: 'revision_conflict',
      metadataSteps: { optional: { jobId: 'metadata-job', serverStage: 'conflict' } },
    });
    expect(s.next()).toBe('B');
  });

  it('blocks accepted metadata that the server cannot organize', async () => {
    const s = batch();
    s.metadata('succeeded');
    await s.run(
      'batch-block',
      at('/metadata-organization/previews', () => preview('metadata_incomplete')),
    );
    expect(s.first()).toMatchObject({
      state: 'blocked',
      errorCode: 'metadata_incomplete',
      organizationJobId: null,
    });
    expect(s.next()).toBe('B');
  });

  it.each([false, true])(
    'blocks a metadata job whose result is uncertain (file saved: %s)',
    async (saved) => {
      const s = batch();
      s.metadata('queued', null);
      await expect(
        s.run('batch-block', (path) => {
          if (path === '/tracks/A/curation' && !saved)
            return curation([{ jobId: 'metadata-job', stage: 'recovery_required' }]);
          return at('/metadata-jobs/', () =>
            metadataJob('recovery_required', 'write_uncertain', [], { saved }),
          )(path);
        }),
      ).resolves.toMatchObject({ reason: 'recovery_required' });
      expect(s.first()).toMatchObject({
        state: 'blocked',
        errorCode: 'recovery_required',
        metadataSteps: {
          optional: { jobId: 'metadata-job', serverStage: 'recovery_required' },
        },
      });
      expect(s.next()).toBe('B');
    },
  );

  it.each([
    [409, 'file_changed', () => snapshot('revision-9', 'A title')],
    [409, 'file_changed', () => refused(409)],
    [404, 'track_missing', () => refused(404)],
    [409, 'track_missing', () => refused(404)],
  ])('blocks a song whose preview answers %s once the server confirms %s', async (...args) => {
    const [status, reason, read] = args;
    const s = batch();
    s.metadata('succeeded');
    await expect(
      s.run('batch-block', (path) => {
        if (path === '/metadata-organization/previews') return refused(status);
        if (path === '/tracks/A/metadata') return read();
        // A track that is gone is not in the inventory either.
        if (path === '/tracks/A/curation' && reason === 'track_missing') return refused(404);
        return undefined;
      }),
    ).resolves.toEqual({ schemaVersion: 1, status: 'blocked', reason });
    expect(s.first()).toMatchObject({ state: 'blocked', errorCode: reason });
    expect(s.next()).toBe('B');
  });

  it.each([
    ['the revision is unchanged', 409, () => snapshot('revision-2', 'A title'), 'not_blocked'],
    ['the unchanged file cannot be read', 422, () => refused(422), 'http_422'],
    ['only the read is refused', 404, () => refused(422), 'http_422'],
    ['only the read conflicts', 404, () => refused(409), 'http_409'],
    ['the read is unavailable', 404, () => refused(503), 'http_503'],
    ['the token expired', 409, () => refused(401), 'http_401'],
    ['the preview is unavailable', 503, () => refused(404), 'http_503'],
  ])('refuses to block when %s', async (_name, status, read, code) => {
    const s = batch();
    s.metadata('succeeded');
    await expect(
      s.run('batch-block', (path) => {
        if (path === '/metadata-organization/previews') return refused(status);
        return path === '/tracks/A/metadata' ? read() : undefined;
      }),
    ).rejects.toThrow(`client_failed:${code}`);
    expect(s.first()).toMatchObject({ state: 'metadata_accepted', errorCode: null });
  });

  it('does not take one conflicting preview as a lasting mismatch', async () => {
    const s = batch();
    s.metadata('reflecting');
    let previews = 0;
    await expect(
      s.run('batch-block', (path) => {
        if (path === '/metadata-organization/previews')
          return (previews += 1) === 1 ? refused(409) : preview(null);
        if (path === '/tracks/A/metadata') return snapshot('revision-2', 'A title');
        if (path === '/metadata-jobs/metadata-job')
          return metadataJob('reflecting', 'reflection_mismatch', ['recheck'], { saved: true });
        return undefined;
      }),
    ).rejects.toThrow('client_failed:not_blocked');
    expect(previews).toBe(2);
    expect(s.first().state).toBe('metadata_accepted');
  });

  it('never blocks work that can still finish', async () => {
    const running = batch();
    running.metadata('succeeded');
    await expect(
      running.run(
        'batch-block',
        at('/metadata-organization/previews', () => preview(null)),
      ),
    ).rejects.toThrow('client_failed:not_blocked');
    running.organization('queued');
    for (const response of [
      () => organizationJob('moving'),
      () => organizationJob('succeeded'),
      () => organizationJob('recovery_required', 'synthetic_reason', 'gonic'),
    ])
      await expect(
        running.run('batch-block', at('/metadata-organization-jobs/', response)),
      ).rejects.toThrow('client_failed:not_blocked');
    expect(running.first()).toMatchObject({ state: 'organization_accepted', errorCode: null });

    const queued = batch();
    await expect(queued.run('batch-block')).rejects.toThrow('client_failed:journal_binding');
    queued.metadata('queued', null);
    await expect(
      queued.run(
        'batch-block',
        at('/metadata-jobs/', () => metadataJob('preparing', null, [])),
      ),
    ).rejects.toThrow('client_failed:not_blocked');
    expect(queued.first()).toMatchObject({ state: 'metadata_accepted', errorCode: null });
  });
});

describe('a song is not ended while the server may still change its file', () => {
  const conflict = at('/metadata-organization/previews', () => preview('destination_conflict'));
  type Ending = [command: Id3OrganizeCommandOptions['command'], accepted: boolean];
  const endings: Ending[] = [
    ['batch-skip', false],
    ['batch-skip-destination-conflict', true],
    ['batch-block', true],
  ];
  const attempt = async (
    [command, accepted]: Ending,
    respond: (path: string) => Response | undefined,
  ) => {
    const s = batch();
    if (accepted) s.metadata('succeeded');
    const before = s.first();
    const run = s.run(command, (path) => respond(path) ?? conflict(path), {
      skipReason: 'metadata_incomplete',
    });
    return { s, before, run };
  };

  it.each(endings)('refuses %s while a lost metadata job is unfinished', async (...ending) => {
    for (const stage of ['queued', 'preparing', 'backed_up', 'prepared']) {
      const { s, before, run } = await attempt(
        ending,
        at('/tracks/A/curation', () => curation([{ jobId: 'lost-job', stage }])),
      );
      await expect(run).rejects.toThrow('client_failed:unfinished_work');
      expect(s.first()).toEqual(before);
    }
  });

  it.each(endings)('refuses %s while a lost organization job runs', async (...ending) => {
    const { s, before, run } = await attempt(
      ending,
      at('/metadata-organization/statuses', () =>
        organizationStatus('processing', 'job_active', 'moving'),
      ),
    );
    await expect(run).rejects.toThrow('client_failed:unfinished_work');
    expect(s.first()).toEqual(before);
  });

  it.each(endings)('lets %s end a song whose jobs cannot change it any more', async (...ending) => {
    // A saved edit may wait for the move itself, and an uncertain one never runs again.
    for (const stage of ['file_saved', 'reflecting', 'recovery_required']) {
      const { s, run } = await attempt(
        ending,
        at('/tracks/A/curation', () => curation([{ jobId: 'other-job', stage }])),
      );
      await run;
      expect(s.next()).toBe('B');
    }
  });

  it.each(endings)(
    'looks through the job list for %s when the inventory lacks the track',
    async (...ending) => {
      for (const inventory of [() => refused(404), () => refused(409), () => curation([])]) {
        const pages: string[] = [];
        const { s, before, run } = await attempt(ending, (path) => {
          if (path === '/tracks/A/curation') return inventory();
          if (!path.startsWith('/metadata-jobs?')) return undefined;
          pages.push(path);
          return pages.length === 1
            ? jobList([], 'next page')
            : jobList([metadataJob('queued', null, [])]);
        });
        await expect(run).rejects.toThrow('client_failed:unfinished_work');
        expect(pages).toEqual([
          '/metadata-jobs?limit=100',
          '/metadata-jobs?limit=100&cursor=next+page',
        ]);
        expect(s.first()).toEqual(before);
      }
    },
  );

  it('reads the job list no further than the job that this song recorded', async () => {
    const pages: string[] = [];
    const { s, run } = await attempt(['batch-block', true], (path) => {
      if (!path.startsWith('/metadata-jobs?')) return undefined;
      pages.push(path);
      return jobList([metadataJob('succeeded', null, [])], 'older jobs');
    });
    await run;
    expect(pages).toEqual(['/metadata-jobs?limit=100']);
    expect(s.first().state).toBe('blocked');
  });

  it('follows a file that a lost organization job already gave a new track', async () => {
    const s = batch();
    s.metadata('succeeded');
    const asked: string[] = [];
    await expect(
      s.run('batch-block', (path) => {
        asked.push(path);
        if (path === '/metadata-organization/previews' || path === '/tracks/A/metadata')
          return refused(404);
        if (path === '/metadata-jobs/metadata-job')
          return metadataJob('succeeded', null, [], { currentTrackId: 'A2' });
        if (path === '/tracks/A2/curation') return curation([]);
        if (path === '/metadata-organization/statuses')
          return organizationStatus('processing', 'job_active', 'verifying', 'A2');
        return undefined;
      }),
    ).rejects.toThrow('client_failed:unfinished_work');
    expect(asked).not.toContain('/tracks/A/curation');
    expect(s.first()).toMatchObject({ state: 'metadata_accepted' });
  });

  it('leaves a half-moved file to the server, but skips a song this journal never moved', async () => {
    const halfMoved = at('/metadata-organization/statuses', () =>
      organizationStatus('attention', 'recovery_required', 'recovery_required'),
    );
    const accepted = await attempt(['batch-block', true], halfMoved);
    await expect(accepted.run).rejects.toThrow('client_failed:unfinished_work');
    const unsubmitted = await attempt(['batch-skip', false], halfMoved);
    await unsubmitted.run;
    expect(unsubmitted.s.first().state).toBe('skipped');
  });
});

describe('failures keep their meaning', () => {
  it('reports a malformed response as a response failure', async () => {
    const s = batch();
    await expect(
      s.run('candidates', () => Response.json({ nope: 1 }), { title: 'Title' }),
    ).rejects.toThrow('client_failed:response');
  });

  it('reports an expired token while reopening a skipped song', async () => {
    const s = batch();
    for (const id of ['A', 'B']) {
      skipId3OrganizationBatchItem(s.stateFile, id, 'ambiguous_release');
      nextId3OrganizationBatchItem(s.stateFile);
    }
    const before = readFileSync(s.stateFile, 'utf8');
    await expect(
      s.run('batch-reopen-skipped', () => Response.json({}, { status: 401 }), {
        revision: 'revision-1',
        operationId: 'reopen',
        backupFile: join(s.root, 'backup.json'),
      }),
    ).rejects.toThrow('client_failed:http_401');
    expect(readFileSync(s.stateFile, 'utf8')).toBe(before);
  });

  it.each([
    [409, 'inventory_incomplete'],
    [503, 'snapshot_capacity'],
  ])('passes on the server reason of a %s sweep refusal', async (status, code) => {
    const { tokenFile, stateFile } = files();
    await expect(
      runId3OrganizeCommand({
        api,
        tokenFile,
        stateFile,
        command: 'sweep-start',
        fetch: async () => Response.json({ schemaVersion: 1, error: { code } }, { status }),
      }),
    ).rejects.toThrow(`client_failed:${code}`);
  });

  it('records a failed organization job seen while polling', async () => {
    const s = batch();
    s.metadata('succeeded');
    await expect(
      s.run(
        'organization-submit',
        (_path, init) =>
          init.method === 'POST'
            ? new Response(organizationJob('queued').body, { status: 202 })
            : organizationJob('failed', 'synthetic_reason'),
        {
          revision: 'revision-2',
          metadataJobId: 'metadata-job',
          sourceEvidence,
          poll: { attempts: 3, intervalMs: 0, recoveryRetries: 0 },
        },
      ),
    ).rejects.toThrow('client_failed:job_terminal');
    expect(s.first()).toMatchObject({ state: 'organization_accepted', serverStage: 'failed' });
  });
});

it('snapshots a playlist name as long as the contract allows', async () => {
  const s = batch();
  const respond = (length: number) => () =>
    Response.json({
      schemaVersion: 1,
      trackId: 'A',
      starred: false,
      playlists: [{ id: 'p', name: 'n'.repeat(length), owner: 'demo-user', songIds: ['A'] }],
    });
  await expect(
    s.run('references-snapshot', respond(4096), { referenceFile: join(s.root, 'references.json') }),
  ).resolves.toMatchObject({ playlistCount: 1 });
});

it('rebinds a song to an ID that a finished song used to have', () => {
  const s = batch();
  skipId3OrganizationBatchItem(s.stateFile, 'A', 'ambiguous_release');
  nextId3OrganizationBatchItem(s.stateFile);
  const rebind = (currentTrackId: string) =>
    checkpointId3OrganizationBatch(s.stateFile, 'B', {
      kind: 'metadata',
      jobId: 'metadata-job',
      resultRevision: 'revision-2',
      serverStage: 'succeeded',
      currentTrackId,
    });
  rebind('A');
  expect(readId3OrganizationBatchJournal(s.stateFile).items).toMatchObject([
    { trackId: 'A', state: 'skipped' },
    { trackId: 'A', state: 'metadata_accepted' },
  ]);
  expect(s.next()).toBe('A');
});

it('never rebinds a song to the ID of another unfinished song', () => {
  const s = batch();
  expect(() =>
    checkpointId3OrganizationBatch(s.stateFile, 'A', {
      kind: 'metadata',
      jobId: 'metadata-job',
      resultRevision: 'revision-2',
      serverStage: 'succeeded',
      currentTrackId: 'B',
    }),
  ).toThrow('client_failed:journal_binding');
});

it('makes one upload for each cover image', async () => {
  const s = batch();
  const operations: string[] = [];
  const uploads = new Map<string, Uint8Array<ArrayBuffer>>();
  const upload = (byte: number, lost = false) => {
    const path = join(s.root, `cover-${byte}.jpg`);
    const image = Uint8Array.from([0xff, 0xd8, byte, 0xff, 0xd9]);
    writeFileSync(path, image, { mode: 0o600 });
    return s.run(
      'cover-upload',
      (path, init) => {
        if (init.method !== 'POST') {
          const stored = uploads.get(path.slice('/metadata-covers/'.length));
          return stored ? new Response(stored) : refused(404);
        }
        const operation = new Headers(init.headers).get('x-operation-id')!;
        const uploadId = `upload-of-${operation}`;
        // An expired upload still owns its operation.
        if (operations.includes(operation) && !uploads.has(uploadId)) return refused(404);
        operations.push(operation);
        uploads.set(uploadId, image);
        if (lost) throw new TypeError('synthetic lost response');
        return Response.json(
          {
            schemaVersion: 1,
            uploadId,
            libraryId: 'music',
            mimeType: 'image/jpeg',
            size: 5,
            expiresAt: 2,
            previewUrl: '/api/v1/metadata-covers/upload',
          },
          { status: 201 },
        );
      },
      {
        libraryId: 'music',
        manifest: {
          schemaVersion: 1,
          metadata: { album: 'Album' },
          sourceEvidence,
          cover: { path, usageBasis: 'Private library' },
        },
      },
    );
  };
  await expect(upload(1, true)).rejects.toThrow('client_failed:network');
  nextId3OrganizationBatchItem(s.stateFile);
  await upload(1);
  const first = s.first().coverUploadId!;
  expect(await upload(1)).toMatchObject({ uploadId: first, libraryId: 'music', size: 5 });
  expect(uploads.size).toBe(1);
  await upload(2);
  expect(s.first().coverUploadId).not.toBe(first);
  await upload(1);
  expect(s.first().coverUploadId).toBe(first);
  expect(uploads.size).toBe(2);
  // Only an upload that the server no longer has is made again.
  uploads.delete(first);
  await upload(1);
  const renewed = s.first().coverUploadId!;
  expect(renewed).not.toBe(first);
  await upload(1);
  expect(s.first().coverUploadId).toBe(renewed);
  expect(uploads.size).toBe(2);
  for (const operation of operations) expect(operation).toMatch(/^[A-Za-z0-9_-]{22,128}$/);
});

it('reopens a skipped song although another song ended as blocked', () => {
  const s = batch();
  skipId3OrganizationBatchItem(s.stateFile, 'A', 'ambiguous_release');
  nextId3OrganizationBatchItem(s.stateFile);
  recordId3OrganizationBatchFailure(s.stateFile, 'B', 'unsupported_format');
  reopenId3OrganizationSkippedItem(s.stateFile, 'A', 'reopen', join(s.root, 'backup.json'));
  expect(s.next()).toBe('A');
});

it('recovers an accepted optional job after the file moved past the submitted revision', async () => {
  const s = batch();
  checkpointId3OrganizationBatch(s.stateFile, 'A', {
    kind: 'metadata',
    step: 'required',
    jobId: 'required-job',
    resultRevision: 'revision-2',
    serverStage: 'succeeded',
  });
  const operationId = s.first().metadataSteps.optional.operationId;
  const requiredManifest = {
    schemaVersion: 1 as const,
    metadata: { title: 'Verified title' },
    sourceEvidence,
  };
  const submitted: string[] = [];
  const submit = (accepted: boolean) =>
    s.run(
      'metadata-submit',
      (path, init) => {
        if (path === '/tracks/A/metadata') return snapshot('revision-4', 'Verified title');
        expect(path).toBe('/metadata-jobs');
        submitted.push(JSON.parse(String(init.body)).operationId);
        return accepted
          ? metadataJob('queued', null, [], { status: 202, accepted: true })
          : Response.json(
              {
                schemaVersion: 1,
                job: null,
                admissionResults: [
                  { trackId: 'A', status: 'rejected', jobItemId: null, reason: 'not_found' },
                ],
              },
              { status: 422 },
            );
      },
      {
        revision: 'revision-3',
        manifest: { schemaVersion: 1, metadata: { album: 'Album' }, sourceEvidence },
        requiredManifest,
      },
    );
  await expect(submit(false)).rejects.toThrow('client_failed:journal_binding');
  expect(s.first().metadataSteps.optional.jobId).toBeNull();
  await submit(true);
  expect(s.first().metadataSteps.optional.jobId).toBe('metadata-job');
  expect(submitted).toEqual([operationId, operationId]);
});
