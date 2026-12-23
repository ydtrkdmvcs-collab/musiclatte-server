import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { ManagementDatabase } from '../storage/database.js';
import { createLibraryFileOccupancy } from '../storage/library-file-occupancy.js';

export interface MediaFenceOptions {
  root: string;
  python: string;
  helperPath: string;
  timeoutMs: number;
}
type FencePurpose = 'verify' | 'publish' | 'recover';
export interface HeldMediaFence {
  fileIdentity: string;
  nonce: string;
  pid: number;
  validate(): Promise<void>;
  assertHeld(): void;
  release(): Promise<void>;
  kill(): void;
  closed: Promise<void>;
}
export function mediaFenceRoot(root: string) {
  if (!isAbsolute(root) || root === '/' || realpathSync(root) !== root)
    throw new Error('invalid_fence');
  const stat = lstatSync(root, { bigint: true });
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    Number(stat.mode) & 0o077 ||
    Number(stat.uid) !== process.getuid?.()
  )
    throw new Error('invalid_fence');
  return { device: String(stat.dev), inode: String(stat.ino) };
}
export function createMediaFence(options: MediaFenceOptions) {
  const rootIdentity = mediaFenceRoot(options.root);
  if (
    ![options.python, options.helperPath].every(isAbsolute) ||
    !Number.isSafeInteger(options.timeoutMs) ||
    options.timeoutMs < 1 ||
    options.timeoutMs > 60000
  )
    throw new Error('invalid_fence');
  async function acquire(fileIdentity: string, purpose: FencePurpose): Promise<HeldMediaFence> {
    if (!/^[a-f0-9]{64}$/.test(fileIdentity)) throw new Error('invalid_fence');
    const nonce = randomUUID();
    const child = spawn(options.python, ['-I', '-B', options.helperPath], {
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let failed: Error | undefined;
    let held = false;
    let released = false;
    let count = 0;
    let buffer = '';
    let pending: { stage: string; resolve(): void; reject(error: Error): void } | undefined;
    const kill = () => {
      child.kill('SIGKILL');
    };
    function fail(code: string) {
      failed ??= new Error(code);
      held = false;
      pending?.reject(failed);
      pending = undefined;
      kill();
    }
    const timer = setTimeout(() => fail('fence_lost'), options.timeoutMs);
    const closed = new Promise<void>((resolve) => {
      child.on('close', () => {
        clearTimeout(timer);
        held = false;
        if (!released) fail('fence_lost');
        resolve();
      });
    });
    child.on('error', () => fail('fence_lost'));
    child.stdin.on('error', () => fail('fence_lost'));
    child.stderr.on('data', (data: Buffer) => {
      count += data.length;
      if (count > 65536) fail('fence_lost');
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (data: string) => {
      count += Buffer.byteLength(data);
      buffer += data;
      if (count > 65536 || buffer.length > 4096) {
        fail('fence_lost');
        return;
      }
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        try {
          const value = JSON.parse(line) as { stage?: string; nonce?: string; error?: string };
          if (value.error) {
            fail(
              ['file_busy', 'permission_changed', 'invalid_fence'].includes(value.error)
                ? value.error
                : 'fence_lost',
            );
            return;
          }
          if (!pending || value.stage !== pending.stage || value.nonce !== nonce) throw new Error();
          if (value.stage === 'held') held = true;
          if (value.stage === 'released') {
            released = true;
            held = false;
          }
          pending.resolve();
          pending = undefined;
        } catch {
          fail('fence_lost');
        }
      }
    });
    const wait = (stage: string) =>
      new Promise<void>((resolve, reject) => {
        if (failed) reject(failed);
        else if (pending) reject(new Error('fence_busy'));
        else pending = { stage, resolve, reject };
      });
    const ready = wait('held');
    child.stdin.write(
      JSON.stringify({ root: options.root, rootIdentity, fileIdentity, nonce, purpose }) + '\n',
    );
    try {
      await ready;
    } catch (error) {
      await closed;
      throw error;
    }
    function assertHeld() {
      if (!held || failed || child.exitCode !== null || child.signalCode !== null || !child.pid)
        throw new Error('fence_lost');
      try {
        process.kill(child.pid, 0);
      } catch {
        throw new Error('fence_lost');
      }
    }
    return {
      fileIdentity,
      nonce,
      pid: child.pid!,
      closed,
      kill,
      assertHeld,
      async validate() {
        assertHeld();
        const done = wait('validated');
        child.stdin.write(JSON.stringify({ ack: 'validate', nonce }) + '\n');
        await done;
        assertHeld();
      },
      async release() {
        if (released) return;
        assertHeld();
        const done = wait('released');
        child.stdin.write(JSON.stringify({ ack: 'release', nonce }) + '\n');
        await done;
        child.stdin.end();
        await closed;
      },
    };
  }
  /**
   * Holds every fence `work` asks for until it settles. What `work` returned is already recorded,
   * so a fence lost while letting go cannot turn that success into a failure.
   */
  async function withHeldFences<T>(
    purpose: FencePurpose,
    work: (hold: (identity: string) => Promise<HeldMediaFence>) => Promise<T>,
  ): Promise<T> {
    const held: HeldMediaFence[] = [];
    try {
      const result = await work(async (identity) => {
        const lock = await fence.acquire(identity, purpose);
        held.push(lock);
        return lock;
      });
      await Promise.allSettled(held.map((lock) => lock.release()));
      return result;
    } finally {
      for (const lock of held) lock.kill();
      await Promise.all(held.map((lock) => lock.closed));
    }
  }
  const fence = {
    acquire,
    rootIdentity,
    withHeldFences,
    withMediaFence: <T>(
      identity: string,
      purpose: FencePurpose,
      work: (held: HeldMediaFence) => Promise<T>,
    ): Promise<T> => withHeldFences(purpose, async (hold) => work(await hold(identity))),
  };
  return fence;
}
/**
 * Acquire a set in canonical identity order so opposite caller order cannot deadlock. The caller
 * records the result afterwards, so losing a fence before the end fails the whole operation.
 */
export function withMediaFences<T>(
  fence: ReturnType<typeof createMediaFence>,
  identities: readonly string[],
  purpose: FencePurpose,
  work: (held: readonly HeldMediaFence[]) => Promise<T>,
): Promise<T> {
  return fence.withHeldFences(purpose, async (hold) => {
    const held: HeldMediaFence[] = [];
    for (const identity of [...new Set(identities)].sort()) held.push(await hold(identity));
    const result = await work(held);
    for (const lock of held) await lock.validate();
    return result;
  });
}
export interface PublicationFence {
  fileIdentity: string;
  generation: number;
  owner: string;
}
/** Generation checks are transaction-local; OS ownership is acquired before calling begin. */
export function createMediaPublicationLedger(database: ManagementDatabase, clock: () => number) {
  const db = database.connection;
  const atomic = <T>(work: () => T): T => (db.isTransaction ? work() : database.transaction(work));
  function validate(fence: PublicationFence) {
    const row = db
      .prepare('SELECT generation,owner FROM media_publications WHERE file_identity=?')
      .get(fence.fileIdentity);
    if (row?.generation !== fence.generation || row.owner !== fence.owner)
      throw new Error('fence_lost');
  }
  return {
    begin(fileIdentity: string, owner: string): PublicationFence {
      return atomic(() => {
        db.prepare(
          'INSERT INTO media_publications(file_identity,generation,owner,dirty,updated_at) VALUES(?,1,?,0,?) ON CONFLICT(file_identity) DO UPDATE SET generation=generation+1,owner=excluded.owner,updated_at=excluded.updated_at',
        ).run(fileIdentity, owner, clock());
        return {
          fileIdentity,
          owner,
          generation: Number(
            db
              .prepare('SELECT generation FROM media_publications WHERE file_identity=?')
              .get(fileIdentity)!.generation,
          ),
        };
      });
    },
    validate,
    dirty(fence: PublicationFence, publicationId: string) {
      atomic(() => {
        validate(fence);
        db.prepare(
          'UPDATE media_publications SET dirty=1,publication_id=?,updated_at=? WHERE file_identity=?',
        ).run(publicationId, clock(), fence.fileIdentity);
        db.prepare("UPDATE curation_tracks SET validation='pending' WHERE file_identity=?").run(
          fence.fileIdentity,
        );
      });
    },
    recordMediaPublication(fence: PublicationFence, digest: string) {
      atomic(() => {
        validate(fence);
        if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('invalid_metadata_digest');
        db.prepare('UPDATE media_publications SET digest=?,updated_at=? WHERE file_identity=?').run(
          digest,
          clock(),
          fence.fileIdentity,
        );
        // Remain dirty until fresh inventory has verified fields/audio and current binding.
      });
    },
    reconcile(fence: PublicationFence) {
      atomic(() => {
        validate(fence);
        db.prepare('UPDATE media_publications SET dirty=0,updated_at=? WHERE file_identity=?').run(
          clock(),
          fence.fileIdentity,
        );
      });
    },
    assertAvailable: createLibraryFileOccupancy(db, clock).assertAvailable,
  };
}
