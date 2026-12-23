import type { AccountSummaryResponse } from '@musiclatte/contracts';
import { ApiError, requestJson } from '../api/request';

function decodeAccountSummary(value: unknown): AccountSummaryResponse {
  if (!value || typeof value !== 'object') throw new ApiError('internal_error');
  const summary = value as Record<string, unknown>;
  if (
    Object.keys(summary).length !== 3 ||
    summary.schemaVersion !== 1 ||
    !Number.isSafeInteger(summary.favoriteSongCount) ||
    Number(summary.favoriteSongCount) < 0 ||
    !Number.isSafeInteger(summary.playlistCount) ||
    Number(summary.playlistCount) < 0
  )
    throw new ApiError('internal_error');
  return {
    schemaVersion: 1,
    favoriteSongCount: Number(summary.favoriteSongCount),
    playlistCount: Number(summary.playlistCount),
  };
}

export function createAccountSummaryClient({
  fetcher = fetch,
  apiOrigin = '',
}: { fetcher?: typeof fetch; apiOrigin?: string } = {}) {
  return {
    read: (signal: AbortSignal): Promise<AccountSummaryResponse> =>
      requestJson(fetcher, `${apiOrigin}/api/v1/account/summary`, decodeAccountSummary, { signal }),
  };
}

export type AccountSummaryClient = ReturnType<typeof createAccountSummaryClient>;
