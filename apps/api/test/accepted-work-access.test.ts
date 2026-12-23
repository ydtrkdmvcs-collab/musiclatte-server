import { afterEach, describe, expect, it } from 'vitest';
import { createTestContext } from '../../../tests/support/session-storage-harness.js';
import { createMetadataJobAuthorizer } from '../src/auth/metadata-job-authorizer.js';
import { createAcceptedWorkAccess } from '../src/metadata/accepted-work-access.js';
import { parseMetadataPolicy } from '../src/metadata/policy.js';
import { SubsonicError } from '../src/subsonic/errors.js';

let cleanup: (() => unknown) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
});

const key = 'music/demo/Legacy/song.mp3';
const targetKey = 'music/demo/ID3-managed/Artist/Album/01 - Title.mp3';

/** One accepted piece of each kind for the same song, all allowed until a test changes the world. */
async function setup() {
  const c = await createTestContext();
  cleanup = c.cleanup;
  c.mediaLinks.create({
    id: 'media',
    libraryId: 'library',
    relativeFileKey: key,
    gonicSongId: 'song',
  });
  const world = {
    user: { username: 'demo-user', adminRole: true },
    folders: ['0'],
    editors: ['demo-user'],
    restoreManagers: ['demo-user'],
    writeProfile: 'exclusive',
    /** The user name of the stored credential, or nothing when it is gone. */
    stored: 'demo-user' as string | undefined,
    path: key,
    song: 'song',
    accounts: [{ username: 'demo-user', accountDirectory: 'demo' }] as {
      username: string;
      accountDirectory: string;
    }[],
    answer: () => {},
  };
  const intent = {
    libraryId: 'library',
    sourceKey: key,
    targetKey,
    fileIdentity: 'file',
    audioIdentity: 'audio',
    oldTrackId: 'song',
  };
  const stored = () =>
    world.stored
      ? { username: world.stored, instanceId: 'instance', policyRevision: 1, proof: {} }
      : null;
  const granted = () => {
    const value = stored();
    if (!value) throw new Error('permission_changed');
    return value;
  };
  const access = () =>
    createAcceptedWorkAccess({
      database: c.db,
      policy: parseMetadataPolicy({
        schemaVersion: 1,
        enabled: true,
        libraries: [
          {
            id: 'library',
            musicFolderId: '0',
            relativeRoot: 'music',
            editors: world.editors,
            writeProfile: world.writeProfile,
            preserveOwnership: true,
          },
        ],
        restoreManagers: world.restoreManagers,
        limits: { maxTargets: 10, maxFileBytes: 1000, timeoutMs: 1000 },
      }),
      organizationAccounts: world.accounts,
      sessions: { findByIdHash: stored } as never,
      grants: {
        authorizeAcceptedWork: granted,
        authorizeAcceptedOrganization: () => ({ ...granted(), intent }),
      } as never,
      connect: () =>
        ({
          currentUser: async () => {
            world.answer();
            return world.user;
          },
          folders: async () => world.folders.map((id) => ({ id, name: id })),
          recentSong: async () => ({ song: { id: world.song, isDir: false }, path: world.path }),
          indexes: async () => ({
            index: [{ name: 'M', artist: [{ id: 'music', name: 'music' }] }],
          }),
          registrationDirectory: async (id: string) => ({
            id,
            child:
              id === 'music'
                ? [{ id: 'demo', name: 'demo', isDir: true, path: '' }]
                : id === 'demo'
                  ? [{ id: 'legacy', name: 'Legacy', isDir: true, path: '' }]
                  : [{ id: world.song, name: 'song', isDir: false, path: world.path }],
          }),
        }) as never,
      identityKey: (instanceId, username) => `${instanceId}/${username}`,
      fileIdentity: () => 'file',
      signal: new AbortController().signal,
    });
  const work = {
    itemId: 'item',
    actorTokenId: 'token',
    actorSessionId: null,
    identityKey: 'instance/demo-user',
    policyRevision: 1,
    libraryId: 'library',
    trackId: 'song',
    key,
    mediaLinkId: 'media',
    bindingRevision: 1,
    fileIdentity: 'file',
  };
  const kinds = {
    'an edit': () => access().writeEdit(work as never),
    'an edit from a browser': () =>
      access().writeEdit({ ...work, actorTokenId: null, actorSessionId: 'session' } as never),
    'a restore': () => access().writeEdit({ ...work, restore: {} } as never),
    'a reflection': () => access().observeEdit(work as never),
    'a move': () => access().organization({ ...intent, itemId: 'item' } as never),
    'a deletion': () =>
      access().deletion({
        session_id: 'session',
        library_id: 'library',
        file_key: key,
        track_id: 'song',
      }),
  };
  return { c, world, kinds };
}
type Kind = keyof Awaited<ReturnType<typeof setup>>['kinds'];
type World = Awaited<ReturnType<typeof setup>>['world'];
const all: Kind[] = [
  'an edit',
  'an edit from a browser',
  'a restore',
  'a reflection',
  'a move',
  'a deletion',
];

