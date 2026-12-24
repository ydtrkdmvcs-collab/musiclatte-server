import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  runId3OrganizeCommand,
  type Id3OrganizationManifest,
  type Id3OrganizeCommandOptions,
} from '../../tools/id3-organize-client.js';
import {
  createId3OrganizationBatchJournal,
  nextId3OrganizationBatchItem,
  readId3OrganizationBatchJournal,
} from '../../tools/id3-organize-batch-journal.js';
import { createApp } from '../../apps/api/src/app.js';
import { createCurationReconciler } from '../../apps/api/src/curation/reconciliation.js';
import { native, password } from '../support/auth-harness.js';
import { createMetadataReflector } from '../../apps/api/src/metadata/reflection.js';
import { captureMetadataReferences } from '../../apps/api/src/metadata/reference-check.js';
import { createSubsonicClient } from '../../apps/api/src/subsonic/client.js';
import { createAutomationTestWorker } from '../support/automation-worker-harness.js';
import { createCurationMutationContext } from '../support/curation-mutation-harness.js';

// The real operator client against the real API: hand-written responses cannot show a replay defect.
vi.setConfig({ testTimeout: 60_000 });

const api = 'https://music.example/api/v1';
const manifest: Id3OrganizationManifest = {
  schemaVersion: 1,
  metadata: { title: 'Verified title' },
  sourceEvidence: [
    { url: 'https://artist.example/release', kind: 'official_artist', fields: ['title'] },
  ],
};

type Hook = (path: string, method: string) => Promise<void> | void;

const conflicting = (currentRevision: string) =>
  Response.json({
    schemaVersion: 1,
    trackId: 'track-1',
    libraryId: 'music',
    currentRevision,
    currentKey: 'imports/demo/source.mp3',
    targetKey: null,
    writeGuaranteed: false,
    status: 'error',
    code: 'destination_conflict',
  });

/** The mutation fixture with organization configured, and its song inside an account directory. */
async function createOrganizationContext() {
  const c = await createCurationMutationContext();
  const song = c.songs.find(({ id }) => id === 'track-1')!;
  const move = (path: string) => {
    const target = join(c.musicRoot, path);
    mkdirSync(dirname(target), { recursive: true });
    renameSync(join(c.musicRoot, String(song.path)), target);
    song.path = path;
  };
  move('imports/demo/source.mp3');
  const reconciler = createCurationReconciler({
    database: c.storage.db,
    repository: c.repository,
    clock: c.clock,
    signingKey: c.options.signingKey,
    libraries: c.metadata.policy.libraries,
    source: {
      recentSong: async (id) => ({
        song: { id, isDir: false, title: 'Indexed' },
        path: String(song.path),
      }),
    },
    helper: c.helper,
    fileAccess: c.fileAccess,
    fence: c.fence,
  });
  await reconciler.reconcile(c.trackRef);
  const app = createApp({
    ...c.options,
    automation: {
      ...c.automation,
      organization: {
        policy: {
          policyVersion: 'id3-managed-v1' as const,
          accounts: [{ username: password.username, accountDirectory: 'demo' }],
        },
        ready: () => true,
      },
    },
  });
  const issued = await app.inject({
    method: 'POST',
    url: '/api/v1/access-tokens',
    headers: c.headers,
    payload: {
      name: 'Synthetic organizer',
      scopes: ['metadata:read', 'metadata:write', 'curation:write', 'media:organize'],
      libraryIds: ['music'],
      expiresAt: c.clock() + 100_000,
    },
  });
  if (issued.statusCode !== 201) throw new Error('fixture_token_failed');
  return {
    ...c,
    app,
    reconciler,
    song,
    file: () => join(c.musicRoot, String(song.path)),
    accessToken: String(issued.json().token),
    cleanup: async () => {
      await app.close();
      await c.cleanup();
    },
  };
}

