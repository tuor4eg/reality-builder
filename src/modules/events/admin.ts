import type { FastifyPluginAsync } from 'fastify';
import { LifecycleError } from './service.ts';
import type { SubmissionService, SubmissionFilter } from '../submissions/service.ts';
import type { ParticipantService } from '../participants/service.ts';
import type { EventService } from './service.ts';
import { localTime, utcTime, timezoneLabel } from './time.ts';

type Form = Record<string, string>;
function id(value: string | undefined) {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result <= 0) throw new LifecycleError('Некорректный ID');
  return result;
}
function eventInput(form: Form) {
  const timezone = form.timezone ?? '';
  try { new Intl.DateTimeFormat('ru', { timeZone: timezone }); }
  catch { throw new LifecycleError('Некорректный часовой пояс'); }
  return {
    title: form.title ?? '', description: form.description ?? '', timezone,
    aggregationInstructions: form.aggregationInstructions ?? '', generationInstructions: form.generationInstructions ?? '',
    summarizationInstructions: form.summarizationInstructions ?? '', reviewInstructions: form.reviewInstructions ?? '',
    moderationInstructions: form.moderationInstructions ?? '',
    welcomeMessage: form.welcomeMessage ?? '', participationRules: form.participationRules ?? '',
    informationUrl: form.informationUrl?.trim() || null,
    startsAt: utcTime(form.startsAt ?? '', timezone),
    endsAt: utcTime(form.endsAt ?? '', timezone),
    publicationAt: utcTime(form.publicationAt ?? '', timezone),
    autoPublish: form.autoPublish === 'on',
  };
}

