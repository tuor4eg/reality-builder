import type { FastifyPluginAsync } from 'fastify';
import type { VkService } from './service.ts';
import { LifecycleError } from '../events/service.ts';

function groupId(value: string | undefined) {
  const text = value?.trim() ?? '';
  if (!text) return null;
  if (!/^[1-9]\d{0,15}$/.test(text) || !Number.isSafeInteger(Number(text))) throw new LifecycleError('Укажите положительный числовой ID сообщества ВКонтакте');
  return Number(text);
}

export const vkAdminRoutes: FastifyPluginAsync<{ service: VkService; csrf: (cookie: string | undefined) => string }> = async (app, { service, csrf }) => {
  const view = (cookie: string | undefined, message = '') => ({ title: 'ВКонтакте', currentPage: 'settings', config: service.get(), status: service.status(), csrf: csrf(cookie), message });
  app.get('/', async (request, reply) => reply.viewAsync('admin/vk.ejs', view(request.headers.cookie)));
  app.post<{ Body: Record<string, string> }>('/', async (request, reply) => {
    let message = 'Изменения сохранены.';
    try {
      const form = request.body;
      if (form.action === 'configure') {
        const id = groupId(form.groupId);
        if (form.enabled === 'on' && id === null) throw new LifecycleError('Укажите ID сообщества ВКонтакте.');
        const options = Object.fromEntries(Object.keys(service.get().options).map((key) => [key, Number(form[key])]));
        await service.configure(form.enabled === 'on', id, options as ReturnType<typeof service.get>['options']);
        message = service.status().lastError || 'Настройки применены.';
      } else if (form.action === 'probe') { await service.probe(); message = 'Подключение работает.'; }
      else throw new LifecycleError('Неизвестное действие');
    } catch (error) {
      message = error instanceof LifecycleError ? error.message : 'Не удалось выполнить операцию ВКонтакте.';
      return reply.code(400).viewAsync('admin/vk.ejs', view(request.headers.cookie, message));
    }
    return reply.viewAsync('admin/vk.ejs', view(request.headers.cookie, message));
  });
};
