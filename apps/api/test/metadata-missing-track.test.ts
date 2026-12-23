import { chmodSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createMetadataHelper } from '../src/metadata/helper-client.js';
import { createCurationMutationContext } from '../../../tests/support/curation-mutation-harness.js';

vi.setConfig({ testTimeout: 60_000 });

type Context = Awaited<ReturnType<typeof createCurationMutationContext>>;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
async function context() {
  const c = await createCurationMutationContext();
  cleanups.push(c.cleanup);
  return c;
}
const forget = (c: Context) => c.state.songMissingIds.add('track-1');

it('says that a track is missing when gonic no longer knows its ID', async () => {
  const c = await context();
  forget(c);
  const response = await c.get();
  expect(response.statusCode).toBe(404);
  expect(response.json().error).toMatchObject({ code: 'not_found', retryable: false });
});

it('says that a track is missing when gonic still lists a deleted file', async () => {
  const c = await context();
  rmSync(join(c.root, 'source.mp3'));
  expect((await c.get()).statusCode).toBe(404);
});

it.each([
  ['gonic fails', (c: Context) => (c.state.songError = 1)],
  // A proxy in front of a stopped gonic answers this way; it says nothing about the track.
  ['the song request itself is not found', (c: Context) => (c.state.songStatus = 404)],
  ['the folder list is not found', (c: Context) => (c.state.libraryError = 70)],
])('keeps an outage an outage when %s', async (_name, fail) => {
  const c = await context();
  fail(c);
  const response = await c.get();
  expect(response.statusCode).toBe(503);
  expect(response.json().error.code).toBe('upstream_unavailable');
});

it('refuses a claim and an admission for a missing track, and admits it once it is back', async () => {
  const c = await context();
  const headers = await c.token();
  const target = {
    trackId: 'track-1',
    expectedRevision: c.repository.get(c.trackRef)!.fileRevision!,
  };
  const claim = (operationId: string) =>
    c.post(
      'curation-claims',
      { operationId, purpose: 'required_review', fields: ['title'], targets: [target] },
      headers,
    );
  const granted = (await claim('claim-before-the-track-is-gone')).json();
  const submit = () =>
    c.post(
      'metadata-jobs',
      {
        operationId: 'submission-of-a-missing-track',
        targets: [target],
        patch: { title: { op: 'set', value: 'Verified title' } },
        automation: {
          claimId: granted.claimId,
          claimGeneration: granted.generation,
          purpose: 'required_review',
          sourceNotes: 'Synthetic source',
        },
        dryRun: false,
      },
      headers,
    );

  forget(c);
  const refused = await submit();
  expect(refused.statusCode).toBe(422);
  expect(refused.json()).toMatchObject({
    job: null,
    admissionResults: [{ status: 'rejected', reason: 'not_found' }],
  });

  c.state.songMissingIds.clear();
  expect((await submit()).statusCode).toBe(202);
});

const key = 'imports/source.mp3';
it.each([
  ['the file', (c: Context) => rmSync(join(c.root, 'source.mp3'))],
  ['its folder', (c: Context) => rmSync(c.root, { recursive: true })],
])('calls a file unavailable only when %s is absent', async (_name, remove) => {
  const c = await context();
  remove(c);
  await expect(c.fileAccess.inspect(key)).rejects.toThrow('file_unavailable');
  await expect(c.fileAccess.identify(key)).rejects.toThrow('file_unavailable');
  await expect(c.helper.read({ key })).rejects.toThrow('file_unavailable');
});

it.each([
  ['answers too late', (c: Context) => (c.metadata.runtime.timeoutMs = 1)],
  ['cannot start', (c: Context) => (c.metadata.runtime.python = '/nonexistent/python')],
  ['may not read the file', (c: Context) => chmodSync(join(c.root, 'source.mp3'), 0o000)],
  [
    'finds another music root',
    (c: Context) => {
      renameSync(c.musicRoot, `${c.musicRoot}-unmounted`);
      mkdirSync(c.musicRoot);
    },
  ],
  ['finds no music root', (c: Context) => renameSync(c.musicRoot, `${c.musicRoot}-unmounted`)],
])('calls itself unavailable when the helper %s', async (_name, disturb) => {
  const c = await context();
  disturb(c);
  expect((await c.get()).statusCode).toBe(503);
});

it('calls itself unavailable, not the file, when a tag tool is missing', async () => {
  const c = await context();
  const helper = createMetadataHelper({ ...c.metadata.runtime, ffprobe: '/nonexistent/ffprobe' });
  await expect(helper.read({ key })).rejects.toThrow('helper_unavailable');
});

it('reports a storage failure while linking a track as an outage', async () => {
  const c = await context();
  c.storage.db.connection.exec(
    "UPDATE media_links SET availability='unavailable'; CREATE TRIGGER synthetic_failure BEFORE UPDATE ON media_links BEGIN SELECT RAISE(ABORT,'synthetic failure'); END",
  );
  expect((await c.get()).statusCode).toBe(503);
});
