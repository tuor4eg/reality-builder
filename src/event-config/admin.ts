import { createReplyService } from '../modules/replies/service.ts';
import { maximumConfigurationBytes } from '../modules/images/processing.ts';
import { createHash, randomBytes } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { eq } from 'drizzle-orm';
import { events, stages, llmSettings, mailingTemplates, mailingSettings, eventMailingPolicies, eventResults } from '../db/schema.ts';
import { LifecycleError } from '../modules/events/service.ts';
import { localTime } from '../modules/events/time.ts';
import { exportEventConfiguration } from './export.ts';
import { importEventConfiguration, parseEventConfiguration } from './import.ts';
import type { EventConfiguration, ImportReport } from './import.ts';
import { openConfigurationPreview } from './preview.ts';

const maximumBytes = maximumConfigurationBytes;
export const eventConfigurationAdminRoutes: FastifyPluginAsync<{
  db: BetterSQLite3Database; dataDir: string; csrf: (cookie: string | undefined) => string;
}> = async (app, { db, dataDir, csrf }) => {
  const previews = new Map<string, { csrf: string; expiresAt: number; config: EventConfiguration; fingerprint: string; report: ImportReport }>();
  app.addHook('onClose', async () => { previews.clear(); });
  function fingerprint(database: BetterSQLite3Database, slug: string) {
    // Compare configuration revisions only. No private content is copied into the preview.
    const owner = database.select().from(events).where(eq(events.slug, slug)).get();
    return createHash('sha256').update(JSON.stringify({
      replyOverrides: owner ? createReplyService(database).overrides(owner.id) : {}, globalReplies: createReplyService(database).overrides(null),
      owner, stages: owner ? database.select().from(stages).where(eq(stages.eventId, owner.id)).all() : [],
      llm: database.select({ revision: llmSettings.revision }).from(llmSettings).get(),
      templates: database.select().from(mailingTemplates).all(), options: database.select().from(mailingSettings).all(),
      policy: owner ? database.select().from(eventMailingPolicies).where(eq(eventMailingPolicies.eventId, owner.id)).get() : null,
      final: owner ? database.select({ revision: eventResults.revision }).from(eventResults).where(eq(eventResults.eventId, owner.id)).get() : null,
    })).digest('hex');
  }
  function cleanup() { for (const [key, value] of previews) if (value.expiresAt <= Date.now()) previews.delete(key); }
  function render(reply: import('fastify').FastifyReply, token: string, value: { config: EventConfiguration; report: ImportReport } | null = null, previewToken = '', error = '') {
    return reply.viewAsync('admin/event-import.ejs', {
      title: 'Импорт события', currentPage: 'events', csrf: token, preview: value, previewToken, error, localTime, maximumBytes,
    });
  }
  app.get('/import', async (request, reply) => render(reply, csrf(request.headers.cookie)));
  app.get<{ Params: { id: string } }>('/:id/export', async (request, reply) => {
    const id = Number(request.params.id);
    if (!Number.isSafeInteger(id) || id < 1) throw new LifecycleError('Некорректный ID');
    const config = exportEventConfiguration(db, id);
    reply.header('Content-Type', 'application/json; charset=utf-8');
    reply.header('Content-Disposition', 'attachment; filename="' + config.event.slug + '.json"');
    return reply.send(JSON.stringify(config, null, 2) + '\n');
  });
  app.post<{ Body: Record<string, string> }>('/import/preview', { bodyLimit: maximumBytes * 3 + 1024 * 1024 }, async (request, reply) => {
    const token = csrf(request.headers.cookie);
    try {
      const content = request.body.config;
      if (typeof content !== 'string' || Buffer.byteLength(content) > maximumBytes) throw new LifecycleError('Загрузите JSON-файл не более 40 МиБ');
      let raw: unknown;
      try { raw = JSON.parse(content); } catch { throw new LifecycleError('Не удалось прочитать JSON-файл'); }
      const config = parseEventConfiguration(raw);
      cleanup();
      for (const [key, value] of previews) if (value.csrf === token) previews.delete(key);
      if (previews.size >= 3) throw new LifecycleError('Слишком много предпросмотров. Повторите позже');
      const copy = openConfigurationPreview(dataDir);
      let report: ImportReport;
      let previous: string;
      try { previous = fingerprint(copy.db, config.event.slug); report = await importEventConfiguration(copy.db, config); }
      finally { copy.close(); }
      const previewToken = randomBytes(32).toString('hex');
      previews.set(previewToken, { csrf: token, expiresAt: Date.now() + 10 * 60000, config, fingerprint: previous, report });
      return render(reply, token, { config, report }, previewToken);
    } catch (error) {
      if (!(error instanceof LifecycleError)) throw error;
      return render(reply.code(400), token, null, '', error.message);
    }
  });
  app.post<{ Body: Record<string, string> }>('/import/apply', async (request, reply) => {
    const token = csrf(request.headers.cookie);
    cleanup();
    const key = request.body.previewToken;
    const preview = typeof key === 'string' ? previews.get(key) : undefined;
    if (typeof key !== 'string' || !preview || preview.csrf !== token) throw new LifecycleError('Предпросмотр истёк или принадлежит другой сессии. Загрузите файл заново');
    if (request.body.confirmation !== 'import') return render(reply.code(400), token, preview, key, 'Подтвердите импорт конфигурации');
    const report = await importEventConfiguration(db, preview.config, Date.now, () => {
      if (fingerprint(db, preview.config.event.slug) !== preview.fingerprint) throw new LifecycleError('Настройки или событие изменились после предпросмотра. Загрузите файл заново');
    });
    previews.delete(key);
    return reply.redirect('/admin/events/' + report.eventId);
  });
  app.setErrorHandler((error, _request, reply) => {
    if (!(error instanceof LifecycleError)) throw error;
    return reply.code(400).viewAsync('admin/event-error.ejs', { title: 'Проверьте конфигурацию', currentPage: 'events', error: error.message });
  });
};
