import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute } from 'node:path';

/**
 * A new file may use half of what a reader accepts. The rest is room for the results that later
 * writes add, so a file that could be created can also be finished.
 */
export const id3PrivateStateLimits = { create: 8 * 1024 * 1024, read: 16 * 1024 * 1024 };

export type Id3StateCrashPoint = 'before_write' | 'after_temp_fsync' | 'after_rename';

/** The server and the token that a state file belongs to, without revealing the token. */
export interface Id3StateBinding {
  apiFingerprint: string;
  credentialFingerprint: string;
}
export const id3Fingerprint = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const id3StateBinding = (api: string, token: string): Id3StateBinding => ({
  apiFingerprint: id3Fingerprint(['api', api]),
  credentialFingerprint: id3Fingerprint(['credential', token]),
});

export interface Id3StateCodes {
  /** The folder or the file can be reached by others, or is not a plain file. */
  private: string;
  invalid: string;
  exists: string;
  locked: string;
  capacity: string;
  /** The file belongs to another server or token. */
  binding: string;
}

const isClientFailure = (error: unknown) =>
  error instanceof Error && error.message.startsWith('client_failed:');
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;
/** A lock that an interrupted older version left empty is stale after this long. */
const emptyLockMs = 10_000;

/**
 * Keeps one kind of durable state in files that only this user can reach. Each write replaces the
 * whole file at once, so an interruption leaves the previous state or the next, never a part. A
 * change reads, decides and writes under one lock.
 */
