import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  metadataRequestSchemas as schemas,
  metadataResponseSchemas as responses,
  type MetadataJobRequest,
  type AutomationJobRequest,
  automationJobRequestSchema,
} from '@musiclatte/contracts';
import { createAutomationService } from '../curation/automation-service.js';
import {
  withMetadataPrincipal,
  type CredentialKind,
  type RequestRules,
} from '../auth/authenticated-request.js';
import { requiredCredentials } from '../auth/guards.js';
import { ApiError, type SessionService } from '../auth/session-service.js';
import { createMetadataService, type MetadataService } from '../metadata/service.js';
import { metadataErrors } from '../metadata/provider.js';
import { createMetadataChangesService } from '../metadata/changes-service.js';
import { proxyMedia } from '../media/proxy.js';
import type { VerifiedMetadataSession } from '../metadata/resolver.js';

const writeScopes = ['metadata:read', 'metadata:write'] as const;

export function registerMetadataRoutes(app: FastifyInstance, service: SessionService) {
  let metadata: MetadataService | undefined;
  let automation: ReturnType<typeof createAutomationService> | undefined;
  const getService = () => (metadata ??= createMetadataService(service));
  const read = {};
  const sessionRead = { accepts: ['cookie', 'bearer'] as CredentialKind[] };
  const browserWrite = { write: true, accepts: ['cookie'] as CredentialKind[] };
  const write = { write: true, accepts: ['cookie', 'access_token'] as CredentialKind[] };
  app.post<{ Params: { id: string }; Body: { operationId: string; itemIds: string[] } }>(
    '/api/v1/metadata-jobs/:id/rechecks',
    {
      attachValidation: true,
      schema: {
        params: schemas.params,
        querystring: schemas.empty,
        body: schemas.recheck,
        response: { 202: responses.detail },
      },
    },
    async (request, reply) =>
      reply
        .code(202)
        .send(
          await boundary(request, reply, write, (m, v) =>
            m.recheck(v, request.params.id, request.body),
          ),
        ),
  );
  app.get<{ Querystring: { cursor?: string; limit?: string } }>(
    '/api/v1/metadata-changes',
    {
      attachValidation: true,
      schema: { querystring: schemas.list, response: { 200: responses.changes } },
    },
    (request, reply) =>
      boundary(request, reply, read, (m, v) =>
        createMetadataChangesService(service, m.provider).list(v, request.query),
      ),
  );
  app.get<{ Params: { id: string; revision: string } }>(
    '/api/v1/media/cover/:id/revisions/:revision',
    {
      exposeHeadRoute: true,
      attachValidation: true,
      schema: {
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'revision'],
          properties: {
            id: schemas.trackParams.properties.id,
            revision: schemas.params.properties.id,
          },
        },
        querystring: schemas.empty,
      },
    },
    async (request, reply) => {
      requiredCredentials(request, service);
      if (request.validationError) throw new ApiError(400, 'invalid_request');
      return proxyMedia(service, request, reply, 'cover', request.params.id, {
        freshCover: true,
        authorize: (v) =>
          metadataErrors(() =>
            createMetadataChangesService(service, getService().provider).authorizeCover(
              v,
              request.params.id,
              request.params.revision,
            ),
          ),
      });
    },
  );
  /** Work on metadata, for an account that still has the permission when the work is done. */
  function boundary<T, Input = void>(
    request: FastifyRequest,
    reply: FastifyReply,
    rules: RequestRules<Input>,
    work: (
      metadata: MetadataService,
      verified: VerifiedMetadataSession,
      input: Input,
    ) => Promise<T>,
  ): Promise<T> {
    return withMetadataPrincipal(
      service,
      request,
      reply,
      { ...rules, confirm: true, ...(rules.write ? { scopes: writeScopes } : {}) },
      (principal, _signal, input) => metadataErrors(() => work(getService(), principal, input)),
    );
  }
  app.get<{ Params: { id: string } }>(
    '/api/v1/tracks/:id/metadata',
    {
      attachValidation: true,
      schema: {
        params: schemas.trackParams,
        querystring: schemas.empty,
        response: { 200: responses.snapshot },
      },
    },
    (request, reply) => boundary(request, reply, read, (m, v) => m.read(v, request.params.id)),
  );
  app.get<{ Params: { id: string; frameId: string } }>(
    '/api/v1/tracks/:id/metadata/cover/:frameId',
    { attachValidation: true, schema: { params: schemas.frameParams, querystring: schemas.empty } },
    async (request, reply) => {
      const image = await boundary(request, reply, read, (m, v) =>
        m.frame(v, request.params.id, request.params.frameId),
      );
      return reply
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .type(image.mimeType)
        .send(image.data);
    },
  );
  app.post<{ Body: Pick<MetadataJobRequest, 'targets' | 'patch'> }>(
    '/api/v1/metadata-previews',
    {
      attachValidation: true,
      bodyLimit: 1024 * 1024,
      schema: {
        querystring: schemas.empty,
        body: schemas.preview,
        response: { 200: responses.preview },
      },
    },
    (request, reply) => boundary(request, reply, write, (m, v) => m.preview(v, request.body)),
  );
  app.get<{ Params: { id: string; itemId: string } }>(
    '/api/v1/metadata-jobs/:id/items/:itemId/intent',
    {
      attachValidation: true,
      schema: {
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'itemId'],
          properties: { id: schemas.params.properties.id, itemId: schemas.params.properties.id },
        },
        querystring: schemas.empty,
        response: { 200: schemas.preview },
      },
    },
    (request, reply) =>
      boundary(request, reply, read, (m, v) =>
        m.intent(v, request.params.id, request.params.itemId),
      ),
  );
  app.get<{ Params: { id: string; itemId: string } }>(
    '/api/v1/metadata-jobs/:id/items/:itemId/restore-preview',
    {
      attachValidation: true,
      schema: {
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'itemId'],
          properties: { id: schemas.params.properties.id, itemId: schemas.params.properties.id },
        },
        querystring: schemas.empty,
      },
    },
    (request, reply) =>
      boundary(request, reply, sessionRead, (m, v) =>
        m.restorePreview(v, request.params.id, request.params.itemId),
      ),
  );
  app.post<{ Body: MetadataJobRequest | AutomationJobRequest }>(
    '/api/v1/metadata-jobs',
    {
      attachValidation: true,
      bodyLimit: 1024 * 1024,
      schema: {
        querystring: schemas.empty,
        body: { oneOf: [schemas.create, automationJobRequestSchema] },
      },
    },
    async (request, reply) => {
      const auto =
        !!request.body && typeof request.body === 'object' && 'automation' in request.body;
      if (!auto)
        return reply
          .code(202)
          .send(await boundary(request, reply, browserWrite, (m, v) => m.submit(v, request.body)));
      const result = await withMetadataPrincipal(
        service,
        request,
        reply,
        { write: true, scopes: writeScopes },
        (principal) =>
          metadataErrors(() =>
            (automation ??= createAutomationService(service)).submitAutomationJob(
              principal,
              request.body as AutomationJobRequest,
            ),
          ),
      );
      return reply.code('dryRun' in result ? 200 : result.job ? 202 : 422).send(result);
    },
  );
  app.get<{ Querystring: { cursor?: string; limit?: string } }>(
    '/api/v1/metadata-jobs',
    {
      attachValidation: true,
      schema: { querystring: schemas.list, response: { 200: responses.list } },
    },
    (request, reply) => boundary(request, reply, read, (m, v) => m.list(v, request.query)),
  );
  app.get<{ Params: { id: string } }>(
    '/api/v1/metadata-jobs/:id',
    {
      attachValidation: true,
      schema: {
        params: schemas.params,
        querystring: schemas.empty,
      },
    },
    (request, reply) => boundary(request, reply, read, (m, v) => m.detail(v, request.params.id)),
  );
  app.post<{
    Params: { id: string };
    Body: { operationId: string; items: { itemId: string; expectedRevision: string }[] };
  }>(
    '/api/v1/metadata-jobs/:id/retries',
    {
      attachValidation: true,
      bodyLimit: 1024 * 1024,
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
          await boundary(request, reply, write, (m, v) =>
            m.retry(v, request.params.id, request.body),
          ),
        ),
  );
  app.post<{
    Params: { id: string };
    Body: { operationId: string; itemId: string; currentExpectedRevision: string };
  }>(
    '/api/v1/metadata-jobs/:id/restores',
    {
      attachValidation: true,
      schema: {
        params: schemas.params,
        querystring: schemas.empty,
        body: schemas.restore,
        response: { 202: responses.detail },
      },
    },
    async (request, reply) =>
      reply
        .code(202)
        .send(
          await boundary(request, reply, browserWrite, (m, v) =>
            m.restore(v, request.params.id, request.body),
          ),
        ),
  );
  app.get<{ Params: { id: string } }>(
    '/api/v1/metadata-covers/:id',
    { attachValidation: true, schema: { params: schemas.params, querystring: schemas.empty } },
    async (request, reply) => {
      const image = await boundary(request, reply, read, (m, v) =>
        m.covers.read(v, request.params.id),
      );
      return reply
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .type(image.mimeType)
        .send(image.data);
    },
  );
  app.register(async (scope) => {
    scope.addContentTypeParser(
      ['image/png', 'image/jpeg'],
      { parseAs: 'buffer', bodyLimit: 8 * 1024 * 1024 },
      (_request, body, done) => done(null, body),
    );
    scope.post<{ Body: Buffer }>(
      '/api/v1/metadata-covers',
      {
        attachValidation: true,
        bodyLimit: 8 * 1024 * 1024,
        schema: { querystring: schemas.empty, response: { 201: responses.upload } },
      },
      async (request, reply) => {
        const upload = () => {
          const operation = request.headers['x-operation-id'];
          const library = request.headers['x-metadata-library-id'];
          if (typeof operation !== 'string' || typeof library !== 'string')
            throw new ApiError(400, 'invalid_request');
          return { operation, library, mime: String(request.headers['content-type']) };
        };
        const result = await boundary(
          request,
          reply,
          { ...write, body: ['image/jpeg', 'image/png'], validate: upload },
          (m, v, { operation, library, mime }) =>
            m.covers.upload(v, library, operation, mime, request.body),
        );
        return reply.code(201).send(result);
      },
    );
  });
}
