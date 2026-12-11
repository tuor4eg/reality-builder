import type { FastifyPluginAsync } from 'fastify';
import { LifecycleError } from '../events/service.ts';
import type { EventService } from '../events/service.ts';
import type { ParticipantService, ParticipantFilter } from './service.ts';

export const participantAdminRoutes: FastifyPluginAsync<{
  service: ParticipantService;
  events: EventService;
  csrf: (cookie: string | undefined) => string;
}> = async (app, { service, events, csrf }) => {
  app.get<{ Querystring: Record<string, string> }>('/', async (request, reply) => {
    const query = request.query;
    if (Object.values(query).some((value) => typeof value !== 'string')) throw new LifecycleError('Некорректный фильтр');
    const filter: ParticipantFilter = {};
    if (query.search) filter.search = query.search;
    if (query.transport) filter.transport = query.transport;
    if (query.blocked) {
      if (!['yes', 'no'].includes(query.blocked)) throw new LifecycleError('Некорректный фильтр блокировки');
      filter.blocked = query.blocked === 'yes';
    }
    if (query.eventId) {
      const eventId = Number(query.eventId);
      if (!Number.isSafeInteger(eventId) || eventId <= 0) throw new LifecycleError('Некорректный фильтр события');
      filter.eventId = eventId;
    }
    return reply.viewAsync('admin/participants.ejs', {
      title: 'Участники', currentPage: 'participants',
      items: service.list(filter).map((participant) => ({ ...participant, memberships: service.memberships(participant.id) })),
      transports: service.transports(), events: events.list(), query, csrf: csrf(request.headers.cookie),
    });
  });
  app.post<{ Params: { id: string }; Body: { action?: string } }>('/:id/block', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id <= 0 || !['block', 'unblock'].includes(request.body?.action ?? '')) {
      throw new LifecycleError('Некорректное действие');
    }
    service.setBlocked(id, request.body.action === 'block');
    return reply.redirect('/admin/participants');
  });
  app.setErrorHandler((error, _request, reply) => {
    if (!(error instanceof LifecycleError)) throw error;
    return reply.code(400).viewAsync('admin/event-error.ejs', {
      title: 'Проверьте данные', currentPage: 'participants', error: error.message,
    });
  });
};
