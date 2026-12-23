import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, copyFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCurationMutationContext } from '../../../tests/support/curation-mutation-harness.js';
import type { HeldMediaFence } from '../src/metadata/media-fence.js';

let context: Awaited<ReturnType<typeof createCurationMutationContext>> | undefined;
afterEach(async () => {
  await context?.cleanup();
  context = undefined;
});

const actions = ['complete', 'reopen', 'attempt'] as const;
type Action = (typeof actions)[number];

/** Runs the three routes that record a decision about a file they have just verified. */
async function makeSUT() {
  const c = await createCurationMutationContext();
  context = c;
  // Only a field the file really lacks can be recorded as unavailable.
  execFileSync(c.metadata.runtime.python, [
    '-c',
    'import sys; from mutagen.id3 import ID3; t=ID3(sys.argv[1]); t.delall("TPE2"); t.save()',
    join(c.musicRoot, 'imports/source.mp3'),
  ]);
  await c.reconciler.reconcile(c.trackRef);
  const snapshot = await c.helper.read({ key: 'imports/source.mp3' });
  Object.assign(c.songs[0]!, {
    title: snapshot.values.title,
    artist: snapshot.values.artist[0],
    album: snapshot.values.album,
  });
  const headers = await c.token();
  const revision = c.repository.get(c.trackRef)!.fileRevision!;
  const db = c.storage.db.connection;
  const claim = async (purpose: string, fields: string[]) =>
    (
      await c.post(
        'curation-claims',
        {
          operationId: randomUUID(),
          purpose,
          fields,
          targets: [{ trackId: 'track-1', expectedRevision: revision }],
        },
        headers,
      )
    ).json().claimId as string;
  const prepare = async (action: Action) => {
    if (action === 'reopen')
      return () =>
        c.post(
          'tracks/track-1/curation/reopen',
          { operationId: randomUUID(), expectedRevision: revision, reason: 'Review again' },
          headers,
        );
    if (action === 'complete') {
      const claimId = await claim('required_review', ['title', 'artist']);
      return () =>
        c.post(
          'tracks/track-1/curation/complete',
          {
            operationId: randomUUID(),
            claimId,
            claimGeneration: 1,
            expectedRevision: revision,
            policyVersion: 'required-v1',
            sourceNotes: null,
          },
          headers,
        );
    }
    const claimId = await claim('optional_enrichment', ['albumArtist']);
    return () =>
      c.post(
        'tracks/track-1/metadata-attempts',
        {
          operationId: randomUUID(),
          claimId,
          claimGeneration: 1,
          expectedRevision: revision,
          field: 'albumArtist',
          status: 'unavailable',
          reason: 'No provable source',
          sourceNotes: 'Searched official sources',
        },
        headers,
      );
  };
  const acquire = c.fence.acquire;
  return {
    c,
    db,
    headers,
    revision,
    claim,
    prepare,
    dirty: () => db.prepare('SELECT dirty FROM media_publications').get()!.dirty,
    /** Every later fence behaves like a real one except for the given methods. */
    wrapFence: (change: (held: HeldMediaFence) => Partial<HeldMediaFence>) => {
      c.fence.acquire = async (...input) => {
        const held = await acquire(...input);
        return { ...held, ...change(held) };
      };
    },
  };
}
const occupy =
  "INSERT INTO library_file_deletions(id,revision,actor,session_id,file_identity,library_id,file_key,track_id,identity_json,state,created_at) SELECT 'deletion','revision','actor','session',file_identity,library_id,'imports/source.mp3',track_id,'{}','moving',1 FROM curation_tracks";

describe('a decision recorded about a verified file', () => {
  it.each(
    actions.flatMap((action) =>
      (['changed file', 'replaced file', 'lost fence', 'occupied file'] as const).map(
        (disturbance) => [action, disturbance] as const,
      ),
    ),
  )('%s is refused after a %s', async (action, disturbance) => {
    const s = await makeSUT();
    const run = await s.prepare(action);
    const before = s.c.repository.get(s.c.trackRef);
    s.wrapFence((held) => ({
      validate: async () => {
        await held.validate();
        if (disturbance === 'changed file')
          appendFileSync(join(s.c.musicRoot, 'imports/source.mp3'), 'x');
        else if (disturbance === 'replaced file') {
          // The same bytes in another inode are not the file that was verified.
          const file = join(s.c.musicRoot, 'imports/source.mp3');
          copyFileSync(file, `${file}.new`);
          renameSync(`${file}.new`, file);
        } else if (disturbance === 'occupied file') s.db.exec(occupy);
        else {
          held.kill();
          await held.closed;
        }
      },
    }));

    const response = await run();

    const changed = disturbance === 'changed file' || disturbance === 'replaced file';
    expect(response.statusCode).toBe(409);
    expect(response.json().error).toMatchObject(
      action === 'attempt'
        ? { code: changed ? 'conflict' : 'invalid_request' }
        : {
            code: 'conflict',
            reason: changed ? 'revision_conflict' : 'pending_job',
          },
    );
    expect(s.c.repository.get(s.c.trackRef)).toEqual(before);
  });

  it.each(actions)('%s settles a publication whose bytes it has just verified', async (action) => {
    const s = await makeSUT();
    const run = await s.prepare(action);
    s.db.exec('UPDATE media_publications SET dirty=1');

    expect((await run()).statusCode).toBeLessThan(300);

    expect(s.dirty()).toBe(0);
  });
});

describe('a fence lost while letting go', () => {
  const lostOnRelease = (held: HeldMediaFence) => ({
    release: async () => {
      held.kill();
      await held.closed;
      await held.release();
    },
  });

  it.each(actions)('does not turn a recorded %s into an error', async (action) => {
    const s = await makeSUT();
    const run = await s.prepare(action);
    s.wrapFence(lostOnRelease);
    expect((await run()).statusCode).toBeLessThan(300);
  });

  it('does not turn a saved submission, claim or renewal into an error', async () => {
    const s = await makeSUT();
    s.wrapFence(lostOnRelease);
    const claimId = await s.claim('required_review', ['title']);
    expect(claimId).toEqual(expect.any(String));

    const renewed = await s.c.post(
      `curation-claims/${claimId}/renew`,
      { operationId: randomUUID(), expectedGeneration: 1 },
      s.headers,
    );
    expect(renewed.statusCode).toBe(200);
    const submitted = await s.c.post(
      'metadata-jobs',
      {
        operationId: randomUUID(),
        targets: [{ trackId: 'track-1', expectedRevision: s.revision }],
        patch: { title: { op: 'set', value: 'New title' } },
        automation: {
          claimId,
          claimGeneration: 2,
          purpose: 'required_review',
          sourceNotes: null,
        },
        dryRun: false,
      },
      s.headers,
    );
    expect(submitted.statusCode).toBe(202);
  });
});
