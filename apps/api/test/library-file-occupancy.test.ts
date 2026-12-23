import { afterEach, describe, expect, it } from 'vitest';
import type { MetadataPatch, MetadataStage } from '@musiclatte/contracts';
import { createTestContext, proof } from '../../../tests/support/session-storage-harness.js';
import { createMediaPublicationLedger } from '../src/metadata/media-fence.js';
import { createLibraryFileOccupancy } from '../src/storage/library-file-occupancy.js';
import { createMetadataRepository } from '../src/storage/metadata-repository.js';

let context: Awaited<ReturnType<typeof createTestContext>> | undefined;
afterEach(() => {
  context?.cleanup();
  context = undefined;
});

const file = 'a'.repeat(64);
const file2 = 'b'.repeat(64);
const identityKey = '1'.repeat(64);

async function makeSUT() {
  const c = await createTestContext();
  context = c;
  c.sessions.create(proof);
  const db = c.db.connection;
  const actorSessionId = String(db.prepare('SELECT id_hash FROM sessions').get()!.id_hash);
  c.mediaLinks.create({
    id: 'media',
    libraryId: 'library',
    relativeFileKey: 'managed/song.mp3',
    gonicSongId: 'song',
  });
  let now = 1000;
  const clock = () => now;
  const repository = createMetadataRepository({ database: c.db, clock });
  const request = (
    id: string,
    operation: string,
    patch: MetadataPatch = { title: { op: 'set', value: 'New title' } },
    expectedDigest = 'c'.repeat(64),
  ) => ({
    id,
    identityKey,
    libraryId: 'library',
    operationIdHash: operation.repeat(64),
    requestHash: operation.repeat(64),
    items: [
      {
        id: `${id}-item`,
        mediaLinkId: 'media',
        fileIdentity: file,
        bindingRevision: 1,
        trackId: 'song',
        expectedRevision: 'revision',
        expectedDigest,
        actorSessionId,
        policyRevision: 1,
        patch,
      },
    ],
  });
  /** Drives the real transitions up to the requested stage. */
  const reach = (stage: MetadataStage, saved = false) => {
    repository.createOrReplay(request('edit', '2'));
    if (stage === 'queued') return;
    const claim = repository.claimNext({ workerId: 'worker', leaseDurationMs: 10000 })!;
    const advance = (next: MetadataStage) => {
      if (next === 'backed_up')
        repository.recordBackup({
          ...claim,
          backup: {
            id: 'backup',
            relativeKey: 'backup.bin',
            preimageDigest: 'c'.repeat(64),
            size: 10,
            mode: 0o600,
            ownerProfile: { uid: 1000, gid: 1000 },
          },
        });
      repository.transition({
        ...claim,
        stage: next,
        ...(next === 'file_saved'
          ? { resultDigest: 'd'.repeat(64), resultRevision: 'saved' }
          : ['failed', 'conflict', 'recovery_required'].includes(next)
            ? { errorCode: saved ? 'permission_changed' : 'write_uncertain' }
            : {}),
      });
    };
    const path: MetadataStage[] = ['backed_up', 'prepared', 'file_saved', 'reflecting'];
    if (stage === 'succeeded' || saved) path.forEach(advance);
    else if (path.includes(stage)) path.slice(0, path.indexOf(stage)).forEach(advance);
    if (stage !== 'preparing') advance(stage);
  };
  return {
    c,
    db,
    repository,
    request,
    reach,
    occupancy: createLibraryFileOccupancy(db, clock),
    ledger: createMediaPublicationLedger(c.db, clock),
    clock,
    advanceTo: (value: number) => {
      now = value;
    },
  };
}