describe('accepted work access', () => {
  it.each(all)('should allow %s while nothing changed', async (kind) => {
    const s = await setup();
    await expect(s.kinds[kind]()).resolves.not.toThrow();
  });

  const refusals: [string, (world: World) => void, Kind[]][] = [
    ['the credential is gone', (w) => (w.stored = undefined), all],
    ['the session is another user in gonic', (w) => (w.user.username = 'other-user'), all],
    ['the library is no longer shared', (w) => (w.folders = ['1']), all],
    [
      'the credential is no longer accepted',
      (w) =>
        (w.answer = () => {
          throw new SubsonicError('authentication');
        }),
      all,
    ],
    [
      'gonic forbids it',
      (w) =>
        (w.answer = () => {
          throw new SubsonicError('forbidden');
        }),
      all,
    ],
    [
      'the user may no longer edit',
      (w) => (w.editors = []),
      ['an edit', 'an edit from a browser', 'a move'],
    ],
    [
      'the library became read-only',
      (w) => (w.writeProfile = 'read_only'),
      ['an edit', 'an edit from a browser', 'a restore', 'a move', 'a deletion'],
    ],
    [
      'the user is no administrator',
      (w) => (w.user.adminRole = false),
      ['a restore', 'a deletion'],
    ],
    ['the user no longer manages restores', (w) => (w.restoreManagers = []), ['a restore']],
    ['the account lost its folder', (w) => (w.accounts = []), ['a move']],
    [
      'the folder belongs to another account',
      (w) => (w.accounts = [{ username: 'demo-user', accountDirectory: 'other' }]),
      ['a move'],
    ],
    [
      'the song is at another path',
      (w) => (w.path = 'music/demo/Legacy/other.mp3'),
      ['an edit', 'an edit from a browser', 'a restore', 'a reflection'],
    ],
  ];
  it.each(
    refusals.flatMap(([name, change, kinds]) => kinds.map((kind) => ({ name, change, kind }))),
  )('should refuse $kind when $name', async ({ change, kind }) => {
    const s = await setup();
    change(s.world);
    await expect(s.kinds[kind]()).rejects.toThrow('permission_changed');
  });

  /** Being unreachable is not an answer; the caller decides whether to wait. */
  it.each(all)('should not take an outage or a proxy for a refusal of %s', async (kind) => {
    const s = await setup();
    for (const error of [
      new SubsonicError('network'),
      new SubsonicError('http_error', undefined, 403),
    ]) {
      s.world.answer = () => {
        throw error;
      };
      await expect(s.kinds[kind]()).rejects.toBe(error);
    }
  });

  it('should refuse an edit whose credential is withdrawn while gonic answers', async () => {
    const s = await setup();
    s.world.answer = () => {
      s.world.stored = undefined;
    };
    await expect(s.kinds['an edit']()).rejects.toThrow('permission_changed');
  });

  it('should refuse an edit after the file was bound to another song', async () => {
    const s = await setup();
    s.c.db.connection.exec("UPDATE media_links SET revision=2 WHERE id='media'");
    await expect(s.kinds['an edit']()).rejects.toThrow('permission_changed');
  });

  /** A lock says nothing about the grant, so the work must stay possible. */
  it('should not take a locked database for a withdrawn grant', () => {
    const grants = createMetadataJobAuthorizer({
      database: {
        connection: {
          prepare: () => {
            throw new Error('database is locked');
          },
        },
      } as never,
      vault: {} as never,
    });
    expect(() => grants.authorizeAcceptedOrganization('item')).toThrow('database is locked');
    expect(() => grants.authorizeAcceptedWork({ actorTokenId: 'token' } as never)).toThrow(
      'database is locked',
    );
  });

  it('should not delete another song that took the path', async () => {
    const s = await setup();
    s.world.song = 'other-song';
    await expect(s.kinds['a deletion']()).rejects.toThrow('revision_conflict');
  });
});
