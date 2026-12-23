import { describe, expect, it, vi } from 'vitest';
import { deferOnContention, retryOnContention } from '../src/storage/sqlite-contention.js';

const locked = () => {
  throw new Error('database is locked');
};

describe('SQLite contention', () => {
  it('leaves a contended turn for the next tick', async () => {
    expect(await deferOnContention(locked)).toBeUndefined();
    expect(await deferOnContention(async () => locked())).toBeUndefined();
    expect(await deferOnContention(() => true)).toBe(true);
  });

  it('surfaces every other failure', async () => {
    const broken = () => {
      throw new Error('no such table: worker_state');
    };
    await expect(deferOnContention(broken)).rejects.toThrow('no such table');
    await expect(retryOnContention(broken)).rejects.toThrow('no such table');
  });

  it('repeats a short write until the lock is released', async () => {
    const write = vi.fn(() => 'saved');
    write.mockImplementationOnce(locked).mockImplementationOnce(locked);
    expect(await retryOnContention(write, { waitMs: 1 })).toBe('saved');
    expect(write).toHaveBeenCalledTimes(3);
  });

  it('gives up on a lock that is never released', async () => {
    const write = vi.fn(locked);
    await expect(retryOnContention(write, { attempts: 3, waitMs: 1 })).rejects.toThrow(
      'database is locked',
    );
    expect(write).toHaveBeenCalledTimes(3);
  });
});
