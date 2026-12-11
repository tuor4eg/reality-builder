import type { FastifyPluginAsync } from 'fastify';
import { LifecycleError } from '../events/service.ts';
import type { EventService } from '../events/service.ts';
import type { ResultStore } from './store.ts';
import type { ResultWorker } from './worker.ts';

export const resultAdminRoutes: FastifyPluginAsync<{
  store: ResultStore;
  worker: ResultWorker;
  events: EventService;
  csrf: (cookie: string | undefined) => string;
}> = async (app, { store, worker, events, csrf }) => {
  function ids(params: { eventId: string; stageId: string }) {
    const eventId = Number(params.eventId);
    const stageId = Number(params.stageId);
    if (!Number.isSafeInteger(eventId) || !Number.isSafeInteger(stageId) || eventId < 1 || stageId < 1) throw new LifecycleError('Некорректный ID');
    const stage = events.stage(stageId);
    if (stage.eventId !== eventId || stage.state !== 'closed') throw new LifecycleError('Результат доступен для закрытого этапа этого события');
    return { stage, event: events.event(eventId) };
  }
  app.get<{ Params: { eventId: string; stageId: string } }>('/:eventId/stages/:stageId/result', async (request, reply) => {
    const { stage, event } = ids(request.params);
    store.discover();
    const job = store.job(stage.id);
    return reply.viewAsync('admin/stage-result.ejs', {
      title: 'Результат · ' + stage.title, currentPage: 'events', stage, event, job,
      current: job ? store.current(job.work, stage.id) : false,
      published: store.publicResult(stage.id), publishedTrace: store.publishedTrace(stage.id),
      covered: job ? new Set(job.work.meanings.flatMap((meaning) => meaning.sourceIds)).size : 0,
      csrf: csrf(request.headers.cookie),
    });
  });
  app.post<{ Params: { eventId: string; stageId: string }; Body: Record<string, string> }>('/:eventId/stages/:stageId/result', {
    bodyLimit: 134217728,
  }, async (request, reply) => {
    const { stage, event } = ids(request.params);
    const form = request.body;
    switch (form.action) {
      case 'full': store.enqueue(stage.id, 'full'); break;
      case 'generation': store.enqueue(stage.id, 'generation'); break;
      case 'retry': store.retry(stage.id); break;
      case 'publish': store.publish(stage.id); break;
      case 'save': {
        let meanings: unknown;
        let full: unknown;
        try {
          meanings = JSON.parse(form.meanings ?? '');
          full = form.full?.trim() ? JSON.parse(form.full) : null;
        } catch { throw new LifecycleError('Некорректный JSON результата'); }
        store.edit(stage.id, meanings, full, form.short ?? '');
        break;
      }
      case 'auto-publish':
        if (!['inherit', 'on', 'off'].includes(form.autoPublish ?? '')) throw new LifecycleError('Некорректная настройка публикации');
        events.setStageAutoPublish(stage.id, form.autoPublish === 'inherit' ? null : form.autoPublish === 'on');
        break;
      default: throw new LifecycleError('Неизвестное действие');
    }
    void worker.runNext().catch((error: unknown) => request.log.error({ err: error }, 'Result worker failed'));
    return reply.redirect('/admin/events/' + event.id + '/stages/' + stage.id + '/result');
  });
  app.setErrorHandler((error, _request, reply) => {
    if (!(error instanceof LifecycleError)) throw error;
    return reply.code(400).viewAsync('admin/event-error.ejs', { title: 'Проверьте результат', currentPage: 'events', error: error.message });
  });
};
