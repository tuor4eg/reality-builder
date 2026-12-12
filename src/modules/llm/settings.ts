import { UserReplyError } from '../replies/error.ts';
import { eq, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { llmDailyUsage, llmModerationCache, llmSettings } from '../../db/schema.ts';
import { LifecycleError } from '../events/service.ts';
import { initialResultProfiles, initialProcessingSettings } from '../results/prompts.ts';
import { profileNames } from './types.ts';
import { standardPromptUpdates } from './prompt-updates.ts';
import { initialLlmSettings } from './defaults.ts';
import type { JsonObject, LlmSettingsInput, LlmSnapshot, TaskProfile, ProfileName } from './types.ts';

function requireValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new LifecycleError(message);
}
function object(value: unknown): asserts value is Record<string, unknown> {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), 'Ожидается JSON-объект');
}
function fields(value: unknown, names: string[]) {
  object(value);
  requireValue(Object.keys(value).every((key) => names.includes(key)) && names.every((key) => key in value), 'Некорректные поля настроек');
}
function integer(value: unknown, minimum: number, maximum = 2147483647) {
  requireValue(typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum && value <= maximum, 'Некорректное целочисленное значение настройки');
}
const protectedKeys = new Set([
  'model', 'messages', 'message', 'input', 'prompt', 'system', 'authorization', 'auth', 'authentication',
  'apikey', 'apiurl', 'baseurl', 'url', 'endpoint', 'headers', 'header', 'request', 'requestoptions',
  'temperature', 'topp', 'maxtokens', 'maxcompletiontokens', 'maxoutputtokens', 'responseformat',
  'stream', 'extrabody', 'proto', 'prototype', 'constructor',
]);
export function validateExtraParameters(value: unknown): asserts value is JsonObject {
  object(value);
  requireValue(JSON.stringify(value).length <= 32000, 'Дополнительные параметры слишком велики');
  function visit(current: unknown, depth: number) {
    requireValue(depth <= 20, 'Слишком глубокий JSON');
    if (current === null || typeof current === 'string' || typeof current === 'boolean') return;
    if (typeof current === 'number') {
      requireValue(Number.isFinite(current), 'Некорректное число JSON');
      return;
    }
    requireValue(typeof current === 'object', 'Недопустимое значение JSON');
    for (const [key, nested] of Object.entries(current)) {
      requireValue(!protectedKeys.has(key.toLowerCase().replace(/[^a-z0-9]/g, '')), 'Дополнительные параметры содержат защищённое поле');
      visit(nested, depth + 1);
    }
  }
  visit(value, 0);
}
export function validateTaskProfile(p: TaskProfile) {
  fields(p, ['model', 'systemPrompt', 'temperature', 'topP', 'maxOutputTokens', 'responseFormat', 'extraParameters']);
  requireValue(typeof p.model === 'string' && p.model.trim().length > 0 && p.model.length <= 200, 'Укажите модель');
  requireValue(typeof p.systemPrompt === 'string' && p.systemPrompt.trim().length > 0 && p.systemPrompt.length <= 32000, 'Укажите системный промпт до 32000 символов');
  requireValue(p.temperature === null || (typeof p.temperature === 'number' && Number.isFinite(p.temperature) && p.temperature >= 0 && p.temperature <= 2), 'Temperature должна быть от 0 до 2');
  requireValue(p.topP === null || (typeof p.topP === 'number' && Number.isFinite(p.topP) && p.topP > 0 && p.topP <= 1), 'Top P должен быть больше 0 и не больше 1');
  integer(p.maxOutputTokens, 1);
  if (p.responseFormat !== null) {
    object(p.responseFormat);
    requireValue(JSON.stringify(p.responseFormat).length <= 32000, 'Слишком большой формат ответа');
    requireValue(['text', 'json_object', 'json_schema'].includes(String(p.responseFormat.type)), 'Неизвестный формат ответа');
    if (p.responseFormat.type === 'json_schema') {
      object(p.responseFormat.json_schema);
      object(p.responseFormat.json_schema.schema);
      requireValue(typeof p.responseFormat.json_schema.name === 'string', 'Укажите имя JSON Schema');
    }
    requireValue(Object.keys(p.responseFormat).every((key) => ['type', 'json_schema'].includes(key)), 'Некорректные поля формата ответа');
  }
  validateExtraParameters(p.extraParameters);
}
export function validateSettings(value: LlmSettingsInput) {
  fields(value, ['connection', 'profiles', 'moderation', 'processing']);
  const c = value.connection;
  fields(c, ['enabled', 'baseUrl', 'timeoutMs', 'retries', 'maxConcurrent', 'maxQueue', 'dailyLimit']);
  requireValue(typeof c.enabled === 'boolean', 'Некорректный флаг LLM');
  requireValue(typeof c.baseUrl === 'string' && c.baseUrl.length <= 2000, 'Некорректный Base URL');
  let url: URL;
  try { url = new URL(c.baseUrl); } catch { throw new LifecycleError('Некорректный Base URL'); }
  requireValue(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash, 'Укажите HTTP(S) Base URL без авторизации, query и fragment');
  integer(c.timeoutMs, 1, 3600000);
  integer(c.retries, 0, 20);
  integer(c.maxConcurrent, 1, 1000);
  integer(c.maxQueue, 0, 100000);
  integer(c.dailyLimit, 0);
  fields(value.profiles, [...profileNames]);
  for (const name of profileNames) validateTaskProfile(value.profiles[name]);
  fields(value.processing, Object.keys(initialProcessingSettings));
  requireValue(['standard', 'extended'].includes(value.processing.reviewMode), 'Неизвестный режим проверки');
  for (const [name, setting] of Object.entries(value.processing).filter(([name]) => name !== 'reviewMode')) integer(setting, name === 'coverageRetries' || name === 'retryDelayMs' ? 0 : 1);
  requireValue(value.processing.bytesPerToken <= 8, 'Оценка байтов на токен должна быть от 1 до 8');
  requireValue(value.processing.pollIntervalMs >= 100 && value.processing.leaseMs >= 1000, 'Интервал опроса должен быть от 100 мс, аренда — от 1000 мс');
  const m = value.moderation;
  fields(m, ['enabled', 'checksPerParticipantStage', 'rejectionsPerParticipantStage', 'rejectedRetentionDays']);
  requireValue(typeof m.enabled === 'boolean', 'Некорректный флаг модерации');
  integer(m.checksPerParticipantStage, 0);
  integer(m.rejectionsPerParticipantStage, 0);
  integer(m.rejectedRetentionDays, 0, 36500);
}
function freeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
export function createLlmSettingsService(db: BetterSQLite3Database, clock = Date.now) {
  db.insert(llmSettings).values({ id: 1, revision: 1, ...structuredClone(initialLlmSettings), updatedAt: clock() })
    .onConflictDoNothing().run();
  db.transaction(() => {
    const row = db.select().from(llmSettings).where(eq(llmSettings.id, 1)).get()!;
    const defaults = initialResultProfiles(row.profiles.moderation);
    const missing = Object.fromEntries(Object.entries(defaults).filter(([name]) => !(name in row.profiles)));
    if (Object.keys(missing).length || row.processing === null || Object.keys(initialProcessingSettings).some((key) => !(key in row.processing!))) {
      db.update(llmSettings).set({
        profiles: { ...row.profiles, ...missing }, processing: { ...structuredClone(initialProcessingSettings), ...row.processing },
        revision: row.revision + 1, updatedAt: clock(),
      }).where(eq(llmSettings.id, 1)).run();
    }
  }, { behavior: 'immediate' });
  const listeners = new Set<() => void>();
  function snapshot(): LlmSnapshot {
    const row = db.select().from(llmSettings).where(eq(llmSettings.id, 1)).get()!;
    return freeze({ revision: row.revision, connection: row.connection, profiles: row.profiles, processing: row.processing!, moderation: row.moderation, updatedAt: row.updatedAt });
  }
  function update(value: LlmSettingsInput, revision: number) {
    validateSettings(value);
    const result = db.transaction(() => {
      const previous = snapshot();
      if (previous.revision !== revision) throw new LifecycleError('Настройки изменились в другой вкладке. Обновите страницу.');
      const relevant = (settings: LlmSettingsInput) => JSON.stringify({
        enabled: settings.connection.enabled, baseUrl: settings.connection.baseUrl,
        profiles: settings.profiles.moderation, autoModeration: settings.moderation.enabled,
      });
      if (relevant(previous) !== relevant(value)) db.delete(llmModerationCache).run();
      db.update(llmSettings).set({ ...structuredClone(value), revision: previous.revision + 1, updatedAt: clock() }).where(eq(llmSettings.id, 1)).run();
      return snapshot();
    }, { behavior: 'immediate' });
    for (const listener of listeners) listener();
    return result;
  }
  return {
    snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    update,
    standardPromptUpdates() { return standardPromptUpdates(snapshot()); },
    applyStandardPrompts(prompts: Partial<Record<ProfileName, string>>, revision: number) {
      object(prompts);
      requireValue(Number.isSafeInteger(revision) && revision > 0, 'Некорректная версия настроек');
      const names = Object.keys(prompts);
      requireValue(names.length > 0 && names.every((name) => profileNames.includes(name as ProfileName)), 'Выберите профили для обновления');
      const { revision: _revision, updatedAt: _updatedAt, ...value } = structuredClone(snapshot());
      for (const name of names as ProfileName[]) {
        requireValue(typeof prompts[name] === 'string', 'Некорректный текст промпта');
        value.profiles[name].systemPrompt = prompts[name]!;
      }
      // Validation and the revision check apply to the entire selection in one transaction.
      return update(value, revision);
    },
    usage() {
      const day = new Date(clock()).toISOString().slice(0, 10);
      return { day, requests: db.select().from(llmDailyUsage).where(eq(llmDailyUsage.day, day)).get()?.requests ?? 0 };
    },
    reserveDaily(limit: number, beforeReservation?: () => void) {
      return db.transaction(() => {
        const day = new Date(clock()).toISOString().slice(0, 10);
        db.insert(llmDailyUsage).values({ day, requests: 0 }).onConflictDoNothing().run();
        const current = db.select().from(llmDailyUsage).where(eq(llmDailyUsage.day, day)).get()!;
        if (current.requests >= limit) throw new UserReplyError('error.llm_daily');
        beforeReservation?.();
        db.update(llmDailyUsage).set({ requests: sql`${llmDailyUsage.requests} + 1` }).where(eq(llmDailyUsage.day, day)).run();
      }, { behavior: 'immediate' });
    },
  };
}
export type LlmSettingsService = ReturnType<typeof createLlmSettingsService>;
