// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Router } from '../src/app/Router';
import { createCurationUIFixture } from '../../../tools/verification/curation-ui-fixture';

const available = { supported: true, permission: 'allowed', availability: 'available' };
const outage = { ...available, availability: 'temporarily_unavailable' };
const denied = { ...available, permission: 'denied' };
const savedMix = {
  id: '738cf965-b8e3-41a0-876c-87c1804f2e69',
  name: 'Evening',
  conditions: { size: 50 },
  revision: 1,
  createdAt: '2026-09-09T00:00:00Z',
  updatedAt: '2026-09-09T00:00:00Z',
};

class Audio extends EventTarget {
  src = '';
  currentTime = 0;
  duration = 180;
  volume = 1;
  paused = true;
  ended = false;
  error = null;
  load = vi.fn();
  pause = vi.fn();
  play = vi.fn(async () => {});
}

/** The real Router with a server whose account, instance and features a test can change. */
function open(path: string) {
  const curation = createCurationUIFixture();
  const server = {
    username: 'demo-user',
    instanceId: 'demo-instance',
    features: {
      'music.browse': available,
      'mixes.saved': available,
      'metadata.write': { ...available, formats: ['mp3'], fields: ['title'] },
      'metadata.lyrics.write': { ...available, formats: ['mp3'], fields: ['lyrics'] },
      'metadata.curation': available,
      'imports.youtube': available,
      'library.randomSongs': available,
    } as Record<string, object>,
    genresFail: false,
    mixesFail: false,
    importsFail: false,
  };
  const calls: { path: string; search: string; method: string }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    calls.push({ path: url.pathname, search: url.search, method: init?.method ?? 'GET' });
    if (url.pathname === '/api/v1/session')
      return Response.json({
        schemaVersion: 1,
        authScheme: 'cookie',
        username: server.username,
        csrfToken: `csrf-${server.username}`,
        expiresAt: Date.now() + 3600000,
      });
    if (url.pathname === '/api/v1/capabilities')
      return Response.json({
        schemaVersion: 1,
        instanceId: server.instanceId,
        // Like the server, the revision covers every feature state.
        revision: JSON.stringify([server.instanceId, server.username, server.features]),
        features: server.features,
      });
    if (url.pathname.endsWith('/genres'))
      return server.genresFail
        ? Response.json({ error: { code: 'upstream_unavailable' } }, { status: 503 })
        : Response.json({ schemaVersion: 1, genres: [] });
    if (url.pathname.endsWith('/folders')) return Response.json({ schemaVersion: 1, folders: [] });
    if (
      (server.mixesFail && url.pathname.startsWith('/api/v1/mixes')) ||
      (server.importsFail && url.pathname === '/api/v1/imports')
    )
      return Response.json({ error: { code: 'upstream_unavailable' } }, { status: 503 });
    if (url.pathname === '/api/v1/mixes')
      return Response.json({ schemaVersion: 1, mixes: [], nextCursor: null });
    if (url.pathname === `/api/v1/mixes/${savedMix.id}`)
      return Response.json({ schemaVersion: 1, mix: savedMix });
    if (url.pathname === '/api/v1/imports')
      return Response.json({
        schemaVersion: 1,
        jobs: [],
        libraries: [{ id: 'music' }],
        nextCursor: null,
      });
    return curation.fetcher(input, init);
  };
  window.history.replaceState(null, '', path);
  render(<Router fetcher={fetcher} audioFactory={() => new Audio()} />);
  const count = (suffix: string) => calls.filter((call) => call.path.endsWith(suffix)).length;
  /** Returning to the window re-reads the session and its features. */
  async function refocus() {
    const before = count('/capabilities');
    act(() => void window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(count('/capabilities')).toBe(before + 1));
    await act(async () => {});
  }
  return { server, calls, count, refocus, user: userEvent.setup() };
}

