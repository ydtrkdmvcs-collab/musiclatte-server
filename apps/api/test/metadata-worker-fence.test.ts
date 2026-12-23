import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCurationMutationContext } from '../../../tests/support/curation-mutation-harness.js';
import { createMediaPublicationLedger } from '../src/metadata/media-fence.js';
import { createMetadataFileStore } from '../src/metadata/file-store.js';
import { createMetadataRevision } from '../src/metadata/revision.js';
import { createMetadataWorker } from '../src/metadata/worker.js';
import { createMetadataRepository } from '../src/storage/metadata-repository.js';

let context: Awaited<ReturnType<typeof createCurationMutationContext>> | undefined;
afterEach(async () => {
  await context?.cleanup();
  context = undefined;
});

/** An accepted edit, its worker and the file fence that import, curation and metadata share. */
async function makeSUT(authorize: (call: number) => void = () => {}) {
  const c = await createCurationMutationContext();
  context = c;
  const headers = await c.token();
  const targets = [
    { trackId: 'track-1', expectedRevision: c.repository.get(c.trackRef)!.fileRevision! },
  ];
  const claim = (
    await c.post(
      'curation-claims',
      { operationId: randomUUID(), purpose: 'required_review', fields: ['title'], targets },
      headers,
    )
  ).json();
  const accepted = await c.post(
    'metadata-jobs',
    {
      operationId: randomUUID(),
      targets,
      patch: { title: { op: 'set', value: 'Synthetic title' } },
      automation: {
        claimId: claim.claimId,
        claimGeneration: claim.generation,
        purpose: 'required_review',
        sourceNotes: null,
      },
      dryRun: false,
    },
    headers,
  );
  expect(accepted.statusCode).toBe(202);
  const privateRoot = join(realpathSync(c.storage.root), 'metadata-private');
  mkdirSync(privateRoot, { mode: 0o700 });
  const revisions = createMetadataRevision(c.options.signingKey);
  let calls = 0;
  const worker = createMetadataWorker({
    repository: createMetadataRepository({ database: c.storage.db, clock: c.clock }),
    fileStore: createMetadataFileStore({
      ...c.metadata.runtime,
      musicRoot: c.musicRoot,
      privateRoot,
      lockRoot: c.lockRoot,
      publications: createMediaPublicationLedger(c.storage.db, c.clock),
      helperPath: resolve('apps/api/helpers/file_transaction.py'),
    }),
    workerId: 'worker',
    leaseDurationMs: 10_000,
    authorize: async () => {
      authorize(++calls);
      return { preserveOwnership: true };
    },
    revision: (work, digest) =>
      revisions.fileRevision({
        libraryId: work.libraryId,
        relativeFileKey: work.key,
        digest,
      }),
  });
  const db = c.storage.db.connection;
  return {
    c,
    worker,
    fileIdentity: String(
      db.prepare('SELECT file_identity FROM metadata_items').get()!.file_identity,
    ),
    item: () => ({ ...db.prepare('SELECT stage,error_code FROM metadata_items').get() }),
    dirty: () => db.prepare('SELECT dirty FROM media_publications').get()!.dirty,
    bytes: () => readFileSync(join(c.musicRoot, 'imports/source.mp3')),
  };
}

describe('metadata worker and the shared file fence', () => {
  it('does not mark a file as being published when the final permission check refuses the edit', async () => {
    const s = await makeSUT((call) => {
      if (call === 2) throw new Error('permission_changed');
    });
    const before = s.bytes();

    await s.worker.runOnce();

    expect(s.item()).toEqual({ stage: 'failed', error_code: 'permission_changed' });
    expect(s.bytes()).toEqual(before);
    expect(s.dirty()).toBe(0);
  });

  it('retries an edit that found the file briefly in use', async () => {
    const s = await makeSUT();
    const held = await s.c.fence.acquire(s.fileIdentity, 'verify');
    await s.worker.runOnce();
    expect(s.item()).toEqual({ stage: 'queued', error_code: null });
    expect(await s.worker.runOnce()).toBe(false);

    await held.release();
    s.c.setNow(s.c.clock() + 5_000);
    await s.worker.runOnce();

    expect(s.item()).toEqual({ stage: 'file_saved', error_code: null });
  });
});
