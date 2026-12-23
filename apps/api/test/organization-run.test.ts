import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createOrganizationContext,
  organizationPreimage,
} from '../../../tests/support/organization-harness.js';
import { createOrganizationRun } from '../src/metadata/organization-run.js';
import { createLibraryFileDeletions } from '../src/metadata/library-file-deletions.js';
import { createOrganizationWorker } from '../src/metadata/organization-worker.js';
import { createInstanceRepository } from '../src/storage/instance-repository.js';
import { createOrganizationRepository } from '../src/storage/organization-repository.js';
import { createLibraryFileOccupancy } from '../src/storage/library-file-occupancy.js';
import { SubsonicError } from '../src/subsonic/errors.js';

let cleanup: (() => unknown) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

const minute = 60_000;

/** The real repository and move worker; files and gonic are stand-ins the test can break. */
async function setup() {
  const s = await createOrganizationContext();
  cleanup = s.c.cleanup;
  const { repository, clock } = s;
  const moved: string[] = [];
  const occupancy = createLibraryFileOccupancy(s.db, () => clock.now);
  const outcome: {
    move?: (key: string) => void | Promise<void>;
    capture?: () => void;
    starred?: boolean;
    revision?: string;
    classify: 'source_only' | 'target_only' | 'ambiguous';
  } = { classify: 'source_only' };
  const fileIdentity = (_libraryId: string, key: string) =>
    String(
      s.db.prepare('SELECT file_identity FROM organization_items WHERE source_key=?').get(key)
        ?.file_identity ?? '8'.repeat(64),
    );
  const worker = createOrganizationWorker({
    repository,
    authorize: async () => ({ client: {}, metadataRevision: 'revision-1' }),
    captureReferences: async (_client, trackId) => {
      outcome.capture?.();
      return { trackId, starred: outcome.starred ?? false, playlists: [] };
    },
    revision: (_libraryId, _key, digest) =>
      digest === organizationPreimage.digest ? (outcome.revision ?? 'revision-1') : 'unknown',
    fileIdentity,
    fileStore: {
      assertAvailable: (input) => {
        occupancy.assertAvailable(fileIdentity(input.libraryId, input.sourceKey));
        occupancy.assertAvailable(fileIdentity(input.libraryId, input.targetKey));
      },
      prepare: async (input) => ({
        ...input,
        ...organizationPreimage,
        sourceFenceIdentity: '7'.repeat(64),
        targetFenceIdentity: '8'.repeat(64),
        size: 1,
      }),
      move: async (input) => {
        await outcome.move?.(input.sourceKey);
        moved.push(input.sourceKey);
      },
      classify: async () => outcome.classify,
    },
  });
  const run = createOrganizationRun({
    repository,
    workerId: 'worker',
    leaseDurationMs: 30_000,
    steps: { recover: worker.recover, move: worker.move },
  });
  const cycles = async (count: number, everyMs = 500) => {
    for (let i = 0; i < count; i++) {
      await run.advance(new AbortController().signal);
      clock.now += everyMs;
    }
  };
  return { ...s, moved, outcome, worker, run, cycles };
}

/** A deletion that has passed its last check and may capture the file at any moment. */
function reserveDeletion(
  s: Awaited<ReturnType<typeof setup>>,
  intent: ReturnType<Awaited<ReturnType<typeof setup>>['accept']>,
) {
  s.db
    .prepare(
      "INSERT INTO library_file_deletions(id,revision,actor,session_id,file_identity,library_id,file_key,track_id,identity_json,state,created_at) VALUES('deletion','revision','actor','session',?,'library-1',?,?,'[]','moving',?)",
    )
    .run(intent.fileIdentity, intent.sourceKey, intent.oldTrackId, s.clock.now);
}

