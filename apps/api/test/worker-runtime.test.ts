import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it } from 'vitest';
import { createEngineProcessFixture } from '../../../tests/support/engine-process-fixture.js';
import { createTestContext } from '../../../tests/support/session-storage-harness.js';
import { runWorker, workerHealth } from '../src/worker-runtime.js';

let context: Awaited<ReturnType<typeof createTestContext>> | undefined;
afterEach(() => {
  context?.cleanup();
  context = undefined;
});

async function startWorker() {
  const c = await createTestContext();
  context = c;
  const root = join(realpathSync(c.root), 'worker');
  mkdirSync(root, { mode: 0o700 });
  const fixture = createEngineProcessFixture(root, 'no-update');
  for (const name of ['music', 'staging', 'engine']) mkdirSync(join(root, name), { mode: 0o700 });
  mkdirSync(join(root, 'music', 'imports'));
  const policyPath = join(root, 'policy.json');
  const credentialPath = join(root, 'credential.json');
  writeFileSync(
    policyPath,
    JSON.stringify({
      schemaVersion: 1,
      libraries: [
        { id: 'music', musicFolderId: '0', relativeRoot: 'imports', allowedUsers: ['demo-user'] },
      ],
      engineManagers: [],
    }),
  );
  writeFileSync(credentialPath, JSON.stringify({ username: 'worker', password: 'synthetic' }), {
    mode: 0o600,
  });
  const environment = {
    IMPORTS_ENABLED: 'true',
    MANAGEMENT_DIRECTORY: realpathSync(c.data),
    GONIC_UPSTREAM: 'http://127.0.0.1:9/',
    IMPORT_POLICY_PATH: policyPath,
    IMPORT_CREDENTIAL_PATH: credentialPath,
    IMPORT_MUSIC_ROOT: join(root, 'music'),
    IMPORT_STAGING_ROOT: join(root, 'staging'),
    IMPORT_ENGINE_ROOT: join(root, 'engine'),
    IMPORT_SEED_PATH: fixture.seed.executable,
    IMPORT_SEED_VERSION: fixture.seed.version,
    IMPORT_SEED_SHA256: fixture.seed.hash,
    IMPORT_FFMPEG_PATH: fixture.ffmpeg,
    IMPORT_FFPROBE_PATH: fixture.ffmpeg,
  };
  const abort = new AbortController();
  let outcome = 'running';
  const finished = runWorker(environment, abort.signal).then(
    () => (outcome = 'stopped'),
    (error: unknown) => (outcome = error instanceof Error ? error.message : 'failed'),
  );
  await expect.poll(() => c.engines.get().lastCheckedAt, { timeout: 15_000 }).not.toBeNull();
  const other = new DatabaseSync(join(environment.MANAGEMENT_DIRECTORY, 'management.sqlite'), {
    timeout: 5_000,
  });
  return {
    environment,
    abort,
    finished,
    other,
    engine: () => c.engines.get(),
    outcome: () => outcome,
  };
}

it('keeps working after another process held the database for a moment', async () => {
  const s = await startWorker();
  try {
    s.other.exec('BEGIN IMMEDIATE');
    await delay(400);
    s.other.exec('COMMIT');
    await delay(1_200);
    expect(s.outcome()).toBe('running');
    await expect.poll(() => s.engine().status, { timeout: 10_000 }).toBe('up_to_date');
    expect(workerHealth(s.environment)).toBe(true);
  } finally {
    s.other.close();
    s.abort.abort();
    await s.finished;
  }
  expect(s.outcome()).toBe('stopped');
}, 30_000);

it('still ends on a storage failure that is not contention', async () => {
  const s = await startWorker();
  try {
    s.other.exec('DROP TABLE worker_state');
    await expect.poll(s.outcome, { timeout: 5_000 }).toContain('no such table');
  } finally {
    s.other.close();
    s.abort.abort();
    await s.finished;
  }
}, 30_000);