beforeEach(() => {
  localStorage.setItem('musiclatte.locale', 'en');
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

const format = () => screen.findByRole('combobox', { name: 'File format' });
const mixName = () => screen.findByRole('textbox', { name: 'Mix name' });
const importLinks = () => screen.findByRole('textbox', { name: 'YouTube links' });
const screens = [
  {
    name: 'curation filter',
    path: '/music/curation',
    feature: 'metadata.curation',
    field: format,
    value: 'unsupported',
    empty: '',
    blocked: 'Refresh list',
  },
  {
    name: 'unsaved mix',
    path: '/music/mixes',
    feature: 'mixes.saved',
    field: mixName,
    value: 'Unsaved evening',
    empty: '',
    blocked: 'Save conditions',
  },
  {
    name: 'edited saved mix',
    path: `/music/mixes/${savedMix.id}`,
    feature: 'mixes.saved',
    field: mixName,
    value: 'Unsaved evening',
    empty: 'Evening',
    blocked: 'Save conditions',
  },
  {
    name: 'import links',
    path: '/imports',
    feature: 'imports.youtube',
    field: importLinks,
    value: 'https://youtu.be/abcdefghijk',
    empty: '',
    blocked: 'Import links',
  },
];

describe.each(screens)('$name', ({ path, feature, field, value, empty, blocked }) => {
  async function filled() {
    const c = open(path);
    const input = (await field()) as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe(empty));
    fireEvent.change(input, { target: { value } });
    return { ...c, input };
  }

  /** Worker states and the live random check change the revision without changing the account. */
  it('should survive an unrelated feature change', async () => {
    const c = await filled();
    c.server.features['library.randomSongs'] = outage;
    c.server.features['engine.manage'] = outage;
    await c.refocus();
    expect(await field()).toBe(c.input);
    expect(c.input.value).toBe(value);
  });

  it('should stay on screen and only stop its actions while its own feature is away', async () => {
    const c = await filled();
    c.server.features[feature] = outage;
    await c.refocus();
    expect(await field()).toBe(c.input);
    expect(c.input.value).toBe(value);
    expect(screen.getByRole('button', { name: blocked })).toHaveProperty('disabled', true);
    expect(screen.getByRole('alert').textContent).toMatch(/unavailable/i);
    c.server.features[feature] = available;
    await c.user.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(await field()).toBe(c.input);
    expect(c.input.value).toBe(value);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: blocked })).toHaveProperty('disabled', false),
    );
  });

  it('should close when permission is lost and start empty afterwards', async () => {
    const c = await filled();
    c.server.features[feature] = denied;
    await c.refocus();
    await waitFor(() => expect(c.input.isConnected).toBe(false));
    c.server.features[feature] = available;
    await c.refocus();
    const next = (await field()) as HTMLInputElement;
    await waitFor(() => expect(next.value).toBe(empty));
  });

  it.each(['username', 'instanceId'] as const)('should not survive a new %s', async (key) => {
    const c = await filled();
    c.server[key] = 'another';
    await c.refocus();
    await waitFor(() => expect(c.input.isConnected).toBe(false));
    const next = (await field()) as HTMLInputElement;
    await waitFor(() => expect(next.value).toBe(empty));
  });

  /** A screen kept for one account must not be kept open for the account that replaced it. */
  it('should not keep the screen for an account that has not opened it', async () => {
    const c = await filled();
    c.server.username = 'another';
    c.server.features[feature] = outage;
    await c.refocus();
    await screen.findByText('another');
    await waitFor(() => expect(c.input.isConnected).toBe(false));
    expect(screen.queryByDisplayValue(value)).toBeNull();
    expect(screen.queryByRole('button', { name: blocked })).toBeNull();
  });
});

/** Reading again is limited to what the outage actually prevented. */
it('should read mix choices again after an outage without replacing edits', async () => {
  const c = open(`/music/mixes/${savedMix.id}`);
  c.server.genresFail = true;
  const name = (await mixName()) as HTMLInputElement;
  await screen.findByText(/Could not load folders or genres|options/i);
  fireEvent.change(name, { target: { value: 'Edited' } });
  c.server.features['mixes.saved'] = outage;
  await c.refocus();
  c.server.genresFail = false;
  c.server.features['mixes.saved'] = available;
  const mixReads = c.count(savedMix.id);
  await c.refocus();
  await waitFor(() =>
    expect(screen.getByRole('combobox', { name: 'Genre' })).toHaveProperty('disabled', false),
  );
  expect(c.count(savedMix.id)).toBe(mixReads);
  expect(name.value).toBe('Edited');
});

