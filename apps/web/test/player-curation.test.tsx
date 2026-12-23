// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { createCurationUIFixture } from '../../../tools/verification/curation-ui-fixture';
import { Router } from '../src/app/Router';

class AudioFixture extends EventTarget {
  src = '';
  currentTime = 0;
  duration = 180;
  volume = 1;
  paused = true;
  ended = false;
  error = null;
  load = vi.fn();
  pause = vi.fn(() => {
    this.paused = true;
    this.dispatchEvent(new Event('pause'));
  });
  play = vi.fn(async () => {
    this.paused = false;
    this.dispatchEvent(new Event('playing'));
  });
}

/** A folder is playing, and the curation page is open with its song lookups held back. */
async function openCurationWhilePlaying() {
  const fixture = createCurationUIFixture();
  const held: { path: string; signal: AbortSignal | undefined; answer(): Promise<void> }[] = [];
  let holding = false;
  const fetcher: typeof fetch = (input, init) => {
    const path = String(input);
    if (!holding || !path.includes('/music/songs/')) return fixture.fetcher(input, init);
    return new Promise<Response>((resolve) => {
      held.push({
        path,
        signal: init?.signal ?? undefined,
        async answer() {
          const response = await fixture.fetcher(input);
          await act(async () => resolve(response));
        },
      });
    });
  };
  const audio = new AudioFixture();
  localStorage.setItem('musiclatte.locale', 'en');
  window.history.replaceState(null, '', '/music/folders/folder');
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  const view = render(<Router fetcher={fetcher} audioFactory={() => audio} />);
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Play Evening in the studio' }));
  await waitFor(() => expect(audio.src).toContain('/synthetic-01/'));
  await user.click(await screen.findByRole('link', { name: 'Music curation' }));
  await screen.findByText(/Showing 25 of 27/);
  holding = true;
  return { audio, held, user, view };
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

/** The press on the curation page is the older choice once another song has been picked. */
it('should keep a song picked while the curation page still fetches its own', async () => {
  const { audio, held, user } = await openCurationWhilePlaying();
  await user.click(screen.getByRole('button', { name: 'Play Studio track 3' }));
  await user.click(screen.getAllByRole('button', { name: 'Next track' })[0]!);
  expect(audio.src).toContain('/synthetic-02/');
  await held[0]!.answer();

  expect(audio.src).toContain('/synthetic-02/');
  expect(held[0]!.signal?.aborted).toBe(true);
  expect(screen.queryByRole('alert')).toBeNull();
});

/** Leaving the page takes the press back, as before. */
it('should not start a curation song after its page was left', async () => {
  const { audio, held, user } = await openCurationWhilePlaying();
  await user.click(screen.getByRole('button', { name: 'Play Studio track 3' }));
  const heard = audio.src;
  await user.click(screen.getByRole('link', { name: 'Settings' }));
  await held[0]!.answer();

  expect(audio.src).toBe(heard);
  expect(held[0]!.signal?.aborted).toBe(true);
});
