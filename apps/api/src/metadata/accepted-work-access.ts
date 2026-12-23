import type { createMetadataJobAuthorizer } from '../auth/metadata-job-authorizer.js';
import type { ManagementDatabase } from '../storage/database.js';
import type { OrganizationClaim } from '../storage/organization-repository.js';
import type { createSessionRepository } from '../storage/session-repository.js';
import type { SubsonicClient } from '../subsonic/client.js';
import { SubsonicError } from '../subsonic/errors.js';
import { createExactPathLookup } from '../subsonic/exact-path-lookup.js';
import {
  resolveOrganizationAccountScope,
  type OrganizationPathInput,
} from './organization-path.js';
import { canEditMetadata, canRestoreMetadata, type MetadataPolicy } from './policy.js';
import type { DeletionJob } from './library-file-deletions.js';
import type { MetadataWork } from './worker.js';

type Proof = NonNullable<
  ReturnType<ReturnType<typeof createSessionRepository>['findByIdHash']>
>['proof'];
interface Credential {
  username: string;
  proof: Proof;
}

/** Gonic itself refused the account. A bare HTTP 401 or 403 may come from a proxy before it. */
const refused = (error: unknown) =>
  error instanceof SubsonicError &&
  ['authentication', 'forbidden', 'token_auth_unsupported'].includes(error.kind);
const changed = () => new Error('permission_changed');

/**
 * Asks again, right before accepted work runs, whether the account that requested it may still do
 * it. A refusal is always `permission_changed`; when gonic does not answer its error passes through.
 */
export function createAcceptedWorkAccess(options: {
  database: ManagementDatabase;
  policy: MetadataPolicy;
  organizationAccounts?: OrganizationPathInput['accounts'] | undefined;
  sessions: Pick<ReturnType<typeof createSessionRepository>, 'findByIdHash'>;
  grants: Pick<
    ReturnType<typeof createMetadataJobAuthorizer>,
    'authorizeAcceptedWork' | 'authorizeAcceptedOrganization'
  >;
  connect(proof: Proof): SubsonicClient;
  identityKey(instanceId: string, username: string): string;
  fileIdentity(libraryId: string, relativeFileKey: string): string;
  signal: AbortSignal;
}) {
  const { policy, signal } = options;

  /** The account behind the stored credential, with the library it still sees. */
  async function enter(credential: Credential, libraryId: string, relativeFileKey: string) {
    const library = policy.libraries.find((entry) => entry.id === libraryId);
    if (!library || !relativeFileKey.startsWith(`${library.relativeRoot}/`)) throw changed();
    const client = options.connect(credential.proof);
    const user = await client.currentUser({ signal });
    const musicFolderIds = (await client.folders({ signal })).map((folder) => folder.id);
    if (user.username !== credential.username || !musicFolderIds.includes(library.musicFolderId))
      throw changed();
    return { client, library, user: { ...user, musicFolderIds } };
  }
  const answered = async <T>(work: () => Promise<T>) => {
    try {
      return await work();
    } catch (error) {
      throw refused(error) ? changed() : error;
    }
  };

  function editCredential(work: MetadataWork) {
    const stored = work.actorTokenId
      ? options.grants.authorizeAcceptedWork(work)
      : work.actorSessionId
        ? options.sessions.findByIdHash(work.actorSessionId)
        : null;
    if (
      !stored ||
      stored.policyRevision !== work.policyRevision ||
      options.identityKey(stored.instanceId, stored.username) !== work.identityKey
    )
      throw changed();
    return stored;
  }
  /** The account may still see the song, and the song is still the accepted file. */
  async function edit(work: MetadataWork) {
    const account = await enter(editCredential(work), work.libraryId, work.key);
    const { song, path } = await account.client.recentSong(work.trackId, { signal });
    const binding = options.database.connection
      .prepare('SELECT revision,gonic_song_id,relative_file_key FROM media_links WHERE id=?')
      .get(work.mediaLinkId);
    if (
      song.id !== work.trackId ||
      song.isDir ||
      path !== work.key ||
      !binding ||
      binding.revision !== work.bindingRevision ||
      binding.gonic_song_id !== work.trackId ||
      binding.relative_file_key !== work.key ||
      options.fileIdentity(work.libraryId, work.key) !== work.fileIdentity
    )
      throw changed();
    // The credential may have been withdrawn while gonic answered.
    editCredential(work);
    return account;
  }

  return {
    /** For looking at the result of an edit. */
    observeEdit: (work: MetadataWork) => answered(() => edit(work)),
    /** For writing the file of an edit or a restore. */
    writeEdit: (work: MetadataWork) =>
      answered(async () => {
        const account = await edit(work);
        if (
          work.restore
            ? !canRestoreMetadata(policy, account.user, work.libraryId)
            : !canEditMetadata(policy, account.user.username, work.libraryId)
        )
          throw changed();
        return account;
      }),
    /** For moving a file and its references inside the folders of its account. */
    organization: (claim: OrganizationClaim) =>
      answered(async () => {
        const accounts = options.organizationAccounts;
        if (!accounts) throw changed();
        const accepted = options.grants.authorizeAcceptedOrganization(claim.itemId);
        const { intent, username } = accepted;
        if (
          intent.libraryId !== claim.libraryId ||
          intent.sourceKey !== claim.sourceKey ||
          intent.targetKey !== claim.targetKey ||
          intent.fileIdentity !== claim.fileIdentity ||
          intent.audioIdentity !== claim.audioIdentity ||
          intent.oldTrackId !== claim.oldTrackId
        )
          throw changed();
        const { client, library } = await enter(accepted, claim.libraryId, claim.sourceKey);
        const scope = resolveOrganizationAccountScope({
          relativeRoot: library.relativeRoot,
          ownerUsername: username,
          sourceKey: claim.sourceKey,
          targetKey: claim.targetKey,
          accounts,
        });
        if (scope.status !== 'ready' || !canEditMetadata(policy, username, claim.libraryId))
          throw changed();
        return { username, client, metadataRevision: intent.metadataRevision };
      }),
    /** For deleting a file. The path must still show the accepted song to this administrator. */
    deletion: (job: Pick<DeletionJob, 'session_id' | 'library_id' | 'file_key' | 'track_id'>) =>
      answered(async () => {
        const session = options.sessions.findByIdHash(job.session_id);
        if (!session) throw changed();
        const { client, library, user } = await enter(session, job.library_id, job.file_key);
        if (!user.adminRole || library.writeProfile !== 'exclusive') throw changed();
        const found = await createExactPathLookup(client, {
          signal,
          assertOwned: () => signal.throwIfAborted(),
        })(library, job.file_key);
        if (found !== job.track_id) throw new Error('revision_conflict');
      }),
  };
}
