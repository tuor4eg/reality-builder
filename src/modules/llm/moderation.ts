import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { llmModerationCache, llmModerationUsage, llmRejectedAnswers } from '../../db/schema.ts';
import { LifecycleError } from '../events/service.ts';
import type { EventService } from '../events/service.ts';
import type { ContentCheckInput, ContentChecker } from '../submissions/service.ts';
import type { LlmSettingsService } from './settings.ts';
import type { LlmClient } from './client.ts';

export function parseModeration(content: string): { accepted: boolean; reason?: string } {
  let result: unknown;
  try { result = JSON.parse(content); }
  catch { throw new LifecycleError('Модерация вернула некорректный JSON.'); }
  if (!result || typeof result !== 'object' || !('accepted' in result) || typeof result.accepted !== 'boolean') {
    throw new LifecycleError('Модерация вернула некорректный результат.');
  }
  const reason = 'reason' in result ? result.reason : undefined;
  if (reason !== undefined && (typeof reason !== 'string' || reason.length > 2000)) throw new LifecycleError('Некорректная причина отклонения.');
  if (!result.accepted && (typeof reason !== 'string' || !reason.trim())) throw new LifecycleError('Модерация не указала причину отклонения.');
  return { accepted: result.accepted, ...(typeof reason === 'string' ? { reason } : {}) };
}
export function createLlmModeration(
  db: BetterSQLite3Database, settings: LlmSettingsService, client: LlmClient, events: EventService, clock = Date.now,
) {
  // Only transient reservations are recovered at process startup. Accumulated usage stays intact.
  db.update(llmModerationUsage).set({ pending: 0 }).run();
  function context(input: ContentCheckInput) {
    const snapshot = settings.snapshot();
    const event = events.event(input.eventId);
    const stage = events.stage(input.stageId);
    if (stage.eventId !== event.id) throw new LifecycleError('Этап другого события.');
    const content = {
      event: { title: event.title, description: event.description, rules: event.participationRules, instructions: event.moderationInstructions },
      stage: { title: stage.title, description: stage.description, task: stage.task, example: stage.example, maxLength: stage.maxLength },
    };
    const validationKey = createHash('sha256').update(JSON.stringify({
      connection: { enabled: snapshot.connection.enabled, baseUrl: snapshot.connection.baseUrl },
      profile: snapshot.profiles.moderation, enabled: snapshot.moderation.enabled, content, answer: input.text,
    })).digest('hex');
    return { snapshot, content, validationKey };
  }
  function cleanup() {
    const now = clock();
    const retention = settings.snapshot().moderation.rejectedRetentionDays * 86400000;
    db.delete(llmRejectedAnswers).where(sql`${llmRejectedAnswers.expiresAt} <= ${now}
      OR ${llmRejectedAnswers.createdAt} + ${retention} <= ${now}`).run();
    db.delete(llmModerationCache).where(sql`${llmModerationCache.expiresAt} <= ${now} OR
      (${llmModerationCache.accepted} = 0 AND ${llmModerationCache.createdAt} + ${retention} <= ${now})`).run();
    if (retention === 0) db.delete(llmModerationCache).where(eq(llmModerationCache.accepted, false)).run();
  }
  const checker: ContentChecker = {
    isCurrent(input, validationKey) {
      const current = context(input);
      if (validationKey == null && (!current.snapshot.connection.enabled || !current.snapshot.moderation.enabled)) return true;
      return current.validationKey === validationKey;
    },
    async check(input) {
      cleanup();
      const { snapshot, content, validationKey } = context(input);
      if (!snapshot.connection.enabled || !snapshot.moderation.enabled) return { accepted: true, validationKey };
      db.transaction(() => {
        db.insert(llmModerationUsage).values({ participantId: input.participantId, stageId: input.stageId, checks: 0, rejected: 0 })
          .onConflictDoNothing().run();
        const usage = db.select().from(llmModerationUsage).where(and(eq(llmModerationUsage.participantId, input.participantId), eq(llmModerationUsage.stageId, input.stageId))).get()!;
        if (usage.checks >= snapshot.moderation.checksPerParticipantStage) throw new LifecycleError('Лимит проверок ответа на этом этапе исчерпан.');
        if (usage.rejected + usage.pending >= snapshot.moderation.rejectionsPerParticipantStage) throw new LifecycleError('Лимит отклонённых ответов на этом этапе исчерпан.');
        db.update(llmModerationUsage).set({ checks: sql`${llmModerationUsage.checks} + 1`, pending: sql`${llmModerationUsage.pending} + 1` }).where(eq(llmModerationUsage.id, usage.id)).run();
      }, { behavior: 'immediate' });
      try {
        const cacheKey = validationKey;
        const cached = db.select().from(llmModerationCache).where(eq(llmModerationCache.key, cacheKey)).get();
        const result = cached ? { accepted: cached.accepted, reason: cached.reason ?? undefined } : parseModeration(client.redact(await client.chat(snapshot, [
          { role: 'system', content: snapshot.profiles.moderation.systemPrompt },
          { role: 'user', content: JSON.stringify({ ...content, answer: input.text }) },
        ])));
        db.transaction(() => {
          const now = clock();
          const expiresAt = now + snapshot.moderation.rejectedRetentionDays * 86400000;
          if (!result.accepted) {
            db.update(llmModerationUsage).set({ rejected: sql`${llmModerationUsage.rejected} + 1` })
              .where(and(eq(llmModerationUsage.participantId, input.participantId), eq(llmModerationUsage.stageId, input.stageId))).run();
            if (expiresAt > now) db.insert(llmRejectedAnswers).values({
              participantId: input.participantId, stageId: input.stageId, text: input.text,
              reason: result.reason ?? '', createdAt: now, expiresAt,
            }).run();
          }
          if (!cached && context(input).validationKey === validationKey && (result.accepted || expiresAt > now)) {
            db.insert(llmModerationCache).values({
              key: cacheKey, eventId: input.eventId, accepted: result.accepted, reason: result.accepted ? null : result.reason ?? null, createdAt: now,
              expiresAt: result.accepted ? null : expiresAt,
            }).onConflictDoNothing().run();
          }
          cleanup();
        }, { behavior: 'immediate' });
        return { accepted: result.accepted, ...(result.reason === undefined ? {} : { reason: result.reason }), validationKey };
      } finally {
        db.update(llmModerationUsage).set({ pending: sql`max(0, ${llmModerationUsage.pending} - 1)` })
          .where(and(eq(llmModerationUsage.participantId, input.participantId), eq(llmModerationUsage.stageId, input.stageId))).run();
      }
    },
  };
  return {
    checker, cleanup,
    async testProfile(text: string, eventId?: number) {
      if (typeof text !== 'string' || !text.trim() || text.length > 10000) throw new LifecycleError('Укажите тестовый текст до 10000 символов.');
      const snapshot = settings.snapshot();
      const instructions = eventId === undefined ? '' : events.event(eventId).moderationInstructions;
      const content = await client.chat(snapshot, [
        { role: 'system', content: snapshot.profiles.moderation.systemPrompt },
        { role: 'user', content: JSON.stringify({ instructions, answer: text }) },
      ], true);
      return parseModeration(client.redact(content));
    },
  };
}
export type LlmModeration = ReturnType<typeof createLlmModeration>;
