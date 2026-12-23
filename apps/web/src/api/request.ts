import { apiErrorCodes, type ApiErrorCode } from '@musiclatte/contracts';

export class ApiError extends Error {
  constructor(public readonly code: ApiErrorCode) {
    super(code);
  }
}
export function errorCode(error: unknown): ApiErrorCode {
  return error instanceof ApiError ? error.code : 'upstream_unavailable';
}

/** The server refused before doing anything; permissions or the session have changed. */
export function isDenied(error: unknown): boolean {
  return error instanceof ApiError && ['forbidden', 'csrf_rejected'].includes(error.code);
}

export interface ApiRequest {
  /** Omit to read. */
  method?: 'POST' | 'PUT' | 'PATCH' | 'DELETE' | undefined;
  /** Sent as JSON, except that a Blob keeps its own type. */
  body?: object | undefined;
  csrfToken?: string | undefined;
  headers?: Record<string, string> | undefined;
  signal?: AbortSignal | undefined;
}
export interface JsonRequest extends ApiRequest {
  /** What a refusal means when the server gives no known reason of its own. */
  statusCodes?: Readonly<Record<number, ApiErrorCode>>;
  /** The only successful status; any other is an invalid response. */
  expectedStatus?: number;
  /** Report `outcome_unknown` when the write may have been applied without a readable answer. */
  uncertain?: boolean;
  /** Builds a richer error from a refusal, or returns undefined to use the normal one. */
  refusal?: (status: number, body: unknown) => ApiError | undefined;
}

const timeoutMs = 15_000;
const refusalCodes: Readonly<Record<number, ApiErrorCode>> = {
  401: 'unauthenticated',
  403: 'forbidden',
  404: 'not_found',
};

/** Sends one request as the signed-in browser. Rejects like fetch does. */
export function sendRequest(fetcher: typeof fetch, url: string, request: ApiRequest = {}) {
  const { method, body, csrfToken, headers, signal } = request;
  return fetcher(url, {
    method: method ?? 'GET',
    credentials: 'include',
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeoutMs)]),
    headers: {
      Accept: 'application/json',
      ...(method
        ? {
            'Content-Type': body instanceof Blob ? body.type : 'application/json',
            'X-Musiclatte-Client': 'web',
          }
        : {}),
      ...(csrfToken ? { 'X-CSRF-Token': csrfToken } : {}),
      ...headers,
    },
    ...(body ? { body: body instanceof Blob ? body : JSON.stringify(body) } : {}),
  });
}

function serverCode(body: unknown): ApiErrorCode | undefined {
  const error = body && typeof body === 'object' && 'error' in body ? body.error : undefined;
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return apiErrorCodes.find((known) => known === code);
}

/** Returns the decoded answer or throws an ApiError; upstream text never reaches the caller. */
export async function requestJson<T>(
  fetcher: typeof fetch,
  url: string,
  decode: (value: unknown) => T,
  request: JsonRequest = {},
): Promise<T> {
  let response: Response;
  try {
    response = await sendRequest(fetcher, url, request);
  } catch {
    throw new ApiError(request.uncertain ? 'outcome_unknown' : 'upstream_unavailable');
  }
  if (!response.ok) {
    const body: unknown = await response.json().catch(() => undefined);
    throw (
      request.refusal?.(response.status, body) ??
      new ApiError(
        serverCode(body) ??
          request.statusCodes?.[response.status] ??
          refusalCodes[response.status] ??
          'upstream_unavailable',
      )
    );
  }
  try {
    if (request.expectedStatus !== undefined && response.status !== request.expectedStatus)
      throw new Error('unexpected_status');
    return decode(response.status === 204 ? undefined : await response.json());
  } catch {
    throw new ApiError(request.uncertain ? 'outcome_unknown' : 'internal_error');
  }
}

/** Ends a superseded request as an abort, so neither its answer nor its failure is used. */
export async function whileCurrent<T>(request: Promise<T>, isCurrent: () => boolean): Promise<T> {
  const assertCurrent = () => {
    if (!isCurrent()) throw new DOMException('Obsolete response', 'AbortError');
  };
  try {
    const answer = await request;
    assertCurrent();
    return answer;
  } catch (error) {
    assertCurrent();
    throw error;
  }
}
