import type { FastifyPluginAsync } from 'fastify';
import type { TelegramService } from './service.ts';
import { LifecycleError } from '../events/service.ts';

export const telegramAdminRoutes: FastifyPluginAsync<{ service: TelegramService; csrf: (cookie: string | undefined) => string }> = async (app, { service, csrf }) => {
  const view = (cookie: string | undefined, message = '') => ({ title: 'Telegram', currentPage: 'settings', config: service.get(), status: service.status(), channels: service.channels(), csrf: csrf(cookie), message });
  app.get('/', async (request, reply) => reply.viewAsync('admin/telegram.ejs', view(request.headers.cookie)));
  app.post<{ Body: Record<string, string> }>('/', async (request, reply) => {
    let message = 'Изменения сохранены.';
    try {
      const form = request.body;
      if (form.action === 'configure') {
        const options = Object.fromEntries(Object.keys(service.get().options).map((key) => [key, Number(form[key])]));
        await service.configure(form.enabled === 'on', options as ReturnType<typeof service.get>['options']);
        message = service.status().lastError || 'Настройки применены.';
      } else if (form.action === 'probe') { await service.probe(); message = 'Подключение работает.'; }
      else if (form.action === 'add' || form.action === 'save') service.saveChannel(form.name ?? '', form.destination?.trim() ?? '', form.enabled === 'on', form.action === 'save' ? Number(form.id) : undefined);
      else if (form.action === 'delete') service.removeChannel(Number(form.id));
      else if (form.action === 'check') { await service.checkChannel(Number(form.id)); message = 'Канал доступен, право публикации подтверждено.'; }
      else if (form.action === 'test') {
        if (!form.text?.trim() || form.text.length > 20000) throw new LifecycleError('Введите тестовый текст до 20000 символов');
        await service.publish(Number(form.id), { text: form.text }); message = 'Тестовое сообщение отправлено.';
      } else throw new LifecycleError('Неизвестное действие');
    } catch (error) {
      message = error instanceof LifecycleError ? error.message : 'Не удалось выполнить операцию Telegram.';
      return reply.code(400).viewAsync('admin/telegram.ejs', view(request.headers.cookie, message));
    }
    return reply.viewAsync('admin/telegram.ejs', view(request.headers.cookie, message));
  });
};
