import { and, asc, count, eq, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { botActions, participants, stages, submissionDrafts, submissions } from '../../db/schema.ts';
import { LifecycleError } from '../events/service.ts';
import type { EventService } from '../events/service.ts';
import type { ParticipantService } from '../participants/service.ts';

export interface ContentCheckInput {
  readonly text: string;
  readonly participantId: number;
  readonly eventId: number;
  readonly stageId: number;
}
export interface ContentChecker {
  check(input: ContentCheckInput): Promise<{ accepted: boolean; reason?: string; validationKey?: string }>;
  isCurrent?(input: ContentCheckInput, validationKey: string | null | undefined): boolean;
}
export const allowContent: ContentChecker = { async check() { return { accepted: true }; } };
const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
export function characterCount(text: string) {
  return [...segmenter.segment(text)].length;
}
export interface SubmissionFilter {
  search?: string;
  status?: 'accepted' | 'excluded';
  transport?: string;
}
export function createSubmissionService(
  db: BetterSQLite3Database,
  participantsService: ParticipantService,
  events: EventService,
  clock = Date.now,
  checker: ContentChecker = allowContent,
) {
  function ownSubmission(participantId: number, stageId: number) {
    return db.select().from(submissions).where(and(
      eq(submissions.participantId, participantId), eq(submissions.stageId, stageId),
    )).get();
  }
  function draft(participantId: number, stageId: number) {
    return db.select().from(submissionDrafts).where(and(
      eq(submissionDrafts.participantId, participantId), eq(submissionDrafts.stageId, stageId),
    )).get();
  }
  function available(participantId: number, stageId: number, now = clock()) {
    participantsService.eligible(participantId);
    const stage = events.stage(stageId);
    const owner = events.event(stage.eventId);
    if (!participantsService.membership(participantId, owner.id)) throw new LifecycleError('Сначала вступите в событие.');
    if (owner.state !== 'active' || owner.paused || stage.state !== 'open' ||
        now < owner.startsAt || now >= owner.endsAt ||
        now < (stage.openedAt ?? stage.opensAt) || now >= stage.closesAt) {
      throw new LifecycleError('Приём ответов на этот этап сейчас недоступен.');
    }
    return { stage, owner };
  }
  function unused(participantId: number, stageId: number) {
    if (ownSubmission(participantId, stageId)) throw new LifecycleError('Ваш ответ уже подтверждён. Лимит этого этапа исчерпан.');
  }
  function cleanText(value: unknown, maximum: number) {
    if (typeof value !== 'string') throw new LifecycleError('Отправьте ответ текстовым сообщением.');
    const text = value.trim();
    if (!text) throw new LifecycleError('Ответ не должен быть пустым.');
    if (characterCount(text) > maximum) throw new LifecycleError('Ответ должен содержать не более ' + maximum + ' символов.');
    return text;
  }
  function actionDraft(participantId: number, tokenHash: string, operation: string) {
    const at = clock();
    const action = db.select().from(botActions).where(and(
      eq(botActions.tokenHash, tokenHash), eq(botActions.participantId, participantId), eq(botActions.action, operation),
    )).get();
    if (!action || action.expiresAt <= at || action.stageId === null || action.draftId === null || action.draftRevision === null) {
      throw new LifecycleError('Подтверждение устарело. Откройте текущее задание.');
    }
    const { stage, owner } = available(participantId, action.stageId, at);
    unused(participantId, stage.id);
    const current = draft(participantId, stage.id);
    if (owner.id !== action.eventId || !current || current.id !== action.draftId ||
        current.revision !== action.draftRevision || !current.text) {
      throw new LifecycleError('Черновик изменился. Подтвердите его актуальную версию.');
    }
    if (checker.isCurrent && !checker.isCurrent({
      text: current.text, participantId, eventId: owner.id, stageId: stage.id,
    }, current.validationKey)) throw new LifecycleError('Настройки модерации изменились. Отправьте ответ на проверку заново.');
    return { action, current, at };
  }
  function counts(stageId: number) {
    const rows = db.select({ status: submissions.status, total: count() }).from(submissions)
      .where(eq(submissions.stageId, stageId)).groupBy(submissions.status).all();
    const accepted = rows.find((row) => row.status === 'accepted')?.total ?? 0;
    const excluded = rows.find((row) => row.status === 'excluded')?.total ?? 0;
    return { total: accepted + excluded, accepted, excluded };
  }
  function cleanup() {
    events.reconcile();
    const now = clock();
    return db.delete(submissionDrafts).where(sql`EXISTS (
      SELECT 1 FROM stages JOIN events ON events.id = stages.event_id
      WHERE stages.id = ${submissionDrafts.stageId}
      AND (stages.state = 'closed' OR stages.closes_at <= ${now} OR events.ends_at <= ${now}
        OR events.state IN ('finalizing', 'completed'))
    )`).run().changes;
  }

  return {
    ownSubmission, draft, counts,
    submission(id: number) {
      const result = db.select().from(submissions).where(eq(submissions.id, id)).get();
      if (!result) throw new LifecycleError('Ответ не найден');
      return result;
    },
    async prepare(participantId: number, stageId: number, value: unknown) {
      cleanup();
      // Reserve a new revision before asynchronous checks, so older checks and buttons cannot win a race.
      const pending = db.transaction(() => {
        const { stage, owner } = available(participantId, stageId);
        unused(participantId, stageId);
        const text = cleanText(value, stage.maxLength);
        const now = clock();
        const current = db.insert(submissionDrafts).values({
          participantId, stageId, text: '', revision: 1, createdAt: now, updatedAt: now,
        }).onConflictDoUpdate({
          target: [submissionDrafts.participantId, submissionDrafts.stageId],
          set: { text: '', revision: sql`${submissionDrafts.revision} + 1`, updatedAt: now },
        }).returning().get()!;
        return { current, text, eventId: owner.id };
      }, { behavior: 'immediate' });
      let result: Awaited<ReturnType<ContentChecker['check']>>;
      try {
        result = await checker.check({ text: pending.text, participantId, stageId, eventId: pending.eventId });
      } catch (error) {
        cleanup();
        if (error instanceof LifecycleError) throw error;
        throw new LifecycleError('Не удалось проверить ответ. Попробуйте отправить текст ещё раз.');
      }
      cleanup();
      if (checker.isCurrent && !checker.isCurrent({
        text: pending.text, participantId, eventId: pending.eventId, stageId,
      }, result.validationKey)) throw new LifecycleError('Настройки модерации изменились. Отправьте ответ на проверку заново.');
      if (!result.accepted) throw new LifecycleError(result.reason || 'Ответ не прошёл проверку. Отправьте другой текст.');
      return db.transaction(() => {
        const { stage } = available(participantId, stageId);
        unused(participantId, stageId);
        const current = draft(participantId, stageId);
        if (!current || current.id !== pending.current.id || current.revision !== pending.current.revision) {
          throw new LifecycleError('Уже получен более новый текст. Используйте актуальный черновик.');
        }
        const text = cleanText(pending.text, stage.maxLength);
        return db.update(submissionDrafts).set({ text, validationKey: result.validationKey ?? null, updatedAt: clock() })
          .where(eq(submissionDrafts.id, current.id)).returning().get()!;
      }, { behavior: 'immediate' });
    },
    confirm(participantId: number, tokenHash: string) {
      return db.transaction(() => {
        const { action, current, at } = actionDraft(participantId, tokenHash, 'submission-confirm');
        const result = db.insert(submissions).values({
          participantId, stageId: current.stageId, text: current.text, confirmedAt: at,
        }).returning().get()!;
        db.delete(botActions).where(eq(botActions.tokenHash, action.tokenHash)).run();
        db.delete(submissionDrafts).where(eq(submissionDrafts.id, current.id)).run();
        return result;
      }, { behavior: 'immediate' });
    },
    rewrite(participantId: number, tokenHash: string) {
      return db.transaction(() => {
        const { action, current, at } = actionDraft(participantId, tokenHash, 'submission-rewrite');
        db.update(submissionDrafts).set({ text: '', revision: current.revision + 1, updatedAt: at })
          .where(eq(submissionDrafts.id, current.id)).run();
        db.delete(botActions).where(eq(botActions.tokenHash, action.tokenHash)).run();
      }, { behavior: 'immediate' });
    },
    cleanup,
    list(stageId: number, filter: SubmissionFilter = {}) {
      events.stage(stageId);
      if (filter.status !== undefined && !['accepted', 'excluded'].includes(filter.status)) throw new LifecycleError('Некорректный статус ответа');
      return db.select({ submission: submissions, author: participants }).from(submissions)
        .innerJoin(participants, eq(participants.id, submissions.participantId))
        .where(and(eq(submissions.stageId, stageId),
          filter.search ? sql`instr(lower(${submissions.text}), lower(${filter.search})) > 0` : undefined,
          filter.status ? eq(submissions.status, filter.status) : undefined,
          filter.transport ? eq(participants.transport, filter.transport) : undefined,
        )).orderBy(asc(submissions.confirmedAt), asc(submissions.id)).all();
    },
    exclude(id: number, reason: string) {
      if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 2000) throw new LifecycleError('Укажите причину исключения до 2000 символов');
      const result = db.update(submissions).set({ status: 'excluded', excludedAt: clock(), exclusionReason: reason.trim() })
        .where(and(eq(submissions.id, id), eq(submissions.status, 'accepted'))).returning().get();
      if (!result && !db.select().from(submissions).where(eq(submissions.id, id)).get()) throw new LifecycleError('Ответ не найден');
    },
    restore(id: number) {
      const result = db.update(submissions).set({ status: 'accepted', excludedAt: null, exclusionReason: null })
        .where(eq(submissions.id, id)).returning().get();
      if (!result) throw new LifecycleError('Ответ не найден');
    },
    accepted(stageId: number) {
      events.stage(stageId);
      return db.select().from(submissions).where(and(eq(submissions.stageId, stageId), eq(submissions.status, 'accepted')))
        .orderBy(asc(submissions.id)).all();
    },
    eventCounts(eventId: number) {
      const rows = db.select({ stageId: submissions.stageId, status: submissions.status, total: count() }).from(submissions)
        .innerJoin(stages, eq(stages.id, submissions.stageId)).where(eq(stages.eventId, eventId))
        .groupBy(submissions.stageId, submissions.status).all();
      return {
        total: rows.reduce((total, row) => total + row.total, 0),
        accepted: rows.filter((row) => row.status === 'accepted').reduce((total, row) => total + row.total, 0),
      };
    },
  };
}
export type SubmissionService = ReturnType<typeof createSubmissionService>;
