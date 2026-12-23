import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { validateExistingRelativeKey } from '../imports/policy.js';
import { runProcess } from '../imports/process-runner.js';

export interface MetadataFileInspection {
  schemaVersion: 1;
  digest: string;
  size: number;
  device: string;
  inode: string;
  mtimeNs: string;
  ctimeNs: string;
  mode: number;
  uid: number;
  gid: number;
  nlink: number;
  writable: boolean;
}
export interface MetadataFileAccessOptions {
  python: string;
  musicRoot: string;
  helperPath: string;
  timeoutMs: number;
  maxFileBytes: number;
  /** Which directory the music root was when the process started; seen now when absent. */
  rootIdentity?: MusicRootIdentity | undefined;
}
export interface MusicRootIdentity {
  device: string;
  inode: string;
}
export function identifyMusicRoot(musicRoot: string): MusicRootIdentity {
  const root = lstatSync(musicRoot, { bigint: true });
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error('invalid_metadata_config');
  return { device: String(root.dev), inode: String(root.ino) };
}
/** The helper retains its own descriptors, returning only bounded private observations. */
export function createMetadataFileAccess(options: MetadataFileAccessOptions) {
  if (
    !isAbsolute(options.python) ||
    !isAbsolute(options.helperPath) ||
    !isAbsolute(options.musicRoot) ||
    options.musicRoot === '/' ||
    realpathSync(options.musicRoot) !== options.musicRoot ||
    !Number.isSafeInteger(options.timeoutMs) ||
    options.timeoutMs < 1 ||
    options.timeoutMs > 120000 ||
    !Number.isSafeInteger(options.maxFileBytes) ||
    options.maxFileBytes < 1 ||
    options.maxFileBytes > 2 * 1024 * 1024 * 1024
  )
    throw new Error('invalid_metadata_config');
  const rootIdentity = options.rootIdentity ?? identifyMusicRoot(options.musicRoot);
  async function read(
    key: string,
    signal: AbortSignal | undefined,
    operation:
      | { operation: 'identity' }
      | { maxFileBytes: number }
      | { operation: 'capture' | 'discard' | 'captured'; job: string; identity: string[] },
  ) {
    validateExistingRelativeKey(key);
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    if (signal?.aborted) cancel();
    const timer = setTimeout(cancel, options.timeoutMs);
    try {
      const result = await runProcess({
        executable: options.python,
        args: ['-I', '-B', options.helperPath],
        cwd: options.musicRoot,
        allowedCwds: [options.musicRoot],
        stdinText: JSON.stringify({
          root: options.musicRoot,
          key,
          rootIdentity,
          ...operation,
        }),
        signal: controller.signal,
        limits: { stdoutBytes: 4096, stderrBytes: 4096, graceMs: 100 },
      });
      if (result.exitCode !== 0) throw new Error('helper_unavailable');
      const value: unknown = JSON.parse(result.stdout);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
      const v = value as Record<string, unknown>;
      if ('error' in v) {
        if (
          [
            'revision_conflict',
            'file_unavailable',
            'file_too_large',
            'read_unstable',
            'helper_unavailable',
          ].includes(String(v.error))
        )
          throw new Error(String(v.error));
        throw new Error();
      }
      return v;
    } catch (error) {
      if (
        error instanceof Error &&
        [
          'revision_conflict',
          'file_unavailable',
          'file_too_large',
          'read_unstable',
          'helper_unavailable',
        ].includes(error.message)
      )
        throw error;
      // The helper did not answer, which says nothing about the file.
      throw new Error('helper_unavailable');
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }
  return {
    rootIdentity,
    async deleteFile(
      operation: 'capture' | 'discard' | 'captured',
      key: string,
      job: string,
      identity: string[],
      signal?: AbortSignal,
    ) {
      const result = await read(key, signal, { operation, job, identity });
      if (result.schemaVersion !== 1 || typeof result.captured !== 'boolean')
        throw new Error('helper_unavailable');
      return result.captured;
    },
    async identify(key: string, signal?: AbortSignal): Promise<string[]> {
      const v = await read(key, signal, { operation: 'identity' });
      if (
        v.schemaVersion !== 1 ||
        !Array.isArray(v.identity) ||
        v.identity.length !== 9 ||
        !v.identity.every(
          (field): field is string => typeof field === 'string' && /^-?[0-9]+$/.test(field),
        )
      )
        throw new Error('helper_unavailable');
      return v.identity;
    },
    async inspect(key: string, signal?: AbortSignal): Promise<MetadataFileInspection> {
      const v = await read(key, signal, { maxFileBytes: options.maxFileBytes });
      if (
        Object.keys(v).length !== 12 ||
        v.schemaVersion !== 1 ||
        typeof v.digest !== 'string' ||
        !/^[a-f0-9]{64}$/.test(v.digest) ||
        typeof v.writable !== 'boolean'
      )
        throw new Error('helper_unavailable');
      for (const name of ['device', 'inode', 'mtimeNs', 'ctimeNs'])
        if (typeof v[name] !== 'string' || !/^[0-9]+$/.test(v[name]))
          throw new Error('helper_unavailable');
      for (const name of ['size', 'mode', 'uid', 'gid', 'nlink'])
        if (typeof v[name] !== 'number' || !Number.isSafeInteger(v[name]) || v[name] < 0)
          throw new Error('helper_unavailable');
      if (Number(v.size) > options.maxFileBytes || Number(v.mode) > 4095 || Number(v.nlink) < 1)
        throw new Error('helper_unavailable');
      return {
        schemaVersion: 1,
        digest: v.digest,
        size: Number(v.size),
        device: String(v.device),
        inode: String(v.inode),
        mtimeNs: String(v.mtimeNs),
        ctimeNs: String(v.ctimeNs),
        mode: Number(v.mode),
        uid: Number(v.uid),
        gid: Number(v.gid),
        nlink: Number(v.nlink),
        writable: v.writable && v.nlink === 1 && (Number(v.mode) & 0o222) !== 0,
      };
    },
  };
}