async function createReplayContext() {
  const c = await createOrganizationContext();
  const token = c.accessToken;
  const root = mkdtempSync(join(tmpdir(), 'musiclatte-id3-replay-'));
  const tokenFile = join(root, 'token');
  const stateFile = join(root, 'batch.json');
  writeFileSync(tokenFile, token, { mode: 0o600 });
  createId3OrganizationBatchJournal({
    path: stateFile,
    api,
    token,
    selection: {
      schemaVersion: 1,
      capturedAt: 1,
      source: { kind: 'favorites' },
      selectionRevision: 'a'.repeat(64),
      occurrenceCount: 1,
      uniqueTrackCount: 1,
      items: [
        { trackId: 'track-1', title: 'Title', artist: null, album: null, occurrenceIndexes: [0] },
      ],
    },
  });
  nextId3OrganizationBatchItem(stateFile);
  const hooks: {
    before?: Hook | undefined;
    after?: Hook | undefined;
    /** Answers instead of the API. */
    stub?: (path: string) => Response | undefined;
  } = {};
  const fetcher = (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    const method = (init.method ?? 'GET') as 'GET' | 'POST' | 'DELETE';
    await hooks.before?.(url.pathname, method);
    const stubbed = hooks.stub?.(url.pathname);
    if (stubbed) return stubbed;
    const response = await c.app.inject({
      method,
      url: url.pathname + url.search,
      headers: init.headers as Record<string, string>,
      ...(init.body ? { payload: init.body as string } : {}),
    });
    await hooks.after?.(url.pathname, method);
    return new Response(response.statusCode === 204 ? null : new Uint8Array(response.rawPayload), {
      status: response.statusCode,
      headers: { 'content-type': String(response.headers['content-type']) },
    });
  }) as unknown as typeof fetch;
  const run = (options: Partial<Id3OrganizeCommandOptions>) =>
    runId3OrganizeCommand({
      api,
      tokenFile,
      stateFile,
      trackId: 'track-1',
      command: 'metadata-submit',
      manifest,
      fetch: fetcher,
      ...options,
    });
  const count = (sql: string) =>
    Number(c.storage.db.connection.prepare(`SELECT count(*) AS n FROM ${sql}`).get()!.n);
  return {
    c,
    root,
    hooks,
    run,
    /** Runs a command whose accepted response never reaches the client. */
    lose: async (endpoint: string, options: Partial<Id3OrganizeCommandOptions>) => {
      hooks.after = (path, method) => {
        if (method === 'POST' && path.endsWith(endpoint))
          throw new TypeError('synthetic lost response');
      };
      await expect(run(options)).rejects.toThrow('client_failed:network');
      hooks.after = undefined;
      await run({ command: 'batch-next' });
    },
    failJobs: () =>
      c.storage.db.connection
        .prepare("UPDATE metadata_items SET stage='failed',error_code='write_failed'")
        .run(),
    /** The song after its metadata was written, verified and recorded. */
    accept: async (options: Partial<Id3OrganizeCommandOptions> = {}) => {
      await run({ revision: c.repository.get(c.trackRef)!.fileRevision!, ...options });
      await createAutomationTestWorker(c, true).worker.runOnce();
      await run({ command: 'metadata-status' });
    },
    revision: () => c.repository.get(c.trackRef)!.fileRevision!,
    jobs: () => count('metadata_jobs'),
    writes: () => count("curation_operations WHERE route='write'"),
    jobId: () => String(c.storage.db.connection.prepare('SELECT id FROM metadata_jobs').get()!.id),
    item: () => readId3OrganizationBatchJournal(stateFile).items[0]!,
    cleanup: () => c.cleanup(),
  };
}

const isSubmit = (path: string, method: string) =>
  method === 'POST' && path.endsWith('/metadata-jobs');

it('recovers the accepted job after both submit responses were lost', async () => {
  const s = await createReplayContext();
  try {
    const revision = s.revision();
    s.hooks.after = (path, method) => {
      if (isSubmit(path, method)) throw new TypeError('synthetic lost response');
    };
    await expect(s.run({ revision })).rejects.toThrow('client_failed:network');
    expect(s.jobs()).toBe(1);
    expect(s.item().metadataSteps.required.jobId).toBeNull();
    s.hooks.after = undefined;
    await s.run({ command: 'batch-next' });

    // The accepted job still owns the file, so no new claim can be granted.
    const recovered = await s.run({ revision });
    expect(recovered.job.id).toBe(s.jobId());
    expect(s.item()).toMatchObject({
      state: 'metadata_accepted',
      metadataSteps: { required: { jobId: s.jobId(), serverStage: 'queued' } },
    });
    expect([s.jobs(), s.writes()]).toEqual([1, 1]);
  } finally {
    await s.cleanup();
  }
});

