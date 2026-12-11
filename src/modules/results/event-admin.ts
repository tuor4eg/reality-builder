import type { FastifyPluginAsync } from 'fastify';
import type { EventResultService } from './event-result.ts';
import type { ResultWorker } from './worker.ts';
import type { EventService } from '../events/service.ts';
import { LifecycleError } from '../events/service.ts';
import { localTime, utcTime } from '../events/time.ts';

export const eventResultAdminRoutes: FastifyPluginAsync<{
  service: EventResultService; worker: ResultWorker; events: EventService; csrf: (cookie: string | undefined) => string;
}> = async (app, { service, worker, events, csrf }) => {
  function id(value: string) {
    const result = Number(value);
    if (!Number.isSafeInteger(result) || result < 1) throw new LifecycleError('Некорректный ID');
    return result;
  }
  app.get<{ Params: { eventId: string } }>('/:eventId/result', async (request, reply) => {
    const eventId = id(request.params.eventId);
    const current = service.initialize(eventId);
    const waiting = service.readiness(eventId);
    const stale = current.work && !waiting && JSON.stringify(service.source(eventId)) !== JSON.stringify(current.work.source);
    return reply.viewAsync('admin/event-result.ejs', { title: 'Итог события', currentPage: 'events', owner: events.event(eventId),
      result: current, waiting: waiting || (stale ? 'Исходные данные изменились. Требуется повторная генерация' : ''),
      statistics: current.work?.source.statistics ?? (!waiting ? service.source(eventId).statistics : null),
      csrf: csrf(request.headers.cookie), localTime });
  });
  app.post<{ Params: { eventId: string }; Body: Record<string, string> }>('/:eventId/result', async (request, reply) => {
    const eventId = id(request.params.eventId);
    const form = request.body;
    const revision = Number(form.revision);
    switch (form.action) {
      case 'configure': service.configure(eventId, revision, form.instructions ?? '', form.autoPublish === 'on', utcTime(form.publicationAt ?? '', events.event(eventId).timezone)); break;
      case 'generate': service.enqueue(eventId, revision); break;
      case 'publish': service.publish(eventId, revision); break;
      case 'save': {
        let raw: unknown;
        try { raw = JSON.parse(form.result ?? ''); } catch { throw new LifecycleError('Некорректный JSON итога'); }
        service.edit(eventId, revision, raw); break;
      }
      default: throw new LifecycleError('Неизвестное действие');
    }
    void worker.runNext().catch(() => request.log.error('Event result processing failed'));
    return reply.redirect('/admin/events/' + eventId + '/result');
  });
  app.setErrorHandler((error, _request, reply) => {
    if (!(error instanceof LifecycleError)) throw error;
    return reply.code(400).viewAsync('admin/event-error.ejs', { title: 'Проверьте итог', currentPage: 'events', error: error.message });
  });
};
