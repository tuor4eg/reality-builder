import type { FastifyPluginAsync } from 'fastify';
import type { EventService } from '../events/service.ts';
import { LifecycleError } from '../events/service.ts';
import type { ReplyService } from './service.ts';
import { maximumDictionaryBytes } from './service.ts';

export const replyAdminRoutes: FastifyPluginAsync<{
  service: ReplyService; events: EventService; csrf: (cookie: string | undefined) => string;
}> = async (app, { service, events, csrf }) => {
  function eventId(raw?: string): number | null {
    if (raw === undefined) return null;
    const id = Number(raw);
    if (!Number.isSafeInteger(id) || id < 1) throw new LifecycleError('Некорректный ID события');
    events.event(id);
    return id;
  }
  for (const local of [false, true]) {
    const path = local ? '/events/:eventId/replies' : '/settings/replies';
    app.get<{ Params: { eventId?: string }; Querystring: Record<string, string> }>(path, async (request, reply) => {
      const scope = eventId(request.params.eventId);
      const query = request.query;
      if (Object.values(query).some((value) => typeof value !== 'string')) throw new LifecycleError('Некорректный фильтр');
      const all = service.entries(scope);
      const groups = [...new Set(all.map((entry) => entry.group))];
      const search = (query.q ?? '').toLocaleLowerCase('ru');
      const entries = all.filter((entry) => (!query.group || entry.group === query.group) &&
        (!query.changed || entry.override !== null) &&
        (!search || [entry.key, entry.purpose, entry.context, entry.effective, entry.value].join('\n').toLocaleLowerCase('ru').includes(search)));
      return reply.viewAsync('admin/replies.ejs', {
        title: 'Реплики бота', currentPage: scope === null ? 'settings' : 'events', navSection: 'replies',
        owner: scope === null ? null : events.event(scope), entries, groups, query,
        action: scope === null ? '/admin/settings/replies' : '/admin/events/' + scope + '/replies',
        csrf: csrf(request.headers.cookie), fingerprint: scope === null ? service.fingerprint(null) : '',
      });
    });
    app.post<{ Params: { eventId?: string }; Body: Record<string, string> }>(path, { bodyLimit: 256 * 1024 }, async (request, reply) => {
      const scope = eventId(request.params.eventId);
      const { key, action, value } = request.body;
      let expected: unknown;
      try { expected = JSON.parse(request.body.expected ?? ''); } catch { throw new LifecycleError('Некорректная версия реплики'); }
      if (typeof key !== 'string' || (expected !== null && typeof expected !== 'string') || !['save', 'reset'].includes(action ?? '')) throw new LifecycleError('Некорректная реплика');
      service.save(scope, key, action === 'reset' ? null : value!, expected);
      return reply.redirect(scope === null ? '/admin/settings/replies' : '/admin/events/' + scope + '/replies');
    });
  }
  app.get('/settings/replies/export', async (_request, reply) => reply
    .type('application/json; charset=utf-8').header('Content-Disposition', 'attachment; filename="bot-replies.json"')
    .send(JSON.stringify(service.exportGlobal(), null, 2) + '\n'));
  app.post<{ Body: Record<string, string> }>('/settings/replies/import', { bodyLimit: maximumDictionaryBytes * 3 + 4096 }, async (request, reply) => {
    const form = request.body;
    if (typeof form.config !== 'string' || Buffer.byteLength(form.config) > maximumDictionaryBytes) throw new LifecycleError('Глобальный словарь должен быть не более 1 МиБ');
    if (typeof form.fingerprint !== 'string') throw new LifecycleError('Обновите страницу перед импортом');
    let raw: unknown;
    try { raw = JSON.parse(form.config); } catch { throw new LifecycleError('Некорректный JSON словаря'); }
    service.importGlobal(raw, form.fingerprint);
    return reply.redirect('/admin/settings/replies');
  });
  app.setErrorHandler((error, _request, reply) => {
    if (!(error instanceof LifecycleError)) throw error;
    return reply.code(400).viewAsync('admin/event-error.ejs', { title: 'Проверьте реплики', currentPage: 'settings', error: error.message });
  });
};
