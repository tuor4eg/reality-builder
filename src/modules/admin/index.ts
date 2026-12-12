import { createAdminSecurity, AdminSecurityError } from './security.ts';
import { replyAdminRoutes } from '../replies/admin.ts';
import { createReplyService } from '../replies/service.ts';
import { imageAdminRoutes } from '../images/routes.ts';
import type { ImageService } from '../images/service.ts';
import { eventConfigurationAdminRoutes } from '../../event-config/admin.ts';
import { eventResultAdminRoutes } from '../results/event-admin.ts';
import type { EventResultService } from '../results/event-result.ts';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { count, eq, lte } from 'drizzle-orm';
import { telegramAdminRoutes } from '../telegram/admin.ts';
import type { TelegramService } from '../telegram/service.ts';
import { vkAdminRoutes } from '../vk/admin.ts';
import type { VkService } from '../vk/service.ts';
import { mailingAdminRoutes } from '../mailings/admin.ts';
import type { MailingService } from '../mailings/service.ts';
import { publicAdminRoutes } from '../public/admin.ts';
import type { PublicSettingsService } from '../public/settings.ts';
import { resultAdminRoutes } from '../results/admin.ts';
import type { ResultStore } from '../results/store.ts';
import type { ResultWorker } from '../results/worker.ts';
import { llmAdminRoutes } from '../llm/admin.ts';
import type { LlmSettingsService } from '../llm/settings.ts';
import type { LlmClient } from '../llm/client.ts';
import type { LlmModeration } from '../llm/moderation.ts';
import { participantAdminRoutes } from '../participants/admin.ts';
import type { SubmissionService } from '../submissions/service.ts';
import type { ParticipantService } from '../participants/service.ts';
import { eventAdminRoutes } from '../events/admin.ts';
import type { EventService } from '../events/service.ts';
import { administrator, adminSessions } from '../../db/schema.ts';
import type { Config } from '../../config.ts';

interface AdminOptions {
  imageService: ImageService;
  config: Config;
  telegram: TelegramService;
  vk: VkService;
  mailings: MailingService;
  publicSettingsService: PublicSettingsService;
  eventService: EventService;
  participantService: ParticipantService;
  submissionService: SubmissionService;
  llmSettingsService: LlmSettingsService;
  llmClient: LlmClient;
  llmModeration: LlmModeration;
  eventResults: EventResultService;
  resultStore: ResultStore;
  resultWorker: ResultWorker;
  db: BetterSQLite3Database;
  checkDatabase: () => void;
  transportCount: number;
}