it('recovers a finished job whose write already replaced the submitted revision', async () => {
  const s = await createReplayContext();
  try {
    const revision = s.revision();
    s.hooks.after = (path, method) => {
      if (isSubmit(path, method)) throw new TypeError('synthetic lost response');
    };
    await expect(s.run({ revision })).rejects.toThrow('client_failed:network');
    s.hooks.after = undefined;
    await s.run({ command: 'batch-next' });
    s.c.storage.db.connection
      .prepare(
        "UPDATE metadata_items SET stage='succeeded',file_saved_at=1,reflected_at=1,result_revision='revision-2',result_digest=?",
      )
      .run('d'.repeat(64));
    s.c.storage.db.connection
      .prepare("UPDATE curation_tracks SET revision='revision-2' WHERE id=?")
      .run(s.c.trackRef);

    expect((await s.run({ revision })).job.id).toBe(s.jobId());
    expect(s.item().metadataSteps.required).toMatchObject({
      jobId: s.jobId(),
      resultRevision: 'revision-2',
      serverStage: 'succeeded',
    });
  } finally {
    await s.cleanup();
  }
});

it('recovers the accepted job while an earlier interrupted claim is still live', async () => {
  const s = await createReplayContext();
  try {
    const revision = s.revision();
    s.hooks.after = (path, method) => {
      if (isSubmit(path, method)) throw new TypeError('synthetic lost response');
    };
    s.hooks.before = (_path, method) => {
      if (method === 'DELETE') throw new TypeError('synthetic interrupted process');
    };
    await expect(s.run({ revision })).rejects.toThrow('client_failed:network');
    s.hooks.before = undefined;
    s.hooks.after = undefined;
    await s.run({ command: 'batch-next' });
    expect(s.c.repository.claims.onTrack(s.c.trackRef)).not.toBeNull();
    expect((await s.run({ revision })).job.id).toBe(s.jobId());
  } finally {
    await s.cleanup();
  }
});

it('admits the same submission once a briefly held file is idle', async () => {
  const s = await createReplayContext();
  try {
    const identity = String(s.c.repository.rowFor(s.c.trackRef)!.file_identity);
    let held: Awaited<ReturnType<typeof s.c.fence.acquire>> | undefined;
    s.hooks.before = async (path, method) => {
      if (isSubmit(path, method)) held = await s.c.fence.acquire(identity, 'verify');
    };
    s.hooks.after = async (path, method) => {
      if (!isSubmit(path, method)) return;
      await held?.release();
      held = undefined;
    };
    await expect(s.run({ revision: s.revision() })).rejects.toThrow('client_failed:http_422');
    s.hooks.before = undefined;
    s.hooks.after = undefined;
    const accepted = await s.run({ revision: s.revision() });
    expect(accepted.job.id).toBe(s.jobId());
    expect(s.item().metadataSteps.required.jobId).toBe(accepted.job.id);
    expect([s.jobs(), s.writes()]).toEqual([1, 1]);
  } finally {
    await s.cleanup();
  }
});

it('keeps a refused claim refused and leaves the operation usable for corrected content', async () => {
  const s = await createReplayContext();
  try {
    await expect(s.run({ revision: 'stale-revision' })).rejects.toThrow('client_failed:claim');
    expect([s.jobs(), s.writes()]).toEqual([0, 0]);
    expect(s.item().state).toBe('researching');
    expect((await s.run({ revision: s.revision() })).job.id).toBe(s.jobId());
  } finally {
    await s.cleanup();
  }
});

it('still refuses different content under an accepted operation', async () => {
  const s = await createReplayContext();
  try {
    const revision = s.revision();
    s.hooks.after = (path, method) => {
      if (isSubmit(path, method)) throw new TypeError('synthetic lost response');
    };
    await expect(s.run({ revision })).rejects.toThrow('client_failed:network');
    s.hooks.after = undefined;
    await s.run({ command: 'batch-next' });
    await expect(
      s.run({ revision, manifest: { ...manifest, metadata: { title: 'Another title' } } }),
    ).rejects.toThrow('client_failed:claim');
    expect(s.item().metadataSteps.required.jobId).toBeNull();
    expect(s.jobs()).toBe(1);
  } finally {
    await s.cleanup();
  }
});

