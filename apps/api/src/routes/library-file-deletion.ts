import { createLibraryFileDeletions } from '../metadata/library-file-deletions.js';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { withoutQuery } from '../auth/authenticated-request.js';
import { libraryRead } from '../music/library-service.js';
import { createExactPathLookup, ExactPathFailure } from '../subsonic/exact-path-lookup.js';
import { ApiError, type SessionService } from '../auth/session-service.js';
import { createMetadataProvider, metadataErrors, metadataReady } from '../metadata/provider.js';
import { createMediaLinkRepository } from '../storage/media-link-repository.js';

export function registerLibraryFileDeletionRoutes(app: FastifyInstance, service: SessionService) {
  const provider = service.options.metadata?.policy.enabled
    ? createMetadataProvider(service)
    : null;
  const jobs = provider && createLibraryFileDeletions(provider.options);
  const target = (method: 'GET' | 'POST') =>
    app.route<{
      Params: { trackId: string };
      Body: { revision: string };
    }>({
      method,
      url:
        method === 'GET'
          ? '/api/v1/tracks/:trackId/deletion-preview'
          : '/api/v1/tracks/:trackId/file-deletion',
      handler: async (request, reply) => {
        const validate = () => {
          withoutQuery(request);
          if (
            method === 'POST' &&
            (!request.body ||
              Object.keys(request.body).length !== 1 ||
              typeof request.body.revision !== 'string' ||
              !/^[A-Za-z0-9_-]{32,128}$/.test(request.body.revision))
          )
            throw new ApiError(400, 'invalid_request');
        };
        return libraryRead(
          service,
          request,
          reply,
          async (upstream, signal, verified) => {
            if (!verified.identity.adminRole || !provider || !jobs)
              throw new ApiError(403, 'forbidden');
            const { trackId } = request.params;
            const actor = provider.identity(verified);
            if (method === 'POST') {
              const prior = jobs.replay(actor, trackId, request.body.revision);
              if (prior) {
                reply.code(202);
                return prior;
              }
              if (!provider.options.playlistCleanupSocket || !metadataReady(provider.options))
                throw new ApiError(503, 'upstream_unavailable');
            }
            return metadataErrors(async () => {
              const { key, library, song } = await provider.resolver.locate(
                verified,
                trackId,
                signal,
              );
              if (library.writeProfile !== 'exclusive') throw new ApiError(403, 'forbidden');
              const lookup = createExactPathLookup(upstream, {
                signal,
                assertOwned: () => {
                  service.find(verified.session.token, verified.session.scheme);
                },
              });
              try {
                if ((await lookup(library, key)) !== trackId) throw new ApiError(409, 'conflict');
              } catch (error) {
                if (error instanceof ExactPathFailure) throw new ApiError(409, 'conflict');
                return service.rejectUpstream(error, verified.session.raw);
              }
              const identity = await provider.fileAccess.identify(key, signal);
              const links = createMediaLinkRepository(provider.options);
              const bySong = links.findBySongId(library.id, trackId);
              const byFile = links.findByFileKey(library.id, key);
              if (
                (bySong && bySong.relativeFileKey !== key) ||
                (byFile && (byFile.gonicSongId !== trackId || byFile.availability !== 'available'))
              )
                throw new ApiError(409, 'conflict');
              const lastConflict = jobs.lastConflict(actor, library.id, trackId);
              const revision = provider.hash('delete-file', [
                verified.session.instanceId,
                verified.identity.username,
                library.id,
                key,
                trackId,
                identity,
                lastConflict,
              ]);
              if (method === 'POST') {
                if (request.body.revision !== revision || identity[6] !== '1')
                  throw new ApiError(409, 'conflict');
                service.find(verified.session.token, verified.session.scheme);
                const result = jobs.accept({
                  revision,
                  actor,
                  sessionId: createHash('sha256').update(verified.session.raw).digest('hex'),
                  linkId: byFile?.id ?? null,
                  libraryId: library.id,
                  fileKey: key,
                  trackId,
                  identity,
                });
                reply.code(202);
                return result;
              }
              return {
                schemaVersion: 1,
                trackId,
                title: song.title,
                filename: basename(key),
                revision,
              };
            });
          },
          { write: method === 'POST', validate },
        );
      },
    });
  target('GET');
  target('POST');
  app.get<{ Params: { id: string } }>('/api/v1/file-deletions/:id', async (request, reply) =>
    libraryRead(service, request, reply, async (_client, _signal, verified) => {
      if (!jobs || !verified.identity.adminRole) throw new ApiError(403, 'forbidden');
      const result = jobs.status(request.params.id);
      if (!result) throw new ApiError(404, 'not_found');
      return result;
    }),
  );
}
