import { organizationGrantContext } from '../../apps/api/src/auth/metadata-job-authorizer.js';
import { createAccessTokenRepository } from '../../apps/api/src/storage/access-token-repository.js';
import { createOrganizationRepository } from '../../apps/api/src/storage/organization-repository.js';
import { createTestContext, proof } from './session-storage-harness.js';

export const organizationAudio = 'e'.repeat(64);
export const organizationPreimage = {
  device: '1',
  inode: '2',
  digest: '9'.repeat(64),
  mode: 0o640,
  uid: 1000,
  gid: 1000,
  audioIdentity: organizationAudio,
  targetParentDevice: '1',
  targetParentInode: '3',
};

/** Real management storage with any number of accepted moves and a clock the test controls. */
export async function createOrganizationContext() {
  const c = await createTestContext();
  const clock = { now: 1_000_000 };
  const tokens = createAccessTokenRepository({
    database: c.db,
    vault: c.vault,
    clock: () => clock.now,
    maxAgeMs: 100_000,
  });
  const issued = tokens.create({
    name: 'Synthetic organization client',
    scopes: ['metadata:read', 'metadata:write'],
    libraryIds: ['library-1'],
    expiresAt: clock.now + 50_000,
    proof,
  });
  const db = c.db.connection;
  db.prepare(
    "INSERT INTO metadata_jobs(id,identity_key,library_id,operation_id_hash,request_hash,kind,created_at) VALUES('metadata-job',?,'library-1',?,?,'edit',1000)",
  ).run('1'.repeat(64), '2'.repeat(64), '3'.repeat(64));
  c.sessions.create(proof);
  c.mediaLinks.create({
    id: 'metadata-media',
    libraryId: 'library-1',
    relativeFileKey: 'jojo-music/account/Edited.mp3',
    gonicSongId: 'edited-song',
  });
  db.prepare(
    "INSERT INTO metadata_items(id,job_id,item_order,media_link_id,file_identity,binding_revision,original_track_id,current_track_id,expected_revision,expected_digest,patch_json,actor_session_id,policy_revision,stage,stage_changed_at,changed_fields_json) VALUES('metadata-item','metadata-job',0,'metadata-media',?,1,'edited-song','edited-song','revision-1',?,'{\"title\":{\"op\":\"set\",\"value\":\"Title\"}}',?,1,'queued',1000,'[]')",
  ).run(
    '4'.repeat(64),
    '5'.repeat(64),
    String(db.prepare('SELECT id_hash FROM sessions LIMIT 1').get()!.id_hash),
  );
  const repository = createOrganizationRepository({ database: c.db, clock: () => clock.now });
  const digit = (n: number) => n.toString(16).padStart(64, '0');
  return {
    c,
    db,
    clock,
    repository,
    accept(n: number) {
      const mediaLinkId = `media-${n}`;
      const intent = {
        id: `job-${n}`,
        itemId: `item-${n}`,
        identityKey: 'a'.repeat(64),
        libraryId: 'library-1',
        operationIdHash: digit(n),
        requestHash: 'c'.repeat(64),
        actorTokenId: issued.accessToken.id,
        policyRevision: 1,
        policyVersion: 'id3-managed-v1' as const,
        metadataJobId: 'metadata-job',
        metadataRevision: 'revision-1',
        sourceEvidence: [
          { url: 'https://example.invalid/source', kind: 'official_artist', fields: ['title'] },
        ],
        mediaLinkId,
        sourceKey: `jojo-music/account/Legacy/${n}.mp3`,
        targetKey: `jojo-music/account/ID3-managed/Artist/Album/${n} - Title.mp3`,
        oldTrackId: `song-${n}`,
        fileIdentity: digit(n + 100),
        audioIdentity: organizationAudio,
      };
      c.mediaLinks.create({
        id: mediaLinkId,
        libraryId: 'library-1',
        relativeFileKey: intent.sourceKey,
        gonicSongId: intent.oldTrackId,
      });
      const grantEpoch = String(
        db.prepare('SELECT credential_epoch FROM automation_state').get()!.credential_epoch,
      );
      const encryptedJobGrant = c.vault.seal(
        proof,
        organizationGrantContext(db, intent.actorTokenId, intent, grantEpoch).context,
      );
      repository.createOrReplay({ ...intent, grantEpoch, encryptedJobGrant });
      clock.now += 1;
      return intent;
    },
    item: (n: number) =>
      db
        .prepare(
          'SELECT stage,error_code,next_owner,lease_owner FROM organization_items WHERE id=?',
        )
        .get(`item-${n}`),
    attempts: (n: number) =>
      Number(
        db
          .prepare('SELECT count(*) AS n FROM organization_attempts WHERE item_id=?')
          .get(`item-${n}`)!.n,
      ),
  };
}