export const eventAdminRoutes: FastifyPluginAsync<{
  service: EventService;
  participants: ParticipantService;
  submissions: SubmissionService;
  csrf: (cookie: string | undefined) => string;
}> = async (app, { service, participants, submissions, csrf }) => {
  app.get('/', async (request, reply) => {
    service.reconcile();
    return reply.viewAsync('admin/events.ejs', {
      title: 'События', currentPage: 'events', items: service.list(),
      csrf: csrf(request.headers.cookie), localTime, error: '',
    });
  });
  const timezones = ['UTC', ...Intl.supportedValuesOf('timeZone')];
  app.get<{ Params: { id: string } }>('/:id/delete', async (request, reply) => {
    const owner = service.event(id(request.params.id));
    return reply.viewAsync('admin/event-delete.ejs', {
      title: 'Удалить событие', currentPage: 'events', owner, reason: service.deletionReason(owner.id),
      csrf: csrf(request.headers.cookie),
    });
  });
  app.post<{ Params: { id: string }; Body: Form }>('/:id/delete', async (request, reply) => {
    if (request.body.confirmation !== 'delete') throw new LifecycleError('Подтвердите удаление события');
    const revision = Number(request.body.updatedAt);
    if (!Number.isSafeInteger(revision)) throw new LifecycleError('Некорректная версия события');
    service.deleteEvent(id(request.params.id), revision);
    return reply.redirect('/admin/events');
  });
  app.get('/new', async (request, reply) => reply.viewAsync('admin/event-form.ejs', {
    title: 'Добавить событие', currentPage: 'events', action: '/admin/events',
    value: { title: '', description: '', timezone: 'UTC', startsAt: null, endsAt: null, publicationAt: null, autoPublish: true },
    csrf: csrf(request.headers.cookie), localTime, timezones, timezoneLabel,
  }));
  app.get<{ Params: { id: string } }>('/:id/edit', async (request, reply) => {
    service.reconcile();
    const owner = service.event(id(request.params.id));
    return reply.viewAsync('admin/event-form.ejs', {
      title: 'Изменить событие', currentPage: 'events', action: '/admin/events/' + owner.id,
      value: owner, csrf: csrf(request.headers.cookie), localTime,
      timezoneLabel,
      timezones: [...new Set([...timezones, owner.timezone])].sort(),
    });
  });
  app.get<{ Params: { id: string } }>('/:id', async (request, reply) => {
    service.reconcile();
    const owner = service.event(id(request.params.id));
    return reply.viewAsync('admin/event.ejs', {
      title: owner.title, currentPage: 'events', owner, participantCounts: participants.eventCounts(owner.id),
      submissionCounts: submissions.eventCounts(owner.id),
      items: service.listStages(owner.id).map((stage) => ({ ...stage, submissionCounts: submissions.counts(stage.id) })), csrf: csrf(request.headers.cookie),
      localTime, error: '',
    });
  });
  app.get<{ Params: { id: string } }>('/:id/stages/new', async (request, reply) => {
    service.reconcile();
    const owner = service.event(id(request.params.id));
    if (!['draft', 'announced', 'active'].includes(owner.state)) throw new LifecycleError('Добавление этапов завершено');
    return reply.viewAsync('admin/stage-form.ejs', {
      title: 'Добавить этап', currentPage: 'events', owner,
      value: { title: '', description: '', task: '', example: null, maxLength: 150, autoPublish: null, opensAt: null, closesAt: null },
      editable: true, publicationEditable: true,
      action: '/admin/events/' + owner.id + '/stages', csrf: csrf(request.headers.cookie), localTime,
    });
  });
  app.get<{ Params: { id: string; stageId: string } }>('/:id/stages/:stageId/edit', async (request, reply) => {
    service.reconcile();
    const owner = service.event(id(request.params.id));
    const value = service.stage(id(request.params.stageId));
    if (value.eventId !== owner.id) throw new LifecycleError('Этап другого события');
    const editable = value.state === 'pending' && value.opensAt > Date.now() &&
      ['draft', 'announced', 'active'].includes(owner.state);
    return reply.viewAsync('admin/stage-form.ejs', {
      title: editable || owner.state !== 'completed' ? 'Изменить этап' : 'Просмотр этапа',
      currentPage: 'events', owner, value, editable, publicationEditable: owner.state !== 'completed',
      action: '/admin/events/' + owner.id + '/stages' + (editable ? '' : '/' + value.id + '/action'),
      csrf: csrf(request.headers.cookie), localTime,
    });
  });
  app.get<{ Params: { id: string; stageId: string }; Querystring: Form }>('/:id/stages/:stageId/submissions', async (request, reply) => {
    const owner = service.event(id(request.params.id));
    const stage = service.stage(id(request.params.stageId));
    if (stage.eventId !== owner.id) throw new LifecycleError('Этап другого события');
    const query = request.query;
    if (Object.values(query).some((value) => typeof value !== 'string')) throw new LifecycleError('Некорректный фильтр');
    const filter: SubmissionFilter = {};
    if (query.search) filter.search = query.search;
    if (query.transport) filter.transport = query.transport;
    if (query.status) {
      if (query.status !== 'accepted' && query.status !== 'excluded') throw new LifecycleError('Некорректный статус ответа');
      filter.status = query.status;
    }
    return reply.viewAsync('admin/submissions.ejs', {
      title: 'Ответы · ' + stage.title, currentPage: 'events', owner, stage,
      items: submissions.list(stage.id, filter), counts: submissions.counts(stage.id),
      transports: participants.transports(), query, csrf: csrf(request.headers.cookie), localTime,
    });
  });
  app.post<{ Params: { id: string; stageId: string; submissionId: string }; Body: Form }>('/:id/stages/:stageId/submissions/:submissionId', async (request, reply) => {
    const eventId = id(request.params.id);
    const stageId = id(request.params.stageId);
    const submissionId = id(request.params.submissionId);
    const item = submissions.submission(submissionId);
    if (service.stage(stageId).eventId !== eventId || item.stageId !== stageId) throw new LifecycleError('Ответ другого этапа');
    if (request.body.action === 'exclude') submissions.exclude(submissionId, request.body.reason ?? '');
    else if (request.body.action === 'restore') submissions.restore(submissionId);
    else throw new LifecycleError('Неизвестное действие');
    return reply.redirect('/admin/events/' + eventId + '/stages/' + stageId + '/submissions');
  });
  app.post<{ Body: Form }>('/', async (request, reply) => {
    const owner = service.createEvent(eventInput(request.body));
    return reply.redirect('/admin/events/' + owner.id);
  });
  app.post<{ Params: { id: string }; Body: Form }>('/:id', async (request, reply) => {
    const eventId = id(request.params.id);
    service.updateEvent(eventId, eventInput(request.body));
    return reply.redirect('/admin/events/' + eventId);
  });
  app.post<{ Params: { id: string }; Body: Form }>('/:id/action', async (request, reply) => {
    const eventId = id(request.params.id);
    switch (request.body.action) {
      case 'announce': service.announce(eventId); break;
      case 'pause': service.setPaused(eventId, true); break;
      case 'resume': service.setPaused(eventId, false); break;
      default: throw new LifecycleError('Неизвестное действие');
    }
    return reply.redirect('/admin/events/' + eventId);
  });
  app.post<{ Params: { id: string }; Body: { ids: number[]; previousIds: number[] } }>('/:id/stages/order', async (request, reply) => {
    const body = request.body;
    if (!body || !Array.isArray(body.ids) || !Array.isArray(body.previousIds)) throw new LifecycleError('Некорректный порядок этапов');
    const items = service.reorderStages(id(request.params.id), body.ids, body.previousIds);
    return reply.send({ ids: items.map((stage) => stage.id) });
  });
  app.post<{ Params: { id: string }; Body: Form }>('/:id/stages', async (request, reply) => {
    const eventId = id(request.params.id);
    const form = request.body;
    const owner = service.event(eventId);
    if (!['inherit', 'on', 'off'].includes(form.autoPublish ?? '')) throw new LifecycleError('Некорректная настройка публикации');
    service.saveStage(eventId, {
      title: form.title ?? '', description: form.description ?? '',
      task: form.task ?? '', example: form.example || null, maxLength: Number(form.maxLength),
      opensAt: utcTime(form.opensAt ?? '', owner.timezone),
      closesAt: utcTime(form.closesAt ?? '', owner.timezone),
      autoPublish: form.autoPublish === 'inherit' ? null : form.autoPublish === 'on',
    }, form.stageId ? id(form.stageId) : undefined);
    return reply.redirect('/admin/events/' + eventId);
  });
  app.post<{ Params: { id: string; stageId: string }; Body: Form }>('/:id/stages/:stageId/action', async (request, reply) => {
    const eventId = id(request.params.id);
    const stageId = id(request.params.stageId);
    if (service.stage(stageId).eventId !== eventId) throw new LifecycleError('Этап другого события');
    const action = request.body.action;
    if (action === 'publication') {
      const value = request.body.autoPublish;
      if (!['inherit', 'on', 'off'].includes(value ?? '')) throw new LifecycleError('Некорректная настройка публикации');
      service.setStageAutoPublish(stageId, value === 'inherit' ? null : value === 'on');
    }
    else if (action === 'delete') service.deleteStage(stageId);
    else if (action === 'open' || action === 'close') service.controlStage(stageId, action);
    else throw new LifecycleError('Неизвестное действие');
    return reply.redirect('/admin/events/' + eventId);
  });
  app.setErrorHandler((error, request, reply) => {
    if (!(error instanceof LifecycleError)) throw error;
    if (request.headers.accept?.includes('application/json')) {
      return reply.code(error.statusCode).send({ error: error.message });
    }
    return reply.code(error.statusCode).viewAsync('admin/event-error.ejs', {
      title: 'Проверьте данные', currentPage: 'events', error: error.message,
    });
  });
};
