import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { accessTokenRequestSchema, type AccessTokenRequest } from '@musiclatte/contracts';
import { ApiError, type SessionService } from '../auth/session-service.js';
import { createAccessTokenService, type AccessTokenService } from '../auth/access-token-service.js';
import {
  withSession,
  type RequestRules,
  type VerifiedSession,
} from '../auth/authenticated-request.js';
export function registerAccessTokenRoutes(app: FastifyInstance, service: SessionService) {
  const tokens = service.options.automation
    ? createAccessTokenService(service, service.options.automation)
    : undefined;
  const enabled = () => {
    if (!tokens) throw new ApiError(403, 'forbidden');
    return tokens;
  };
  const owner = <T>(
    request: FastifyRequest,
    reply: FastifyReply,
    rules: RequestRules,
    work: (verified: VerifiedSession, service: AccessTokenService) => Promise<T> | T,
  ) =>
    withSession(
      service,
      request,
      reply,
      { ...rules, validate: enabled },
      (verified, _signal, tokens) => work(verified, tokens),
    );
  const empty = { type: 'object', additionalProperties: false, properties: {} } as const;
  app.get(
    '/api/v1/access-tokens/options',
    { attachValidation: true, schema: { querystring: empty } },
    (request, reply) =>
      owner(request, reply, {}, (verified, tokens) => tokens.creationOptions(verified)),
  );
  app.post<{ Body: AccessTokenRequest }>(
    '/api/v1/access-tokens',
    { attachValidation: true, schema: { body: accessTokenRequestSchema, querystring: empty } },
    async (request, reply) => {
      const result = await owner(request, reply, { write: true }, (verified, tokens) =>
        tokens.create(verified, request.body),
      );
      return reply.code(201).send(result);
    },
  );
  app.get<{ Querystring: { cursor?: string; limit?: string } }>(
    '/api/v1/access-tokens',
    {
      attachValidation: true,
      schema: {
        querystring: {
          type: 'object',
          additionalProperties: false,
          properties: {
            cursor: { type: 'string', minLength: 1, maxLength: 2048 },
            limit: { type: 'string', pattern: '^(?:[1-9]|[1-9][0-9]|100)$' },
          },
        },
      },
    },
    (request, reply) =>
      owner(request, reply, {}, (verified, tokens) => {
        try {
          return {
            schemaVersion: 1,
            ...tokens.repository.listOwned(verified.identity.username, {
              ...(request.query.cursor ? { cursor: request.query.cursor } : {}),
              ...(request.query.limit ? { limit: Number(request.query.limit) } : {}),
            }),
          };
        } catch (error) {
          if (
            error instanceof Error &&
            ['Invalid token cursor', 'Invalid token limit'].includes(error.message)
          )
            throw new ApiError(400, 'invalid_request');
          throw error;
        }
      }),
  );
  app.delete<{ Params: { id: string } }>(
    '/api/v1/access-tokens/:id',
    {
      attachValidation: true,
      schema: {
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['id'],
          properties: { id: { type: 'string', maxLength: 36, minLength: 36 } },
        },
        querystring: empty,
      },
    },
    async (request, reply) => {
      await owner(request, reply, { write: true, body: 'none' }, (verified, tokens) => {
        if (!tokens.repository.revokeOwned(verified.identity.username, request.params.id))
          throw new ApiError(404, 'not_found');
      });
      return reply.code(204).send();
    },
  );
}
