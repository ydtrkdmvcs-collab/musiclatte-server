import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  organizationRequestSchemas as requests,
  organizationResponseSchemas as responses,
  type OrganizationJobRequest,
  type OrganizationPreviewRequest,
  type OrganizationSelectionRequest,
  type OrganizationReferenceRestoreRequest,
  type OrganizationStatusRequest,
  type OrganizationTargetReplacementRequest,
  type UnorganizedSelectionRequest,
  type AccessTokenScope,
  decodeOrganizationStatusRequest,
  decodeUnorganizedSelectionRequest,
} from '@musiclatte/contracts';
import { whileConnected } from '../auth/authenticated-request.js';
import { requiredCredentials } from '../auth/guards.js';
import { cookieMutation, requireJSON } from '../auth/csrf.js';
import { ApiError, type SessionService } from '../auth/session-service.js';
import {
  verifyAccessTokenPrincipal,
  verifyMetadataPrincipal,
  type MetadataPrincipal,
} from '../auth/metadata-principal.js';
import { createOrganizationService } from '../metadata/organization-service.js';

export function registerMetadataOrganizationRoutes(
  app: FastifyInstance,
  sessionService: SessionService,
) {
  let organization: ReturnType<typeof createOrganizationService> | undefined;
  const getService = () => (organization ??= createOrganizationService(sessionService));
  const boundary = async <T>(
    request: FastifyRequest,
    reply: FastifyReply,
    options: { json: boolean; scopes: readonly AccessTokenScope[] },
    work: (
      principal: Awaited<ReturnType<typeof verifyAccessTokenPrincipal>>,
      signal: AbortSignal,
    ) => Promise<T> | T,
  ) => {
    if (request.validationError) throw new ApiError(400, 'invalid_request');
    const credentials = requiredCredentials(request, sessionService);
    if (
      credentials.scheme !== 'bearer' ||
      !credentials.token.startsWith('mlpat_') ||
      new URL(request.url, sessionService.options.origin).searchParams.has('token')
    )
      throw new ApiError(403, 'forbidden');
    if (options.json) requireJSON(request);
    return whileConnected(request, reply, async (signal) => {
      const principal = await verifyAccessTokenPrincipal(
        sessionService,
        credentials.token,
        options.scopes,
      );
      return work(principal, signal);
    });
  };
  const writeBoundary = {
    json: true,
    scopes: ['metadata:read', 'metadata:write', 'media:organize'],
  } as const;
  const statusBoundary = async <T>(
    request: FastifyRequest,
    reply: FastifyReply,
    work: (principal: MetadataPrincipal, signal: AbortSignal) => Promise<T> | T,
  ) => {
    if (new URL(request.url, sessionService.options.origin).searchParams.has('token'))
      throw new ApiError(403, 'forbidden');
    const credentials = requiredCredentials(request, sessionService);
    if (credentials.token.startsWith('mlpat_')) {
      if (credentials.scheme !== 'bearer') throw new ApiError(403, 'forbidden');
      requireJSON(request);
    } else {
      if (credentials.scheme !== 'cookie') throw new ApiError(403, 'forbidden');
      cookieMutation(request, sessionService, credentials.token);
    }
    if (request.validationError) throw new ApiError(400, 'invalid_request');
    return whileConnected(request, reply, async (signal) => {
      const principal = await verifyMetadataPrincipal(request, sessionService, ['metadata:read']);
      return work(principal, signal);
    });
  };
  app.post<{ Body: OrganizationStatusRequest }>(
    '/api/v1/metadata-organization/statuses',
    {
      attachValidation: true,
      schema: {
        querystring: requests.empty,
        body: requests.statuses,
        response: { 200: responses.statuses },
      },
    },
    (request, reply) =>
      statusBoundary(request, reply, (principal, signal) => {
        let body: OrganizationStatusRequest;
        try {
          body = decodeOrganizationStatusRequest(request.body);
        } catch {
          throw new ApiError(400, 'invalid_request');
        }
        return getService().statuses(principal, body, signal);
      }),
  );
  app.post<{ Body: OrganizationSelectionRequest }>(
    '/api/v1/metadata-organization/selections',
    {
      attachValidation: true,
      schema: {
        querystring: requests.empty,
        body: requests.selection,
        response: { 200: responses.selection },
      },
    },
    (request, reply) =>
      boundary(
        request,
        reply,
        { json: true, scopes: ['metadata:read', 'collections:read'] },
        (principal, signal) => getService().selection(principal, request.body, signal),
      ),
  );
  app.post<{ Body: UnorganizedSelectionRequest }>(
    '/api/v1/metadata-organization/unorganized-selections',
    {
      attachValidation: true,
      schema: {
        querystring: requests.empty,
        body: requests.unorganizedSelection,
        response: { 200: responses.unorganizedSelection },
      },
    },
    (request, reply) =>
      boundary(
        request,
        reply,
        { json: true, scopes: ['metadata:read', 'media:organize'] },
        (principal, signal) => {
          let body: UnorganizedSelectionRequest;
          try {
            body = decodeUnorganizedSelectionRequest(request.body);
          } catch {
            throw new ApiError(400, 'invalid_request');
          }
          return getService().unorganizedSelection(principal, body, signal);
        },
      ),
  );
  app.get<{
    Params: { id: string };
    Querystring: { cursor: string; limit?: string };
  }>(
    '/api/v1/metadata-organization/unorganized-selections/:id/pages',
    {
      attachValidation: true,
      schema: {
        params: requests.params,
        querystring: requests.unorganizedSelectionPage,
        response: { 200: responses.unorganizedSelection },
      },
    },
    (request, reply) =>
      boundary(
        request,
        reply,
        { json: false, scopes: ['metadata:read', 'media:organize'] },
        (principal, signal) =>
          getService().unorganizedSelectionPage(
            principal,
            {
              selectionId: request.params.id,
              cursor: request.query.cursor,
              ...(request.query.limit ? { limit: request.query.limit } : {}),
            },
            signal,
          ),
      ),
  );
  app.post<{ Body: { trackId: string } }>(
    '/api/v1/metadata-organization/reference-snapshots',
    {
      attachValidation: true,
      schema: {
        querystring: requests.empty,
        body: requests.referenceSnapshot,
        response: { 200: responses.referenceSnapshot },
      },
    },
    (request, reply) =>
      boundary(
        request,
        reply,
        { json: true, scopes: ['collections:read', 'media:organize'] },
        (principal, signal) => getService().referenceSnapshot(principal, request.body, signal),
      ),
  );
  app.post<{ Body: OrganizationReferenceRestoreRequest }>(
    '/api/v1/metadata-organization/reference-restores',
    {
      attachValidation: true,
      bodyLimit: 4 * 1024 * 1024,
      schema: {
        querystring: requests.empty,
        body: requests.referenceRestore,
        response: { 200: responses.referenceRestore },
      },
    },
    (request, reply) =>
      boundary(
        request,
        reply,
        { json: true, scopes: ['collections:read', 'media:organize'] },
        (principal, signal) => getService().restoreReferences(principal, request.body, signal),
      ),
  );
  app.get<{ Querystring: { title: string; libraryId?: string; limit?: string } }>(
    '/api/v1/metadata-organization/candidates',
    {
      attachValidation: true,
      schema: {
        querystring: requests.candidates,
        response: { 200: responses.candidates },
      },
    },
    (request, reply) =>
      boundary(request, reply, { ...writeBoundary, json: false }, (principal) =>
        getService().candidateList(principal, request.query),
      ),
  );
  app.post<{ Body: OrganizationPreviewRequest }>(
    '/api/v1/metadata-organization/previews',
    {
      attachValidation: true,
      schema: {
        querystring: requests.empty,
        body: requests.preview,
        response: { 200: responses.preview },
      },
    },
    (request, reply) =>
      boundary(request, reply, writeBoundary, (principal) =>
        getService().preview(principal, request.body),
      ),
  );
  app.post<{ Body: OrganizationJobRequest }>(
    '/api/v1/metadata-organization-jobs',
    {
      attachValidation: true,
      bodyLimit: 65536,
      schema: {
        querystring: requests.empty,
        body: requests.create,
        response: { 202: responses.job },
      },
    },
    async (request, reply) =>
      reply
        .code(202)
        .send(
          await boundary(request, reply, writeBoundary, (principal) =>
            getService().submit(principal, request.body),
          ),
        ),
  );
  app.post<{ Body: OrganizationJobRequest }>(
    '/api/v1/metadata-organization-no-op-jobs',
    {
      attachValidation: true,
      bodyLimit: 65536,
      schema: {
        querystring: requests.empty,
        body: requests.create,
        response: { 202: responses.job },
      },
    },
    async (request, reply) =>
      reply
        .code(202)
        .send(
          await boundary(request, reply, writeBoundary, (principal) =>
            getService().adoptNoOp(principal, request.body),
          ),
        ),
  );
  app.get<{ Params: { id: string } }>(
    '/api/v1/metadata-organization-jobs/:id',
    {
      attachValidation: true,
      schema: {
        params: requests.params,
        querystring: requests.empty,
        response: { 200: responses.job },
      },
    },
    (request, reply) =>
      boundary(request, reply, { ...writeBoundary, json: false }, (principal) =>
        getService().detail(principal, request.params.id),
      ),
  );
  app.post<{ Params: { id: string }; Body: { operationId: string } }>(
    '/api/v1/metadata-organization-jobs/:id/retries',
    {
      attachValidation: true,
      schema: {
        params: requests.params,
        querystring: requests.empty,
        body: requests.retry,
        response: { 202: responses.job },
      },
    },
    async (request, reply) =>
      reply
        .code(202)
        .send(
          await boundary(request, reply, writeBoundary, (principal) =>
            getService().retry(principal, request.params.id, request.body),
          ),
        ),
  );
  app.post<{ Params: { id: string }; Body: OrganizationTargetReplacementRequest }>(
    '/api/v1/metadata-organization-jobs/:id/target-replacements',
    {
      attachValidation: true,
      schema: {
        params: requests.params,
        querystring: requests.empty,
        body: requests.targetReplacement,
        response: { 200: responses.job },
      },
    },
    (request, reply) =>
      boundary(request, reply, writeBoundary, (principal) =>
        getService().approveTargetReplacement(principal, request.params.id, request.body),
      ),
  );
}
