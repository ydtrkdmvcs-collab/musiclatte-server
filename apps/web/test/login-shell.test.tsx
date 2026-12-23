// @vitest-environment jsdom
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType } from 'react';

async function moduleAt(path: string) {
  const file = resolve(`apps/web/src/${path}`);
  expect(existsSync(file), `${path} implementation`).toBe(true);
  return import(file);
}
const session = () => ({
  schemaVersion: 1,
  username: 'fixture-listener',
  authScheme: 'cookie',
  csrfToken: 'synthetic-csrf',
  expiresAt: Date.now() + 60000,
});
const capabilities = {
  schemaVersion: 1,
  instanceId: 'fixture',
  revision: 'one',
  features: {
    'music.browse': { supported: true, permission: 'allowed', availability: 'available' },
    'imports.youtube': { supported: true, permission: 'allowed', availability: 'available' },
  },
};
function createTestContext() {
  let signedIn = false;
  let failure = '';
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.includes('/api/v1/music/folders'))
      return Response.json({ schemaVersion: 1, folders: [] });
    if (url.endsWith('/capabilities')) return Response.json(capabilities);
    if (init?.method === 'POST') {
      if (failure) return Response.json({ error: { code: failure } }, { status: 401 });
      signedIn = true;
    }
    if (init?.method === 'DELETE') {
      signedIn = false;
      return new Response(null, { status: 204 });
    }
    return signedIn
      ? Response.json(session())
      : Response.json({ error: { code: 'unauthenticated' } }, { status: 401 });
  };
  return {
    fetcher,
    calls,
    fail: (value: string) => {
      failure = value;
    },
    signIn: () => {
      signedIn = true;
    },
  };
}
async function makeSUT(context = createTestContext(), base = '/') {
  const { Router } = (await moduleAt('app/Router.tsx')) as {
    Router: ComponentType<{ fetcher: typeof fetch; base: string; apiOrigin?: string }>;
  };
  return {
    context,
    view: render(<Router fetcher={context.fetcher} base={base} />),
    user: userEvent.setup(),
  };
}
beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});
describe('login shell', () => {
  /** One persistent preference group owns both controls before route content across navigation. */
  it('should keep language and theme together once above every authenticated page', async () => {
    localStorage.setItem('musiclatte.locale', 'en');
    const context = createTestContext();
    context.signIn();
    const { user } = await makeSUT(context);
    await screen.findByRole('heading', { name: 'All music' });

    function preferences() {
      const group = screen.getByRole('group', { name: 'Display preferences' });
      expect(within(group).getAllByRole('combobox')).toHaveLength(2);
      expect(screen.getAllByRole('combobox', { name: 'Language' })).toHaveLength(1);
      expect(screen.getAllByRole('combobox', { name: 'Theme' })).toHaveLength(1);
      expect(screen.getByRole('main').firstElementChild?.contains(group)).toBe(true);
      return group;
    }

    const group = preferences();
    await user.selectOptions(within(group).getByRole('combobox', { name: 'Theme' }), 'dark');
    await user.click(screen.getByRole('link', { name: 'Settings' }));
    await screen.findByRole('heading', { name: 'Settings' });
    expect(preferences()).toBe(group);
    expect(
      (within(group).getByRole('combobox', { name: 'Theme' }) as HTMLSelectElement).value,
    ).toBe('dark');
    await user.selectOptions(within(group).getByRole('combobox', { name: 'Language' }), 'ko');
    const korean = screen.getByRole('group', { name: '표시 설정' });
    expect(within(korean).getAllByRole('combobox')).toHaveLength(2);
    expect(screen.getAllByRole('combobox', { name: '언어' })).toHaveLength(1);
    expect(screen.getAllByRole('combobox', { name: '테마' })).toHaveLength(1);
    expect(screen.getByRole('heading', { name: '설정' })).toBeTruthy();
  });

  /** Theme stays available at the top through login, navigation, locale changes and remounts. */
  it('should persist the selected theme across the login and authenticated shell', async () => {
    localStorage.setItem('musiclatte.locale', 'en');
    const { user, view } = await makeSUT();
    await screen.findByLabelText('Username');
    const picker = screen.getByRole('combobox', { name: 'Theme' });
    expect(picker.closest('header')).not.toBeNull();
    expect((picker as HTMLSelectElement).value).toBe('light');
    await user.selectOptions(picker, 'dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(localStorage.getItem('musiclatte.theme')).toBe('dark');
    await user.type(screen.getByLabelText('Username'), 'fixture-listener');
    await user.type(screen.getByLabelText('Password'), 'synthetic-password');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await screen.findByRole('heading', { name: 'All music' });
    const authenticatedPicker = screen.getByRole('combobox', { name: 'Theme' });
    const main = screen.getByRole('main');
    expect(main.firstElementChild?.contains(authenticatedPicker)).toBe(true);
    expect((authenticatedPicker as HTMLSelectElement).value).toBe('dark');
    await user.click(screen.getByRole('link', { name: 'Settings' }));
    await screen.findByRole('heading', { name: 'Settings' });
    await user.selectOptions(screen.getByRole('combobox', { name: 'Language' }), 'ko');
    expect((screen.getByRole('combobox', { name: '테마' }) as HTMLSelectElement).value).toBe(
      'dark',
    );
    view.unmount();
    const next = await makeSUT();
    await screen.findByLabelText('사용자 이름');
    expect((screen.getByRole('combobox', { name: '테마' }) as HTMLSelectElement).value).toBe(
      'dark',
    );
    await next.user.selectOptions(screen.getByRole('combobox', { name: '테마' }), 'light');
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  /** Corrupt preferences and unavailable browser storage cannot block theme selection or login. */
  it('should recover invalid theme preferences and remain usable when storage is unavailable', async () => {
    localStorage.setItem('musiclatte.locale', 'en');
    localStorage.setItem('musiclatte.theme', 'invalid');
    const { user } = await makeSUT();
    await screen.findByLabelText('Username');
    const picker = screen.getByRole('combobox', { name: 'Theme' });
    expect((picker as HTMLSelectElement).value).toBe('light');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Unavailable', 'SecurityError');
    });
    await user.selectOptions(picker, 'dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    act(() => {
      window.dispatchEvent(
        new StorageEvent('storage', { key: 'musiclatte.theme', newValue: 'light' }),
      );
    });
    expect((picker as HTMLSelectElement).value).toBe('light');
    expect(document.documentElement.dataset.theme).toBe('light');
  });

  /** AppShell is the only owner of authenticated route outer gutters. */
  it('should own the desktop and narrow content gutters in the shell', () => {
    const css = readFileSync(resolve('apps/web/src/app/Shell.module.css'), 'utf8');
    const desktop = css.match(/^\.content\s*\{([^}]*)\}/m)?.[1];
    const narrowCss = css.slice(css.indexOf('@media (max-width: 48rem)'));
    const narrow = narrowCss.match(/\.content\s*\{([^}]*)\}/)?.[1];

    expect(desktop).toContain('padding: var(--space-6)');
    expect(narrow).toContain(
      'padding: var(--space-5) var(--space-4) calc(6rem + env(safe-area-inset-bottom))',
    );
  });

  /** Touch navigation retains the heading focus target while keyboard navigation can show its indicator. */
  it('should distinguish pointer and keyboard heading focus without removing the focus target', async () => {
    localStorage.setItem('musiclatte.locale', 'en');
    const context = createTestContext();
    context.signIn();
    const { user, view } = await makeSUT(context);
    await screen.findByRole('heading', { name: 'All music' });
    await user.click(screen.getByRole('link', { name: 'Settings' }));
    const settings = await screen.findByRole('heading', { name: 'Settings' });
    await waitFor(() => expect(document.activeElement).toBe(settings));
    expect(document.documentElement.dataset.pageHeadingInput).toBe('pointer');
    screen.getByRole('link', { name: 'Music' }).focus();
    await user.keyboard('{Enter}');
    const music = await screen.findByRole('heading', { name: 'All music' });
    await waitFor(() => expect(document.activeElement).toBe(music));
    expect(document.documentElement.dataset.pageHeadingInput).toBe('keyboard');
    await user.pointer({
      target: screen.getByRole('link', { name: 'Settings' }),
      keys: '[TouchA]',
    });
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Settings' })),
    );
    expect(document.documentElement.dataset.pageHeadingInput).toBe('pointer');
    view.unmount();
    expect(document.documentElement.hasAttribute('data-page-heading-input')).toBe(false);
  });

  /** A new cookie identity cannot inherit the previous account's capability snapshot. */
  it('should clear previous account capabilities when a new session cannot load its extensions', async () => {
    const { createSessionStore } = await moduleAt('auth/session-store.ts');
    let second = false;
    const store = createSessionStore({
      read: async () => session(),
      login: async () =>
        second ? { ...session(), username: 'second-fixture', csrfToken: 'second-csrf' } : session(),
      logout: async () => {},
      capabilities: async () => {
        if (second) throw new Error('offline');
        return capabilities;
      },
    });
    await store.login('fixture-listener', 'synthetic-password');
    expect(store.getSnapshot().capabilities).toEqual(capabilities);
    second = true;
    await store.login('second-fixture', 'synthetic-password');
    expect(store.getSnapshot().session?.username).toBe('second-fixture');
    expect(store.getSnapshot().capabilities).toBeNull();
    store.dispose();
  });

  /** Retry exposes a loading state and prevents duplicate recovery while the server is pending. */
  it('should show loading during recovery and return to login after an unauthenticated response', async () => {
    localStorage.setItem('musiclatte.locale', 'en');
    let attempts = 0;
    let finish!: (response: Response) => void;
    const context = createTestContext();
    context.fetcher = async () => {
      attempts++;
      if (attempts === 1) return new Response(null, { status: 503 });
      return new Promise<Response>((resolve) => {
        finish = resolve;
      });
    };
    const { user } = await makeSUT(context);
    await user.click(await screen.findByRole('button', { name: 'Try again' }));
    expect(screen.getByRole('status').textContent).toContain('Checking your session');
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    finish(Response.json({ error: { code: 'unauthenticated' } }, { status: 401 }));
    expect(await screen.findByLabelText('Username')).toBeTruthy();
  });

  /** Background session checks keep an in-progress login draft mounted and coalesce duplicate resume events. */
  it('should preserve login fields while a background session refresh is pending', async () => {
    localStorage.setItem('musiclatte.locale', 'en');
    const context = createTestContext();
    const original = context.fetcher;
    let sessionReads = 0;
    let finishBackground!: (response: Response) => void;
    context.fetcher = async (input, init) => {
      if (String(input).endsWith('/session') && init?.method === 'GET' && ++sessionReads > 1)
        return new Promise<Response>((resolve) => {
          finishBackground = resolve;
        });
      return original(input, init);
    };
    const { user } = await makeSUT(context);
    await user.type(await screen.findByLabelText('Username'), 'fixture-listener');
    await user.type(screen.getByLabelText('Password'), 'draft-password');

    act(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect((screen.getByLabelText('Username') as HTMLInputElement).value).toBe('fixture-listener');
    expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('draft-password');
    expect(sessionReads).toBe(2);
    finishBackground(Response.json({ error: { code: 'unauthenticated' } }, { status: 401 }));
    await waitFor(() => expect(sessionReads).toBe(2));
    expect((screen.getByLabelText('Username') as HTMLInputElement).value).toBe('fixture-listener');
    expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('draft-password');
  });

  /** The development shell renders the same account consumer as authenticated routes. */
  it('should render the music shell fixture with the production account consumer', async () => {
    const { ShellFixture } = await moduleAt('dev/ShellFixture.tsx');
    render(<ShellFixture />);
    expect(screen.getByRole('heading', { name: 'Music shell fixture' })).toBeTruthy();
    expect(screen.getByText('Page unavailable')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Current account' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Music' })).toBeTruthy();
  });

  /** Cookie transport keeps credentials in the request body and restores CSRF before logout. */
  it('should log in, switch locale, restore and log out through the cookie API', async () => {
    localStorage.setItem('musiclatte.locale', 'en');
    const { user, context, view } = await makeSUT();
    await user.type(await screen.findByLabelText('Username'), 'fixture-listener');
    await user.type(screen.getByLabelText('Password'), 'synthetic-password');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('heading', { name: 'All music' })).toBeTruthy();
    expect(window.location.pathname).toBe('/music');
    expect(screen.queryByRole('link', { name: /Playlist/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Imports' })).toBeTruthy();
    await user.click(screen.getByRole('link', { name: 'Settings' }));
    await user.selectOptions(screen.getByLabelText('Language'), 'ko');
    expect(await screen.findByRole('heading', { name: '설정' })).toBeTruthy();
    view.unmount();
    await makeSUT(context);
    expect(await screen.findByRole('heading', { name: '설정' })).toBeTruthy();
    await user.click(screen.getByRole('button', { name: '로그아웃' }));
    expect(await screen.findByLabelText('사용자 이름')).toBeTruthy();
    const post = context.calls.find((x) => x.init?.method === 'POST')!;
    expect(JSON.parse(String(post.init?.body))).toEqual({
      kind: 'password',
      username: 'fixture-listener',
      password: 'synthetic-password',
    });
    expect(post.init?.credentials).toBe('include');
    const logout = context.calls.find((x) => x.init?.method === 'DELETE')!;
    expect(new Headers(logout.init?.headers).get('X-CSRF-Token')).toBe('synthetic-csrf');
    expect(Object.keys(localStorage)).toEqual(['musiclatte.locale']);
  });
  /** Authentication errors are localized and return keyboard focus without retaining passwords. */
  it('should recover from wrong credentials and preserve username', async () => {
    localStorage.setItem('musiclatte.locale', 'en');
    const context = createTestContext();
    context.fail('unauthenticated');
    const { user } = await makeSUT(context);
    await user.type(await screen.findByLabelText('Username'), 'fixture-listener');
    await user.type(screen.getByLabelText('Password'), 'wrong');
    await user.keyboard('{Enter}');
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Check your username and password',
    );
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('Password')));
    expect((screen.getByLabelText('Password') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('Username') as HTMLInputElement).value).toBe('fixture-listener');
    context.fail('');
    await user.type(screen.getByLabelText('Password'), 'synthetic-password{Enter}');
    expect(await screen.findByRole('heading', { name: 'All music' })).toBeTruthy();
  });
  /** Unsafe, encoded and unimplemented return paths never become navigation targets. */
  it('should allow only implemented relative return paths within the SPA base', async () => {
    const { safeReturnPath } = await moduleAt('auth/guards.ts');
    for (const path of [
      'https://evil.test',
      '//evil.test',
      '/\\evil.test',
      '/%2f%2fevil.test',
      '/api/v1/session',
      '/settings/../music',
      '/settings?returnTo=//evil.test',
    ])
      expect(safeReturnPath(path, '/')).toBe('/music');
    expect(safeReturnPath('/latte/settings', '/latte/')).toBe('/latte/settings');
    expect(safeReturnPath('/settings', '/latte/')).toBe('/latte/music');
  });
  /** An expired session returns to the listening or mix page it interrupted. */
  it.each([
    'music/history',
    'music/top',
    'music/mixes',
    'music/mixes/3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  ])('should restore %s after authentication', async (page) => {
    const { safeReturnPath } = await moduleAt('auth/guards.ts');
    for (const base of ['/', '/latte/']) {
      expect(safeReturnPath(`${base}${page}`, base)).toBe(`${base}${page}`);
      expect(safeReturnPath(`${base}${page}?returnTo=//evil.test`, base)).toBe(`${base}music`);
    }
    expect(safeReturnPath(`/${page}/../../api`, '/')).toBe('/music');
  });
  /** Private extension outages preserve the authenticated account and standard profile. */
  it('should retain session when capabilities are unavailable and hide unimplemented entries', async () => {
    localStorage.setItem('musiclatte.locale', 'en');
    const context = createTestContext();
    context.signIn();
    const original = context.fetcher;
    context.fetcher = async (url, init) =>
      String(url).endsWith('/capabilities')
        ? new Response(null, { status: 503 })
        : original(url, init);
    await makeSUT(context);
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeTruthy();
    expect(screen.getByText('fixture-listener')).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Music|Import|Playlist/ })).toBeNull();
  });
  /** A restored cookie session recovers its product menu after a transient capability outage. */
  it('should automatically retry capabilities after restoring an existing session', async () => {
    vi.useFakeTimers();
    try {
      const { createSessionStore } = await moduleAt('auth/session-store.ts');
      let capabilityReads = 0;
      const store = createSessionStore({
        read: async () => session(),
        login: async () => session(),
        logout: async () => {},
        capabilities: async () => {
          if (++capabilityReads === 1) throw new Error('temporary capability outage');
          return capabilities;
        },
      });

      await store.restore();
      expect(store.getSnapshot()).toMatchObject({
        status: 'signed-in',
        capabilities: null,
        capabilityUnavailable: true,
      });
      await vi.advanceTimersByTimeAsync(1000);
      expect(store.getSnapshot()).toMatchObject({
        status: 'signed-in',
        capabilities,
        capabilityUnavailable: false,
      });
      expect(capabilityReads).toBe(2);
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  /** Persistent capability outages stop after the bounded retries without discarding the session. */
  it('should retain manual recovery after bounded capability retries are exhausted', async () => {
    vi.useFakeTimers();
    try {
      const { createSessionStore } = await moduleAt('auth/session-store.ts');
      const capabilitiesRead = vi.fn(async () => {
        throw new Error('persistent capability outage');
      });
      const store = createSessionStore({
        read: async () => session(),
        login: async () => session(),
        logout: async () => {},
        capabilities: capabilitiesRead,
      });

      await store.restore();
      await vi.advanceTimersByTimeAsync(30000);
      expect(capabilitiesRead).toHaveBeenCalledTimes(4);
      expect(store.getSnapshot()).toMatchObject({
        status: 'signed-in',
        capabilities: null,
        capabilityUnavailable: true,
      });
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  /** Direct unsupported routes show a scoped recovery page, never an unfinished feature. */
  it('should guard direct routes and preserve the SPA mount base', async () => {
    localStorage.setItem('musiclatte.locale', 'en');
    window.history.replaceState(null, '', '/latte/engine');
    const context = createTestContext();
    context.signIn();
    const { user } = await makeSUT(context, '/latte/');
    expect(await screen.findByRole('heading', { name: 'Page unavailable' })).toBeTruthy();
    await user.click(screen.getByRole('link', { name: 'Back to settings' }));
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeTruthy();
    expect(window.location.pathname).toBe('/latte/settings');
  });
  /** Feature decisions distinguish denied, unsupported and uncertain availability. */
  it('should distinguish why the server does not offer a feature', async () => {
    const { availableEntries, featureState } = await moduleAt('capabilities/client-features.ts');
    expect(
      featureState({ supported: false, permission: 'allowed', availability: 'available' }),
    ).toBe('unsupported');
    expect(featureState({ supported: true, permission: 'denied', availability: 'available' })).toBe(
      'denied',
    );
    expect(
      featureState({
        supported: true,
        permission: 'allowed',
        availability: 'temporarily_unavailable',
      }),
    ).toBe('unavailable');
    expect(featureState(undefined)).toBe('unknown');
    // Organizing files is done with an access token, so an account never gets an entry for it.
    const available = { supported: true, permission: 'allowed', availability: 'available' };
    expect(
      availableEntries({
        ...capabilities,
        features: { 'metadata.organization': available, 'metadata.write': available },
      }),
    ).toEqual(['metadata.write']);
  });
  /** A late session or capability response cannot resurrect a logged-out account. */
  it('should ignore stale requests after logout', async () => {
    const { createSessionStore } = await moduleAt('auth/session-store.ts');
    let resolveRead!: (value: unknown) => void;
    const client = {
      read: () =>
        new Promise((resolve) => {
          resolveRead = resolve;
        }),
      logout: async () => {},
      login: async () => session(),
      capabilities: async () => capabilities,
    };
    const store = createSessionStore(client);
    await store.login('fixture-listener', 'synthetic-password');
    const pending = store.restore();
    await store.logout();
    resolveRead(session());
    await pending;
    expect(store.getSnapshot().session).toBeNull();
    expect(store.getSnapshot().status).toBe('signed-out');
    store.dispose();
  });
  /** Absolute expiration clears the UI and produces a localized reauthentication path. */
  it('should expire the session without waiting for another API request', async () => {
    const { createSessionStore } = await moduleAt('auth/session-store.ts');
    vi.useFakeTimers();
    try {
      const store = createSessionStore({
        read: async () => ({ ...session(), expiresAt: Date.now() + 1000 }),
        login: async () => session(),
        logout: async () => {},
        capabilities: async () => capabilities,
      });
      await store.restore();
      await vi.advanceTimersByTimeAsync(1001);
      expect(store.getSnapshot().session).toBeNull();
      expect(store.getSnapshot().reason).toBe('expired');
      store.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  /** Failed logout keeps a recovery path because the HttpOnly cookie might still be valid. */
  it('should retain the account when logout fails and recover CSRF on retry', async () => {
    const { createSessionStore } = await moduleAt('auth/session-store.ts');
    const { ApiError } = await moduleAt('auth/client.ts');
    let fails = true;
    const store = createSessionStore({
      read: async () => session(),
      login: async () => session(),
      logout: async () => {
        if (fails) throw new ApiError('csrf_rejected');
      },
      capabilities: async () => capabilities,
    });
    await store.restore();
    await store.logout();
    expect(store.getSnapshot().session?.username).toBe('fixture-listener');
    expect(store.getSnapshot().error).toBe('csrf_rejected');
    fails = false;
    await store.logout();
    expect(store.getSnapshot().session).toBeNull();
    store.dispose();
  });
  /** Locale preference wins over browser language; blocked storage remains usable. */
  it('should resolve locale safely and preserve translation completeness', async () => {
    const { resolveLocale } = await moduleAt('i18n/locale.ts');
    expect(resolveLocale('en', ['ko-KR'])).toBe('en');
    expect(resolveLocale(null, ['ko-KR', 'en'])).toBe('ko');
    expect(resolveLocale('invalid', ['fr', 'en-US'])).toBe('en');
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    await makeSUT();
    expect(await screen.findByRole('button', { name: /Sign in|로그인/ })).toBeTruthy();
  });
  /** Cross-origin API configuration never changes the origin-root session path. */
  it('should validate cookie response and sanitize raw server errors', async () => {
    const { createSessionClient, ApiError } = await moduleAt('auth/client.ts');
    let observed = '';
    const client = createSessionClient({
      apiOrigin: 'https://api.example.test',
      fetcher: async (url: string) => {
        observed = url;
        return Response.json({
          ...session(),
          authScheme: 'bearer',
          accessToken: 'must-not-consume',
        });
      },
    });
    await expect(client.read()).rejects.toBeInstanceOf(ApiError);
    expect(observed).toBe('https://api.example.test/api/v1/session');
  });
});
