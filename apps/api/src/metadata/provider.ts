import {
  checkMetadataPrincipal,
  rejectMetadataUpstream,
  metadataContext,
  isTokenPrincipal,
  metadataCredentialFingerprint,
} from '../auth/metadata-principal.js';
import { dirname, join } from 'node:path';
import type { FeatureCapability } from '@musiclatte/contracts';
import { metadataFields } from '@musiclatte/contracts';
import type { ManagementDatabase } from '../storage/database.js';
import { ApiError, type SessionService } from '../auth/session-service.js';
import {
  createMetadataFileAccess,
  identifyMusicRoot,
  type MusicRootIdentity,
} from './file-access.js';
import { createMetadataHelper } from './helper-client.js';
import { createMetadataFileResolver, type VerifiedMetadataSession } from './resolver.js';
import { canEditMetadata, type MetadataPolicy } from './policy.js';

export interface MetadataOptions {
  playlistCleanupSocket?: string;
  database: ManagementDatabase;
  clock: () => number;
  policy: MetadataPolicy;
  runtime: Parameters<typeof createMetadataHelper>[0];
  uploadRoot: string;
  /** Only the validated file-write/reflection profile may opt in; a version probe is insufficient. */
  verifiedProfile: boolean;
  workerReady: () => boolean;
}
export function metadataReady(options: MetadataOptions): boolean {
  try {
    return options.verifiedProfile && options.workerReady();
  } catch {
    return false;
  }
}
export function metadataCapability(
  options: MetadataOptions | undefined,
  username: string,
  lyrics = false,
  permittedLibraries: readonly string[] = [],
): FeatureCapability {
  if (!options?.policy.enabled)
    return { supported: false, permission: 'denied', availability: 'available' };
  return {
    supported: true,
    permission: options.policy.libraries.some(
      (library) =>
        permittedLibraries.includes(library.id) &&
        canEditMetadata(options.policy, username, library.id),
    )
      ? 'allowed'
      : 'denied',
    availability: metadataReady(options) ? 'available' : 'temporarily_unavailable',
    formats: ['mp3'],
    fields: lyrics ? ['lyrics'] : [...metadataFields],
    bulkFields: lyrics
      ? []
      : metadataFields.filter((field) => field !== 'cover' && field !== 'lyrics'),
  };
}
const musicRoots = new WeakMap<MetadataOptions, MusicRootIdentity>();
/**
 * Every service compares the music root with the one that the first provider saw at startup. A
 * service first used after an unmount would otherwise take the empty mount point for the library
 * and call its songs missing.
 */
function startupMusicRoot(options: MetadataOptions): MusicRootIdentity {
  const known = musicRoots.get(options);
  if (known) return known;
  const seen = identifyMusicRoot(options.runtime.musicRoot);
  musicRoots.set(options, seen);
  return seen;
}
export function createMetadataProvider(service: SessionService) {
  const options = service.options.metadata;
  if (!options?.policy.enabled) throw new ApiError(403, 'forbidden');
  try {
    startupMusicRoot(options);
  } catch {
    /* No root yet. The first request that needs it looks again. */
  }
  let cachedAccess: ReturnType<typeof createMetadataFileAccess> | undefined;
  let cachedResolver: ReturnType<typeof createMetadataFileResolver> | undefined;
  let cachedHelper: ReturnType<typeof createMetadataHelper> | undefined;
  const getAccess = () =>
    (cachedAccess ??= createMetadataFileAccess({
      ...options.runtime,
      rootIdentity: startupMusicRoot(options),
      helperPath: join(dirname(options.runtime.helperPath), 'file_access.py'),
    }));
  const getResolver = () =>
    (cachedResolver ??= createMetadataFileResolver({
      ...options,
      sessionService: service,
      signingKey: service.options.signingKey,
      fileAccess: getAccess(),
      workerReady: () => metadataReady(options),
    }));
  const hash = (purpose: string, value: unknown) =>
    Buffer.from(service.sign(`metadata-${purpose}`, JSON.stringify(value)), 'base64url').toString(
      'hex',
    );
  const identity = (v: VerifiedMetadataSession) =>
    hash('identity', [metadataContext(v).instanceId, v.identity.username]);
  const credentialIdentity = (v: VerifiedMetadataSession) =>
    isTokenPrincipal(v)
      ? hash('credential-identity', [identity(v), metadataCredentialFingerprint(v)])
      : identity(v);
  const allowedLibraries = async (v: VerifiedMetadataSession, signal?: AbortSignal) => {
    let ids: string[];
    try {
      ids = (await v.upstream.folders(signal ? { signal } : undefined)).map((folder) => folder.id);
    } catch (error) {
      return rejectMetadataUpstream(service, v, error);
    }
    checkMetadataPrincipal(service, v);
    return options.policy.libraries
      .filter(
        (library) =>
          ids.includes(library.musicFolderId) &&
          (!isTokenPrincipal(v) ||
            (v.allowedLibraries.includes(library.id) &&
              canEditMetadata(options.policy, v.identity.username, library.id))),
      )
      .map((library) => library.id)
      .sort();
  };
  return {
    options,
    get resolver() {
      return getResolver();
    },
    get fileAccess() {
      return getAccess();
    },
    get helper() {
      return (cachedHelper ??= createMetadataHelper({
        ...options.runtime,
        rootIdentity: startupMusicRoot(options),
      }));
    },
    hash,
    identity,
    credentialIdentity,
    allowedLibraries,
  };
}
export type MetadataProvider = ReturnType<typeof createMetadataProvider>;
export async function metadataErrors<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const code = error instanceof Error ? error.message : '';
    // Only a replaced file can be over the limit, so it is no longer the file that was asked about.
    if (['conflict', 'revision_conflict', 'read_unstable', 'file_too_large'].includes(code))
      throw new ApiError(409, 'conflict');
    if (
      [
        'invalid_metadata',
        'invalid_cover',
        'ambiguous_selector',
        'unsupported_format',
        'unsupported_tag_layout',
      ].includes(code)
    )
      throw new ApiError(422, 'invalid_request');
    if (code === 'file_unavailable') throw new ApiError(404, 'not_found');
    if (code === 'Storage unavailable') throw new ApiError(503, 'storage_unavailable');
    throw new ApiError(503, 'upstream_unavailable');
  }
}
