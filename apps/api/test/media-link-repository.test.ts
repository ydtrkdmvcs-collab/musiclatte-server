import { afterEach, expect, it } from 'vitest';
import { createMediaLinkChanges } from '../src/storage/media-link-repository.js';
import { createTestContext } from '../../../tests/support/session-storage-harness.js';

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

async function makeSUT() {
  const c = await createTestContext();
  cleanups.push(c.cleanup);
  const links = createMediaLinkChanges(c.db.connection);
  const file = { libraryId: 'music', relativeFileKey: 'imports/a.mp3' };
  return { c, db: c.db.connection, links, file, get: (id: string) => c.mediaLinks.get(id) };
}

/** Registration later gives the file its song, so publishing never claims that it is playable. */
it('should publish a file once and reuse its link', async () => {
  const s = await makeSUT();
  expect(s.links.publish({ id: 'link', ...s.file, at: 1001 })).toEqual({
    id: 'link',
    created: true,
  });
  expect(s.links.publish({ id: 'other', ...s.file, at: 1002 })).toEqual({
    id: 'link',
    created: false,
  });
  expect(s.get('link')).toMatchObject({
    gonicSongId: null,
    revision: 1,
    availability: 'unavailable',
    createdAt: 1001,
    validatedAt: null,
  });
  expect(s.get('other')).toBeNull();
});

it('should make a republished file wait for registration again', async () => {
  const s = await makeSUT();
  s.c.mediaLinks.create({ id: 'link', ...s.file, gonicSongId: 'song' });
  s.links.republish('link');
  expect(s.get('link')).toMatchObject({
    gonicSongId: 'song',
    revision: 2,
    availability: 'unavailable',
    validatedAt: null,
  });
});

/** An import overwrites its own file; an external file must not take over another song. */
it('should register a song and only replace another one when allowed', async () => {
  const s = await makeSUT();
  s.links.publish({ id: 'link', ...s.file, at: 1001 });
  expect(s.links.register({ id: 'link', songId: 'song', at: 1002 })).toBe(true);
  expect(s.get('link')).toMatchObject({
    gonicSongId: 'song',
    revision: 2,
    availability: 'available',
    validatedAt: 1002,
  });
  expect(s.links.register({ id: 'link', songId: 'next', at: 1003 })).toBe(false);
  expect(s.get('link')).toMatchObject({ gonicSongId: 'song', revision: 2 });
  expect(s.links.register({ id: 'link', songId: 'next', at: 1003, replaceSong: true })).toBe(true);
  expect(s.get('link')).toMatchObject({ gonicSongId: 'next', revision: 3, validatedAt: 1003 });
});

it('should move and rebind only the revision that was read', async () => {
  const s = await makeSUT();
  s.c.mediaLinks.create({ id: 'link', ...s.file, gonicSongId: 'song' });
  s.links.move({ id: 'link', revision: 1, relativeFileKey: 'imports/b.mp3', at: 1005 });
  expect(s.get('link')).toMatchObject({
    relativeFileKey: 'imports/b.mp3',
    gonicSongId: 'song',
    revision: 2,
    availability: 'available',
    validatedAt: 1005,
  });
  const target = { id: 'link', relativeFileKey: 'imports/c.mp3', songId: 'next', at: 1006 };
  expect(() => s.links.rebind({ ...target, revision: 1 })).toThrow('Media link conflict');
  expect(() =>
    s.links.move({ id: 'link', revision: 1, relativeFileKey: 'imports/c.mp3', at: 1006 }),
  ).toThrow('Media link conflict');
  s.links.markUnavailable('link', 1006);
  s.links.rebind({ ...target, revision: 3 });
  expect(s.get('link')).toMatchObject({
    relativeFileKey: 'imports/c.mp3',
    gonicSongId: 'next',
    revision: 4,
    availability: 'available',
    validatedAt: 1006,
  });
});

it('should mark a link unavailable once', async () => {
  const s = await makeSUT();
  s.c.mediaLinks.create({ id: 'link', ...s.file, gonicSongId: 'song' });
  s.links.markUnavailable('link', 1007);
  s.links.markUnavailable('link', 1008);
  expect(s.get('link')).toMatchObject({
    gonicSongId: 'song',
    revision: 2,
    availability: 'unavailable',
    validatedAt: 1007,
  });
});

/** The freed path belongs to whichever file is published there next. */
it('should retire a link and free its path and song', async () => {
  const s = await makeSUT();
  s.c.mediaLinks.create({ id: 'link', ...s.file, gonicSongId: 'song' });
  const retired = { id: 'link', retiredKey: '.musiclatte-retired/link.mp3', at: 1009 };
  s.links.retire({ ...retired, only: { ...s.file, songId: 'another' } });
  expect(s.get('link')).toMatchObject({ ...s.file, gonicSongId: 'song', revision: 1 });
  s.links.retire({ ...retired, only: { ...s.file, songId: 'song' } });
  expect(s.get('link')).toMatchObject({
    relativeFileKey: '.musiclatte-retired/link.mp3',
    gonicSongId: null,
    revision: 2,
    availability: 'unavailable',
    validatedAt: 1009,
  });
  expect(s.links.publish({ id: 'new', ...s.file, at: 1010 })).toEqual({ id: 'new', created: true });
});

it('should detach a curated track from its file and free its song ID when asked', async () => {
  const s = await makeSUT();
  s.c.mediaLinks.create({ id: 'link', ...s.file, gonicSongId: 'song' });
  s.db
    .prepare(
      "INSERT INTO curation_tracks(id,library_id,track_id,media_link_id,file_identity,binding_revision,format,artist_json,base_status,policy_version,validation) VALUES('track','music','song','link',?,1,'mp3','[]','unreviewed','v1','verified')",
    )
    .run('a'.repeat(64));
  const row = () => ({ ...s.db.prepare("SELECT * FROM curation_tracks WHERE id='track'").get()! });
  const detached = {
    media_link_id: null,
    file_identity: null,
    binding_revision: null,
    validation: 'stale',
    tombstoned: 1,
    base_status: 'unreviewed',
  };
  s.links.detachTrack('track');
  expect(row()).toMatchObject({ ...detached, track_id: 'song' });
  s.links.detachTrack('track', 'retired:track');
  expect(row()).toMatchObject({ ...detached, track_id: 'retired:track' });
});

it('should refuse a path that leaves the library', async () => {
  const s = await makeSUT();
  s.c.mediaLinks.create({ id: 'link', ...s.file, gonicSongId: 'song' });
  const relativeFileKey = '../outside.mp3';
  expect(() =>
    s.links.publish({ id: 'new', libraryId: 'music', relativeFileKey, at: 1001 }),
  ).toThrow('Invalid media link');
  expect(() => s.links.move({ id: 'link', revision: 1, relativeFileKey, at: 1001 })).toThrow(
    'Invalid media link',
  );
  expect(s.get('link')).toMatchObject({ ...s.file, revision: 1 });
});