it('runs a recovered job to its verified result through the real worker', async () => {
  const s = await createReplayContext();
  try {
    const revision = s.revision();
    s.hooks.after = (path, method) => {
      if (isSubmit(path, method)) throw new TypeError('synthetic lost response');
    };
    await expect(s.run({ revision })).rejects.toThrow('client_failed:network');
    s.hooks.after = undefined;
    await s.run({ command: 'batch-next' });
    await createAutomationTestWorker(s.c, true).worker.runOnce();
    const recovered = await s.run({ revision });
    expect(recovered.job.items[0]).toMatchObject({ stage: 'succeeded', errorCode: null });
    expect(s.item().metadataSteps.required).toMatchObject({
      jobId: recovered.job.id,
      serverStage: 'succeeded',
      resultRevision: expect.any(String),
    });
  } finally {
    await s.cleanup();
  }
});

const albumManifest: Id3OrganizationManifest = {
  schemaVersion: 1,
  metadata: { album: 'Verified album' },
  sourceEvidence: [
    { url: 'https://artist.example/release', kind: 'official_artist', fields: ['album'] },
  ],
};

it('does not end a song whose lost retry is still queued', async () => {
  const s = await createReplayContext();
  try {
    await s.run({ revision: s.revision() });
    s.failJobs();
    await s.lose('/retries', { command: 'metadata-retry' });
    expect(s.jobs()).toBe(2);
    const before = s.item();
    await expect(s.run({ command: 'batch-block' })).rejects.toThrow(
      'client_failed:unfinished_work',
    );
    expect(s.item()).toEqual(before);

    const retried = await s.run({ command: 'metadata-retry' });
    expect(s.jobs()).toBe(2);
    expect(s.item().metadataSteps.required).toMatchObject({
      jobId: retried.job.id,
      serverStage: 'queued',
    });
  } finally {
    await s.cleanup();
  }
});

it('keeps the accepted retry when the original submission is run again', async () => {
  const s = await createReplayContext();
  try {
    const revision = s.revision();
    const submitted = await s.run({ revision });
    s.failJobs();
    const retried = await s.run({ command: 'metadata-retry' });
    expect(retried.job.id).not.toBe(submitted.job.id);

    expect((await s.run({ revision })).job.id).toBe(retried.job.id);
    expect(s.item().metadataSteps.required).toMatchObject({
      jobId: retried.job.id,
      serverStage: 'queued',
    });
    expect(s.jobs()).toBe(2);
  } finally {
    await s.cleanup();
  }
});

it('does not skip a song whose lost submission is still queued', async () => {
  const s = await createReplayContext();
  try {
    const revision = s.revision();
    await s.lose('/metadata-jobs', { revision });
    const skip = { command: 'batch-skip', skipReason: 'metadata_incomplete' } as const;
    await expect(s.run(skip)).rejects.toThrow('client_failed:unfinished_work');
    expect(s.item().state).toBe('researching');

    await s.run({ revision });
    expect(s.item().metadataSteps.required.jobId).toBe(s.jobId());
  } finally {
    await s.cleanup();
  }
});

it('finds a lost submission although the inventory no longer lists its track', async () => {
  const s = await createReplayContext();
  try {
    await s.lose('/metadata-jobs', { revision: s.revision() });
    const db = s.c.storage.db.connection;
    db.prepare('UPDATE curation_tracks SET tombstoned=1').run();
    const skip = { command: 'batch-skip', skipReason: 'metadata_incomplete' } as const;
    await expect(s.run(skip)).rejects.toThrow('client_failed:unfinished_work');
    s.failJobs();
    await s.run(skip);
    expect(s.item().state).toBe('skipped');
  } finally {
    await s.cleanup();
  }
});

