import type { FastifyPluginAsync } from 'fastify';
import { LifecycleError } from '../events/service.ts';
import type { EventService } from '../events/service.ts';
import type { MailingService } from './service.ts';
import { emptyPolicy, templateVariables, type DirectionFlags, type MailingPolicy } from './templates.ts';

function eventId(value: string | undefined) {
  if (!value) return null;
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new LifecycleError('Выберите событие');
  return id;
}
function flags(form: Record<string, string>, name: string): DirectionFlags {
  return { telegram: form[name + 'Telegram'] === 'on', vk: form[name + 'Vk'] === 'on', channels: form[name + 'Channels'] === 'on' };
}
function policyFrom(form: Record<string, string>): MailingPolicy {
  return { announcement: flags(form, 'announcement'), stageOpen: flags(form, 'stageOpen'), stageResult: flags(form, 'stageResult'), finalResult: flags(form, 'finalResult') };
}
function channelIds(form: Record<string, string>) {
  return Object.entries(form).filter(([key, value]) => key.startsWith('channel_') && value === 'on').map(([key]) => Number(key.slice(8))).filter((id) => Number.isSafeInteger(id) && id > 0);
}

export const mailingAdminRoutes: FastifyPluginAsync<{ service: MailingService; events: EventService; csrf: (cookie: string | undefined) => string }> = async (app, { service, events, csrf }) => {
  const stamp = (value: number) => new Date(value).toLocaleString('ru');
  app.get('/', async (request, reply) => reply.viewAsync('admin/mailings.ejs', {
    title: 'Рассылки', currentPage: 'mailings', items: service.list().map((item) => ({ ...item, counts: service.counts(item.id), label: service.kindLabels[item.kind], event: item.eventId ? events.list().find((owner) => owner.id === item.eventId)?.title ?? '' : '' })),
    settings: service.settings(), csrf: csrf(request.headers.cookie), stamp, message: '',
  }));
  app.post<{ Body: Record<string, string> }>('/pause', async (request, reply) => {
    const options = service.settings().options;
    service.saveOptions(request.body.paused === 'on', {
      retries: Number(request.body.retries ?? options.retries),
      retryDelayMs: Number(request.body.retryDelayMs ?? options.retryDelayMs),
      intervalMs: Number(request.body.intervalMs ?? options.intervalMs),
    });
    return reply.redirect('/admin/mailings');
  });
  app.get('/templates', async (request, reply) => reply.viewAsync('admin/mailing-templates.ejs', {
    title: 'Шаблоны рассылок', currentPage: 'mailings', templates: service.templates(), variables: templateVariables, csrf: csrf(request.headers.cookie), message: '',
  }));
  app.post<{ Body: Record<string, string> }>('/templates', async (request, reply) => {
    let message = 'Шаблон сохранён.';
    try { service.saveTemplate(request.body.key ?? '', request.body.body ?? '', request.body.actionLabel ?? '', request.body.resultLabel ?? ''); }
    catch (error) { message = error instanceof LifecycleError ? error.message : 'Не удалось сохранить шаблон'; return reply.code(400).viewAsync('admin/mailing-templates.ejs', { title: 'Шаблоны рассылок', currentPage: 'mailings', templates: service.templates(), variables: templateVariables, csrf: csrf(request.headers.cookie), message }); }
    return reply.viewAsync('admin/mailing-templates.ejs', { title: 'Шаблоны рассылок', currentPage: 'mailings', templates: service.templates(), variables: templateVariables, csrf: csrf(request.headers.cookie), message });
  });
  const composer = (cookie: string | undefined, message = '', preview: { text: string; personal: number; channels: number } | null = null, form: Record<string, string> = {}) => ({
    title: 'Новая рассылка', currentPage: 'mailings', events: events.list(), channels: service.channels().filter((item) => item.enabled), csrf: csrf(cookie), message, preview, form,
  });
  app.get('/new', async (request, reply) => reply.viewAsync('admin/mailing-new.ejs', composer(request.headers.cookie)));
  app.post<{ Body: Record<string, string> }>('/new', async (request, reply) => {
    const form = request.body;
    const input = {
      text: form.text ?? '', audience: form.audience === 'announcements' ? 'announcements' as const : 'event' as const,
      eventId: eventId(form.eventId), telegram: form.telegram === 'on', vk: form.vk === 'on', channelIds: channelIds(form), confirm: form.confirm === 'on',
    };
    try {
      if (form.action === 'send') {
        const mailing = service.queueManual(input);
        return reply.redirect('/admin/mailings/' + mailing.id);
      }
      const preview = service.previewManual(input);
      return reply.viewAsync('admin/mailing-new.ejs', composer(request.headers.cookie, '', preview, form));
    } catch (error) {
      const message = error instanceof LifecycleError ? error.message : 'Не удалось подготовить рассылку';
      return reply.code(400).viewAsync('admin/mailing-new.ejs', composer(request.headers.cookie, message, null, form));
    }
  });
  app.get<{ Params: { eventId: string } }>('/events/:eventId', async (request, reply) => {
    const owner = events.event(eventId(request.params.eventId)!);
    return reply.viewAsync('admin/mailing-policy.ejs', {
      title: 'Уведомления', currentPage: 'events', owner, policy: service.policy(owner.id), empty: emptyPolicy(), csrf: csrf(request.headers.cookie), message: '',
    });
  });
  app.post<{ Params: { eventId: string }; Body: Record<string, string> }>('/events/:eventId', async (request, reply) => {
    const owner = events.event(eventId(request.params.eventId)!);
    let message = 'Настройки уведомлений сохранены.';
    try { service.savePolicy(owner.id, policyFrom(request.body)); service.reconcile(); }
    catch (error) { message = error instanceof LifecycleError ? error.message : 'Не удалось сохранить настройки'; return reply.code(400).viewAsync('admin/mailing-policy.ejs', { title: 'Уведомления', currentPage: 'events', owner, policy: service.policy(owner.id), empty: emptyPolicy(), csrf: csrf(request.headers.cookie), message }); }
    return reply.viewAsync('admin/mailing-policy.ejs', { title: 'Уведомления', currentPage: 'events', owner, policy: service.policy(owner.id), empty: emptyPolicy(), csrf: csrf(request.headers.cookie), message });
  });
  app.get<{ Params: { id: string } }>('/:id', async (request, reply) => {
    const mailing = service.get(Number(request.params.id));
    return reply.viewAsync('admin/mailing.ejs', {
      title: service.kindLabels[mailing.kind], currentPage: 'mailings', mailing, label: service.kindLabels[mailing.kind],
      counts: service.counts(mailing.id), failures: service.failures(mailing.id), paused: service.settings().paused,
      event: mailing.eventId ? events.list().find((owner) => owner.id === mailing.eventId)?.title ?? '' : '',
      csrf: csrf(request.headers.cookie), stamp,
    });
  });
  app.post<{ Params: { id: string } }>('/:id', async (request, reply) => {
    service.cancel(Number(request.params.id));
    return reply.redirect('/admin/mailings/' + request.params.id);
  });
};