describe('library file occupancy', () => {
  it('runs a restore after a saved edit lost its permission before reflection', async () => {
    const s = await makeSUT();
    s.reach('recovery_required', true);
    s.repository.createRestore({
      request: s.request('restore', '3', {}, 'd'.repeat(64)),
      parentJobId: 'edit',
      itemId: 'edit-item',
    });

    expect(s.repository.claimNext({ workerId: 'restorer', leaseDurationMs: 10000 })?.itemId).toBe(
      'restore-item',
    );
  });

  it('keeps later work off a file whose bytes are uncertain', async () => {
    const s = await makeSUT();
    s.reach('recovery_required');
    s.repository.createOrReplay(s.request('later', '4'));

    expect(s.repository.claimNext({ workerId: 'other', leaseDurationMs: 10000 })).toBeNull();
    expect(() => s.occupancy.assertAvailable(file)).toThrow('file_busy');
  });

  it.each<[MetadataStage, boolean, boolean]>([
    ['queued', false, true],
    ['preparing', false, true],
    ['backed_up', false, true],
    ['prepared', false, true],
    ['file_saved', false, true],
    ['reflecting', false, true],
    ['recovery_required', false, true],
    ['recovery_required', true, false],
    ['conflict', true, false],
    ['failed', false, false],
    ['succeeded', false, false],
  ])('gives every caller the same answer for %s (saved: %s)', async (stage, saved, busy) => {
    const s = await makeSUT();
    s.reach(stage, saved);
    const answers = {
      work: s.occupancy.metadataWork(file).length > 0,
      stored: s.occupancy.metadataWorkAt('library', 'managed/song.mp3').length > 0,
      editor: throws(() => s.occupancy.assertAvailable(file)),
      curation: throws(() => s.occupancy.assertAvailable(file, 'actor')),
      deletion: throws(() => s.occupancy.assertDeletable(file, 'library', 'managed/song.mp3')),
      ledger: throws(() => s.ledger.assertAvailable(file, 'actor')),
    };
    expect(answers).toEqual({
      work: busy,
      stored: busy,
      editor: busy,
      curation: busy,
      deletion: busy,
      ledger: busy,
    });
    expect(s.occupancy.metadataWork(file2)).toEqual([]);
  });

  it('starts a postponed edit before a newer one and compares it with fresh references', async () => {
    const s = await makeSUT();
    s.reach('queued');
    s.repository.createOrReplay(s.request('newer', '5'));
    const next = () => s.repository.claimNext({ workerId: 'editor', leaseDurationMs: 10000 });
    const first = next()!;
    expect(first.itemId).toBe('edit-item');
    s.repository.recordReferences(first, { trackId: 'song', starred: false, playlists: [] });
    s.repository.requeue(first, 2000);
    expect(next()).toBeNull();

    s.advanceTo(s.clock() + 2000);
    const again = next()!;
    expect(again.itemId).toBe('edit-item');
    s.repository.recordReferences(again, { trackId: 'song', starred: true, playlists: [] });
    expect(s.repository.readReferences(again)).toMatchObject({ starred: true });
  });

  it('honours only a live claim of the current epoch', async () => {
    const s = await makeSUT();
    s.db
      .prepare(
        "INSERT INTO curation_tracks(id,library_id,track_id,media_link_id,file_identity,binding_revision,format,artist_json,base_status,policy_version,validation) VALUES('track','library','song','media',?,1,'mp3','[]','unreviewed','v1','verified')",
      )
      .run(file);
    s.db.exec(
      "INSERT INTO curation_claims(id,actor_key,purpose,fields_json,generation,claim_epoch,created_at,lease_until) SELECT 'claim','actor','required_review','[\"title\"]',1,claim_epoch,1000,2000 FROM curation_state",
    );
    s.db
      .prepare("INSERT INTO curation_claim_items VALUES('claim','track',?,1,'revision')")
      .run(file);

    expect(s.occupancy.liveClaim(file)).toEqual({ id: 'claim', actorKey: 'actor' });
    expect(() => s.occupancy.assertAvailable(file, 'actor')).not.toThrow();
    expect(() => s.occupancy.assertAvailable(file, 'someone-else')).toThrow('file_conflict');
    expect(() => s.occupancy.assertAvailable(file)).toThrow('file_conflict');

    s.db.prepare('UPDATE curation_state SET claim_epoch=?').run('f'.repeat(64));
    expect(s.occupancy.liveClaim(file)).toBeNull();
    s.db.exec('UPDATE curation_claims SET claim_epoch=(SELECT claim_epoch FROM curation_state)');
    s.advanceTo(2000);
    expect(s.occupancy.liveClaim(file)).toBeNull();
  });

  it('lets only deletion wait for an uncertain publication', async () => {
    const s = await makeSUT();
    s.ledger.dirty(s.ledger.begin(file, 'owner'), 'edit-item');

    expect(() => s.occupancy.assertAvailable(file, 'actor')).not.toThrow();
    expect(() => s.occupancy.assertDeletable(file, 'library', 'managed/song.mp3')).toThrow(
      'file_busy',
    );
  });
});

function throws(work: () => void) {
  try {
    work();
    return false;
  } catch {
    return true;
  }
}