it('does not end accepted metadata while a lost optional submission is queued', async () => {
  const s = await createReplayContext();
  try {
    await s.run({ revision: s.revision() });
    await createAutomationTestWorker(s.c, true).worker.runOnce();
    await s.run({ command: 'metadata-status' });
    const revision = s.item().metadataSteps.required.resultRevision!;
    await s.c.reconciler.reconcile(s.c.trackRef);
    await s.lose('/metadata-jobs', { revision, manifest: albumManifest });
    expect(s.jobs()).toBe(2);
    s.hooks.stub = (path) => (path.endsWith('/previews') ? conflicting(revision) : undefined);
    for (const command of ['batch-block', 'batch-skip-destination-conflict'] as const)
      await expect(s.run({ command })).rejects.toThrow('client_failed:unfinished_work');
    expect(s.item().state).toBe('metadata_accepted');

    await s.run({ revision, manifest: albumManifest });
    expect(s.item().metadataSteps.optional).toMatchObject({ serverStage: 'queued' });
  } finally {
    await s.cleanup();
  }
});

it('recovers an accepted cover submission after the same image is uploaded again', async () => {
  const s = await createReplayContext();
  try {
    const path = join(s.root, 'cover.jpg');
    copyFileSync('docs/verification/phase-1/step-08/album-ko-mobile.jpg', path);
    chmodSync(path, 0o600);
    const withCover = { ...albumManifest, cover: { path, usageBasis: 'Private library' } };
    const upload = () =>
      s.run({ command: 'cover-upload', libraryId: 'music', manifest: withCover });
    const { uploadId } = await upload();
    const submission = { revision: s.revision(), manifest: withCover, coverUploadId: uploadId };
    await s.lose('/metadata-jobs', submission);
    expect((await upload()).uploadId).toBe(uploadId);
    expect((await s.run(submission)).job.id).toBe(s.jobId());
    expect(s.jobs()).toBe(1);
  } finally {
    await s.cleanup();
  }
});

it.each([false, true])('ends a real uncertain metadata job (file saved: %s)', async (saved) => {
  const s = await createReplayContext();
  try {
    await s.run({ revision: s.revision() });
    s.c.storage.db.connection
      .prepare(
        `UPDATE metadata_items SET stage='recovery_required',error_code='write_uncertain'${
          saved ? ",file_saved_at=1,result_revision='revision-2',result_digest=?" : ''
        }`,
      )
      .run(...(saved ? ['d'.repeat(64)] : []));
    await expect(s.run({ command: 'batch-block' })).resolves.toMatchObject({
      status: 'blocked',
      reason: 'recovery_required',
    });
    expect(s.item()).toMatchObject({ state: 'blocked', errorCode: 'recovery_required' });
  } finally {
    await s.cleanup();
  }
});

type Replay = Awaited<ReturnType<typeof createReplayContext>>;

it.each([
  [
    'gonic no longer knows its ID',
    'track_missing',
    (s: Replay) => {
      s.c.state.songMissingIds.add('track-1');
    },
  ],
  [
    'its file is deleted although gonic still lists it',
    'track_missing',
    (s: Replay) => {
      rmSync(s.c.file());
    },
  ],
  [
    'its ID names another path',
    'file_changed',
    (s: Replay) => {
      const path = 'imports/demo/another.mp3';
      copyFileSync(s.c.file(), join(s.c.musicRoot, path));
      s.c.song.path = path;
    },
  ],
  [
    'its file has other contents',
    'file_changed',
    (s: Replay) => {
      appendFileSync(s.c.file(), 'synthetic change');
    },
  ],
  [
    'its file was replaced by an unreadable one',
    'file_changed',
    (s: Replay) => {
      writeFileSync(s.c.file(), 'not audio at all');
    },
  ],
  [
    'its file was replaced by an oversized one',
    'file_changed',
    (s: Replay) => {
      writeFileSync(s.c.file(), Buffer.alloc(s.c.metadata.runtime.maxFileBytes + 1));
    },
  ],
])('ends accepted metadata when %s', async (_name, reason, lose) => {
  const s = await createReplayContext();
  try {
    await s.accept();
    lose(s);
    await expect(s.run({ command: 'batch-block' })).resolves.toMatchObject({
      status: 'blocked',
      reason,
    });
    expect(s.item()).toMatchObject({ state: 'blocked', errorCode: reason });
    expect(await s.run({ command: 'batch-next' })).toBeNull();
  } finally {
    await s.cleanup();
  }
});

