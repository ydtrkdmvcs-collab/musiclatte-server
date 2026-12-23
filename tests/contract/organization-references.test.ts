import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  migrateReferenceSequence,
  withoutReference,
} from '../../apps/api/src/metadata/reference-migration.js';

describe('organization reference migration contract', () => {
  it('preserves ordered duplicate playlist occurrences across scan outcomes', () => {
    const baseline = ['old', 'first', 'old', 'last', 'old'];
    expect(migrateReferenceSequence(baseline, 'old', 'new')).toEqual([
      'new',
      'first',
      'new',
      'last',
      'new',
    ]);
    expect(withoutReference(baseline, 'old')).toEqual(['first', 'last']);
  });

  it('limits account access to playlist and star APIs', async () => {
    const readModule = (name: string) =>
      readFile(resolve('apps/api/src/metadata', name + '.ts'), 'utf8');
    const [policy, migration, restoration] = await Promise.all([
      readModule('successor-references'),
      readModule('reference-migration'),
      readModule('reference-restoration'),
    ]);
    expect(policy).toContain(
      "'getPlaylist' | 'createPlaylist' | 'getPlaylists' | 'getStarred2' | 'starSong'",
    );
    for (const forbidden of ['scrobble', 'recentSong', 'bookmark', 'listening_events'])
      expect([policy, migration, restoration].join('\n')).not.toContain(forbidden);
  });
});
