import { createImageService } from './modules/images/service.ts';
import { imagePublicRoutes } from './modules/images/routes.ts';
import { createEventResultService } from './modules/results/event-result.ts';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyView from '@fastify/view';
import ejs from 'ejs';
import Fastify from 'fastify';
import type { Config } from './config.ts';
import { createEventService } from './modules/events/service.ts';
import { openDatabase } from './db/database.ts';
import { adminRoutes } from './modules/admin/index.ts';
import { createParticipantService } from './modules/participants/service.ts';
import { createResultStore } from './modules/results/store.ts';
import { createResultPipeline } from './modules/results/pipeline.ts';
import { createResultWorker } from './modules/results/worker.ts';
import { createLlmSettingsService } from './modules/llm/settings.ts';
import { createLlmClient } from './modules/llm/client.ts';
import { createLlmModeration } from './modules/llm/moderation.ts';
import { createSubmissionService } from './modules/submissions/service.ts';
import { createBotCore } from './modules/bot/core.ts';
import { createTelegramService } from './modules/telegram/service.ts';
import { createVkService } from './modules/vk/service.ts';
import { createMailingService } from './modules/mailings/service.ts';
import { createBot } from './modules/bot/index.ts';
import type { BotTransport } from './modules/bot/index.ts';
import { createPublicSettings } from './modules/public/settings.ts';
import { createPublicService } from './modules/public/service.ts';
import { publicRoutes } from './modules/public/index.ts';

export function buildApp(config: Config, transports: readonly BotTransport[] = [], llmFetch: typeof fetch = fetch, telegramFetch?: typeof fetch, vkFetch?: typeof fetch) {
  const app = Fastify({
    trustProxy: config.trustedProxies.length ? [...config.trustedProxies] : false,
    logger: {
      level: config.logLevel,
      redact: ['req.headers.authorization', 'req.headers.cookie'],
    },
  });
  const database = openDatabase(config.dataDir);

  const imageService = createImageService(database.db);
  const eventService = createEventService(database.db);
  const participantService = createParticipantService(database.db, eventService);
  const publicSettingsService = createPublicSettings(database.db);
  const llmSettingsService = createLlmSettingsService(database.db);
  const llmClient = createLlmClient(llmSettingsService, config.llmApiKey, llmFetch);
  const llmModeration = createLlmModeration(database.db, llmSettingsService, llmClient, eventService);
  const resultStore = createResultStore(database.db, llmSettingsService);
  const resultPipeline = createResultPipeline(resultStore, llmClient);
  const eventResults = createEventResultService(database.db, llmSettingsService, llmClient,
    (eventId, summary) => mailings.scheduleFinalResult(eventId, summary));
  const resultWorker = createResultWorker(resultStore, resultPipeline, llmSettingsService, (error) => {
    app.log.error({ err: error }, 'Result worker failed');
  }, eventResults);
  const unsubscribeResults = eventService.subscribe((transition) => {
    if (transition.entity === 'stage' && transition.to === 'closed') {
      try { resultStore.discover(); } catch (error) { app.log.error({ err: error }, 'Result enqueue failed'); }
    }
  });
  const submissionService = createSubmissionService(database.db, participantService, eventService, Date.now, llmModeration.checker);
  const publicService = createPublicService(eventService, participantService, submissionService, publicSettingsService, eventResults, imageService);
  const telegram = createTelegramService(database.db, config.telegramBotToken, telegramFetch);
  const vk = createVkService(database.db, config.vkBotToken, vkFetch);
  const core = createBotCore(database.db, participantService, eventService, async (id, message, conversationId) => {
    const participant = participantService.participant(id);
    return bot.send(participant.transport, {
      userId: participant.externalUserId, ...(conversationId === undefined ? {} : { conversationId }),
    }, message);
  }, Date.now, submissionService, (slug) => {
    const base = publicSettingsService.get().siteUrl;
    return base ? base + '/events/' + encodeURIComponent(slug) : null;
  });
  const bot = createBot([...transports, telegram.transport, vk.transport], core.receive, (error, transportId) => {
    app.log.error({ err: error, transportId }, 'Bot transport failed');
  });
  const mailings = createMailingService(database.db, eventService, participantService, {
    channels: () => telegram.channels().map((channel) => ({ id: channel.id, name: channel.name, enabled: channel.enabled })),
    running: (transport) => (transport === 'telegram' ? telegram : vk).status().state === 'running',
    participateUrl: (transport) => (transport === 'telegram' ? telegram : vk).status().url,
    async sendDirect(transport, userId, message) {
      await (transport === 'telegram' ? telegram : vk).transport.send({ userId }, message);
    },
    async sendChannel(channelId, message) { await telegram.publish(channelId, message); },
  }, () => publicSettingsService.get().siteUrl);
  const unsubscribeMailings = eventService.subscribe((transition) => {
    try { mailings.onTransition(transition); } catch (error) { app.log.error({ err: error }, 'Mailing schedule failed'); }
  });

  let lifecycleTimer: ReturnType<typeof setInterval> | undefined;
  app.addHook('onReady', async () => {
    submissionService.cleanup();
    llmModeration.cleanup();
    await bot.start();
    resultWorker.start();
    mailings.start((error) => app.log.error({ err: error }, 'Mailing delivery failed'));
    lifecycleTimer = setInterval(() => {
      try { submissionService.cleanup(); llmModeration.cleanup(); imageService.cleanup(); }
      catch (error) { app.log.error({ err: error }, 'Lifecycle reconciliation failed'); }
    }, 30000);
    lifecycleTimer.unref();
  });
  app.addHook('onClose', async () => {
    clearInterval(lifecycleTimer);
    unsubscribeResults();
    unsubscribeMailings();
    const resultStopping = resultWorker.stop();
    const mailingStopping = mailings.stop();
    try {
      await llmClient.close();
      await resultStopping;
      await mailingStopping;
      await telegram.close();
      await vk.close();
      await bot.stop();
    } finally {
      database.close();
    }
  });

  app.addHook('onRequest', async (_request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('Content-Security-Policy',
      "default-src 'none'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'");
  });

  app.setErrorHandler((error, request, reply) => {
    const statusCode = typeof error === 'object' && error !== null && 'statusCode' in error
      ? error.statusCode
      : undefined;
    const status = typeof statusCode === 'number' && statusCode >= 400 && statusCode <= 599
      ? statusCode : 500;
    if (status >= 500) request.log.error({ err: error }, 'Request failed');
    return reply.code(status).send({ error: status >= 500 ? 'Service error' : 'Request rejected' });
  });

  app.register(fastifyView, {
    engine: { ejs },
    root: fileURLToPath(new URL('../templates/', import.meta.url)),
  });
  app.register(imagePublicRoutes, { service: imageService, events: eventService });
  app.register(publicRoutes, { publicationsDir: join(config.dataDir, 'publications'), service: publicService });
  app.register(adminRoutes, {
    prefix: '/admin',
    config,
    imageService,
    eventService,
    participantService,
    submissionService,
    publicSettingsService, telegram, vk, mailings,
    llmSettingsService, llmClient, llmModeration, resultStore, resultWorker, eventResults,
    db: database.db,
    checkDatabase: database.check,
    transportCount: bot.transportCount,
  });

  app.get('/health', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    try {
      database.check();
      return { status: 'ok' };
    } catch (cause) {
      throw Object.assign(new Error('SQLite health check failed', { cause }), { statusCode: 503 });
    }
  });

  return app;
}
