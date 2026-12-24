import type { ScanSettingsRequest } from '@musiclatte/contracts';
import { createScanScheduler } from '../scan/scheduler.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ApiError, type SessionService } from '../auth/session-service.js';
import { withoutQuery, withSession, type VerifiedSession } from '../auth/authenticated-request.js';
function requireScanner(service: SessionService, { identity }: VerifiedSession): void {
  if (!service.options.allowScan || identity.adminRole !== true)
    throw new ApiError(403, 'forbidden');
}
export function registerScanRoute(app: FastifyInstance, service: SessionService) {
  registerSchedule(app, service);
  app.post(
    '/api/v1/scan',
    {
      attachValidation: true,
      schema: { body: { type: 'object', properties: {}, additionalProperties: false } },
    },
    async (request, reply) =>
      withSession(
        service,
        request,
        reply,
        { write: true, validate: () => withoutQuery(request) },
        async (verified) => {
          requireScanner(service, verified);
          try {
            await verified.upstream.startScan();
            return { schemaVersion: 1, accepted: true };
          } catch (error) {
            return service.rejectUpstream(error, verified.session.raw);
          }
        },
      ),
  );
}

/** Global schedule settings require the same freshly verified scan permission as manual scans. */
function registerSchedule(app: FastifyInstance, service: SessionService) {
  const scheduler = service.options.scan ? createScanScheduler(service.options.scan) : undefined;
  const asScanner = <T>(
    request: FastifyRequest,
    reply: FastifyReply,
    write: boolean,
    work: (verified: VerifiedSession, signal: AbortSignal) => Promise<T> | T,
  ) =>
    withSession(
      service,
      request,
      reply,
      { write, validate: () => withoutQuery(request) },
      (verified, signal) => {
        requireScanner(service, verified);
        return work(verified, signal);
      },
    );
  const settings = () => {
    if (!scheduler) throw new ApiError(503, 'upstream_unavailable');
    return scheduler;
  };
  app.get('/api/v1/scan', (request, reply) =>
    asScanner(request, reply, false, async (verified, signal) => {
      try {
        return { schemaVersion: 1, ...(await verified.upstream.getScanStatus({ signal })) };
      } catch (error) {
        return service.rejectUpstream(error, verified.session.raw);
      }
    }),
  );
  app.get('/api/v1/scan/schedule', (request, reply) =>
    asScanner(request, reply, false, () => settings().read()),
  );
  app.put<{ Body: ScanSettingsRequest }>(
    '/api/v1/scan/schedule',
    {
      attachValidation: true,
      schema: {
        body: {
          type: 'object',
          required: ['enabled', 'intervalMinutes'],
          additionalProperties: false,
          properties: {
            enabled: { type: 'boolean' },
            intervalMinutes: { type: 'integer', minimum: 15, maximum: 10080 },
          },
        },
      },
    },
    (request, reply) =>
      asScanner(request, reply, true, (verified) =>
        settings().update(request.body, verified.session.proof),
      ),
  );
  if (scheduler) {
    let timer: ReturnType<typeof setInterval> | undefined;
    app.addHook('onReady', async () => {
      timer = setInterval(() => {
        void scheduler.tick().catch(() => {});
      }, 15000);
      timer.unref();
      void scheduler.tick().catch(() => {});
    });
    app.addHook('preClose', async () => {
      clearInterval(timer);
      await scheduler.close();
    });
  }
}
