import type { FastifyPluginAsync } from 'fastify';
import { LifecycleError } from '../events/service.ts';
import type { PublicSettingsService } from './settings.ts';

export const publicAdminRoutes: FastifyPluginAsync<{
  settings: PublicSettingsService; csrf: (cookie: string | undefined) => string;
}> = async (app, options) => {
  function model(cookie: string | undefined, error = '', message = '') {
    return { title: 'Публичная страница', currentPage: 'settings', config: options.settings.get(), links: options.settings.links(), csrf: options.csrf(cookie), error, message };
  }
  app.get('/', async (request, reply) => reply.viewAsync('admin/public-settings.ejs', model(request.headers.cookie)));
  app.post<{ Body: Record<string, string> }>('/', async (request, reply) => {
    try {
      const form = request.body;
      if (form.action === 'settings') options.settings.save(Number(form.refreshSeconds), form.siteUrl ?? '');
      else if (['add', 'save', 'delete'].includes(form.action ?? '')) {
        const id = form.action === 'add' ? undefined : Number(form.id);
        if (id !== undefined && (!Number.isSafeInteger(id) || id < 1)) throw new LifecycleError('Некорректная ссылка');
        if (form.action === 'delete') options.settings.removeLink(id!);
        else options.settings.saveLink({ name: form.name ?? '', url: form.url ?? '', position: Number(form.position), enabled: form.enabled === 'on' }, id);
      } else throw new LifecycleError('Неизвестное действие');
      return reply.redirect('/admin/settings/public');
    } catch (error) {
      if (!(error instanceof LifecycleError)) throw error;
      return reply.code(400).viewAsync('admin/public-settings.ejs', model(request.headers.cookie, error.message));
    }
  });
};
