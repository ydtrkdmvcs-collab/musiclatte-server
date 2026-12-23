import type { FastifyInstance } from 'fastify';
import {
  recentQuerySchema,
  recentResponseSchema,
  type RecentDownloadQuery,
} from '@musiclatte/contracts';
import { verifyAgain, withSession } from '../auth/authenticated-request.js';
import { ApiError, type SessionService } from '../auth/session-service.js';
import { createRecentService } from '../imports/recent-service.js';

export function registerRecentDownloadsRoute(app: FastifyInstance, service: SessionService) {
  const recent = createRecentService(service);
  app.get<{ Querystring: RecentDownloadQuery }>(
    '/api/v1/recent-downloads',
    {
      attachValidation: true,
      schema: { querystring: recentQuerySchema, response: { 200: recentResponseSchema } },
    },
    async (request, reply) => {
      return withSession(
        service,
        request,
        reply,
        {
          validate: () => {
            if (request.validationError) throw new ApiError(400, 'invalid_request');
          },
        },
        async (verified, signal) => {
          const response = await recent.list(verified, request.query, signal);
          await verifyAgain(service, verified, signal);
          return response;
        },
      );
    },
  );
}
