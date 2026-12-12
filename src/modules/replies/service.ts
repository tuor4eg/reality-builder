import { createHash } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { botReplyOverrides, events } from '../../db/schema.ts';
import { LifecycleError } from '../events/service.ts';
import { replyCatalog, commandNames } from './catalog.ts';
import type { ReplyKey, ReplyVariables } from './catalog.ts';
import { isReplyKey, substituteReply } from './templates.ts';

export const maximumDictionaryBytes = 1024 * 1024;
export type ReplyOverrides = Partial<Record<ReplyKey, string>>;
export function validateReply(key: string, value: unknown): asserts value is string {
  if (!isReplyKey(key)) throw new LifecycleError('Неизвестный ключ реплики: ' + key);
  const entry = replyCatalog[key];
  if (typeof value !== 'string' || !value.trim() || value.length > entry.maximumLength) throw new LifecycleError('Некорректная длина реплики: ' + key);
  const allowed: readonly string[] = entry.variables;
  const remaining = value.replace(/\{([A-Za-z][A-Za-z0-9]*)\}/g, (_match, name: string) => {
    if (!allowed.includes(name)) throw new LifecycleError('Недопустимая переменная {' + name + '} для ' + key);
    return '';
  });
  if (/[{}]/.test(remaining)) throw new LifecycleError('Используйте только именованные переменные в фигурных скобках');
}
export function parseReplyOverrides(raw: unknown): ReplyOverrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Buffer.byteLength(JSON.stringify({ formatVersion: 1, overrides: raw }, null, 2) + '\n') > maximumDictionaryBytes) throw new LifecycleError('Ожидается словарь реплик до 1 МиБ');
  const result: ReplyOverrides = {};
  for (const [key, value] of Object.entries(raw)) {
    validateReply(key, value);
    result[key as ReplyKey] = value;
  }
  return result;
}
export function createReplyService(db: BetterSQLite3Database) {
  const condition = (eventId: number | null) => eventId === null ? isNull(botReplyOverrides.eventId) : eq(botReplyOverrides.eventId, eventId);
  function scope(eventId: number | null) {
    if (eventId !== null && (!Number.isSafeInteger(eventId) || !db.select({ id: events.id }).from(events).where(eq(events.id, eventId)).get())) throw new LifecycleError('Событие не найдено');
  }
  function overrides(eventId: number | null): ReplyOverrides {
    scope(eventId);
    return Object.fromEntries(db.select({ key: botReplyOverrides.key, value: botReplyOverrides.value }).from(botReplyOverrides).where(condition(eventId)).all().map(({ key, value }) => [key, value])) as ReplyOverrides;
  }
  function resolve(key: ReplyKey, eventId: number | null = null) {
    const local = eventId === null ? undefined : db.select({ value: botReplyOverrides.value }).from(botReplyOverrides).where(and(eq(botReplyOverrides.eventId, eventId), eq(botReplyOverrides.key, key))).get()?.value;
    const global = db.select({ value: botReplyOverrides.value }).from(botReplyOverrides).where(and(isNull(botReplyOverrides.eventId), eq(botReplyOverrides.key, key))).get()?.value;
    return { value: local ?? global ?? replyCatalog[key].value,
      source: local !== undefined ? 'event' as const : global !== undefined ? 'global' as const : 'builtin' as const };
  }
  function render(key: ReplyKey, eventId: number | null = null, variables: ReplyVariables = {}) {
    return substituteReply(resolve(key, eventId).value, variables);
  }
  function replace(eventId: number | null, raw: unknown) {
    const values = parseReplyOverrides(raw);
    db.transaction(() => {
      scope(eventId);
      db.delete(botReplyOverrides).where(condition(eventId)).run();
      for (const [key, value] of Object.entries(values)) db.insert(botReplyOverrides).values({ eventId, key, value }).run();
    }, { behavior: 'immediate' });
  }
  return {
    render, resolve, overrides, replace,
    menu(eventId: number | null = null) { return commandNames.map((command) => ({ command, description: render(('command.' + command) as ReplyKey, eventId) })); },
    entries(eventId: number | null) {
      const local = overrides(eventId); const global = overrides(null);
      return (Object.keys(replyCatalog) as ReplyKey[]).map((key) => ({ key, ...replyCatalog[key], override: local[key] ?? null,
        effective: eventId !== null ? local[key] ?? global[key] ?? replyCatalog[key].value : global[key] ?? replyCatalog[key].value,
        source: eventId !== null && local[key] !== undefined ? 'event' : global[key] !== undefined ? 'global' : 'builtin' }));
    },
    save(eventId: number | null, key: string, value: string | null, expected: string | null) {
      if (!isReplyKey(key)) throw new LifecycleError('Неизвестный ключ реплики');
      if (value !== null) validateReply(key, value);
      db.transaction(() => {
        scope(eventId);
        const current = overrides(eventId);
        if ((current[key] ?? null) !== expected) throw new LifecycleError('Реплика изменилась в другой вкладке. Обновите страницу.');
        const next = { ...current };
        if (value === null) delete next[key]; else next[key] = value;
        parseReplyOverrides(next);
        db.delete(botReplyOverrides).where(and(condition(eventId), eq(botReplyOverrides.key, key))).run();
        if (value !== null) db.insert(botReplyOverrides).values({ eventId, key, value }).run();
      }, { behavior: 'immediate' });
    },
    fingerprint(eventId: number | null) { return createHash('sha256').update(JSON.stringify(Object.entries(overrides(eventId)).sort(([a], [b]) => a.localeCompare(b)))).digest('hex'); },
    exportGlobal() { return { formatVersion: 1 as const, overrides: overrides(null) }; },
    importGlobal(raw: unknown, expected: string) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some((key) => !['formatVersion', 'overrides'].includes(key)) ||
        (raw as { formatVersion?: unknown }).formatVersion !== 1) throw new LifecycleError('Некорректный формат глобального словаря');
      const values = parseReplyOverrides((raw as { overrides?: unknown }).overrides);
      db.transaction(() => {
        if (this.fingerprint(null) !== expected) throw new LifecycleError('Глобальные реплики изменились. Обновите страницу перед импортом.');
        replace(null, values);
      }, { behavior: 'immediate' });
    },
  };
}
export type ReplyService = ReturnType<typeof createReplyService>;