export const adminRoutes: FastifyPluginAsync<AdminOptions> = async (app, options) => {
  const { config, db, checkDatabase, transportCount } = options;
  const security = createAdminSecurity(db);
  app.setErrorHandler((error, _request, reply) => {
    if (!(error instanceof AdminSecurityError)) throw error;
    return reply.code(error.statusCode).header('Retry-After', error.retryAfter).send({ error: error.message });
  });
  function account() {
    return db.select().from(administrator).where(eq(administrator.id, 1)).get()!;
  }
  if (!account()) {
    if (!config.adminPassword || !/^[!-~]{32,128}$/.test(config.adminPassword)) {
      throw new Error('ADMIN_PASSWORD must contain 32–128 printable ASCII characters for initial setup');
    }
    const salt = randomBytes(32).toString('hex');
    db.insert(administrator).values({
      id: 1, username: config.adminUsername, salt,
      passwordHash: (await security.hashPassword(config.adminPassword, salt)).toString('hex'),
      mustChangePassword: true,
    }).onConflictDoNothing().run();
  }

  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' },
    (_request, body, done) => done(null, Object.fromEntries(new URLSearchParams(String(body)))));

  function tokenHash(token: string) {
    return createHash('sha256').update(token).digest('hex');
  }
  function findSession(request: FastifyRequest) {
    return db.select().from(adminSessions).where(eq(adminSessions.idHash, tokenHash(sessionId(request)))).get();
  }
  function deleteSession(request: FastifyRequest) {
    db.delete(adminSessions).where(eq(adminSessions.idHash, tokenHash(sessionId(request)))).run();
  }
  const cookieName = 'rb_admin';
  function sessionId(request: FastifyRequest) {
    return /(?:^|; *)rb_admin=([a-f0-9]{64})(?:;|$)/.exec(request.headers.cookie ?? '')?.[1] ?? '';
  }
  function setSessionCookie(request: FastifyRequest, reply: FastifyReply, id: string, maximumAge: number) {
    reply.header('Set-Cookie', cookieName + '=' + id +
      '; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=' + Math.max(0, maximumAge) +
      (config.adminCookieSecure || request.protocol === 'https' ? '; Secure' : ''));
  }
  function issueSession(request: FastifyRequest, reply: FastifyReply, authenticated: boolean) {
    const { id, csrf, lifetimeMs } = db.transaction(() => {
      db.delete(adminSessions).where(lte(adminSessions.expires, security.now())).run();
      if (!authenticated && db.select({ value: count() }).from(adminSessions).where(eq(adminSessions.authenticated, false)).get()!.value >= security.options().maximumAnonymousSessions) throw new AdminSecurityError(429, 60);
      const lifetimeMs = authenticated ? 8 * 60 * 60 * 1000 : security.options().anonymousSessionTtlMs;
      const id = randomBytes(32).toString('hex');
      const csrf = randomBytes(32).toString('hex');
      db.insert(adminSessions).values({ idHash: tokenHash(id), authenticated, expires: security.now() + lifetimeMs, csrf }).run();
      return { id, csrf, lifetimeMs };
    }, { behavior: 'immediate' });
    setSessionCookie(request, reply, id, Math.ceil(lifetimeMs / 1000));
    return csrf;
  }
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'");

    const path = request.url.split('?')[0];
    const session = findSession(request);
    // Upgrade flags on pre-existing authenticated cookies without extending the absolute expiry.
    if (session?.authenticated && session.expires > security.now() && (config.adminCookieSecure || request.protocol === 'https')) {
      setSessionCookie(request, reply, sessionId(request), Math.ceil((session.expires - security.now()) / 1000));
    }
    if (path === '/admin/login') {
      if (request.method === 'GET' || request.method === 'HEAD') security.consume('page', request.ip);
      else if (request.method === 'POST') security.consume('login', request.ip);
      return;
    }
    if (!session?.authenticated || session.expires <= security.now()) {
      return reply.redirect('/admin/login');
    }
    if (account().mustChangePassword && path !== '/admin/password' && path !== '/admin/logout') {
      return reply.redirect('/admin/password');
    }
  });
  app.addHook('preHandler', async (request, reply) => {
    if (request.method !== 'POST') return;
    const session = findSession(request);
    const body = request.body as { csrf?: unknown } | undefined;
    if (!session || session.expires <= security.now() || body?.csrf !== session.csrf ||
        request.headers['sec-fetch-site'] === 'cross-site') {
      return reply.code(403).send({ error: 'Обновите страницу и повторите попытку' });
    }
  });

  app.get('/login', async (request, reply) => {
    const session = findSession(request);
    if (session?.authenticated && session.expires > security.now()) return reply.redirect(account().mustChangePassword ? '/admin/password' : '/admin');
    const csrf = session && session.expires > security.now() ? session.csrf : issueSession(request, reply, false);
    return reply.viewAsync('admin/login.ejs', { title: 'Вход администратора', error: '', csrf });
  });
  app.post<{ Body: { username?: string; password?: string } }>('/login', { bodyLimit: 4096 }, async (request, reply) => {
    const user = account();
    const session = findSession(request);
    if (!session || session.expires <= security.now()) return reply.code(403).send({ error: 'Сессия истекла. Обновите страницу.' });
    const password = request.body?.password;
    // Unknown usernames perform the same bounded work; no username timing oracle.
    const candidate = typeof password === 'string' && password.length <= 128 ? await security.hashPassword(password, user.salt) : null;
    const valid = candidate !== null && timingSafeEqual(Buffer.from(user.passwordHash, 'hex'), candidate) && request.body.username === user.username;
    const signedIn = db.transaction(() => {
      const current = account();
      const live = findSession(request);
      if (!valid || !live || live.expires <= security.now() || live.csrf !== session.csrf || current.username !== user.username || current.passwordHash !== user.passwordHash || current.salt !== user.salt) return false;
      deleteSession(request);
      issueSession(request, reply, true);
      return true;
    }, { behavior: 'immediate' });
    if (!signedIn) return reply.code(401).viewAsync('admin/login.ejs', {
      title: 'Вход администратора', error: 'Неверное имя пользователя или пароль', csrf: session.csrf,
    });
    return reply.redirect(user.mustChangePassword ? '/admin/password' : '/admin');
  });
  app.get('/logout', async (request, reply) => reply.viewAsync('admin/logout.ejs', {
    title: 'Выход', csrf: findSession(request)!.csrf,
  }));
  app.post('/logout', async (request, reply) => {
    deleteSession(request);
    reply.header('Set-Cookie', cookieName + '=; Path=/admin; HttpOnly; SameSite=Strict; Max-Age=0');
    return reply.redirect('/admin/login');
  });

  await app.register(replyAdminRoutes, { service: createReplyService(db), events: options.eventService,
    csrf: (cookie) => findSession({ headers: { cookie } } as FastifyRequest)!.csrf });
  await app.register(imageAdminRoutes, { service: options.imageService });
  await app.register(eventResultAdminRoutes, {
    prefix: '/events', service: options.eventResults, worker: options.resultWorker, events: options.eventService,
    csrf: (cookie) => findSession({ headers: { cookie } } as FastifyRequest)!.csrf,
  });
  await app.register(resultAdminRoutes, {
    prefix: '/events', store: options.resultStore, worker: options.resultWorker, events: options.eventService,
    csrf: (cookie) => findSession({ headers: { cookie } } as FastifyRequest)!.csrf,
  });

  await app.register(eventConfigurationAdminRoutes, {
    prefix: '/events', db, dataDir: config.dataDir,
    csrf: (cookie) => findSession({ headers: { cookie } } as FastifyRequest)!.csrf,
  });
  await app.register(eventAdminRoutes, {
    prefix: '/events',
    service: options.eventService,
    participants: options.participantService,
    submissions: options.submissionService,
    csrf: (cookie) => findSession({ headers: { cookie } } as FastifyRequest)!.csrf,
  });

  await app.register(participantAdminRoutes, {
    prefix: '/participants', service: options.participantService, events: options.eventService,
    csrf: (cookie) => findSession({ headers: { cookie } } as FastifyRequest)!.csrf,
  });

  await app.register(telegramAdminRoutes, {
    prefix: '/settings/telegram', service: options.telegram,
    csrf: (cookie) => findSession({ headers: { cookie } } as FastifyRequest)!.csrf,
  });

  await app.register(vkAdminRoutes, {
    prefix: '/settings/vk', service: options.vk,
    csrf: (cookie) => findSession({ headers: { cookie } } as FastifyRequest)!.csrf,
  });

  await app.register(mailingAdminRoutes, {
    prefix: '/mailings', service: options.mailings, events: options.eventService,
    csrf: (cookie) => findSession({ headers: { cookie } } as FastifyRequest)!.csrf,
  });

  await app.register(publicAdminRoutes, {
    prefix: '/settings/public', settings: options.publicSettingsService,
    csrf: (cookie) => findSession({ headers: { cookie } } as FastifyRequest)!.csrf,
  });

  await app.register(llmAdminRoutes, {
    prefix: '/settings/llm', settings: options.llmSettingsService, client: options.llmClient,
    moderation: options.llmModeration, keyConfigured: Boolean(config.llmApiKey),
    csrf: (cookie) => findSession({ headers: { cookie } } as FastifyRequest)!.csrf,
  });

  app.get('/password', async (request, reply) => reply.viewAsync('admin/password.ejs', {
    title: 'Смена пароля', currentPage: 'settings', error: '', csrf: findSession(request)!.csrf,
  }));

  app.post<{ Body: { password?: string; confirmation?: string } }>('/password', { bodyLimit: 4096 }, async (request, reply) => {
    security.consume('password', request.ip);
    const password = request.body?.password;
    const user = account();
    const session = findSession(request);
    if (!session?.authenticated || session.expires <= security.now()) return reply.code(403).send({ error: 'Сессия истекла. Войдите заново.' });
    const candidate = typeof password === 'string' && password.length >= 8 && password.length <= 128 && password === request.body.confirmation
      ? await security.hashPassword(password, user.salt) : null;
    if (!candidate || timingSafeEqual(Buffer.from(user.passwordHash, 'hex'), candidate)) return reply.code(400).viewAsync('admin/password.ejs', {
      title: 'Смена пароля', currentPage: 'settings', csrf: session.csrf,
      error: 'Укажите новый пароль от 8 до 128 символов и повторите его.',
    });
    const salt = randomBytes(32).toString('hex');
    const passwordHash = (await security.hashPassword(password!, salt)).toString('hex');
    const changed = db.transaction(() => {
      const current = account();
      const live = findSession(request);
      if (!live?.authenticated || live.expires <= security.now() || live.csrf !== session.csrf || current.username !== user.username || current.passwordHash !== user.passwordHash || current.salt !== user.salt) return false;
      db.update(administrator).set({ salt, passwordHash, mustChangePassword: false }).where(eq(administrator.id, 1)).run();
      db.delete(adminSessions).run();
      issueSession(request, reply, true);
      return true;
    }, { behavior: 'immediate' });
    if (!changed) return reply.code(403).send({ error: 'Сессия или пароль изменились. Войдите заново.' });
    return reply.redirect('/admin');
  });
  app.get('/', async (request, reply) => {
    let databaseAvailable = true;
    try {
      checkDatabase();
    } catch (error) {
      request.log.error({ err: error }, 'SQLite check failed');
      databaseAvailable = false;
    }

    return reply.viewAsync('admin/dashboard.ejs', {
      title: 'Состояние сервиса',
      currentPage: 'dashboard',
      databaseAvailable,
      nodeVersion: process.version,
      uptimeSeconds: Math.floor(process.uptime()),
      transportCount,
    });
  });

  app.get('/settings', async (_request, reply) => reply.viewAsync('admin/settings.ejs', {
    title: 'Настройки',
    currentPage: 'settings',
    host: config.host,
    port: config.port,
    logLevel: config.logLevel,
    adminUsername: config.adminUsername,
  }));
};
