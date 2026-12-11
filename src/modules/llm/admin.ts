import type { FastifyPluginAsync } from 'fastify';
import { LifecycleError } from '../events/service.ts';
import type { LlmSettingsService } from './settings.ts';
import type { LlmClient } from './client.ts';
import type { LlmModeration } from './moderation.ts';
import { profileNames } from './types.ts';
import type { LlmSettingsInput, ProfileName, TaskProfile } from './types.ts';

type Form = Record<string, string>;
function json(value: string) {
  try { return JSON.parse(value) as unknown; }
  catch { throw new LifecycleError('Некорректный JSON настроек'); }
}
function numeric(form: Form, name: string) {
  if (!form[name]?.trim()) throw new LifecycleError('Заполните числовые настройки');
  return Number(form[name]);
}
function parseProfile(form: Form): TaskProfile {
  return {
      model: form.model ?? '', systemPrompt: form.systemPrompt ?? '',
      temperature: form.temperature?.trim() ? Number(form.temperature) : null,
      topP: form.topP?.trim() ? Number(form.topP) : null,
      maxOutputTokens: numeric(form, 'maxOutputTokens'),
      responseFormat: form.responseFormat?.trim() ? json(form.responseFormat) : null,
      extraParameters: json(form.extraParameters || '{}'),
  } as TaskProfile;
}
function parseForm(form: Form, previous: LlmSettingsInput): LlmSettingsInput {
  if (!form || Object.values(form).some((value) => typeof value !== 'string')) throw new LifecycleError('Некорректные поля формы');
  return {
    connection: {
      enabled: form.enabled === 'on', baseUrl: form.baseUrl ?? '',
      timeoutMs: numeric(form, 'timeoutMs'), retries: numeric(form, 'retries'), maxConcurrent: numeric(form, 'maxConcurrent'),
      maxQueue: numeric(form, 'maxQueue'), dailyLimit: numeric(form, 'dailyLimit'),
    },
    profiles: { ...previous.profiles, moderation: parseProfile(form) },
    processing: previous.processing,
    moderation: {
      enabled: form.moderationEnabled === 'on',
      checksPerParticipantStage: numeric(form, 'checksPerParticipantStage'),
      rejectionsPerParticipantStage: numeric(form, 'rejectionsPerParticipantStage'),
      rejectedRetentionDays: numeric(form, 'rejectedRetentionDays'),
    },
  };
}
export const llmAdminRoutes: FastifyPluginAsync<{
  settings: LlmSettingsService;
  client: LlmClient;
  moderation: LlmModeration;
  keyConfigured: boolean;
  csrf: (cookie: string | undefined) => string;
}> = async (app, options) => {
  function view(cookie: string | undefined, message = '') {
    return {
      title: 'Настройки LLM', currentPage: 'settings', value: options.settings.snapshot(),
      usage: options.settings.usage(), runtime: options.client.status(),
      keyConfigured: options.keyConfigured, csrf: options.csrf(cookie), message,
    };
  }
  app.get('/', async (request, reply) => reply.viewAsync('admin/llm.ejs', view(request.headers.cookie)));
  app.post<{ Body: Form }>('/', async (request, reply) => {
    const revision = Number(request.body.revision);
    if (!Number.isSafeInteger(revision) || revision < 1) throw new LifecycleError('Некорректная версия настроек');
    options.settings.update(parseForm(request.body, options.settings.snapshot()), revision);
    options.moderation.cleanup();
    return reply.viewAsync('admin/llm.ejs', view(request.headers.cookie, 'Настройки сохранены.'));
  });
  app.get<{ Params: { name: string } }>('/profiles/:name', async (request, reply) => {
    const name = request.params.name as ProfileName;
    if (!profileNames.includes(name)) throw new LifecycleError('Профиль не найден');
    return reply.viewAsync('admin/llm-profile.ejs', { ...view(request.headers.cookie), name, title: 'Профиль ' + name });
  });
  app.post<{ Params: { name: string }; Body: Form }>('/profiles/:name', async (request, reply) => {
    const name = request.params.name as ProfileName;
    if (!profileNames.includes(name)) throw new LifecycleError('Профиль не найден');
    const previous = options.settings.snapshot();
    const { revision: _revision, updatedAt: _updatedAt, ...value } = structuredClone(previous);
    value.profiles[name] = parseProfile(request.body);
    options.settings.update(value, Number(request.body.revision));
    return reply.redirect('/admin/settings/llm/profiles/' + name);
  });
  function promptView(cookie: string | undefined, message = '', submitted?: Form) {
    return { ...view(cookie, message), title: 'Обновление стандартных промптов',
      preview: options.settings.standardPromptUpdates(), submitted };
  }
  app.get<{ Querystring: { updated?: string } }>('/prompts', async (request, reply) => {
    const count = Number(request.query.updated);
    const message = Number.isSafeInteger(count) && count > 0 && count <= profileNames.length
      ? `Обновлено профилей: ${count}. Остальные настройки сохранены.` : '';
    return reply.viewAsync('admin/llm-prompts.ejs', promptView(request.headers.cookie, message));
  });
  app.post<{ Body: Form }>('/prompts', { bodyLimit: 2 * 1024 * 1024 }, async (request, reply) => {
    const form = request.body;
    try {
      if (!form || Object.values(form).some((value) => typeof value !== 'string')) throw new LifecycleError('Некорректные поля формы');
      const allowed = new Set(['csrf', 'revision', ...profileNames.flatMap((name) => ['update_' + name, 'prompt_' + name])]);
      if (Object.keys(form).some((field) => !allowed.has(field))) throw new LifecycleError('Некорректные поля формы');
      const prompts: Partial<Record<ProfileName, string>> = {};
      for (const name of profileNames) {
        if (form['update_' + name] === undefined) continue;
        if (form['update_' + name] !== 'on' || typeof form['prompt_' + name] !== 'string') throw new LifecycleError('Некорректный выбор профиля');
        prompts[name] = form['prompt_' + name]!;
      }
      options.settings.applyStandardPrompts(prompts, Number(form.revision));
      return reply.redirect('/admin/settings/llm/prompts?updated=' + Object.keys(prompts).length);
    } catch (error) {
      if (!(error instanceof LifecycleError)) throw error;
      return reply.code(400).viewAsync('admin/llm-prompts.ejs', promptView(request.headers.cookie, error.message, form));
    }
  });
  app.get('/processing', async (request, reply) => reply.viewAsync('admin/llm-processing.ejs', view(request.headers.cookie)));
  app.post<{ Body: Form }>('/processing', async (request, reply) => {
    const previous = options.settings.snapshot();
    const { revision: _revision, updatedAt: _updatedAt, ...value } = structuredClone(previous);
    for (const key of Object.keys(value.processing) as (keyof typeof value.processing)[]) {
      if (key === 'reviewMode') value.processing.reviewMode = (request.body.reviewMode ?? 'standard') as 'standard' | 'extended';
      else value.processing[key] = numeric(request.body, key);
    }
    options.settings.update(value, Number(request.body.revision));
    return reply.redirect('/admin/settings/llm/processing');
  });
  app.post<{ Params: { name: string }; Body: Form }>('/profiles/:name/test', async (request, reply) => {
    const name = request.params.name as ProfileName;
    if (!profileNames.includes(name)) throw new LifecycleError('Профиль не найден');
    const sample = request.body.sampleText;
    if (typeof sample !== 'string' || !sample.trim() || sample.length > 10000) throw new LifecycleError('Укажите тестовый запрос');
    const snapshot = options.settings.snapshot();
    const result = await options.client.chat(snapshot, [
      { role: 'system', content: snapshot.profiles[name].systemPrompt }, { role: 'user', content: sample },
    ], true, name);
    json(result);
    return reply.viewAsync('admin/llm-profile.ejs', { ...view(request.headers.cookie, 'Профиль вернул корректный JSON.'), name, title: 'Профиль ' + name });
  });
  app.post('/models', async (_request, reply) => {
    const models = await options.client.listModels();
    return reply.send({ models, usage: options.settings.usage() });
  });
  app.post('/test-connection', async (request, reply) => {
    const result = await options.client.testConnection();
    return reply.viewAsync('admin/llm.ejs', view(request.headers.cookie, 'Подключение работает. Доступно моделей: ' + result.modelCount));
  });
  app.post<{ Body: Form }>('/test-profile', async (request, reply) => {
    const form = request.body;
    let eventId: number | undefined;
    if (form.eventId) {
      eventId = Number(form.eventId);
      if (!Number.isSafeInteger(eventId) || eventId < 1) throw new LifecycleError('Некорректный ID события');
    }
    const result = await options.moderation.testProfile(form.sampleText ?? '', eventId);
    return reply.viewAsync('admin/llm.ejs', view(request.headers.cookie,
      result.accepted ? 'Профиль работает. Тестовый ответ принят.' : 'Профиль работает. Ответ отклонён: ' + result.reason));
  });
  app.setErrorHandler((error, request, reply) => {
    if (!(error instanceof LifecycleError)) throw error;
    if (request.headers.accept?.includes('application/json')) return reply.code(400).send({ error: error.message });
    return reply.code(400).viewAsync('admin/llm.ejs', view(request.headers.cookie, error.message));
  });
};