export function createId3PrivateState<T extends Id3StateBinding>(options: {
  codes: Id3StateCodes;
  decode(value: unknown): T;
}) {
  const { codes, decode } = options;
  const fail = (code: string): never => {
    throw new Error(`client_failed:${code}`);
  };
  /** Runs file system work whose own failures all mean the same to the user. */
  function guarded<R>(code: string, work: () => R): R {
    try {
      return work();
    } catch (error) {
      if (isClientFailure(error)) throw error;
      return fail(code);
    }
  }
  const owned = (path: string) => {
    const stat = lstatSync(path);
    return !stat.isSymbolicLink() && stat.uid === process.getuid?.() ? stat : fail(codes.private);
  };

  function checkFolder(path: string) {
    if (!isAbsolute(path)) fail(codes.private);
    guarded(codes.private, () => {
      const stat = owned(dirname(path));
      if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700) fail(codes.private);
    });
  }
  const isPrivateFile = (stat: ReturnType<typeof owned>) =>
    stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o600;
  function readBytes(path: string): Buffer {
    checkFolder(path);
    return guarded(codes.private, () => {
      const stat = owned(path);
      if (!isPrivateFile(stat) || stat.size < 2 || stat.size > id3PrivateStateLimits.read)
        fail(codes.private);
      return readFileSync(path);
    });
  }
  function syncFolder(path: string) {
    const folder = openSync(dirname(path), 'r');
    try {
      fsyncSync(folder);
    } finally {
      closeSync(folder);
    }
  }
  function writeNew(path: string, bytes: string | Buffer) {
    const file = openSync(path, 'wx', 0o600);
    try {
      writeFileSync(file, bytes);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
  }
  function discard(path: string) {
    try {
      unlinkSync(path);
    } catch {
      // The state itself is intact, and the next write checks what was left here.
    }
  }

  const encode = (value: T, limit: number) => {
    decode(value);
    const bytes = JSON.stringify(value) + '\n';
    if (Buffer.byteLength(bytes) > limit) fail(codes.capacity);
    return bytes;
  };
  function replace(path: string, bytes: string | Buffer, crashAt?: Id3StateCrashPoint) {
    const temporary = path + '.tmp';
    const reach = (point: Id3StateCrashPoint) => {
      if (crashAt === point) fail(`injected_${point}`);
    };
    reach('before_write');
    try {
      if (!isPrivateFile(owned(temporary))) fail(codes.private);
      unlinkSync(temporary);
      syncFolder(path);
    } catch (error) {
      if (isClientFailure(error)) throw error;
      if (errno(error) !== 'ENOENT') fail(codes.private);
    }
    let created = false;
    try {
      writeNew(temporary, bytes);
      created = true;
      reach('after_temp_fsync');
      renameSync(temporary, path);
      created = false;
      reach('after_rename');
      syncFolder(path);
    } finally {
      if (created) discard(temporary);
    }
  }

  /** Whether the lock was left by a process that no longer runs. */
  function isAbandoned(lock: string): boolean {
    const stat = lstatSync(lock);
    if (
      stat.isSymbolicLink() ||
      !stat.isFile() ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.uid !== process.getuid?.()
    )
      return false;
    const text = readFileSync(lock, 'utf8').trim();
    if (!text) return Date.now() - stat.mtimeMs > emptyLockMs;
    const pid = Number(text);
    if (!Number.isSafeInteger(pid) || pid < 1) return false;
    try {
      process.kill(pid, 0);
      return false;
    } catch (error) {
      return errno(error) === 'ESRCH';
    }
  }
  /**
   * The lock gets its name only once it names its owner. Removing an abandoned lock is a turn of
   * its own: without it, a second process that saw the same dead owner could remove the lock that
   * the first one has just taken.
   */
  function acquire(lock: string, depth = 0): () => void {
    const claim = () => {
      const draft = `${lock}.${randomUUID()}`;
      writeNew(draft, String(process.pid) + '\n');
      try {
        linkSync(draft, lock);
        return true;
      } catch (error) {
        if (errno(error) !== 'EEXIST') throw error;
        return false;
      } finally {
        discard(draft);
      }
    };
    guarded(codes.locked, () => {
      if (claim()) return;
      if (depth > 1 || !isAbandoned(lock)) fail(codes.locked);
      const release = acquire(lock + '.takeover', depth + 1);
      try {
        // Another process may have finished its turn since the first look.
        if (!isAbandoned(lock)) fail(codes.locked);
        unlinkSync(lock);
        if (!claim()) fail(codes.locked);
      } finally {
        release();
      }
    });
    return () => guarded(codes.locked, () => unlinkSync(lock));
  }
  function locked<R>(path: string, work: () => R): R {
    checkFolder(path);
    const release = acquire(path + '.lock');
    try {
      return work();
    } finally {
      release();
    }
  }
  function createWith(path: string, build: () => string | Buffer) {
    locked(path, () => {
      let existing = true;
      try {
        lstatSync(path);
      } catch (error) {
        if (errno(error) !== 'ENOENT') fail(codes.private);
        existing = false;
      }
      if (existing) fail(codes.exists);
      const bytes = build();
      guarded(codes.private, () => replace(path, bytes));
    });
  }

  function read(path: string): T {
    const bytes = readBytes(path);
    return guarded(codes.invalid, () => decode(JSON.parse(bytes.toString('utf8'))));
  }
  return {
    read,
    /** `read` for a file that must belong to this server and token. */
    readFor(path: string, api: string, token: string): T {
      const value = read(path);
      const binding = id3StateBinding(api, token);
      if (
        value.apiFingerprint !== binding.apiFingerprint ||
        value.credentialFingerprint !== binding.credentialFingerprint
      )
        fail(codes.binding);
      return value;
    },
    /** `build` runs once the name is known to be free, so it may create files that belong to it. */
    create(path: string, build: () => T): T {
      let value!: T;
      createWith(path, () => {
        value = build();
        return encode(value, id3PrivateStateLimits.create);
      });
      return value;
    },
    /** `change` edits the state in place. When it returns false there is nothing to write. */
    update(path: string, change: (value: T) => void | false, crashAt?: Id3StateCrashPoint): T {
      return locked(path, () => {
        const value = read(path);
        if (change(value) !== false)
          replace(path, encode(value, id3PrivateStateLimits.read), crashAt);
        return value;
      });
    },
    /** Keeps the current bytes in another new file. Repeating it for the same bytes changes nothing. */
    keepCopy(path: string, copy: string) {
      checkFolder(copy);
      if (
        dirname(copy) !== dirname(path) ||
        ['', '.tmp', '.lock'].some((end) => path + end === copy)
      )
        fail(codes.private);
      const bytes = readBytes(path);
      try {
        createWith(copy, () => bytes);
      } catch (error) {
        if (!(error instanceof Error) || error.message !== `client_failed:${codes.exists}`)
          throw error;
      }
      if (!readBytes(copy).equals(bytes)) fail(codes.binding);
    },
    lock(path: string): () => void {
      checkFolder(path);
      return acquire(path + '.lock');
    },
  };
}
