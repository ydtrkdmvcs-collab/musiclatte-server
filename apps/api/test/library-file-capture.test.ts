import { afterEach, expect, it } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  symlinkSync,
  realpathSync,
  writeFileSync,
  readFileSync,
  existsSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createMetadataFileAccess } from '../src/metadata/file-access.js';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'deletion-')));
  roots.push(root);
  const access = createMetadataFileAccess({
    python:
      process.env.METADATA_TEST_PYTHON ??
      join(homedir(), '.cache/musiclatte-toolchain/metadata-python/bin/python'),
    musicRoot: root,
    helperPath: resolve('apps/api/helpers/file_access.py'),
    timeoutMs: 5000,
    maxFileBytes: 32,
  });
  const path = join(root, 'song.flac');
  writeFileSync(path, 'first');
  return { root, access, path, id: randomUUID() };
}
it('resumes a captured deletion without touching a replacement at the original path', async () => {
  const { access, path, id } = fixture();
  const identity = await access.identify('song.flac');
  await access.deleteFile('capture', 'song.flac', id, identity);
  expect(existsSync(path)).toBe(false);
  writeFileSync(path, 'second');
  await access.deleteFile('capture', 'song.flac', id, identity);
  await access.deleteFile('discard', 'song.flac', id, identity);
  await access.deleteFile('discard', 'song.flac', id, identity);
  expect(readFileSync(path, 'utf8')).toBe('second');
});
it('refuses to capture a file replaced since confirmation', async () => {
  const { root, access, path, id } = fixture();
  const identity = await access.identify('song.flac');
  writeFileSync(join(root, 'new'), 'second');
  renameSync(join(root, 'new'), path);
  await expect(access.deleteFile('capture', 'song.flac', id, identity)).rejects.toThrow(
    'revision_conflict',
  );
  expect(readFileSync(path, 'utf8')).toBe('second');
});

it('resumes after reserving a private directory before the rename', async () => {
  const { root, access, path, id } = fixture();
  const identity = await access.identify('song.flac');
  const reservation = join(root, '.musiclatte-deletion-' + id);
  mkdirSync(reservation, { mode: 0o700 });
  expect(await access.deleteFile('captured', 'song.flac', id, identity)).toBe(false);
  await access.deleteFile('capture', 'song.flac', id, identity);
  expect(existsSync(path)).toBe(false);
  expect(await access.deleteFile('captured', 'song.flac', id, identity)).toBe(true);
  await access.deleteFile('discard', 'song.flac', id, identity);
  expect(existsSync(reservation)).toBe(false);
});

it('preserves an unrelated file in a pre-existing reservation', async () => {
  const { root, access, path, id } = fixture();
  const identity = await access.identify('song.flac');
  const reservation = join(root, '.musiclatte-deletion-' + id);
  mkdirSync(reservation, { mode: 0o700 });
  writeFileSync(join(reservation, 'media'), 'unrelated');
  await expect(access.deleteFile('capture', 'song.flac', id, identity)).rejects.toThrow(
    'revision_conflict',
  );
  expect(readFileSync(join(reservation, 'media'), 'utf8')).toBe('unrelated');
  expect(readFileSync(path, 'utf8')).toBe('first');
});

it('refuses a symlink reservation and preserves its target', async () => {
  const { root, access, path, id } = fixture();
  const identity = await access.identify('song.flac');
  symlinkSync(path, join(root, '.musiclatte-deletion-' + id));
  await expect(access.deleteFile('capture', 'song.flac', id, identity)).rejects.toThrow(
    'revision_conflict',
  );
  expect(readFileSync(path, 'utf8')).toBe('first');
});

it('finishes captures left by the previous worker after an upgrade', async () => {
  const { root, access, path, id } = fixture();
  const identity = await access.identify('song.flac');
  const staged = join(root, '.musiclatte-deletion-' + id);
  renameSync(path, staged);
  writeFileSync(path, 'replacement');
  expect(await access.deleteFile('captured', 'song.flac', id, identity)).toBe(true);
  await access.deleteFile('discard', 'song.flac', id, identity);
  expect(existsSync(staged)).toBe(false);
  expect(readFileSync(path, 'utf8')).toBe('replacement');
});
