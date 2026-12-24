import { createMediaLinkChanges } from '../src/storage/media-link-repository.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext, proof } from '../../../tests/support/session-storage-harness.js';
import { organizationGrantContext } from '../src/auth/metadata-job-authorizer.js';
import { createAccessTokenRepository } from '../src/storage/access-token-repository.js';
import { createCurationRepository } from '../src/storage/curation-repository.js';
import { createOrganizationRepository } from '../src/storage/organization-repository.js';

let context: Awaited<ReturnType<typeof createTestContext>> | undefined;
afterEach(() => context?.cleanup());

const libraryId = 'library-1';
const target = 'jojo-music/account/ID3-managed/Artist/Album/01 - Title.mp3';

/** Builds succession history only through the transitions the organization worker performs. */
async function setup() {
  const { createTrackLineage } = await import('../src/storage/track-lineage.js');
  const c = (context = await createTestContext());
  const db = c.db.connection;
  let sequence = 0;
  let now = 1_000;
  const digest = () => (++sequence).toString(16).padStart(64, '0');
  const token = createAccessTokenRepository({
    database: c.db,
    vault: c.vault,
    clock: () => 1_000,
    maxAgeMs: 10_000,
  }).create({
    name: 'Synthetic lineage client',
    scopes: ['metadata:read', 'metadata:write'],
    libraryIds: [libraryId],
    expiresAt: 5_000,
    proof,
  });
  const curation = createCurationRepository({
    database: c.db,
    clock: () => 1_000,
    cursorKey: new Uint8Array(32),
    limits: {
      claimLeaseMs: 100,
      maxTargets: 10,
      snapshotMaxAgeMs: 100,
      snapshotMaxItems: 10,
      snapshotMaxCount: 10,
    },
  });
  const repository = createOrganizationRepository({ database: c.db, clock: () => now });
  const grantEpoch = String(
    db.prepare('SELECT credential_epoch FROM automation_state').get()!.credential_epoch,
  );
  db.prepare(
    "INSERT INTO metadata_jobs(id,identity_key,library_id,operation_id_hash,request_hash,kind,created_at) VALUES('metadata-job',?,?,?,?,'edit',1000)",
  ).run(digest(), libraryId, digest(), digest());

  function track(trackId: string, relativeFileKey: string, id = `link-${trackId}`) {
    const fileIdentity = digest();
    const audioIdentity = digest();
    c.mediaLinks.create({ id, libraryId, relativeFileKey, gonicSongId: trackId });
    const ref = curation.discover({
      libraryId,
      trackId,
      format: 'mp3',
      mediaLinkId: id,
      fileIdentity,
      bindingRevision: 1,
    });
    db.prepare(
      "UPDATE curation_tracks SET audio_identity=?,validation='verified',last_verified_at=1000 WHERE id=?",
    ).run(audioIdentity, ref);
    return { trackId, mediaLinkId: id, sourceKey: relativeFileKey, fileIdentity, audioIdentity };
  }

  /** Moves a track to its managed path, optionally replacing the approved track already there. */
  function organize(
    source: ReturnType<typeof track>,
    newTrackId: string,
    options: { targetKey?: string; displaces?: string; stall?: boolean } = {},
  ) {
    const targetKey = options.targetKey ?? target;
    now++;
    const itemId = `item-${++sequence}`;
    const intent = {
      id: `job-${itemId}`,
      itemId,
      identityKey: 'a'.repeat(64),
      libraryId,
      operationIdHash: digest(),
      requestHash: digest(),
      actorTokenId: token.accessToken.id,
      policyRevision: 1,
      policyVersion: 'id3-managed-v1' as const,
      metadataJobId: 'metadata-job',
      metadataRevision: 'revision-1',
      sourceEvidence: [],
      mediaLinkId: source.mediaLinkId,
      sourceKey: source.sourceKey,
      targetKey,
      oldTrackId: source.trackId,
      fileIdentity: source.fileIdentity,
      audioIdentity: source.audioIdentity,
    };
    repository.createOrReplay({
      ...intent,
      grantEpoch,
      encryptedJobGrant: c.vault.seal(
        proof,
        organizationGrantContext(db, token.accessToken.id, intent, grantEpoch).context,
      ),
    });
    const claim = (options: object = {}) =>
      repository.claimNext({ workerId: 'worker', leaseDurationMs: 100, ...options })!;
    const move = claim();
    repository.recordReferences({
      ...move,
      baseline: { trackId: source.trackId, starred: false, playlists: [] },
    });
    repository.recordMovePreimage({
      ...move,
      preimage: {
        device: '1',
        inode: String(sequence),
        digest: digest(),
        mode: 0o640,
        uid: 1000,
        gid: 1000,
        audioIdentity: source.audioIdentity,
        targetParentDevice: '1',
        targetParentInode: '3',
      },
    });
    repository.transition({ ...move, stage: 'moving' });
    repository.transition({ ...move, stage: 'moved' });
    const registration = claim({ works: ['register'] });
    repository.transition({ ...registration, stage: 'scanning' });
    if (options.displaces)
      repository.approveTargetReplacement({
        itemId,
        operationIdHash: digest(),
        requestHash: digest(),
        displacedTrackId: options.displaces,
        backupReceiptDigest: digest(),
        referenceSnapshotDigests: [digest()],
      });
    const targetFileIdentity = digest();
    repository.rebindCurrent({ ...registration, newTrackId, targetFileIdentity });
    repository.completeRegistration({ ...registration, newTrackId });
    const references = claim();
    repository.transition({ ...references, stage: 'migrating_references' });
    const finish = () => {
      now++;
      repository.transition({ ...references, stage: 'verifying' });
      repository.completeVerifiedReferences(references);
    };
    if (!options.stall) finish();
    return {
      ...source,
      finish,
      trackId: newTrackId,
      sourceKey: targetKey,
      fileIdentity: targetFileIdentity,
    };
  }
  /** Records a file that already sat at its managed path. */
  function adopt(source: ReturnType<typeof track>) {
    now++;
    const itemId = `item-${++sequence}`;
    repository.createOrReplayNoOp({
      id: `job-${itemId}`,
      itemId,
      identityKey: 'a'.repeat(64),
      libraryId,
      operationIdHash: digest(),
      requestHash: digest(),
      actorTokenId: token.accessToken.id,
      policyRevision: 1,
      policyVersion: 'id3-managed-v1',
      metadataJobId: 'metadata-job',
      metadataRevision: 'revision-1',
      sourceEvidence: [],
      mediaLinkId: source.mediaLinkId,
      sourceKey: source.sourceKey,
      targetKey: source.sourceKey,
      oldTrackId: source.trackId,
      fileIdentity: source.fileIdentity,
      audioIdentity: source.audioIdentity,
    });
  }
  /** What deleting a library file leaves behind: a retired link and no recorded move. */
  function remove(source: { mediaLinkId: string; trackId: string }) {
    const links = createMediaLinkChanges(db);
    const retiredKey = `.musiclatte-retired/${source.mediaLinkId}`;
    links.retire({ id: source.mediaLinkId, retiredKey, at: 1_000 });
    const curated = db.prepare('SELECT id FROM curation_tracks WHERE track_id=?');
    links.detachTrack(String(curated.get(source.trackId)!.id), `deleted-${source.mediaLinkId}`);
  }
  return { c, db, track, organize, adopt, remove, lineage: createTrackLineage(db) };
}

