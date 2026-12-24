import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  engineActionSchema,
  engineEmptySchema,
  engineStatusSchema,
  type EngineActionRequest,
} from '@musiclatte/contracts';
import {
  verifyAgain,
  withSession,
  type RequestRules,
  type VerifiedSession,
} from '../auth/authenticated-request.js';
import { ApiError, type SessionService } from '../auth/session-service.js';
import { createEngineService } from '../engine/engine-service.js';

export function registerEngineRoutes(app: FastifyInstance, service: SessionService) {
  const engine = createEngineService(service);
  const boundary = <T>(
    request: FastifyRequest,
    reply: FastifyReply,
    write: boolean,
    work: (verified: VerifiedSession) => T,
  ) => {
    const validate = () => {
      if (request.url.includes('?') || (!write && request.body !== undefined))
        throw new ApiError(400, 'invalid_request');
    };
    const rules: RequestRules = { write, ...(write ? { accepts: ['cookie'] } : {}), validate };
    // Re-read the role after the first network boundary; no await follows final admission.
    return withSession(service, request, reply, rules, async (verified, signal) =>
      work(await verifyAgain(service, verified, signal)),
    );
  };
  app.get(
    '/api/v1/engine',
    {
      attachValidation: true,
      schema: { querystring: engineEmptySchema, response: { 200: engineStatusSchema } },
    },
    (request, reply) => boundary(request, reply, false, (verified) => engine.get(verified)),
  );
  app.post<{ Body: EngineActionRequest }>(
    '/api/v1/engine',
    {
      attachValidation: true,
      schema: {
        querystring: engineEmptySchema,
        body: engineActionSchema,
        response: { 202: engineStatusSchema },
      },
    },
    async (request, reply) =>
      reply
        .code(202)
        .send(
          await boundary(request, reply, true, (verified) =>
            engine.request(verified, request.body),
          ),
        ),
  );
}
