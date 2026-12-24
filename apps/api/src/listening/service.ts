import { decodeListeningEvent, listeningThresholdMs, type MusicEntry } from '@musiclatte/contracts';
import { ApiError, upstreamError, type SessionService } from '../auth/session-service.js';
import { SubsonicError } from '../subsonic/errors.js';
import type { ListeningTopAnchor, StoredListeningEvent } from '../storage/listening-repository.js';
type Verified = Awaited<ReturnType<SessionService['verify']>>;
export interface ListeningQuery {
  from?: string;
  to?: string;
  limit?: string;
  cursor?: string;
}
function utc(value: string) {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) ||
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value.replace(/Z$/, value.includes('.') ? 'Z' : '.000Z')
  )
    throw new ApiError(400, 'invalid_request');
  return Date.parse(value);
}
const wire = (event: StoredListeningEvent) => ({
  id: event.eventIdHash,
  songId: event.songId,
  startedAt: new Date(event.startedAt).toISOString(),
  qualifiedAt: new Date(event.qualifiedAt).toISOString(),
  receivedAt: new Date(event.receivedAt).toISOString(),
  source: 'web' as const,
});
export function createListeningService(service: SessionService) {
  const options = service.options.listening;
  const hash = (purpose: string, value: string) =>
    Buffer.from(service.sign(purpose, value), 'base64url').toString('hex');
  const identity = (v: Verified) =>
    hash('listening-identity', JSON.stringify([v.session.instanceId, v.identity.username]));
  function ready() {
    if (!options) throw new ApiError(404, 'not_found');
    return options;
  }
  function current(v: Verified, signal: AbortSignal) {
    if (signal.aborted) throw new ApiError(503, 'upstream_unavailable');
    service.find(v.session.token, v.session.scheme);
  }
  /** The song that this ID means now: a move gives a song another ID while its listens keep the old. */
  async function findSong(
    v: Verified,
    songId: string,
    signal: AbortSignal,
  ): Promise<MusicEntry | null> {
    const get = async (id: string) => {
      try {
        const song = await v.upstream.getSong(id, { signal });
        if (song.id !== id) throw new ApiError(503, 'upstream_unavailable');
        return song;
      } catch (error) {
        if (
          error instanceof SubsonicError &&
          (error.kind === 'not_found' || error.httpStatus === 404)
        )
          return null;
        throw error;
      }
    };
    const song = await get(songId);
    if (song) return song;
    const successor = ready().successorOf(songId);
    return successor === null ? null : get(successor);
  }
  return {
    async record(v: Verified, body: unknown, signal: AbortSignal) {
      const { repository, clock, scrobble } = ready();
      let input;
      try {
        input = decodeListeningEvent(body);
      } catch {
        throw new ApiError(400, 'invalid_request');
      }
      const identityKey = identity(v);
      const eventIdHash = hash('listening-event', JSON.stringify([identityKey, input.eventId]));
      const requestHash = hash('listening-request', JSON.stringify(input));
      const response = (event: StoredListeningEvent) => ({
        schemaVersion: 1,
        eventId: input.eventId,
        event: wire(event),
        delivery: { status: event.status },
      });
      const replay = repository.receipt(identityKey, eventIdHash);
      if (replay) {
        if (replay.requestHash !== requestHash) throw new ApiError(409, 'conflict');
        return response(replay);
      }
      const startedAt = Date.parse(input.startedAt);
      const qualifiedAt = Date.parse(input.qualifiedAt);
      const now = clock();
      if (startedAt < now - 86400000 || qualifiedAt > now + 300000)
        throw new ApiError(400, 'invalid_request');
      const song = await findSong(v, input.songId, signal);
      if (!song) throw new ApiError(404, 'not_found');
      if (song.isDir) throw new ApiError(400, 'invalid_request');
      if (input.listenedMs < listeningThresholdMs(song.duration))
        throw new ApiError(400, 'invalid_request');
      current(v, signal);
      let stored;
      try {
        stored = repository.insert(
          { identityKey, eventIdHash, requestHash, songId: song.id, startedAt, qualifiedAt },
          !scrobble,
        );
      } catch (error) {
        if (error instanceof Error && error.message === 'Listening conflict')
          throw new ApiError(409, 'conflict');
        throw error;
      }
      current(v, signal);
      if (scrobble && repository.claim(stored.sequence)) {
        try {
          await v.upstream.scrobble(song.id, startedAt, { signal });
          repository.finish(stored.sequence, 'submitted');
        } catch (error) {
          repository.finish(stored.sequence, 'uncertain');
          if (upstreamError(error).status === 401) service.rejectUpstream(error, v.session.raw);
        }
      }
      return response(repository.receipt(identityKey, eventIdHash)!);
    },
    async list(
      v: Verified,
      purpose: 'history' | 'top',
      query: ListeningQuery,
      signal: AbortSignal,
    ) {
      const { repository, clock } = ready();
      const owner = identity(v);
      const limit = query.limit === undefined ? 50 : Number(query.limit);
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 100 ||
        (query.from === undefined) !== (query.to === undefined)
      )
        throw new ApiError(400, 'invalid_request');
      const from = query.from === undefined ? 0 : utc(query.from);
      const requestedTo = query.to === undefined ? null : utc(query.to);
      if (from < 0 || (requestedTo !== null && from >= requestedTo))
        throw new ApiError(400, 'invalid_request');
      const binding = {
        purpose,
        owner,
        policy: v.session.policyRevision,
        scope: 'web',
        limit,
        from,
        requestedTo,
      };
      let asOf = clock();
      let highWater: number | undefined;
      let anchor: number | ListeningTopAnchor | undefined;
      if (query.cursor !== undefined) {
        try {
          const [payload, signature, extra] = query.cursor.split('.');
          if (
            !payload ||
            !signature ||
            extra ||
            !service.matches(signature, service.sign('listening-cursor', payload))
          )
            throw new Error();
          const cursor = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
          if (
            JSON.stringify(cursor.binding) !== JSON.stringify(binding) ||
            !Number.isSafeInteger(cursor.asOf) ||
            cursor.asOf < 0 ||
            !Number.isSafeInteger(cursor.highWater) ||
            cursor.highWater < 0
          )
            throw new Error();
          asOf = cursor.asOf;
          highWater = cursor.highWater;
          anchor = cursor.anchor;
        } catch {
          throw new ApiError(400, 'invalid_request');
        }
      }
      const filters = {
        limit,
        from,
        to: requestedTo ?? asOf + 1,
        ...(highWater === undefined ? {} : { highWater }),
      };
      let page;
      try {
        page =
          purpose === 'history'
            ? repository.history(owner, {
                ...filters,
                ...(anchor === undefined ? {} : { anchor: anchor as number }),
              })
            : repository.top(owner, {
                ...filters,
                ...(anchor === undefined ? {} : { anchor: anchor as ListeningTopAnchor }),
              });
      } catch (error) {
        if (
          error instanceof Error &&
          ['Invalid listening query', 'Invalid listening cursor'].includes(error.message)
        )
          throw new ApiError(400, 'invalid_request');
        throw error;
      }
      const ids = [...new Set(page.items.map((item) => item.songId))];
      const songs = new Map<string, MusicEntry | null>();
      let index = 0;
      await Promise.all(
        Array.from({ length: Math.min(4, ids.length) }, async () => {
          while (index < ids.length) {
            const id = ids[index++]!;
            const song = await findSong(v, id, signal);
            if (song?.isDir) throw new ApiError(503, 'upstream_unavailable');
            songs.set(id, song);
          }
        }),
      );
      current(v, signal);
      const items = [];
      // The same song under the ID before and after a move is one row of this page.
      const rows = new Map<
        string,
        { songId: string; count: number; lastQualifiedAt: string; song: MusicEntry | null }
      >();
      for (const item of page.items) {
        const song = songs.get(item.songId) ?? null;
        const songId = song?.id ?? item.songId;
        if ('sequence' in item) {
          items.push({ ...wire(item), songId, song });
          continue;
        }
        const lastQualifiedAt = new Date(item.lastQualifiedAt).toISOString();
        const same = rows.get(songId);
        if (same) {
          same.count += item.count;
          if (same.lastQualifiedAt < lastQualifiedAt) same.lastQualifiedAt = lastQualifiedAt;
          continue;
        }
        rows.set(songId, { songId, count: item.count, lastQualifiedAt, song });
      }
      items.push(
        ...[...rows.values()].sort(
          (a, b) =>
            b.count - a.count ||
            Date.parse(b.lastQualifiedAt) - Date.parse(a.lastQualifiedAt) ||
            (a.songId < b.songId ? -1 : 1),
        ),
      );
      const payload = page.next
        ? Buffer.from(
            JSON.stringify({ binding, asOf, highWater: page.highWater, anchor: page.next }),
          ).toString('base64url')
        : null;
      return {
        schemaVersion: 1,
        source: 'web',
        asOf: new Date(asOf).toISOString(),
        items,
        nextCursor: payload ? `${payload}.${service.sign('listening-cursor', payload)}` : null,
      };
    },
  };
}
