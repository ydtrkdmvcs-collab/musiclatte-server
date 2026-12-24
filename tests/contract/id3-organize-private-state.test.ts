import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createId3OrganizationBatchJournal,
  nextId3OrganizationBatchItem,
  readId3OrganizationBatchJournal,
} from '../../tools/id3-organize-batch-journal.js';
import {
  checkpointId3ReferenceRestore,
  createId3ReferenceSnapshot,
  readId3ReferenceSnapshot,
} from '../../tools/id3-organize-reference-guard.js';

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true });
});
function makeFolder() {
  const folder = mkdtempSync(join(tmpdir(), 'musiclatte-private-state-'));
  folders.push(folder);
  return folder;
}
const api = 'https://music.example/api/v1';
const token = 'mlpat_' + 's'.repeat(48);

function makeReferences(path: string, playlistCount: number, songsEach: number) {
  return createId3ReferenceSnapshot({
    path,
    api,
    token,
    trackId: 'old',
    starred: true,
    playlists: Array.from({ length: playlistCount }, (_, index) => ({
      id: `playlist-${index}`,
      name: `Playlist ${index}`,
      owner: 'listener',
      revision: 'r'.repeat(43),
      songIds: Array.from({ length: songsEach }, (_, song) => `song-${index}-${song}`),
    })),
  });
}
function makeBatch(path: string, count: number, text = 'Synthetic') {
  const items = Array.from({ length: count }, (_, index) => ({
    trackId: `track-${index}`,
    title: text,
    artist: text,
    album: text,
    occurrenceIndexes: [index],
  }));
  return createId3OrganizationBatchJournal({
    path,
    api,
    token,
    selection: {
      schemaVersion: 1,
      source: { kind: 'favorites' },
      selectionRevision: 'a'.repeat(64),
      capturedAt: 1,
      occurrenceCount: count,
      uniqueTrackCount: count,
      items,
    },
  });
}

describe('private state of the ID3 tool', () => {
  /** Every state file that the tool writes must stay readable, however long its texts are. */
  it('should read back a large batch and a large reference snapshot', () => {
    const folder = makeFolder();
    const batch = join(folder, 'batch.json');
    makeBatch(batch, 1000, '곡'.repeat(700));
    expect(statSync(batch).size).toBeGreaterThan(2 * 1024 * 1024);
    nextId3OrganizationBatchItem(batch);
    expect(readId3OrganizationBatchJournal(batch).items[0]!.state).toBe('researching');

    const references = join(folder, 'references.json');
    makeReferences(references, 100, 3000);
    expect(statSync(references).size).toBeGreaterThan(4 * 1024 * 1024);
    checkpointId3ReferenceRestore(references, { kind: 'favorite', newTrackId: 'new' });
    expect(readId3ReferenceSnapshot(references).favoriteRestoredTo).toBe('new');
  });

  it('should refuse a state that is too large before it creates a file', () => {
    const path = join(makeFolder(), 'references.json');
    expect(() => makeReferences(path, 100, 6000)).toThrow('client_failed:reference_capacity');
    expect(readdirSync(join(path, '..'))).toEqual([]);
  });

  /** What an interrupted creation leaves behind must not take the name of the state file. */
  it('should create a file only under a finished name', () => {
    const folder = makeFolder();
    const path = join(folder, 'references.json');
    writeFileSync(path + '.tmp', '{"schemaVersion":1,', { mode: 0o600 });
    makeReferences(path, 1, 1);
    expect(readId3ReferenceSnapshot(path).playlists).toHaveLength(1);
    expect(readdirSync(folder)).toEqual(['references.json']);
  });

  it('should not change a reference snapshot that another restore is changing', () => {
    const path = join(makeFolder(), 'references.json');
    makeReferences(path, 1, 1);
    writeFileSync(path + '.lock', `${process.pid}\n`, { mode: 0o600 });
    expect(() =>
      checkpointId3ReferenceRestore(path, { kind: 'favorite', newTrackId: 'new' }),
    ).toThrow('client_failed:reference_locked');
    rmSync(path + '.lock');
    expect(readId3ReferenceSnapshot(path).favoriteRestoredTo).toBeNull();
  });

  it('should take over a lock that an interrupted process left empty, once it is old', () => {
    const path = join(makeFolder(), 'batch.json');
    makeBatch(path, 1);
    writeFileSync(path + '.lock', '', { mode: 0o600 });
    expect(() => nextId3OrganizationBatchItem(path)).toThrow('client_failed:journal_locked');
    const old = new Date(Date.now() - 60_000);
    utimesSync(path + '.lock', old, old);
    nextId3OrganizationBatchItem(path);
    expect(existsSync(path + '.lock')).toBe(false);
  });

  /**
   * Several processes find the lock of a dead one at the same moment. Each adds its own mark, so a
   * mark is missing when two of them held the lock together.
   */
  it('should let one process at a time take over an abandoned lock', async () => {
    const folder = makeFolder();
    const path = join(folder, 'references.json');
    const workers = 6;
    const rounds = 15;
    makeReferences(path, workers * rounds, 1);
    const script = `
      import { existsSync, writeFileSync } from 'node:fs';
      import { checkpointId3ReferenceRestore as mark } from ${JSON.stringify(resolve('tools/id3-organize-reference-guard.ts'))};
      const [path, worker, rounds] = [process.argv[1], Number(process.argv[2]), Number(process.argv[3])];
      const lock = path + '.lock';
      for (let round = 0; round < rounds; round++) {
        for (;;) {
          if (!existsSync(lock)) try { writeFileSync(lock, '2147483647\\n', { mode: 0o600, flag: 'wx' }); } catch {}
          try {
            mark(path, { kind: 'playlist', playlistId: 'playlist-' + (worker * rounds + round), newTrackId: 'new' });
            break;
          } catch (error) {
            if (error.message !== 'client_failed:reference_locked') throw error;
          }
        }
      }`;
    const run = (worker: number) =>
      new Promise<string>((done) => {
        const child = spawn(
          process.execPath,
          [
            '--import',
            'tsx',
            '--input-type=module',
            '-e',
            script,
            path,
            String(worker),
            String(rounds),
          ],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        );
        let errors = '';
        child.stderr.on('data', (data) => (errors += String(data)));
        child.on('close', (code) => done(code === 0 ? '' : errors));
      });
    expect(await Promise.all(Array.from({ length: workers }, (_, worker) => run(worker)))).toEqual(
      Array(workers).fill(''),
    );
    const { playlists } = readId3ReferenceSnapshot(path);
    expect(playlists.filter(({ restoredTo }) => restoredTo === null)).toEqual([]);
    expect(JSON.parse(readFileSync(path, 'utf8')).playlists).toHaveLength(workers * rounds);
  });
});
