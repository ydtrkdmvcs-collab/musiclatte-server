import {
  importFailureCodes,
  importStages,
  type ImportJob,
  type ImportItem,
  type ImportListResponse,
  type ImportDetailResponse,
  type ImportCreateRequest,
  type ImportRetryRequest,
} from '@musiclatte/contracts';
import { ApiError, requestJson, type ApiRequest } from '../api/request';

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function keys(value: Record<string, unknown>, required: string[], optional: string[] = []) {
  return (
    required.every((key) => key in value) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
  );
}
function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}
function id(value: unknown): value is string {
  return text(value) && value.length <= 1024 && /^[A-Za-z0-9_.:-]+$/.test(value);
}
function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}
function item(value: unknown): value is ImportItem {
  return (
    record(value) &&
    keys(
      value,
      ['id', 'sourceId', 'stage'],
      ['title', 'channel', 'failureCode', 'mediaLinkId', 'duplicate'],
    ) &&
    id(value.id) &&
    typeof value.sourceId === 'string' &&
    /^[A-Za-z0-9_-]{11}$/.test(value.sourceId) &&
    importStages.some((stage) => stage === value.stage) &&
    ['title', 'channel'].every((key) => !(key in value) || text(value[key])) &&
    (!('failureCode' in value) || importFailureCodes.some((code) => code === value.failureCode)) &&
    (!('mediaLinkId' in value) || id(value.mediaLinkId)) &&
    (value.stage !== 'ready' || id(value.mediaLinkId)) &&
    (!('duplicate' in value) ||
      (record(value.duplicate) &&
        keys(value.duplicate, ['kind', 'id']) &&
        ['item', 'media'].includes(String(value.duplicate.kind)) &&
        id(value.duplicate.id)))
  );
}
function job(value: unknown): value is ImportJob {
  return (
    record(value) &&
    keys(value, [
      'id',
      'libraryId',
      'createdAt',
      'cancelRequestedAt',
      'retryOfJobId',
      'status',
      'items',
    ]) &&
    id(value.id) &&
    text(value.libraryId) &&
    timestamp(value.createdAt) &&
    (value.cancelRequestedAt === null || timestamp(value.cancelRequestedAt)) &&
    (value.retryOfJobId === null || id(value.retryOfJobId)) &&
    ['queued', 'running', 'completed', 'partial', 'failed', 'cancelled'].includes(
      String(value.status),
    ) &&
    Array.isArray(value.items) &&
    value.items.every(item) &&
    new Set(value.items.map((i) => i.id)).size === value.items.length
  );
}
export function decodeImportDetail(value: unknown): ImportDetailResponse {
  if (
    !record(value) ||
    !keys(value, ['schemaVersion', 'job']) ||
    value.schemaVersion !== 1 ||
    !job(value.job)
  )
    throw new ApiError('internal_error');
  return { schemaVersion: 1, job: value.job };
}
export function decodeImportList(value: unknown): ImportListResponse {
  if (
    !record(value) ||
    !keys(value, ['schemaVersion', 'jobs', 'libraries', 'nextCursor']) ||
    value.schemaVersion !== 1 ||
    !Array.isArray(value.jobs) ||
    !value.jobs.every(job) ||
    !Array.isArray(value.libraries) ||
    !value.libraries.every((l) => record(l) && keys(l, ['id']) && text(l.id)) ||
    !(value.nextCursor === null || text(value.nextCursor))
  )
    throw new ApiError('internal_error');
  return {
    schemaVersion: 1,
    jobs: value.jobs,
    libraries: value.libraries.map((l) => ({ id: l.id as string })),
    nextCursor: value.nextCursor,
  };
}
type MutationOptions = { csrfToken: string; signal: AbortSignal };
export function createImportClient({
  fetcher = fetch,
  apiOrigin = '',
}: { fetcher?: typeof fetch; apiOrigin?: string } = {}) {
  const url = (path = '') => `${apiOrigin}/api/v1/imports${path}`;
  const detail = (path: string, request: ApiRequest) =>
    requestJson(fetcher, url(path), decodeImportDetail, request);
  return {
    list: (signal: AbortSignal, cursor?: string) =>
      requestJson(
        fetcher,
        url(cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''),
        decodeImportList,
        { signal },
      ),
    detail: (id: string, signal: AbortSignal) => detail(`/${encodeURIComponent(id)}`, { signal }),
    create: (body: ImportCreateRequest, options: MutationOptions) =>
      detail('', { ...options, method: 'POST', body }),
    retry: (id: string, body: ImportRetryRequest, options: MutationOptions) =>
      detail(`/${encodeURIComponent(id)}/retries`, { ...options, method: 'POST', body }),
    cancel: (id: string, options: MutationOptions) =>
      detail(`/${encodeURIComponent(id)}`, { ...options, method: 'DELETE' }),
  };
}