it.each([
  ['gonic is out', (s: Replay) => (s.c.state.songError = 1), 'http_503'],
  ['reading takes too long', (s: Replay) => (s.c.metadata.runtime.timeoutMs = 1), 'http_503'],
  [
    'the library is no longer mounted',
    (s: Replay) => {
      renameSync(s.c.musicRoot, `${s.c.musicRoot}-unmounted`);
      mkdirSync(s.c.musicRoot);
    },
    'http_503',
  ],
  // The file is unchanged: only the tool that reads it fails.
  [
    'a tag tool fails',
    (s: Replay) => (s.c.metadata.runtime.ffprobe = '/usr/bin/false'),
    'http_422',
  ],
  ['nothing is wrong', () => undefined, 'not_blocked'],
])('keeps accepted metadata when %s', async (_name, disturb, code) => {
  const s = await createReplayContext();
  try {
    await s.accept();
    disturb(s);
    await expect(s.run({ command: 'batch-block' })).rejects.toThrow(`client_failed:${code}`);
    expect(s.item()).toMatchObject({ state: 'metadata_accepted', errorCode: null });
  } finally {
    await s.cleanup();
  }
});

const albumAndTrack: Id3OrganizationManifest = {
  schemaVersion: 1,
  metadata: { album: 'Verified album', trackNumber: '7' },
  sourceEvidence: [
    {
      url: 'https://artist.example/release',
      kind: 'official_artist',
      fields: ['album', 'trackNumber'],
    },
  ],
};
/** Gonic was scanned and still shows other values than the saved file for these fields. */
const showsOldValues = async (s: Replay, mismatched: string[]) => {
  const db = s.c.storage.db.connection;
  db.prepare(
    "UPDATE metadata_items SET stage='reflecting',error_code='reflection_mismatch',reflected_at=NULL",
  ).run();
  db.prepare(
    "INSERT INTO metadata_item_evidence(item_id,references_json,reflection_json,updated_at) SELECT id,'{}',?,stage_changed_at FROM metadata_items",
  ).run(JSON.stringify({ fileVerifiedFields: ['title', 'album', 'trackNumber'], mismatched }));
  await s.run({ command: 'metadata-status' });
};

it.each([
  [manifest, ['title']],
  [albumAndTrack, ['trackNumber']],
  [albumAndTrack, ['album', 'trackNumber']],
])('ends a saved edit that gonic never shows (%#)', async (submitted, mismatched) => {
  const s = await createReplayContext();
  try {
    await s.accept({ manifest: submitted });
    await showsOldValues(s, mismatched);
    await expect(s.run({ command: 'batch-block' })).resolves.toMatchObject({
      status: 'blocked',
      reason: 'reflection_mismatch',
    });
    expect(await s.run({ command: 'batch-next' })).toBeNull();
  } finally {
    await s.cleanup();
  }
});

it('does not end a saved edit that only waits for its album', async () => {
  const s = await createReplayContext();
  try {
    await s.accept({ manifest: albumAndTrack });
    await showsOldValues(s, ['album']);
    await expect(s.run({ command: 'batch-block' })).rejects.toThrow('client_failed:not_blocked');

    const { jobId, resultRevision } = s.item().metadataSteps.optional;
    const moving = await s.run({
      command: 'organization-submit',
      manifest: albumAndTrack,
      revision: resultRevision!,
      metadataJobId: jobId!,
    });
    expect(moving.job.stage).toBe('queued');
  } finally {
    await s.cleanup();
  }
});

it.each(['renewed', 'made by an earlier client'])(
  'keeps the recorded upload that was %s and then submitted',
  async (origin) => {
    const s = await createReplayContext();
    try {
      const path = join(s.root, 'cover.jpg');
      copyFileSync('docs/verification/phase-1/step-08/album-ko-mobile.jpg', path);
      chmodSync(path, 0o600);
      const withCover = { ...albumManifest, cover: { path, usageBasis: 'Private library' } };
      const upload = (): Promise<{ uploadId: string }> =>
        s.run({ command: 'cover-upload', libraryId: 'music', manifest: withCover });
      const uploads = s.c.storage.db.connection;
      if (origin === 'renewed') {
        const expired = await upload();
        uploads.prepare('UPDATE metadata_cover_uploads SET expires_at=created_at').run();
        expect((await upload()).uploadId).not.toBe(expired.uploadId);
      } else {
        await upload();
        uploads
          .prepare('UPDATE metadata_cover_uploads SET operation_id_hash=?')
          .run('e'.repeat(64));
      }
      const recorded = s.item().coverUploadId!;
      const submission = { revision: s.revision(), manifest: withCover, coverUploadId: recorded };
      await s.lose('/metadata-jobs', submission);

      expect((await upload()).uploadId).toBe(recorded);
      expect(s.item().coverUploadId).toBe(recorded);
      expect((await s.run(submission)).job.id).toBe(s.jobId());
      expect(s.jobs()).toBe(1);
    } finally {
      await s.cleanup();
    }
  },
);