describe('track lineage', () => {
  it('should follow one move to its successor and accept only the current media link', async () => {
    const s = await setup();
    s.organize(s.track('old', 'jojo-music/account/Legacy/old.mp3'), 'new');

    const succession = s.lineage.trace('old', 'new')!;
    expect(succession).toMatchObject({ libraryId, predecessorTrackIds: ['old'] });
    expect(succession.holds({ libraryId, mediaLinkId: 'link-old' })).toBe(true);
    expect(succession.holds({ libraryId, mediaLinkId: 'unrecorded' })).toBe(false);
    expect(succession.holds({ libraryId: 'library-2', mediaLinkId: 'link-old' })).toBe(false);
    expect(s.lineage.trace('new', 'old')).toBeNull();
    expect(s.lineage.trace('new', 'new')).toBeNull();
  });

  /** Gonic derives an ID from the path, so every approved replacement there keeps that ID. */
  it('should keep one succession when a path is replaced repeatedly under the same ID', async () => {
    const s = await setup();
    s.track('managed', target);
    s.organize(s.track('first', 'jojo-music/account/Legacy/first.mp3'), 'managed', {
      displaces: 'managed',
    });
    s.organize(s.track('second', 'jojo-music/account/Legacy/second.mp3'), 'managed', {
      displaces: 'managed',
    });

    const succession = s.lineage.trace('managed', 'managed')!;
    expect(succession).not.toBeNull();
    // The second song only took over what the ID named when it arrived.
    expect([...succession.predecessorTrackIds].sort()).toEqual(['managed', 'second']);
    expect(succession.holds({ libraryId, mediaLinkId: 'link-second' })).toBe(true);
    expect(succession.holds({ libraryId, mediaLinkId: 'link-managed' })).toBe(false);
    expect(
      s.lineage.trace('first', 'managed')!.holds({ libraryId, mediaLinkId: 'link-second' }),
    ).toBe(true);
  });

  it('should pass through an intermediate track whose ID was reused by a replacement', async () => {
    const s = await setup();
    s.organize(s.track('old', 'jojo-music/account/Legacy/old.mp3'), 'managed');
    const replacement = s.organize(
      s.track('better', 'jojo-music/account/Legacy/better.mp3'),
      'managed',
      { displaces: 'managed' },
    );
    s.organize(replacement, 'final', {
      targetKey: 'jojo-music/account/ID3-managed/Artist/Album/02 - Title.mp3',
    });

    const succession = s.lineage.trace('old', 'final')!;
    expect(succession).not.toBeNull();
    expect([...succession.predecessorTrackIds].sort()).toEqual(['better', 'managed', 'old']);
    expect(succession.holds({ libraryId, mediaLinkId: 'link-better' })).toBe(true);
  });

  it('should include later replacements at the destination among the predecessors', async () => {
    const s = await setup();
    s.track('managed', target);
    for (const name of ['first', 'second'])
      s.organize(s.track(name, `jojo-music/account/Legacy/${name}.mp3`), 'managed', {
        displaces: 'managed',
      });

    expect([...s.lineage.trace('first', 'managed')!.predecessorTrackIds].sort()).toEqual([
      'first',
      'managed',
      'second',
    ]);
    // The first song was already gone when the second arrived.
    expect([...s.lineage.trace('second', 'managed')!.predecessorTrackIds].sort()).toEqual([
      'managed',
      'second',
    ]);
  });

  /** A vacated path can be taken by an unrelated song that gets the same ID back from Gonic. */
  it('should ignore replacements made after the track had already left that ID', async () => {
    const s = await setup();
    const moved = s.organize(s.track('old', 'jojo-music/account/Legacy/old.mp3'), 'managed');
    s.organize(moved, 'final', {
      targetKey: 'jojo-music/account/ID3-managed/Artist/Album/02 - Title.mp3',
    });
    s.organize(s.track('stranger', 'jojo-music/account/Legacy/stranger.mp3'), 'managed');
    s.organize(s.track('newcomer', 'jojo-music/account/Legacy/newcomer.mp3'), 'managed', {
      displaces: 'managed',
    });

    expect([...s.lineage.trace('old', 'final')!.predecessorTrackIds].sort()).toEqual([
      'managed',
      'old',
    ]);
    expect([...s.lineage.trace('managed', 'managed')!.predecessorTrackIds].sort()).toEqual([
      'managed',
      'newcomer',
    ]);
  });

  /** Restoring references can finish long after the ID changed hands, so only the handover counts. */
  it('should order replacements by when the ID changed hands', async () => {
    const s = await setup();
    const moved = s.organize(s.track('old', 'jojo-music/account/Legacy/old.mp3'), 'managed');
    const stalled = s.organize(moved, 'final', {
      targetKey: 'jojo-music/account/ID3-managed/Artist/Album/02 - Title.mp3',
      stall: true,
    });
    s.organize(s.track('stranger', 'jojo-music/account/Legacy/stranger.mp3'), 'managed');
    s.organize(s.track('newcomer', 'jojo-music/account/Legacy/newcomer.mp3'), 'managed', {
      displaces: 'managed',
    });
    stalled.finish();

    const predecessors = (from: string, to: string) =>
      [...(s.lineage.trace(from, to)?.predecessorTrackIds ?? [])].sort();
    expect(predecessors('old', 'final')).toEqual(['managed', 'old']);
    expect(predecessors('managed', 'managed')).toEqual(['managed', 'newcomer']);
    expect(predecessors('stranger', 'managed')).toEqual(['managed', 'newcomer', 'stranger']);
  });

  it('should not follow moves of another track that held the same ID', async () => {
    const s = await setup();
    const targetKey = (name: string) => `jojo-music/account/ID3-managed/Artist/Album/${name}.mp3`;
    const first = s.organize(s.track('old', 'jojo-music/account/Legacy/old.mp3'), 'managed');
    s.organize(first, 'final', { targetKey: targetKey('final') });
    const second = s.organize(
      s.track('stranger', 'jojo-music/account/Legacy/stranger.mp3'),
      'managed',
    );
    s.organize(second, 'other', { targetKey: targetKey('other') });

    expect(s.lineage.trace('old', 'final')).not.toBeNull();
    expect(s.lineage.trace('stranger', 'other')).not.toBeNull();
    expect(s.lineage.trace('old', 'other')).toBeNull();
    expect(s.lineage.trace('stranger', 'final')).toBeNull();
  });

  /** The ID is free as soon as Gonic rebinds it, even if restoring references never finishes. */
  it('should stop at a move whose references are still being restored', async () => {
    const s = await setup();
    const targetKey = (name: string) => `jojo-music/account/ID3-managed/Artist/Album/${name}.mp3`;
    const moved = s.organize(s.track('old', 'jojo-music/account/Legacy/old.mp3'), 'managed');
    s.organize(moved, 'final', { targetKey: targetKey('final'), stall: true });
    const stranger = s.organize(
      s.track('stranger', 'jojo-music/account/Legacy/stranger.mp3'),
      'managed',
    );
    s.organize(stranger, 'other', { targetKey: targetKey('other') });

    expect(s.lineage.trace('old', 'final')).toBeNull();
    expect(s.lineage.trace('old', 'other')).toBeNull();
    expect(s.lineage.trace('stranger', 'other')).not.toBeNull();
  });

  /** A tag edit, its undo and another edit bring a track back through an ID it already had. */
  it('should follow a track that returns to an earlier ID', async () => {
    const s = await setup();
    const targetKey = (name: string) => `jojo-music/account/ID3-managed/Artist/Album/${name}.mp3`;
    let current = s.organize(s.track('old', 'jojo-music/account/Legacy/old.mp3'), 'a');
    for (const name of ['b', 'a', 'c'])
      current = s.organize(current, name, {
        targetKey: name === 'a' ? target : targetKey(name),
      });

    const binding = { libraryId, mediaLinkId: 'link-old' };
    for (const start of ['old', 'a', 'b']) {
      const succession = s.lineage.trace(start, 'c');
      expect(succession?.holds(binding), start).toBe(true);
    }
    expect([...s.lineage.trace('old', 'c')!.predecessorTrackIds].sort()).toEqual(['a', 'b', 'old']);
  });

  /** Adopting an already managed file succeeds without replacing anything. */
  it('should not treat a verified no-op as a succession', async () => {
    const s = await setup();
    s.adopt(s.track('managed', target));

    expect(s.lineage.trace('managed', 'managed')).toBeNull();
  });

  it('should refuse a history that crosses libraries', async () => {
    const s = await setup();
    const moved = s.organize(s.track('old', 'jojo-music/account/Legacy/old.mp3'), 'managed');
    const last = s.organize(moved, 'final', {
      targetKey: 'jojo-music/account/ID3-managed/Artist/Album/02 - Title.mp3',
    });
    s.db.exec("UPDATE organization_jobs SET library_id='library-2' WHERE rowid=2");

    expect(last.trackId).toBe('final');
    expect(s.lineage.trace('old', 'final')).toBeNull();
  });

  it('should refuse a successor reached through two different histories', async () => {
    const s = await setup();
    const moved = s.organize(s.track('old', 'jojo-music/account/Legacy/old.mp3'), 'new');
    s.db
      .prepare('UPDATE media_links SET relative_file_key=?,gonic_song_id=? WHERE id=?')
      .run('jojo-music/account/Legacy/again.mp3', 'old', moved.mediaLinkId);
    s.db.prepare("UPDATE curation_tracks SET track_id='old' WHERE track_id='new'").run();
    s.organize(
      { ...moved, trackId: 'old', sourceKey: 'jojo-music/account/Legacy/again.mp3' },
      'new',
    );

    expect(s.lineage.trace('old', 'new')).toBeNull();
  });

  it('should stop after sixteen moves', async () => {
    const s = await setup();
    let current = s.track('track-0', 'jojo-music/account/Legacy/track-0.mp3');
    for (let move = 1; move <= 17; move++)
      current = s.organize(current, `track-${move}`, {
        targetKey: `jojo-music/account/ID3-managed/Artist/Album/${move}.mp3`,
      });

    expect(s.lineage.trace('track-1', 'track-17')).not.toBeNull();
    expect(s.lineage.trace('track-0', 'track-17')).toBeNull();
  });

  /** Gonic can give a new file the ID of a deleted one, because it derives the ID from the path. */
  it('should not follow an ID that a stranger took after the file was deleted', async () => {
    const s = await setup();
    s.remove(s.organize(s.track('old', 'jojo-music/account/Legacy/old.mp3'), 'new'));
    s.track('new', target, 'link-stranger');
    const replacement = s.organize(
      s.track('replacement', 'jojo-music/account/Legacy/replacement.mp3'),
      'new',
      { displaces: 'new' },
    );

    const current = { libraryId, mediaLinkId: replacement.mediaLinkId };
    expect(s.lineage.trace('old', 'new')!.holds(current)).toBe(false);
    // The latest holder of the ID was the stranger, and its replacement was approved.
    expect(s.lineage.trace('new', 'new')).toMatchObject({
      predecessorTrackIds: ['replacement', 'new'],
    });
    s.organize(replacement, 'moved', { targetKey: 'jojo-music/account/Managed/moved.mp3' });
    expect(s.lineage.trace('old', 'moved')).toBeNull();
  });

  it('should keep a replacement that left and came back to the same ID', async () => {
    const s = await setup();
    s.track('kept', target);
    const replacement = s.organize(
      s.track('replacement', 'jojo-music/account/Legacy/replacement.mp3'),
      'kept',
      { displaces: 'kept' },
    );
    const away = s.organize(replacement, 'away', {
      targetKey: 'jojo-music/account/Managed/away.mp3',
    });
    const back = s.organize(away, 'kept');

    const current = { libraryId, mediaLinkId: back.mediaLinkId };
    expect(s.lineage.trace('kept', 'kept')!.holds(current)).toBe(true);
    expect(s.lineage.trace('replacement', 'kept')!.holds(current)).toBe(true);
  });

  /** A playlist may hold a new song under an ID that the track gave up long before. */
  it('should name only predecessors since the track last left the requested ID', async () => {
    const s = await setup();
    const targetKey = (name: string) => `jojo-music/account/ID3-managed/Artist/Album/${name}.mp3`;
    const away = s.organize(s.track('a', targetKey('a')), 'x', { targetKey: targetKey('x') });
    const back = s.organize(away, 'a', { targetKey: targetKey('a') });
    s.track('x', targetKey('x'), 'link-stranger');
    s.organize(back, 'f', { targetKey: targetKey('f') });

    expect(s.lineage.trace('a', 'f')!.predecessorTrackIds).toEqual(['a']);
  });

  it('should follow a replacement onward even when its own restore never finished', async () => {
    const s = await setup();
    s.track('kept', target);
    const replacement = s.organize(
      s.track('replacement', 'jojo-music/account/Legacy/replacement.mp3'),
      'kept',
      { displaces: 'kept', stall: true },
    );
    // Only work that nobody can finish leaves its track to another move.
    s.db
      .prepare(
        "UPDATE organization_items SET stage='recovery_required',next_owner='references',error_code='permission_changed',encrypted_job_grant=NULL,grant_epoch=NULL,lease_owner=NULL,lease_expires_at=NULL WHERE stage='migrating_references'",
      )
      .run();
    s.organize(replacement, 'final', {
      targetKey: 'jojo-music/account/ID3-managed/Artist/Album/02 - Title.mp3',
    });

    expect(s.lineage.trace('kept', 'final')!.predecessorTrackIds).toEqual(['kept']);
    expect(s.lineage.trace('replacement', 'final')).toBeNull();
  });

  /** Someone who still holds an old ID asks where that song is now. */
  it('should name the current ID of the track that last held an ID', async () => {
    const s = await setup();
    const elsewhere = 'jojo-music/account/ID3-managed/Artist/Album/02 - Title.mp3';
    const first = s.organize(s.track('a', 'jojo-music/account/Legacy/a.mp3'), 'b');
    expect(s.lineage.currentTrackId('a')).toBe('b');
    expect(s.lineage.currentTrackId('b')).toBeNull();
    expect(s.lineage.currentTrackId('unknown')).toBeNull();
    // The song can be played as soon as it has its new ID, long before its favorites follow.
    s.organize(first, 'c', { targetKey: elsewhere, stall: true });
    expect(['a', 'b'].map((id) => s.lineage.currentTrackId(id))).toEqual(['c', 'c']);
    // Another song that takes the ID over is the one that the ID means from then on.
    s.organize(s.track('d', 'jojo-music/account/Legacy/d.mp3'), 'a');
    expect(s.lineage.currentTrackId('a')).toBeNull();
    expect(s.lineage.currentTrackId('b')).toBe('c');
  });

  it('should name the track that replaced a displaced one, and nothing for a deleted one', async () => {
    const s = await setup();
    s.track('kept', target);
    const replacement = s.organize(
      s.track('better', 'jojo-music/account/Legacy/better.mp3'),
      'managed',
      { displaces: 'kept' },
    );
    expect(s.lineage.currentTrackId('kept')).toBe('managed');
    s.remove(replacement);
    expect(['kept', 'better'].map((id) => s.lineage.currentTrackId(id))).toEqual([null, null]);
  });
});
