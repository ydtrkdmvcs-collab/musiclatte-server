import { restorableAddress } from '../app/screens';

/**
 * Only the exact address of a known screen can be restored after authentication. Everything else,
 * including external URLs, dot segments and queries no screen declared, becomes the fallback.
 */
export function safeReturnPath(
  value: string | null | undefined,
  base = '/',
  fallbackPage: 'music' | 'playlists' | 'settings' = 'music',
): string {
  const fallback = `${base}${fallbackPage}`;
  if (!value || value.startsWith('//') || /[\\#\x00-\x1f\x7f]/.test(value)) return fallback;
  return restorableAddress(value, base) ?? fallback;
}
