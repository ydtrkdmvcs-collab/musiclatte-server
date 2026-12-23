import { setTimeout as delay } from 'node:timers/promises';

const transientMessages = ['database is locked', 'database_is_locked', 'SQLITE_BUSY'];

export function transientSqliteContention(value: unknown): boolean {
  const message = value instanceof Error ? value.message : typeof value === 'string' ? value : '';
  return transientMessages.some((candidate) => message.includes(candidate));
}

/**
 * Runs one turn of a worker loop. A turn that met another process's write lock is skipped
 * (`undefined`) and repeated by the next tick; every other failure ends the loop.
 */
export async function deferOnContention<T>(turn: () => T | Promise<T>): Promise<T | undefined> {
  try {
    return await turn();
  } catch (error) {
    if (transientSqliteContention(error)) return undefined;
    throw error;
  }
}

/**
 * Repeats one short transaction that must not be lost. It waits between attempts without blocking
 * the event loop. Only for work that a rolled-back attempt leaves untouched.
 */
export async function retryOnContention<T>(
  write: () => T,
  { attempts = 50, waitMs = 100 }: { attempts?: number; waitMs?: number } = {},
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return write();
    } catch (error) {
      if (!transientSqliteContention(error) || attempt >= attempts) throw error;
    }
    await delay(waitMs);
  }
}
