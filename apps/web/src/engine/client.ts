import {
  enginePublicStatuses,
  type EngineActionRequest,
  type EngineStatusResponse,
} from '@musiclatte/contracts';
import { ApiError, requestJson } from '../api/request';
export function decodeEngineStatus(value: unknown): EngineStatusResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ApiError('internal_error');
  const v = value as Record<string, unknown>;
  const fields = [
    'schemaVersion',
    'channel',
    'activeVersion',
    'candidateVersion',
    'previousVersion',
    'lastCheckedAt',
    'lastSuccessfulCheckAt',
    'status',
    'recoverability',
  ];
  const version = (value: unknown): value is string | null =>
    value === null ||
    (typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value));
  const instant = (value: unknown): value is number | null =>
    value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
  const status = enginePublicStatuses.find((status) => status === v.status);
  const recoverability = (['available', 'no_previous', 'temporarily_unavailable'] as const).find(
    (state) => state === v.recoverability,
  );
  if (
    Object.keys(v).length !== fields.length ||
    !fields.every((key) => Object.hasOwn(v, key)) ||
    v.schemaVersion !== 1 ||
    v.channel !== 'nightly' ||
    !version(v.activeVersion) ||
    !version(v.candidateVersion) ||
    !version(v.previousVersion) ||
    !instant(v.lastCheckedAt) ||
    !instant(v.lastSuccessfulCheckAt) ||
    !status ||
    !recoverability
  )
    throw new ApiError('internal_error');
  return {
    schemaVersion: 1,
    channel: 'nightly',
    activeVersion: v.activeVersion,
    candidateVersion: v.candidateVersion,
    previousVersion: v.previousVersion,
    lastCheckedAt: v.lastCheckedAt,
    lastSuccessfulCheckAt: v.lastSuccessfulCheckAt,
    status,
    recoverability,
  };
}
export function createEngineClient({
  fetcher = fetch,
  apiOrigin = '',
}: { fetcher?: typeof fetch; apiOrigin?: string } = {}) {
  const url = `${apiOrigin}/api/v1/engine`;
  const statusCodes = { 409: 'conflict' } as const;
  return {
    read: (signal: AbortSignal) =>
      requestJson(fetcher, url, decodeEngineStatus, { signal, expectedStatus: 200, statusCodes }),
    action: (
      action: EngineActionRequest['action'],
      { csrfToken, signal }: { csrfToken: string; signal: AbortSignal },
    ) =>
      requestJson(fetcher, url, decodeEngineStatus, {
        method: 'POST',
        body: { action },
        csrfToken,
        signal,
        expectedStatus: 202,
        statusCodes,
      }),
  };
}
