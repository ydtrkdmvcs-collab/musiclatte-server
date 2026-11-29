import { request } from 'node:http';
import type { SessionService } from '../auth/session-service.js';
import type { SubsonicTokenProof } from '@musiclatte/contracts';
interface DeletedFile {
  id: string;
  key: string;
  cutoff: number;
  starTrack: string | null;
}
function clean(
  socketPath: string,
  proof: SubsonicTokenProof,
  files: DeletedFile[],
  signal: AbortSignal,
): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const call = request(
      {
        socketPath,
        path: '/cleanup',
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal,
      },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('error', reject);
        response.on('data', (chunk: string) => {
          body += chunk;
          if (body.length > 8192) call.destroy(new Error('invalid_response'));
        });
        response.on('end', () => {
          try {
            if (response.statusCode !== 200) throw new Error('cleanup_pending');
            const ids: unknown = JSON.parse(body);
            if (!Array.isArray(ids) || !ids.every((id) => files.some((f) => f.id === id)))
              throw new Error('invalid_response');
            resolve(ids);
          } catch (error) {
            reject(error);
          }
        });
      },
    );
    call.on('error', reject);
    call.end(JSON.stringify({ proof, files }));
  });
}
export function createPlaylistDeletionCleanup(service: SessionService) {
  const active = new Set<string>();
  const stop = new AbortController();
  async function sweep(session: ReturnType<SessionService['find']>, actor: string) {
    const options = service.options.metadata;
    if (!options?.playlistCleanupSocket) return;
    const db = options.database.connection;
    let cursor = 0;
    while (!stop.signal.aborted) {
      service.find(session.token, session.scheme);
      const rows = db
        .prepare(
          "SELECT d.rowid,d.id,d.file_key,d.track_id,d.check_stars,COALESCE(d.capture_at,d.created_at) AS cutoff FROM library_file_deletions d WHERE d.state='complete' AND d.rowid>? AND NOT EXISTS(SELECT 1 FROM playlist_deletion_receipts r WHERE r.deletion_id=d.id AND r.actor=?) ORDER BY d.rowid LIMIT 64",
        )
        .all(cursor, actor);
      if (!rows.length) return;
      cursor = Number(rows.at(-1)!.rowid);
      const files = rows.map((row) => ({
        id: String(row.id),
        key: String(row.file_key),
        cutoff: Number(row.cutoff),
        starTrack: row.check_stars ? String(row.track_id) : null,
      }));
      const done = await clean(
        options.playlistCleanupSocket,
        session.proof,
        files,
        AbortSignal.any([stop.signal, AbortSignal.timeout(35000)]),
      );
      options.database.transaction(() => {
        const receipt = db.prepare(
          'INSERT OR IGNORE INTO playlist_deletion_receipts(deletion_id,actor) VALUES(?,?)',
        );
        for (const id of done) receipt.run(id, actor);
      });
    }
  }
  return {
    resume(session: ReturnType<SessionService['find']>) {
      if (!service.options.metadata?.playlistCleanupSocket || stop.signal.aborted) return;
      const actor = service.sign(
        'playlist-cleanup',
        JSON.stringify([session.instanceId, session.username]),
      );
      if (active.has(actor)) return;
      active.add(actor);
      setImmediate(() => {
        void sweep(session, actor)
          .catch(() => {})
          .finally(() => active.delete(actor));
      });
    },
    close() {
      stop.abort();
    },
  };
}
