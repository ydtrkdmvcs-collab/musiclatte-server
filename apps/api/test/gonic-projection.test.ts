import { describe, expect, it } from 'vitest';
import type { MetadataTagSnapshot } from '../src/metadata/helper-client.js';
import { checkGonicProjection } from '../src/metadata/gonic-projection.js';

const values: MetadataTagSnapshot['values'] = {
  title: 'Title',
  artist: ['First', 'Second'],
  album: 'Album',
  albumArtist: ['Album artist'],
  trackNumber: '3/12',
  year: '2028-05-01',
  genre: ['Pop', 'Rock'],
};
const song = {
  id: 'song',
  isDir: false,
  title: 'Title',
  artist: 'Second',
  album: 'Album',
  track: 3,
  year: 2028,
  genre: 'Rock',
};
const fields = ['title', 'artist', 'album', 'trackNumber', 'year', 'genre'] as const;
const check = (
  tags: Partial<typeof values> & { originalDate?: string },
  shown: Partial<typeof song>,
  exactAlbum = true,
) =>
  checkGonicProjection(
    { values: { ...values, ...tags }, originalDate: tags.originalDate ?? null },
    { ...song, ...shown },
    { fields, filename: '01 - Title.mp3', ...(exactAlbum ? {} : { album: 'same_folder' }) },
  ).mismatched;

describe('gonic projection', () => {
  it('agrees with one of several artists and genres', () => {
    expect(check({}, {})).toEqual([]);
    expect(check({}, { artist: 'Third', genre: 'Jazz' })).toEqual(['artist', 'genre']);
  });
  it('ignores surrounding space and Unicode composition on both sides', () => {
    expect(check({ title: ' Cafe\u0301' }, { title: 'Caf\u00e9' })).toEqual([]);
    expect(check({ album: 'Caf\u00e9' }, { album: 'Cafe\u0301 ' })).toEqual([]);
  });
  it('knows what gonic shows for a missing tag', () => {
    const none = { title: null, artist: [], album: null, trackNumber: null, year: null, genre: [] };
    const shown = { title: '01 - Title.mp3', track: 0, year: 0, genre: '' };
    expect(check(none, { ...shown, artist: 'Unknown Artist', album: 'Unknown Album' })).toEqual([]);
    expect(check(none, { ...shown, artist: 'Album artist', album: '' })).toEqual([]);
    expect(check(none, {})).toEqual([...fields]);
  });
  it('reads a track number like gonic does', () => {
    expect(check({ trackNumber: 'A1' }, { track: 0 })).toEqual([]);
    expect(check({ trackNumber: '007' }, { track: 7 })).toEqual([]);
  });
  it('expects the year of the original release when the file names one', () => {
    expect(check({ originalDate: '1999-04-02' }, { year: 1999 })).toEqual([]);
    expect(check({ originalDate: '1999-04-02' }, {})).toEqual(['year']);
    expect(check({ originalDate: '1999', year: null }, { year: 1999 })).toEqual([]);
    for (const originalDate of ['', 'unknown', '0000'])
      expect(check({ originalDate }, {})).toEqual([]);
  });
  it('accepts another album title only for a move into the same folder', () => {
    expect(check({ album: 'AC/DC: Live' }, { album: 'ac - dc - live' })).toEqual(['album']);
    expect(check({ album: 'AC/DC: Live' }, { album: 'ac - dc - live' }, false)).toEqual([]);
    expect(check({}, { album: 'Other' }, false)).toEqual(['album']);
  });
});
