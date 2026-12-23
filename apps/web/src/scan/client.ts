import { isScanSettings, type ScanSettingsRequest } from '@musiclatte/contracts';
import { ApiError, requestJson, type ApiRequest } from '../api/request';
export function createScanClient(fetcher: typeof fetch, apiOrigin: string) {
  const url = `${apiOrigin}/api/v1/scan`;
  const record = (value: unknown) => (value ?? {}) as Record<string, unknown>;
  const settings = (request: ApiRequest) =>
    requestJson(
      fetcher,
      `${url}/schedule`,
      (value) => {
        if (!isScanSettings(value)) throw new ApiError('internal_error');
        return value;
      },
      request,
    );
  return {
    settings: (signal: AbortSignal) => settings({ signal }),
    save: (body: ScanSettingsRequest, csrfToken: string, signal: AbortSignal) =>
      settings({ method: 'PUT', body, csrfToken, signal }),
    status: (signal: AbortSignal) =>
      requestJson(
        fetcher,
        url,
        (value) => {
          const { schemaVersion, scanning } = record(value);
          if (schemaVersion !== 1 || typeof scanning !== 'boolean')
            throw new ApiError('internal_error');
          return scanning;
        },
        { signal },
      ),
    start: (csrfToken: string, signal: AbortSignal): Promise<void> =>
      requestJson(
        fetcher,
        url,
        (value) => {
          const { schemaVersion, accepted } = record(value);
          if (schemaVersion !== 1 || accepted !== true) throw new ApiError('internal_error');
        },
        { method: 'POST', body: {}, csrfToken, signal },
      ),
  };
}