describe('organization run', () => {
  /** One operation that can never be recovered must not keep the others from their turn. */
  it('should start later moves while an earlier one keeps failing recovery', async () => {
    const s = await setup();
    const stuck = s.accept(1);
    s.outcome.classify = 'ambiguous';
    s.outcome.move = (key) => {
      if (key === stuck.sourceKey) throw new Error('move_uncertain');
    };
    await s.cycles(1);
    expect(s.item(1)).toMatchObject({ stage: 'recovery_required', next_owner: 'filesystem' });
    s.accept(2);
    s.accept(3);
    await s.cycles(20);
    expect(s.item(2)).toMatchObject({ stage: 'moved' });
    expect(s.item(3)).toMatchObject({ stage: 'moved' });
    expect(s.attempts(1)).toBeLessThan(5);
  });

  /** Attempts become rarer, but an operation is never given up. */
  it('should wait longer after each failure up to fifteen minutes', async () => {
    const s = await setup();
    s.accept(1);
    s.outcome.classify = 'ambiguous';
    s.outcome.move = () => {
      throw new Error('move_uncertain');
    };
    const waits: number[] = [];
    let last = 0;
    for (let step = 0; waits.length < 11; step++) {
      const before = s.attempts(1);
      await s.run.advance(new AbortController().signal);
      if (s.attempts(1) > before) {
        if (last) waits.push((s.clock.now - last) / 1000);
        last = s.clock.now;
      }
      s.clock.now += 5_000;
    }
    expect(waits).toEqual([5, 10, 20, 40, 80, 160, 320, 640, 900, 900, 900]);
  });

  /** Asking for a retry means now, not at the next scheduled attempt. */
  it('should retry at once when the user asks', async () => {
    const s = await setup();
    const intent = s.accept(1);
    s.outcome.classify = 'ambiguous';
    s.outcome.move = () => {
      throw new Error('move_uncertain');
    };
    await s.cycles(30, minute);
    s.clock.now += 1;
    await s.run.advance(new AbortController().signal);
    const before = s.attempts(1);
    s.clock.now += 1_000;
    expect(await s.run.advance(new AbortController().signal)).toBe(false);
    s.repository.requestRetry({
      itemId: intent.itemId,
      identityKey: intent.identityKey,
      operationIdHash: 'd'.repeat(64),
      requestHash: 'd'.repeat(64),
    });
    s.outcome.classify = 'target_only';
    expect(await s.run.advance(new AbortController().signal)).toBe(true);
    expect(s.attempts(1)).toBe(before + 1);
    expect(s.item(1)).toMatchObject({ stage: 'moved', error_code: null });
  });

  /** A copy that outlives the lease is still the same attempt. */
  it('should keep its lease while a step runs longer than the lease', async () => {
    const s = await setup();
    s.accept(1);
    const slow = createOrganizationRun({
      repository: s.repository,
      workerId: 'worker',
      leaseDurationMs: 60,
      steps: {
        move: async (claim) => {
          for (let i = 0; i < 6; i++) {
            await new Promise((resolve) => setTimeout(resolve, 30));
            s.clock.now += 30;
          }
          s.repository.recordReferences({
            ...claim,
            baseline: { trackId: claim.oldTrackId, starred: false, playlists: [] },
          });
        },
      },
    });
    await slow.advance(new AbortController().signal);
    expect(s.item(1)).toMatchObject({ stage: 'references_captured', lease_owner: 'worker' });
  });

  /** What a failure means follows from the stage that was stored, not from the step that threw. */
  it.each([
    ['destination_conflict', 'conflict'],
    ['audio_mismatch', 'failed'],
  ])('should end the operation when %s is found before the move', async (code, stage) => {
    const s = await setup();
    s.accept(1);
    s.outcome.capture = () => {
      throw new Error(code);
    };
    await s.cycles(1);
    expect(s.item(1)).toEqual({ stage, error_code: code, next_owner: null, lease_owner: null });
    expect(s.moved).toEqual([]);
  });

  it('should finish a move whose worker died after the rename', async () => {
    const s = await setup();
    s.accept(1);
    s.outcome.move = () => {
      throw new Error('worker_interrupted');
    };
    s.outcome.classify = 'target_only';
    await s.cycles(1);
    expect(s.item(1)).toEqual({
      stage: 'recovery_required',
      error_code: 'worker_interrupted',
      next_owner: 'filesystem',
      lease_owner: null,
    });
    await s.cycles(1, 5_000);
    await s.cycles(1);
    expect(s.item(1)).toMatchObject({ stage: 'moved', error_code: null, next_owner: null });
    expect(s.moved).toEqual([]);
  });

  it('should keep the code of a repeated move that fails during recovery', async () => {
    const s = await setup();
    s.accept(1);
    s.outcome.move = () => {
      throw new Error('identity_mismatch');
    };
    await s.cycles(2, 5_000);
    expect(s.attempts(1)).toBe(2);
    expect(s.item(1)).toMatchObject({
      stage: 'recovery_required',
      error_code: 'identity_mismatch',
      next_owner: 'filesystem',
    });
  });

  /** A file that already moved is finished before another one is touched. */
  it('should finish moved files before moving more and name who recovers each', async () => {
    const s = await setup();
    s.accept(1);
    s.accept(2);
    const order: string[] = [];
    const { recover, move } = s.worker;
    const run = createOrganizationRun({
      repository: s.repository,
      workerId: 'worker',
      leaseDurationMs: 30_000,
      steps: {
        recover,
        move: async (claim) => {
          order.push(`move:${claim.itemId}`);
          await move(claim);
        },
        register: async (claim) => {
          order.push(`register:${claim.itemId}`);
          s.repository.transition({ ...claim, stage: 'scanning' });
          throw new Error('registration_pending');
        },
      },
    });
    for (let i = 0; i < 4; i++) await run.advance(new AbortController().signal);
    expect(order).toEqual(['move:item-1', 'register:item-1', 'move:item-2', 'register:item-2']);
    expect(s.item(1)).toMatchObject({
      stage: 'recovery_required',
      error_code: 'registration_pending',
      next_owner: 'gonic',
    });
  });

  /** Nothing was moved and nothing was learned about the file, so the operation is still wanted. */
  it.each([
    ['gonic is unreachable', new SubsonicError('network')],
    ['gonic does not answer', new SubsonicError('timeout')],
    ['the worker stops', new SubsonicError('cancelled')],
    ['gonic is restarting', new SubsonicError('http_error', undefined, 502)],
    ['the database is locked', new Error('database is locked')],
    ['the file helper gives no answer', new Error('helper_unavailable')],
    ['somebody reviews the song', new Error('file_conflict')],
  ])('should wait and then move the file when %s', async (_name, error) => {
    const s = await setup();
    s.accept(1);
    s.outcome.capture = () => {
      throw error;
    };
    await s.cycles(1);
    expect(s.item(1)).toEqual({
      stage: 'validating',
      error_code: null,
      next_owner: null,
      lease_owner: null,
    });
    s.accept(2);
    delete s.outcome.capture;
    await s.cycles(1);
    expect(s.item(2)).toMatchObject({ stage: 'moved' });
    await s.cycles(1, 5_000);
    await s.cycles(1);
    expect(s.item(1)).toMatchObject({ stage: 'moved' });
  });

  it.each([
    new SubsonicError('not_found'),
    new SubsonicError('http_error', undefined, 404),
    new Error('permission_changed'),
  ])('should still end the operation on an answer about it: %s', async (error) => {
    const s = await setup();
    s.accept(1);
    s.outcome.capture = () => {
      throw error;
    };
    await s.cycles(1);
    expect(s.item(1)).toMatchObject({ stage: 'failed', error_code: error.message });
  });

  it('should stop waiting a day after the operation was accepted', async () => {
    const s = await setup();
    s.accept(1);
    s.outcome.capture = () => {
      throw new SubsonicError('network');
    };
    await s.cycles(23, 60 * minute);
    expect(s.item(1)).toMatchObject({ stage: 'validating' });
    await s.cycles(3, 60 * minute);
    expect(s.item(1)).toMatchObject({ stage: 'failed', error_code: 'network' });
  });

  /** The deletion reserved the file first. If the move also claimed it, neither could finish. */
  it('should let a deletion that holds the file finish before moving it', async () => {
    const s = await setup();
    const intent = s.accept(1);
    const deletions = createLibraryFileDeletions({
      database: s.c.db,
      clock: () => s.clock.now,
    });
    reserveDeletion(s, intent);
    await s.cycles(3, minute);
    expect(s.item(1)).toMatchObject({ stage: 'references_captured', next_owner: null });
    expect(s.moved).toEqual([]);
    const deletion = deletions.next()!;
    expect(() => deletions.assertIdle(deletion, intent.fileIdentity)).not.toThrow();
    expect(deletions.reserveCapture(deletion, intent.fileIdentity)).toMatchObject({
      state: 'moving',
    });
    deletions.finishCapture(deletion);
    await s.cycles(1, 0);
    s.clock.now += 16 * minute;
    await s.cycles(1);
    expect(s.item(1)).toMatchObject({ stage: 'moved' });
  });

  /** The previous version could leave both waiting for each other after the move had been stored. */
  it('should give way to a deletion when an interrupted move never touched the file', async () => {
    const s = await setup();
    const intent = s.accept(1);
    s.outcome.move = () => {
      throw new Error('file_busy');
    };
    await s.cycles(1);
    expect(s.item(1)).toMatchObject({ stage: 'recovery_required', error_code: 'file_busy' });
    delete s.outcome.move;
    reserveDeletion(s, intent);
    await s.cycles(1, 5_000);
    await s.cycles(1);
    expect(s.item(1)).toMatchObject({ stage: 'references_captured', next_owner: null });
    const deletions = createLibraryFileDeletions({ database: s.c.db, clock: () => s.clock.now });
    expect(() => deletions.assertIdle(deletions.next()!, intent.fileIdentity)).not.toThrow();
    expect(s.moved).toEqual([]);
  });

  /** While the move waits, its owner keeps using favorites and playlists. */
  it('should move the references as they are right before the move', async () => {
    const s = await setup();
    const intent = s.accept(1);
    reserveDeletion(s, intent);
    await s.cycles(1);
    expect(s.item(1)).toMatchObject({ stage: 'references_captured' });
    s.outcome.starred = true;
    s.db.exec('DELETE FROM library_file_deletions');
    s.clock.now += minute;
    await s.cycles(1);
    expect(s.item(1)).toMatchObject({ stage: 'moved' });
    expect(
      JSON.parse(
        String(s.db.prepare('SELECT baseline_json FROM organization_items').get()!.baseline_json),
      ),
    ).toMatchObject({ starred: true });
  });

  /** A worker that died before the rename left the file, and its owner went on using it. */
  it('should read the references again when recovery finds an untouched file', async () => {
    const s = await setup();
    s.accept(1);
    s.outcome.move = () => {
      throw new Error('worker_interrupted');
    };
    await s.cycles(1, 60 * minute);
    expect(s.item(1)).toMatchObject({ stage: 'recovery_required', next_owner: 'filesystem' });
    delete s.outcome.move;
    s.outcome.starred = true;
    await s.cycles(1);
    expect(s.item(1)).toMatchObject({ stage: 'moved' });
    expect(s.attempts(1)).toBe(2);
    expect(
      JSON.parse(
        String(s.db.prepare('SELECT baseline_json FROM organization_items').get()!.baseline_json),
      ),
    ).toMatchObject({ starred: true });
  });

  it('should wait for a review that holds the file', async () => {
    const s = await setup();
    const intent = s.accept(1);
    s.db
      .prepare(
        "INSERT INTO curation_tracks(id,library_id,track_id,media_link_id,file_identity,binding_revision,format,artist_json,base_status,policy_version,validation) VALUES('track','library-1',?,?,?,1,'mp3','[]','unreviewed','required-v1','unknown')",
      )
      .run(intent.oldTrackId, intent.mediaLinkId, intent.fileIdentity);
    s.db
      .prepare(
        "INSERT INTO curation_claims(id,actor_key,purpose,fields_json,generation,claim_epoch,created_at,lease_until) VALUES('claim','actor','optional_enrichment','[\"album\"]',1,(SELECT claim_epoch FROM curation_state WHERE singleton=1),?,?)",
      )
      .run(s.clock.now, s.clock.now + 2 * minute);
    s.db
      .prepare(
        "INSERT INTO curation_claim_items(claim_id,track_ref,file_identity,binding_revision,expected_revision) VALUES('claim','track',?,1,'revision-1')",
      )
      .run(intent.fileIdentity);
    await s.cycles(1, minute);
    expect(s.item(1)).toMatchObject({ stage: 'references_captured', error_code: null });
    s.clock.now += minute;
    await s.cycles(1);
    expect(s.item(1)).toMatchObject({ stage: 'moved' });
  });

  /** The path was planned from the tags of that revision. */
  it('should not move a file that was edited while the move waited', async () => {
    const s = await setup();
    s.accept(1);
    s.outcome.revision = 'revision-2';
    await s.cycles(1);
    expect(s.item(1)).toMatchObject({ stage: 'failed', error_code: 'revision_conflict' });
    expect(s.moved).toEqual([]);
  });

  /** Before the deletion reserves the file, an accepted move still goes first. */
  it('should make a deletion wait for an accepted move it has not overtaken', async () => {
    const s = await setup();
    const intent = s.accept(1);
    const occupancy = createLibraryFileOccupancy(s.db, () => s.clock.now);
    expect(() =>
      occupancy.assertDeletable(intent.fileIdentity, 'library-1', intent.sourceKey),
    ).toThrow('file_busy');
  });

  /** A restore revokes every grant, and no later request can bring one back. */
  it('should stop a restored operation where only its owner could continue', async () => {
    const s = await setup();
    const intent = s.accept(1);
    s.accept(2);
    await s.run.advance(new AbortController().signal);
    const registration = s.repository.claimNext({
      workerId: 'worker',
      leaseDurationMs: 1_000,
      works: ['register'],
    })!;
    s.repository.transition({ ...registration, stage: 'scanning' });
    s.repository.transition({ ...registration, stage: 'rebound', newTrackId: 'new-1' });
    const backup = join(s.c.root, 'backup');
    await s.c.createBackup(s.c.db, s.c.keyPath, backup);
    const destination = join(s.c.root, 'restored');
    await s.c.restoreBackup(backup, destination);
    const restored = s.c.open(destination);
    const db = restored.connection;
    const repository = createOrganizationRepository({
      database: restored,
      clock: () => s.clock.now,
    });
    const item = () =>
      db
        .prepare(
          "SELECT stage,error_code,next_owner,encrypted_job_grant FROM organization_items WHERE id='item-1'",
        )
        .get();
    expect(item()).toEqual({
      stage: 'recovery_required',
      error_code: 'offline_restore',
      next_owner: 'references',
      encrypted_job_grant: null,
    });
    let tried = 0;
    const run = createOrganizationRun({
      repository,
      workerId: 'restored-worker',
      leaseDurationMs: 30_000,
      steps: {
        move: async () => {
          throw new Error('permission_changed');
        },
        references: async (claim) => {
          tried += 1;
          repository.resumeRecovery({ ...claim, stage: 'migrating_references' });
          throw new Error('permission_changed');
        },
      },
    });
    for (let i = 0; i < 40; i++) {
      await run.advance(new AbortController().signal);
      s.clock.now += 16 * minute;
    }
    expect(tried).toBe(1);
    expect(item()).toMatchObject({
      stage: 'recovery_required',
      error_code: 'permission_changed',
      next_owner: 'references',
    });
    expect(
      db.prepare("SELECT stage,error_code FROM organization_items WHERE id='item-2'").get(),
    ).toEqual({ stage: 'failed', error_code: 'permission_changed' });
    const occupancy = createLibraryFileOccupancy(db, () => s.clock.now);
    expect(() =>
      occupancy.assertDeletable('6'.repeat(64), 'library-1', intent.targetKey),
    ).not.toThrow();
    // Accepting a retry would promise something that cannot happen.
    expect(() =>
      repository.requestRetry({
        itemId: intent.itemId,
        identityKey: intent.identityKey,
        operationIdHash: 'd'.repeat(64),
        requestHash: 'd'.repeat(64),
      }),
    ).toThrow('conflict');
  });

  /** Invalidating every credential offline withdraws the grants of accepted moves as well. */
  it('should withdraw the grant when the authorization policy is invalidated', async () => {
    const s = await setup();
    s.accept(1);
    createInstanceRepository(
      s.c.db,
      String(s.db.prepare('SELECT key_id FROM instance').get()!.key_id),
    ).bumpPolicyRevision();
    expect(
      s.db.prepare('SELECT encrypted_job_grant,grant_epoch FROM organization_items').get(),
    ).toEqual({ encrypted_job_grant: null, grant_epoch: null });
  });

  /** With its grant, the same failure may still be repaired by the owner and keeps the file. */
  it('should keep retrying an operation that still has its grant', async () => {
    const s = await setup();
    const intent = s.accept(1);
    await s.run.advance(new AbortController().signal);
    const registration = s.repository.claimNext({
      workerId: 'worker',
      leaseDurationMs: 1_000,
      works: ['register'],
    })!;
    s.repository.transition({ ...registration, stage: 'scanning' });
    s.repository.transition({ ...registration, stage: 'rebound', newTrackId: 'new-1' });
    let tried = 0;
    const run = createOrganizationRun({
      repository: s.repository,
      workerId: 'worker',
      leaseDurationMs: 30_000,
      steps: {
        references: async (claim) => {
          tried += 1;
          if (tried === 1) s.repository.transition({ ...claim, stage: 'migrating_references' });
          throw new Error('permission_changed');
        },
      },
    });
    for (let i = 0; i < 5; i++) {
      await run.advance(new AbortController().signal);
      s.clock.now += 16 * minute;
    }
    expect(tried).toBe(5);
    expect(() =>
      createLibraryFileOccupancy(s.db, () => s.clock.now).assertDeletable(
        '6'.repeat(64),
        'library-1',
        intent.targetKey,
      ),
    ).toThrow('file_busy');
  });

  /** Somebody else's scan is no failure of this operation and must not slow it down. */
  it('should not count waiting for the scan as an attempt', async () => {
    const s = await setup();
    s.accept(1);
    let free = false;
    const registered: string[] = [];
    const run = createOrganizationRun({
      repository: s.repository,
      workerId: 'worker',
      leaseDurationMs: 30_000,
      steps: {
        move: s.worker.move,
        register: async (claim) => void registered.push(claim.itemId),
      },
      ready: (work) => work !== 'register' || free,
    });
    await run.advance(new AbortController().signal);
    expect(await run.advance(new AbortController().signal)).toBe(false);
    expect(s.attempts(1)).toBe(1);
    free = true;
    await run.advance(new AbortController().signal);
    expect(registered).toEqual(['item-1']);
  });
});
