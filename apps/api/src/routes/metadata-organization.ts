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
import { withAccessToken, withMetadataPrincipal } from '../auth/authenticated-request.js';
import { ApiError, type SessionService } from '../auth/session-service.js';
import type { AccessTokenPrincipal } from '../auth/metadata-principal.js';
import { createOrganizationService } from '../metadata/organization-service.js';

export function registerMetadataOrganizationRoutes(
  app: FastifyInstance,
  sessionService: SessionService,
) {
  let organization: ReturnType<typeof createOrganizationService> | undefined;
  const getService = () => (organization ??= createOrganizationService(sessionService));
  const organizing = {
    scopes: ['metadata:read', 'metadata:write', 'media:organize'],
  } as const;
  const boundary = <T, Input = void>(
    request: FastifyRequest,
    reply: FastifyReply,
    rules: { scopes: readonly AccessTokenScope[]; validate?: () => Input },
    work: (
      organization: ReturnType<typeof getService>,
      principal: AccessTokenPrincipal,
      signal: AbortSignal,
      input: Input,
    ) => Promise<T> | T,
  ) =>
    withAccessToken(
      sessionService,
      request,
      reply,
      { write: request.method === 'POST', ...rules },
      (principal, signal, input: Input) => work(getService(), principal, signal, input),
    );
  /** A request that its schema admits can still name the same target twice. */
  const decoded =
    <T>(decode: (body: unknown) => T, request: FastifyRequest) =>
    () => {
      try {
        return decode(request.body);
      } catch {
        throw new ApiError(400, 'invalid_request');
      }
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
      withMetadataPrincipal(
        sessionService,
        request,
        reply,
        {
          write: true,
          accepts: ['cookie', 'access_token'],
          validate: decoded(decodeOrganizationStatusRequest, request),
        },
        (principal, signal, body) => getService().statuses(principal, body, signal),
      ),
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
        { scopes: ['metadata:read', 'collections:read'] },
        (organization, principal, signal) =>
          organization.selection(principal, request.body, signal),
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
        {
          scopes: ['metadata:read', 'media:organize'],
          validate: decoded(decodeUnorganizedSelectionRequest, request),
        },
        (organization, principal, signal, body) =>
          organization.unorganizedSelection(principal, body, signal),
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
        { scopes: ['metadata:read', 'media:organize'] },
        (organization, principal, signal) =>
          organization.unorganizedSelectionPage(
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
        { scopes: ['collections:read', 'media:organize'] },
        (organization, principal, signal) =>
          organization.referenceSnapshot(principal, request.body, signal),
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
        { scopes: ['collections:read', 'media:organize'] },
        (organization, principal, signal) =>
          organization.restoreReferences(principal, request.body, signal),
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
      boundary(request, reply, organizing, (organization, principal) =>
        organization.candidateList(principal, request.query),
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
      boundary(request, reply, organizing, (organization, principal) =>
        organization.preview(principal, request.body),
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
          await boundary(request, reply, organizing, (organization, principal) =>
            organization.submit(principal, request.body),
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
          await boundary(request, reply, organizing, (organization, principal) =>
            organization.adoptNoOp(principal, request.body),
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
      boundary(request, reply, organizing, (organization, principal) =>
        organization.detail(principal, request.params.id),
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
          await boundary(request, reply, organizing, (organization, principal) =>
            organization.retry(principal, request.params.id, request.body),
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
      boundary(request, reply, organizing, (organization, principal) =>
        organization.approveTargetReplacement(principal, request.params.id, request.body),
      ),
  );
}
