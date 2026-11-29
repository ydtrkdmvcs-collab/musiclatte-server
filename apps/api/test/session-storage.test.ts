import { SCHEMA_VERSION } from '../src/storage/database.js';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createLegacyV1,
  createHistoricalStorage,
  createTestContext,
  proof,
} from '../../../tests/support/session-storage-harness.js';
let ctx: Awaited<ReturnType<typeof createTestContext>> | undefined;
afterEach(() => {
  ctx?.cleanup();
  ctx = undefined;
});
async function makeSUT() {
  ctx = await createTestContext();
  return ctx;
}
describe('session and instance storage', () => {
  /** Migration establishes only management records and is repeatable on reopen. */
  it('should migrate fresh storage and preserve instance across restart', async () => {
    const c = await makeSUT();
    const instance = c.instances.get();
    c.db.close();
    const reopened = c.open();
    expect(c.createInstanceRepository(reopened, c.vault.keyId).get()).toEqual(instance);
    expect(reopened.connection.prepare('PRAGMA user_version').get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    const tables = reopened.connection
      .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
      .all()
      .map((row) => row.name);
    expect(tables).toEqual([
      'access_tokens',
      'automation_state',
      'curation_claim_items',
      'curation_claims',
      'curation_events',
      'curation_field_states',
      'curation_inventory_failures',
      'curation_inventory_queue',
      'curation_inventory_runs',
      'curation_operations',
      'curation_receipts',
      'curation_snapshot_items',
      'curation_snapshots',
      'curation_source_events',
      'curation_state',
      'curation_tracks',
      'deleted_file_listening_purge',
      'download_events',
      'engine_requests',
      'engine_state',
      'external_file_observations',
      'external_watch_owners',
      'external_watch_roots',
      'import_attempts',
      'import_items',
      'import_jobs',
      'import_publish_intents',
      'instance',
      'library_file_deletions',
      'listening_deliveries',
      'listening_events',
      'media_links',
      'media_publications',
      'metadata_attempts',
      'metadata_backup_previews',
      'metadata_backups',
      'metadata_changes',
      'metadata_cover_uploads',
      'metadata_file_locks',
      'metadata_item_evidence',
      'metadata_items',
      'metadata_jobs',
      'metadata_rechecks',
      'metadata_worker_state',
      'mix_operations',
      'organization_attempts',
      'organization_events',
      'organization_identity_publications',
      'organization_items',
      'organization_jobs',
      'organization_reference_checkpoints',
      'organization_selection_snapshot_items',
      'organization_selection_snapshots',
      'organization_source_locations',
      'organization_target_replacements',
      'playlist_deletion_receipts',
      'playlist_operations',
      'registration_attempts',
      'registration_cycle',
      'saved_mixes',
      'scan_schedule',
      'sessions',
      'sqlite_sequence',
      'worker_state',
    ]);
  });
  /** A real v1-shaped database upgrades through v3 in one transaction without losing records. */
  it('should migrate v1 storage to v3 atomically and preserve management data', async () => {
    const c = await makeSUT();
    const legacy = join(c.root, 'legacy');
    createLegacyV1(legacy);
    const path = join(legacy, 'management.sqlite');
    const raw = new DatabaseSync(path);
    raw
      .prepare('INSERT INTO instance(singleton,id,policy_revision,key_id) VALUES(1,?,?,?)')
      .run('legacy-instance', 7, c.vault.keyId);
    raw
      .prepare(
        'INSERT INTO sessions(id_hash,instance_id,policy_revision,username,encrypted_proof,created_at,expires_at,revoked_at) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run('a'.repeat(64), 'legacy-instance', 7, 'legacy-user', null, 10, 20, 15);
    raw.close();

    const migrated = c.open(legacy);
    expect(migrated.connection.prepare('PRAGMA user_version').get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(
      migrated.connection.prepare('SELECT id,policy_revision,key_id FROM instance').get(),
    ).toEqual({ id: 'legacy-instance', policy_revision: 7, key_id: c.vault.keyId });
    expect(migrated.connection.prepare('SELECT username,revoked_at FROM sessions').get()).toEqual({
      username: 'legacy-user',
      revoked_at: 15,
    });

    migrated.close();
    const broken = join(c.root, 'broken-legacy');
    createLegacyV1(broken);
    const brokenPath = join(broken, 'management.sqlite');
    const conflicting = new DatabaseSync(brokenPath);
    conflicting.exec('CREATE TABLE playlist_operations(value TEXT) STRICT');
    conflicting.close();
    expect(() => c.open(broken)).toThrow('Storage unavailable');
    const inspected = new DatabaseSync(brokenPath, { readOnly: true });
    expect(inspected.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
    expect(
      inspected.prepare('SELECT sql FROM sqlite_schema WHERE name=?').get('playlist_operations'),
    ).toMatchObject({ sql: 'CREATE TABLE playlist_operations(value TEXT) STRICT' });
    inspected.close();
  });
  /** Upgrades an active inventory queue without losing pending work or inventing retry attempts. */
  it('should preserve version 25 inventory rows while adding durable retry storage', async () => {
    const c = await makeSUT();
    const legacy = join(c.root, 'legacy-25');
    mkdirSync(legacy);
    const path = join(legacy, 'management.sqlite');
    const raw = new DatabaseSync(path);
    for (let version = 1; version <= 25; version++) {
      const name = `${String(version).padStart(3, '0')}-${
        [
          'session',
          'playlist-operations',
          'imports',
          'import-worker',
          'registration',
          'import-api',
          'engine-lifecycle',
          'engine-requests',
          'metadata',
          'metadata-evidence',
          'metadata-rechecks',
          'metadata-backup-previews',
          'import-account',
          'scan-schedule',
          'access-tokens',
          'metadata-principals',
          'curation',
          'media-publications',
          'curation-inventory',
          'saved-mixes',
          'listening-history',
          'curation-metadata-fields',
          'metadata-organization',
          'organization-file-preimage',
          'organization-identity-publications',
        ][version - 1]
      }.sql`;
      raw.exec(readFileSync(new URL(`../src/storage/migrations/${name}`, import.meta.url), 'utf8'));
    }
    raw
      .prepare(
        "INSERT INTO curation_inventory_runs(library_id,generation,status,last_discovery_at,checkpoint_json) VALUES('lib','generation','discovering',1000,'{}')",
      )
      .run();
    raw
      .prepare(
        "INSERT INTO curation_inventory_queue(library_id,generation,opaque_id,kind,status) VALUES('lib','generation','track','track','pending')",
      )
      .run();
    raw.close();

    const upgraded = c.open(legacy);
    expect(upgraded.connection.prepare('PRAGMA user_version').get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(
      upgraded.connection.prepare('SELECT * FROM curation_inventory_queue').get(),
    ).toMatchObject({
      opaque_id: 'track',
      status: 'pending',
      attempt_count: 0,
      next_attempt_at: null,
      last_error_code: null,
      terminal: 0,
    });
    expect(
      upgraded.connection.prepare('SELECT count(*) AS n FROM curation_inventory_failures').get()?.n,
    ).toBe(0);
  });
  /** The v32 data repair closes only failures already disproved by durable inventory evidence. */
  it('should migrate historical inventory failure lifecycle without deleting diagnostics', async () => {
    const c = await makeSUT();
    const directory = join(c.root, 'legacy-31');
    createHistoricalStorage(directory, 31, (db) =>
      db.exec(`
      INSERT INTO curation_inventory_runs(
        library_id,generation,status,last_discovery_at,last_reconciled_at,checkpoint_json
      ) VALUES
        ('ready-lib','ready-generation','ready',600,700,'{"discoveryComplete":true}'),
        ('partial-lib','partial-generation','partial',800,NULL,'{"discoveryComplete":true}');
      INSERT INTO curation_tracks(
        id,library_id,track_id,format,artist_json,base_status,policy_version,validation,tombstoned
      ) VALUES(
        'tombstoned-ref','ready-lib','tombstoned-track','unsupported','[]',
        'unreviewed','policy','stale',1
      );
      INSERT INTO curation_inventory_queue(
        library_id,generation,opaque_id,kind,status,attempt_count,last_error_code,terminal
      ) VALUES(
        'ready-lib','ready-generation','queued-track','track','error',2,
        'inventory_upstream',1
      );
      INSERT INTO curation_inventory_failures(
        library_id,kind,opaque_id,failure_count,last_error_code,last_cause,
        first_failed_at,last_failed_at,resolved_at
      ) VALUES
        ('ready-lib','track','tombstoned-track',3,'inventory_upstream','upstream',100,500,NULL),
        ('ready-lib','directory','absent-directory',2,'inventory_upstream','upstream',200,550,NULL),
        ('ready-lib','track','queued-track',4,'inventory_upstream','upstream',300,575,NULL),
        ('partial-lib','directory','partial-directory',1,'inventory_upstream','upstream',400,800,NULL);
    `),
    );

    const upgraded = c.open(directory);

    expect(upgraded.connection.prepare('PRAGMA user_version').get()).toEqual({
      user_version: SCHEMA_VERSION,
    });
    expect(
      upgraded.connection
        .prepare(
          'SELECT library_id,opaque_id,failure_count,last_failed_at,resolved_at FROM curation_inventory_failures ORDER BY library_id,opaque_id',
        )
        .all(),
    ).toEqual([
      {
        library_id: 'partial-lib',
        opaque_id: 'partial-directory',
        failure_count: 1,
        last_failed_at: 800,
        resolved_at: null,
      },
      {
        library_id: 'ready-lib',
        opaque_id: 'absent-directory',
        failure_count: 2,
        last_failed_at: 550,
        resolved_at: 700,
      },
      {
        library_id: 'ready-lib',
        opaque_id: 'queued-track',
        failure_count: 4,
        last_failed_at: 575,
        resolved_at: null,
      },
      {
        library_id: 'ready-lib',
        opaque_id: 'tombstoned-track',
        failure_count: 3,
        last_failed_at: 500,
        resolved_at: 700,
      },
    ]);
  });
  /** Persistent sessions contain hashes and encrypted proof, not browser tokens. */
  it('should recover session after restart without storing bearer or plaintext proof', async () => {
    const c = await makeSUT();
    const issued = c.sessions.create(proof);
    expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(issued.expiresAt).toBe(2000);
    const row = c.db.connection.prepare('SELECT * FROM sessions').get();
    expect(row?.id_hash).toBe(createHash('sha256').update(issued.token).digest('hex'));
    expect(row).not.toHaveProperty('password');
    expect(row).not.toHaveProperty('admin_role');
    for (const name of readdirSync(c.data).filter((name) => !name.endsWith('-shm'))) {
      const bytes = readFileSync(join(c.data, name));
      for (const secret of [issued.token, proof.t, proof.s])
        expect(bytes.includes(Buffer.from(secret))).toBe(false);
    }
    c.db.close();
    const reopened = c.open();
    expect(c.sessionsFor(reopened).find(issued.token)).toMatchObject({
      username: proof.username,
      proof,
      expiresAt: 2000,
    });
  });
  /** Expiry is inclusive and persisted absolute age cannot be extended by new config. */
  it('should expire exactly at the deadline and reject unknown tokens', async () => {
    const c = await makeSUT();
    const issued = c.sessions.create(proof);
    c.setNow(1999);
    expect(c.sessions.find(issued.token)).not.toBeNull();
    c.setNow(2000);
    expect(c.sessionsFor(c.db, 9000).find(issued.token)).toBeNull();
    expect(c.sessions.find('unknown')).toBeNull();
    expect(
      c.db.connection.prepare('SELECT encrypted_proof FROM sessions').get()?.encrypted_proof,
    ).toBeNull();
  });
  /** Revocation is idempotent, persists and destroys the live credential envelope. */
  it('should revoke independently across two connections without resurrecting a session', async () => {
    const c = await makeSUT();
    const a = c.sessions.create(proof);
    const b = c.sessions.create(proof);
    const other = c.open();
    c.sessionsFor(other).revoke(a.token);
    c.sessions.revoke(a.token);
    expect(c.sessions.find(a.token)).toBeNull();
    expect(c.sessions.find(b.token)).not.toBeNull();
    c.db.close();
    expect(c.sessionsFor(other).find(a.token)).toBeNull();
    expect(
      other.connection
        .prepare('SELECT encrypted_proof FROM sessions WHERE revoked_at IS NOT NULL')
        .get()?.encrypted_proof,
    ).toBeNull();
  });
  /** Policy revision atomically invalidates prior authorization state. */
  it('should advance policy revision and require new sessions', async () => {
    const c = await makeSUT();
    const a = c.sessions.create(proof);
    const old = c.instances.get();
    const next = c.instances.bumpPolicyRevision();
    expect(next).toEqual({ id: old.id, policyRevision: old.policyRevision + 1 });
    expect(c.sessions.find(a.token)).toBeNull();
    expect(c.sessions.find(c.sessions.create(proof).token)?.policyRevision).toBe(
      next.policyRevision,
    );
  });
  /** Row-bound authenticated data prevents envelope swaps and lifetime edits. */
  it('should reject ciphertext copied across sessions and mutated expiry', async () => {
    const c = await makeSUT();
    const a = c.sessions.create(proof);
    const b = c.sessions.create(proof);
    const hash = (token: string) => createHash('sha256').update(token).digest('hex');
    c.db.connection
      .prepare(
        'UPDATE sessions SET encrypted_proof=(SELECT encrypted_proof FROM sessions WHERE id_hash=?) WHERE id_hash=?',
      )
      .run(hash(a.token), hash(b.token));
    expect(c.sessions.find(b.token)).toBeNull();
    c.db.connection
      .prepare('UPDATE sessions SET expires_at=expires_at+1 WHERE id_hash=?')
      .run(hash(a.token));
    expect(c.sessions.find(a.token)).toBeNull();
  });
  /** A lost/mismatched key cannot be rebound to an existing instance. */
  it('should fail closed when an existing instance receives a different key', async () => {
    const c = await makeSUT();
    const other = c.createCredentialVault(Buffer.alloc(32, 8));
    expect(() => c.createInstanceRepository(c.db, other.keyId)).toThrow(
      'Reauthentication required',
    );
    expect(() =>
      c.createSessionRepository({
        database: c.db,
        vault: other,
        clock: () => 1000,
        maxAgeMs: 1000,
      }),
    ).toThrow('Reauthentication required');
  });
  /** Transaction failure rolls back every write and leaves the connection reusable. */
  it('should roll back multi-statement failures and reject asynchronous transactions', async () => {
    const c = await makeSUT();
    const old = c.instances.get();
    expect(() =>
      c.db.transaction(() => {
        c.db.connection.exec('UPDATE instance SET policy_revision=9');
        throw new Error('fixture rollback');
      }),
    ).toThrow('fixture rollback');
    expect(c.instances.get()).toEqual(old);
    expect(() => c.db.transaction(async () => 1)).toThrow('Synchronous transaction required');
    expect(c.instances.bumpPolicyRevision().policyRevision).toBe(old.policyRevision + 1);
  });
  /** Read transactions use snapshots, reject thenables and remain reusable after rollback. */
  it('should isolate synchronous read transactions without acquiring the writer lock', async () => {
    const c = await makeSUT();
    const old = c.instances.get();
    const reader = c.open();
    const readerInstances = c.createInstanceRepository(reader, c.vault.keyId);
    c.db.connection.exec('BEGIN IMMEDIATE');
    try {
      expect(reader.readTransaction(() => readerInstances.get())).toEqual(old);
      expect(() => reader.readTransaction(async () => old)).toThrow(
        'Synchronous transaction required',
      );
      expect(() => reader.readTransaction(() => Promise.resolve(old))).toThrow(
        'Synchronous transaction required',
      );
      expect(reader.readTransaction(() => reader.readTransaction(() => old))).toEqual(old);
      expect(() =>
        reader.readTransaction(() => {
          throw new Error('fixture read rollback');
        }),
      ).toThrow('fixture read rollback');
      expect(reader.readTransaction(() => readerInstances.get())).toEqual(old);
    } finally {
      c.db.connection.exec('ROLLBACK');
      reader.close();
    }
  });
  /** Valid session reads remain available while another connection owns the writer lock. */
  it('should find a valid session through a competing writer', async () => {
    const c = await makeSUT();
    const issued = c.sessions.create(proof);
    const reader = c.open();
    const sessions = c.sessionsFor(reader);
    c.db.connection.exec('BEGIN IMMEDIATE');
    try {
      expect(sessions.find(issued.token)).toMatchObject({ username: proof.username });
      expect(
        sessions.findByIdHash(createHash('sha256').update(issued.token).digest('hex')),
      ).toMatchObject({ username: proof.username });
    } finally {
      c.db.connection.exec('ROLLBACK');
      reader.close();
    }
  });
  /** Invalid sessions fail closed when cleanup is locked and are discarded on a later lookup. */
  it('should defer invalid-session cleanup until the writer lock is available', async () => {
    const c = await makeSUT();
    const issued = c.sessions.create(proof);
    const reader = c.open();
    const sessions = c.sessionsFor(reader, 1000);
    c.setNow(2000);
    c.db.connection.exec('BEGIN IMMEDIATE');
    try {
      expect(sessions.find(issued.token)).toBeNull();
      expect(
        reader.connection.prepare('SELECT encrypted_proof FROM sessions').get()?.encrypted_proof,
      ).not.toBeNull();
    } finally {
      c.db.connection.exec('ROLLBACK');
    }
    expect(sessions.find(issued.token)).toBeNull();
    expect(
      reader.connection.prepare('SELECT encrypted_proof FROM sessions').get()?.encrypted_proof,
    ).toBeNull();
    reader.close();
  });
  /** Competing writes respect the SQLite writer lock and can retry after rollback. */
  it('should handle writer contention without partial session changes', async () => {
    const c = await makeSUT();
    const other = c.open();
    const sessions = c.sessionsFor(other);
    c.db.connection.exec('BEGIN IMMEDIATE');
    try {
      expect(() => sessions.create(proof)).toThrow('Storage unavailable');
    } finally {
      c.db.connection.exec('ROLLBACK');
    }
    expect(sessions.find(sessions.create(proof).token)).not.toBeNull();
  });
  /** Unknown schemas and foreign databases are refused without changing their contents. */
  it('should refuse future versions and unrelated databases', async () => {
    const c = await makeSUT();
    c.db.connection.exec('PRAGMA user_version=99');
    c.db.close();
    expect(() => c.open()).toThrow('Unsupported storage schema');
    const foreign = join(c.root, 'foreign');
    mkdirSync(foreign);
    const path = join(foreign, 'management.sqlite');
    const raw = new DatabaseSync(path);
    raw.exec('CREATE TABLE music(id TEXT)');
    raw.close();
    const before = readFileSync(path);
    expect(() => c.open(foreign)).toThrow('Unsupported storage schema');
    expect(readFileSync(path)).toEqual(before);
  });
  /** Session age must be explicitly configured as positive safe integer seconds. */
  it('should validate runtime session max age with no invented retention default', async () => {
    const c = await makeSUT();
    expect(c.readSessionPolicy({ SESSION_MAX_AGE_SECONDS: '3600' })).toEqual({ maxAgeMs: 3600000 });
    for (const value of [
      undefined,
      '',
      '0',
      '-1',
      '1.5',
      ' 1',
      '1e3',
      'Infinity',
      '9007199254740991',
    ]) {
      expect(() => c.readSessionPolicy({ SESSION_MAX_AGE_SECONDS: value })).toThrow(
        'Invalid SESSION_MAX_AGE_SECONDS',
      );
    }
    for (const age of [0, -1, NaN, Infinity, 1.5])
      expect(() => c.sessionsFor(c.db, age)).toThrow('Invalid session max age');
  });
  /** Invalid clocks and overflowing expiry never create an unbounded session. */
  it('should reject invalid time and fail closed on backward clock values', async () => {
    const c = await makeSUT();
    const issued = c.sessions.create(proof);
    c.setNow(999);
    expect(c.sessions.find(issued.token)).toBeNull();
    for (const value of [NaN, Infinity, -1, Number.MAX_SAFE_INTEGER]) {
      c.setNow(value);
      expect(() => c.sessions.create(proof)).toThrow('Invalid session time');
    }
  });
});