it('should read a saved mix again after an outage when the first read failed', async () => {
  const c = open('/settings');
  await screen.findByRole('heading', { name: 'Settings' });
  c.server.mixesFail = true;
  act(() => {
    window.history.pushState(null, '', `/music/mixes/${savedMix.id}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await mixName();
  await screen.findByRole('alert');
  c.server.features['mixes.saved'] = outage;
  await c.refocus();
  c.server.mixesFail = false;
  c.server.features['mixes.saved'] = available;
  await c.refocus();
  expect(await screen.findByDisplayValue('Evening')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('should read the import list again when the outage ends without a window focus', async () => {
  const c = open('/settings');
  await screen.findByRole('heading', { name: 'Settings' });
  c.server.importsFail = true;
  act(() => {
    window.history.pushState(null, '', '/imports');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await importLinks();
  await screen.findByRole('alert');
  c.server.features['imports.youtube'] = outage;
  await c.refocus();
  c.server.importsFail = false;
  c.server.features['imports.youtube'] = available;
  await c.user.click(screen.getAllByRole('button', { name: 'Try again' })[0]!);
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  await waitFor(() =>
    expect(screen.getByRole('button', { name: 'Import links' })).toHaveProperty('disabled', false),
  );
});

/** Only losing permission may take an edit away; an outage just postpones saving it. */
it('should keep an open editor through a metadata outage and close it without permission', async () => {
  const c = open('/music/curation');
  await c.user.click(
    await screen.findByRole('button', { name: /^Music information: Evening in the studio — / }),
  );
  await c.user.click(await screen.findByRole('button', { name: 'Edit music information' }));
  const dialog = await screen.findByRole('dialog');
  const title = within(dialog).getByRole('textbox', { name: 'Title' });
  fireEvent.change(title, { target: { value: 'Edited title' } });
  const editing = c.server.features['metadata.write']!;
  const review = () => within(dialog).getByRole('button', { name: 'Review changes' });

  // The server derives both from the same worker, so they go away together.
  const lyrics = c.server.features['metadata.lyrics.write']!;
  c.server.features['metadata.write'] = { ...editing, availability: 'temporarily_unavailable' };
  c.server.features['metadata.lyrics.write'] = {
    ...lyrics,
    availability: 'temporarily_unavailable',
  };
  const lyricsHeading = within(dialog).getByRole('heading', { name: 'Lyrics' });
  await c.refocus();
  expect(lyricsHeading.isConnected).toBe(true);
  expect(screen.getByDisplayValue('Edited title')).toBe(title);
  expect(review()).toHaveProperty('disabled', true);
  c.server.features['metadata.write'] = editing;
  c.server.features['metadata.lyrics.write'] = lyrics;
  await c.refocus();
  expect(screen.getByDisplayValue('Edited title')).toBe(title);
  expect(review()).toHaveProperty('disabled', false);

  c.server.features['metadata.write'] = { ...editing, permission: 'denied' };
  await c.refocus();
  await waitFor(() => expect(screen.queryByDisplayValue('Edited title')).toBeNull());
});

/** The change feed belongs to the account; restarting it would also drop an open editor. */
it('should keep the metadata feed and an open editor through an unrelated feature change', async () => {
  const c = open('/music/curation');
  await c.user.click(
    await screen.findByRole('button', { name: /^Music information: Evening in the studio — / }),
  );
  await c.user.click(await screen.findByRole('button', { name: 'Edit music information' }));
  const dialog = await screen.findByRole('dialog');
  const title = within(dialog).getByRole('textbox', { name: 'Title' });
  fireEvent.change(title, { target: { value: 'Edited title' } });
  const starts = () =>
    c.calls.filter((call) => call.path.endsWith('/metadata-changes') && !call.search).length;
  await waitFor(() => expect(starts()).toBe(1));
  c.server.features['library.randomSongs'] = outage;
  await c.refocus();
  await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));
  expect(screen.getByDisplayValue('Edited title')).toBe(title);
  expect(starts()).toBe(1);
});