it('finds a lost submission although the inventory lost sight of the file', async () => {
  const s = await createReplayContext();
  try {
    const revision = s.revision();
    await s.lose('/metadata-jobs', { revision });
    s.c.storage.db.connection.prepare('UPDATE curation_tracks SET file_identity=NULL').run();
    const skip = { command: 'batch-skip', skipReason: 'metadata_incomplete' } as const;
    await expect(s.run(skip)).rejects.toThrow('client_failed:unfinished_work');
    expect(s.item().state).toBe('researching');
  } finally {
    await s.cleanup();
  }
});

const hourMs = 60 * 60 * 1000;
it.each([
  [hourMs, true],
  [hourMs - 1, false],
])('ends a saved edit that gonic could not confirm for %i ms: %s', async (age, ends) => {
  const s = await createReplayContext();
  try {
    await s.accept();
    s.c.storage.db.connection
      .prepare(
        "UPDATE metadata_items SET stage='reflecting',error_code='reflection_unavailable',reflected_at=NULL,file_saved_at=?",
      )
      .run(s.c.clock() - age);
    await s.run({ command: 'metadata-status' });
    const block = s.run({ command: 'batch-block' });
    if (ends) await expect(block).resolves.toMatchObject({ reason: 'reflection_unavailable' });
    else await expect(block).rejects.toThrow('client_failed:not_blocked');
    expect(s.item().state).toBe(ends ? 'blocked' : 'metadata_accepted');
  } finally {
    await s.cleanup();
  }
});

it('verifies a saved edit although a sibling has a name that no file key can have', async () => {
  const s = await createReplayContext();
  try {
    const { c } = s;
    await s.run({ revision: s.revision() });
    const { worker, repository } = createAutomationTestWorker(c);
    await worker.runOnce();
    // The test worker keeps the file for its whole lease.
    c.setNow(c.clock() + 10001);
    c.song.title = 'Verified title';
    c.state.registration!.roots = [{ id: 'imports-folder', name: 'imports' }];
    Object.assign(c.state.registration!.directories, {
      'imports-folder': [{ id: 'demo-folder', title: 'demo', isDir: true }],
      'demo-folder': [
        c.song,
        { id: 'sibling', title: 'Part 1', isDir: false, path: 'imports/demo/Part 1: Intro.mp3' },
      ],
    });
    const { kind: _, ...proof } = native;
    const client = createSubsonicClient({ upstream: c.options.upstream, timeoutMs: 5000, proof });
    c.storage.db.connection
      .prepare(
        'INSERT INTO metadata_item_evidence(item_id,references_json,updated_at) SELECT id,?,stage_changed_at FROM metadata_items',
      )
      .run(JSON.stringify(await captureMetadataReferences(client, 'track-1')));
    const failures: string[] = [];
    await createMetadataReflector({
      database: c.storage.db,
      repository,
      scanClient: client,
      libraries: c.metadata.policy.libraries,
      accountClient: async () => client,
      fileSnapshot: (work) => c.helper.read({ key: work.key }),
      coverMatches: async () => true,
      clock: c.clock,
      timeoutMs: 1000,
      pollMs: 100,
      reportFailure: ({ phase, code }) => failures.push(`${phase} ${code}`),
    }).runOnce();
    expect(failures).toEqual([]);
    const { job } = await s.run({ command: 'metadata-status' });
    expect(job.items[0]).toMatchObject({ stage: 'succeeded', errorCode: null });
  } finally {
    await s.cleanup();
  }
});
