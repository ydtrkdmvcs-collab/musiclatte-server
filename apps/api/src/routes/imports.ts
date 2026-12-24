import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  importRequestSchemas as schemas,
  importResponseSchemas as responses,
  type ImportCreateRequest,
  type ImportRetryRequest,
  type ImportListQuery,
} from '@musiclatte/contracts';
import {
  verifyAgain,
  withSession,
  type RequestRules,
  type VerifiedSession,
} from '../auth/authenticated-request.js';
import { ApiError, type SessionService } from '../auth/session-service.js';
import { createImportService } from '../imports/import-service.js';

export function registerImportRoutes(app: FastifyInstance, service: SessionService) {
  app.register(async (scope) => {
    const parseJSON = scope.getDefaultJsonParser('error', 'error');
    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
      if (request.method === 'DELETE' && body === '') return done(null, undefined);
      parseJSON(request, String(body), done);
    });
    registerRoutes(scope, service);
  });
}
function registerRoutes(app: FastifyInstance, service: SessionService) {
  const imports = createImportService(service);
  function boundary<T>(
    request: FastifyRequest,
    reply: FastifyReply,
    write: boolean,
    work: (verified: VerifiedSession) => T,
  ): Promise<T> {
    const validate = () => {
      if (
        (request.method === 'DELETE' && request.body !== undefined) ||
        (request.url.split('?')[0] !== '/api/v1/imports' && request.url.includes('?')) ||
        (request.method === 'POST' && request.url.includes('?'))
      )
        throw new ApiError(400, 'invalid_request');
    };
    const rules: RequestRules = { write, ...(write ? { accepts: ['cookie'] } : {}), validate };
    return withSession(service, request, reply, rules, async (verified, signal) => {
      const result = work(verified);
      await verifyAgain(service, verified, signal);
      return result;
    });
  }
  app.get<{ Querystring: ImportListQuery }>(
    '/api/v1/imports',
    {
      attachValidation: true,
      schema: { querystring: schemas.list, response: { 200: responses.list } },
    },
    (request, reply) => boundary(request, reply, false, (v) => imports.list(v, request.query)),
  );
  app.get<{ Params: { id: string } }>(
    '/api/v1/imports/:id',
    {
      attachValidation: true,
      schema: {
        params: schemas.params,
        querystring: schemas.empty,
        response: { 200: responses.detail },
      },
    },
    (request, reply) =>
      boundary(request, reply, false, (v) => imports.detail(v, request.params.id)),
  );
  app.post<{ Body: ImportCreateRequest }>(
    '/api/v1/imports',
    {
      attachValidation: true,
      schema: {
        querystring: schemas.empty,
        body: schemas.create,
        response: { 202: responses.detail },
      },
    },
    async (request, reply) =>
      reply
        .code(202)
        .send(await boundary(request, reply, true, (v) => imports.create(v, request.body))),
  );
  app.post<{ Params: { id: string }; Body: ImportRetryRequest }>(
    '/api/v1/imports/:id/retries',
    {
      attachValidation: true,
      schema: {
        params: schemas.params,
        querystring: schemas.empty,
        body: schemas.retry,
        response: { 202: responses.detail },
      },
    },
    async (request, reply) =>
      reply
        .code(202)
        .send(
          await boundary(request, reply, true, (v) =>
            imports.retry(v, request.params.id, request.body),
          ),
        ),
  );
  app.delete<{ Params: { id: string } }>(
    '/api/v1/imports/:id',
    {
      attachValidation: true,
      schema: {
        params: schemas.params,
        querystring: schemas.empty,
        response: { 200: responses.detail },
      },
    },
    (request, reply) => boundary(request, reply, true, (v) => imports.cancel(v, request.params.id)),
  );
}
