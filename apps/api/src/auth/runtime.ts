import { acquireListeningRuntime } from '../listening/runtime.js';
import { createListeningRepository } from '../storage/listening-repository.js';
import {
  readListeningConfig,
  readMixEnabled,
  readArtistInfoEnabled,
  readStreamQualityEnabled,
} from '../config/runtime.js';
import { createTrackLineage } from '../storage/track-lineage.js';
import { createMixRepository } from '../storage/mix-repository.js';
import { configuredMediaFence, curationRuntimeReady } from '../curation/runtime.js';
import { createSubsonicClient } from '../subsonic/client.js';
import { isAbsolute } from 'node:path';
import { readApiImportConfig } from '../imports/config.js';
import { readApiMetadataOptions } from '../metadata/api-config.js';
import { metadataReady } from '../metadata/provider.js';
import { registerReadiness } from '../health/readiness.js';
import { createApp } from '../app.js';
import { openDatabase } from '../storage/database.js';
import { createInstanceRepository } from '../storage/instance-repository.js';
import { createSessionRepository } from '../storage/session-repository.js';
import { createPlaylistOperationRepository } from '../storage/playlist-operation-repository.js';
import { loadKey } from '../security/key-store.js';
import { createCredentialVault } from '../security/credential-vault.js';
import { readSessionPolicy } from '../config/session-policy.js';
import { readAutomationConfig } from '../automation/config.js';
import { createAuthSigner } from './session-service.js';
import { projectExternalWatchOwners } from '../imports/external-watch-config.js';
import { createExternalWatchRepository } from '../storage/external-watch-repository.js';

/** Startup uses operator-owned paths and an already provisioned key; never rekeys an existing DB. */
export function createConfiguredApp(env: Record<string, string | undefined>) {
  let releaseListening: (() => void) | undefined;
  let database: ReturnType<typeof openDatabase> | undefined;
  try {
    const streamQuality = readStreamQualityEnabled(env);
    const artistInfo = readArtistInfoEnabled(env);
    const listeningConfig = readListeningConfig(env);
    const mixesEnabled = readMixEnabled(env);
    const importConfig = readApiImportConfig(env);
    const required = (name: string) => {
      const value = env[name];
      if (!value) throw new Error();
      return value;
    };
    const origin = required('PUBLIC_ORIGIN');
    const upstream = required('GONIC_UPSTREAM');
    const directory = required('MANAGEMENT_DIRECTORY');
    const keyPath = required('CREDENTIAL_KEY_PATH');
    if (!isAbsolute(directory) || !isAbsolute(keyPath)) throw new Error();
    const url = new URL(origin);
    if (
      url.origin !== origin ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      (env.NODE_ENV === 'production' && url.protocol !== 'https:')
    )
      throw new Error();
    if (env.ALLOW_SCAN !== undefined && !['true', 'false'].includes(env.ALLOW_SCAN))
      throw new Error();
    const rawTimeout = env.SUBSONIC_TIMEOUT_MS ?? '5000';
    if (
      !/^[1-9]\d*$/.test(rawTimeout) ||
      !Number.isSafeInteger(Number(rawTimeout)) ||
      Number(rawTimeout) > 2_147_483_647
    )
      throw new Error();
    const { maxAgeMs } = readSessionPolicy(env);
    const key = loadKey(keyPath);
    const vault = createCredentialVault(key);
    database = openDatabase(directory);
    const listening = createListeningRepository({ database, clock: Date.now });
    if (listeningConfig.enabled) {
      releaseListening = acquireListeningRuntime(directory);
      listening.recoverDispatching();
    }
    const instances = createInstanceRepository(database, vault.keyId);
    const currentInstance = instances.get();
    createExternalWatchRepository({ database, clock: Date.now }).syncOwners({
      instanceId: currentInstance.id,
      policyRevision: currentInstance.policyRevision,
      owners: projectExternalWatchOwners({
        policy: importConfig.policy,
        instance: currentInstance,
        sign: createAuthSigner(key),
      }),
    });
    const sessions = createSessionRepository({ database, vault, maxAgeMs, clock: Date.now });
    const playlistOperations = createPlaylistOperationRepository({ database, clock: Date.now });
    const musicRoot = env.IMPORT_MUSIC_ROOT ?? '/music';
    const metadata = readApiMetadataOptions(env, database, Date.now);
    const automation = readAutomationConfig(env);
    if (automation.enabled && !metadata?.policy.enabled) throw new Error();
    if (importConfig.enabled && !isAbsolute(musicRoot)) throw new Error();
    const app = createApp({
      streamQuality,
      artistInfo,
      ...(listeningConfig.enabled
        ? {
            listening: {
              repository: listening,
              scrobble: listeningConfig.scrobble,
              clock: Date.now,
              successorOf: createTrackLineage(database.connection).currentTrackId,
            },
          }
        : {}),
      ...(mixesEnabled ? { mixes: createMixRepository({ database, clock: Date.now }) } : {}),
      ...(automation.enabled && metadata
        ? {
            automation: {
              database,
              vault,
              policy: metadata.policy,
              clock: Date.now,
              maxTokenAgeMs: automation.maxTokenAgeMs,
              ...(automation.curation
                ? {
                    curation: {
                      limits: automation.curation.limits,
                      fence: configuredMediaFence(env, metadata.runtime, [metadata.uploadRoot]),
                      ready: () =>
                        curationRuntimeReady(
                          database!,
                          metadata.policy.libraries.map((l) => l.id),
                          Date.now,
                        ),
                    },
                  }
                : {}),
              ...(automation.organization
                ? {
                    organization: {
                      policy: automation.organization,
                      ready: () => metadataReady(metadata),
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(metadata ? { metadata } : {}),
      ...(importConfig.enabled ? { recent: { musicRoot } } : {}),
      imports: { database, policy: importConfig.policy, clock: Date.now },
      scan: {
        database,
        vault,
        clock: Date.now,
        policyRevision: () => instances.get().policyRevision,
        allowed: () => env.ALLOW_SCAN === 'true',
        client: (proof) => createSubsonicClient({ upstream, timeoutMs: Number(rawTimeout), proof }),
      },
      sessions,
      instances,
      playlistOperations,
      signingKey: key,
      origin,
      upstream,
      timeoutMs: Number(rawTimeout),
      secureCookies: url.protocol === 'https:',
      allowScan: env.ALLOW_SCAN === 'true',
    });
    const ownedDatabase = database;
    registerReadiness(app, upstream, Number(rawTimeout), () => {
      ownedDatabase.connection
        .prepare('SELECT policy_revision FROM instance WHERE singleton=1')
        .get();
    });
    app.addHook('onClose', async () => {
      ownedDatabase.close();
      releaseListening?.();
    });
    return app;
  } catch {
    database?.close();
    releaseListening?.();
    throw new Error('Invalid authentication configuration');
  }
}
