import { expect, it } from 'vitest';
import { createExactPathLookup } from '../src/subsonic/exact-path-lookup.js';

it('resolves an existing POSIX path whose directory ends in whitespace', async () => {
  const lookup = createExactPathLookup(
    {
      indexes: async () => ({
        index: [{ name: 'L', artist: [{ id: 'root', name: 'library', album: [] }] }],
      }),
      registrationDirectory: async (id) => {
        if (id === 'root')
          return {
            id,
            child: [{ id: 'legacy', name: 'Legacy Artist ', isDir: true }],
          };
        return {
          id,
          child: [
            {
              id: 'song',
              name: 'source.mp3',
              isDir: false,
              path: './library//Legacy Artist /source.mp3',
            },
          ],
        };
      },
    },
    { signal: new AbortController().signal, assertOwned() {} },
  );

  await expect(
    lookup(
      { relativeRoot: 'library', musicFolderId: 'music' },
      'library/Legacy Artist /source.mp3',
    ),
  ).resolves.toBe('song');
});

const folderOf = (paths: string[]) =>
  createExactPathLookup(
    {
      indexes: async () => ({
        index: [{ name: 'L', artist: [{ id: 'root', name: 'library', album: [] }] }],
      }),
      registrationDirectory: async (id) => ({
        id,
        child: paths.map((path, index) => ({
          id: `song-${index}`,
          name: path,
          isDir: false,
          path,
        })),
      }),
    },
    { signal: new AbortController().signal, assertOwned() {} },
  )({ relativeRoot: 'library', musicFolderId: 'music' }, 'library/source.mp3');

it.each(['library/Part 1: Intro.mp3', 'library/AC\\DC.mp3', `library/${'n'.repeat(256)}.mp3`])(
  'finds a song beside a sibling that no file key can name (%#)',
  async (sibling) => {
    await expect(folderOf([sibling, 'library/source.mp3'])).resolves.toBe('song-1');
    await expect(folderOf([sibling])).rejects.toThrow('registration_pending');
  },
);

it('still refuses a folder that may name the song twice', async () => {
  await expect(folderOf(['library/source.mp3', './library//source.mp3'])).rejects.toThrow(
    'registration_ambiguous',
  );
  for (const alias of ['library/../library/source.mp3', '/library/source.mp3'])
    await expect(folderOf(['library/source.mp3', alias])).rejects.toThrow('registration_path');
});
