import type { CapabilitiesResponse } from '@musiclatte/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { CookieSession, SessionClient } from '../src/auth/client';
import { createSessionStore } from '../src/auth/session-store';

const session = (username = 'demo-user'): CookieSession => ({
  schemaVersion: 1,
  authScheme: 'cookie',
  username,
  csrfToken: 'fixture-csrf',
  expiresAt: Date.now() + 3_600_000,
});
const answer = (status: number) => new Response('{}', { status });

function makeSUT() {
  const pending: ((response: Response) => void)[] = [];
  const fetcher = vi.fn<typeof fetch>(() => new Promise((resolve) => pending.push(resolve)));
  const client: SessionClient = {
    read: async () => session(),
    login: async (username) => session(username),
    logout: async () => {},
    capabilities: async () => ({}) as CapabilitiesResponse,
  };
  const store = createSessionStore(client, fetcher);
  return { store, fetcher, pending };
}

describe('session-bound requests', () => {
  it('should end the current session when one of its requests is unauthenticated', async () => {
    const s = makeSUT();
    await s.store.login('demo-user', 'synthetic-password');
    const init = { method: 'POST' };
    const request = s.store.fetcher('/api/v1/fixture', init);
    expect(s.fetcher).toHaveBeenCalledWith('/api/v1/fixture', init);
    s.pending[0]!(answer(401));
    expect((await request).status).toBe(401);
    expect(s.store.getSnapshot()).toMatchObject({
      status: 'signed-out',
      session: null,
      reason: 'expired',
    });
  });

  it.each([200, 403, 503])('should keep the session after a %i answer', async (status) => {
    const s = makeSUT();
    await s.store.login('demo-user', 'synthetic-password');
    const request = s.store.fetcher('/api/v1/fixture');
    s.pending[0]!(answer(status));
    await request;
    expect(s.store.getSnapshot().status).toBe('signed-in');
  });

  /** A slow request of the last session says nothing about the one that replaced it. */
  it.each(['demo-user', 'other-user'])(
    'should ignore a late 401 after signing in again as %s',
    async (next) => {
      const s = makeSUT();
      await s.store.login('demo-user', 'synthetic-password');
      const late = s.store.fetcher('/api/v1/fixture');
      await s.store.logout();
      await s.store.login(next, 'synthetic-password');
      s.pending[0]!(answer(401));
      await late;
      expect(s.store.getSnapshot()).toMatchObject({
        status: 'signed-in',
        session: { username: next },
      });
    },
  );

  it('should ignore the answer to an abandoned request', async () => {
    const s = makeSUT();
    await s.store.login('demo-user', 'synthetic-password');
    const controller = new AbortController();
    const request = s.store.fetcher('/api/v1/fixture', { signal: controller.signal });
    controller.abort();
    s.pending[0]!(answer(401));
    await request;
    expect(s.store.getSnapshot().status).toBe('signed-in');
  });

  it('should not report an expiry after an explicit sign-out', async () => {
    const s = makeSUT();
    await s.store.login('demo-user', 'synthetic-password');
    const late = s.store.fetcher('/api/v1/fixture');
    await s.store.logout();
    s.pending[0]!(answer(401));
    await late;
    expect(s.store.getSnapshot()).toMatchObject({ status: 'signed-out', reason: null });
  });

  it('should still count a request sent before the same session was refreshed', async () => {
    const s = makeSUT();
    await s.store.login('demo-user', 'synthetic-password');
    const request = s.store.fetcher('/api/v1/fixture');
    await s.store.restore({ background: true });
    s.pending[0]!(answer(401));
    await request;
    expect(s.store.getSnapshot().reason).toBe('expired');
  });
});
