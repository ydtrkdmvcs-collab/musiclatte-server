import {
  decodeCurationList,
  decodeCurationDetail,
  decodeCurationPolicy,
  curationRecord,
} from '@musiclatte/contracts';
import { requestJson, whileCurrent } from '../api/request';
export function createCurationClient({
  fetcher = fetch,
  apiOrigin = '',
}: { fetcher?: typeof fetch; apiOrigin?: string } = {}) {
  const read = <T>(path: string, decode: (value: unknown) => T, signal: AbortSignal) =>
    whileCurrent(
      requestJson(fetcher, `${apiOrigin}/api/v1/${path}`, decode, { signal, expectedStatus: 200 }),
      () => !signal.aborted,
    );
  return {
    list: (query: URLSearchParams, signal: AbortSignal) =>
      read('tracks?' + query, decodeCurationList, signal),
    detail: (id: string, signal: AbortSignal) =>
      read(`tracks/${encodeURIComponent(id)}/curation`, decodeCurationDetail, signal),
    policy: (signal: AbortSignal) =>
      read(
        'metadata-policy',
        (value) => {
          const r = curationRecord(value, ['schemaVersion', 'policy']);
          if (r.schemaVersion !== 1) throw new Error();
          return decodeCurationPolicy(r.policy);
        },
        signal,
      ),
  };
}
export type CurationClient = ReturnType<typeof createCurationClient>;
