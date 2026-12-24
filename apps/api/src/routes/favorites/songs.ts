import type { FastifyInstance } from 'fastify';
import {
  favoriteIdSchema,
  favoriteRequestSchemas,
  favoriteResponseSchemas,
  type FavoriteSongResponse,
  type FavoriteSongSetRequest,
  type FavoriteSongsResponse,
} from '@musiclatte/contracts';
import { withSession } from '../../auth/authenticated-request.js';
import type { SessionService } from '../../auth/session-service.js';
import { createFavoritesService } from '../../collections/favorites-service.js';
import { libraryRead } from '../../music/library-service.js';

export function registerFavoriteSongRoutes(app: FastifyInstance, service: SessionService) {
  const favorites = createFavoritesService(service);

  app.get<{ Reply: FavoriteSongsResponse }>(
    '/api/v1/favorites/songs',
    {
      attachValidation: true,
      schema: {
        querystring: favoriteRequestSchemas.empty,
        response: { 200: favoriteResponseSchemas.list },
      },
    },
    async (request, reply) =>
      libraryRead(service, request, reply, (_upstream, signal, verified) =>
        favorites.read(verified, signal),
      ),
  );

  app.put<{ Params: { id: string }; Body: FavoriteSongSetRequest; Reply: FavoriteSongResponse }>(
    '/api/v1/favorites/songs/:id',
    {
      attachValidation: true,
      schema: {
        params: favoriteIdSchema,
        querystring: favoriteRequestSchemas.empty,
        body: favoriteRequestSchemas.set,
        response: { 200: favoriteResponseSchemas.set },
      },
    },
    async (request, reply) =>
      withSession(service, request, reply, { write: true }, (verified, signal) =>
        favorites.set(verified, request.params.id, request.body, signal),
      ),
  );
}
