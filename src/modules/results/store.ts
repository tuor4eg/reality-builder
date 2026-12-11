import { randomUUID } from 'node:crypto';
import { and, asc, eq, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import {
  events, stages, submissions, stageResultJobs, stageResultOperations, publishedStageResults,
  resultSources, resultMeanings, resultMeaningSources, resultItems, resultItemMeanings,
} from '../../db/schema.ts';
import type { LlmSettingsService } from '../llm/settings.ts';
import { assertPublicText, currentReviewVersion, ensure, publicFull, sourceHash, validateFull, validateMeanings } from './validation.ts';
import type { ResultState, ResultWork } from './types.ts';

export function createResultStore(db: BetterSQLite3Database, settings: LlmSettingsService, clock = Date.now) {
  function stage(id: number) {
    const row = db.select().from(stages).where(eq(stages.id, id)).get();
    ensure(row, 'Этап не найден');
    return row;
  }
  function sources(stageId: number) {
    return db.select({ id: submissions.id, text: submissions.text }).from(submissions)
      .where(and(eq(submissions.stageId, stageId), eq(submissions.status, 'accepted'))).orderBy(asc(submissions.id)).all();
  }
  function job(stageId: number) { return db.select().from(stageResultJobs).where(eq(stageResultJobs.stageId, stageId)).get(); }
  function current(work: ResultWork, stageId: number) { return sourceHash(sources(stageId)) === work.sourceHash; }
  function available(stageId: number) {
    const existing = job(stageId);
    ensure(!existing?.leaseOwner || (existing.leaseUntil ?? 0) <= clock(), 'Обработка этапа уже выполняется');
  }
  function makeWork(stageId: number): ResultWork {
    const item = stage(stageId);
    ensure(item.state === 'closed', 'Результаты доступны после закрытия этапа');
    const event = db.select().from(events).where(eq(events.id, item.eventId)).get()!;
    const snapshot = settings.snapshot();
    const answers = sources(stageId);
    ensure(Buffer.byteLength(JSON.stringify(answers), 'utf8') <= snapshot.processing.maxSnapshotBytes, 'Снимок ответов превышает ресурсный лимит');
    return {
      sources: answers, sourceHash: sourceHash(answers), meanings: [], full: null, short: '', checks: [],
      settings: snapshot, context: {
        title: item.title, description: item.description, task: item.task,
        aggregationInstructions: event.aggregationInstructions, generationInstructions: event.generationInstructions,
        summarizationInstructions: event.summarizationInstructions, reviewInstructions: event.reviewInstructions,
      },
      reuseMeanings: false, manualFull: false, manualShort: false, progress: { completed: 0, total: 0 },
    };
  }
  function enqueue(stageId: number, mode: 'full' | 'generation' = 'full', automatic = false) {
    return db.transaction(() => {
      if (automatic && job(stageId)) return;
      available(stageId);
      const previous = job(stageId);
      const work = makeWork(stageId);
      if (mode === 'generation') {
        ensure(previous && current(previous.work, stageId), 'Набор ответов изменился. Требуется полная обработка');
        work.meanings = validateMeanings(previous.work.meanings, work.sources, work.settings.processing.maxElements);
        work.reuseMeanings = true;
      }
      db.delete(stageResultOperations).where(eq(stageResultOperations.stageId, stageId)).run();
      db.insert(stageResultJobs).values({
        stageId, state: 'pending', work, attempts: 0, requests: 0, promptTokens: 0, completionTokens: 0,
        usageComplete: true, error: null, notBefore: clock(), leaseOwner: null, leaseUntil: null, updatedAt: clock(),
      }).onConflictDoUpdate({ target: stageResultJobs.stageId, set: {
        state: 'pending', work, attempts: 0, requests: 0, promptTokens: 0, completionTokens: 0,
        usageComplete: true, error: null, notBefore: clock(), leaseOwner: null, leaseUntil: null, updatedAt: clock(),
      } }).run();
    }, { behavior: 'immediate' });
  }
  function assertLease(stageId: number, owner: string) {
    const row = job(stageId);
    ensure(row && row.leaseOwner === owner && (row.leaseUntil ?? 0) > clock(), 'Аренда задачи обработки истекла');
    return row;
  }
  function checkSize(stageId: number, work: ResultWork, additionalBytes = 0) {
    const stored = db.get<{ size: number }>(sql`SELECT coalesce(sum(length(cast(output AS BLOB))), 0) AS size
      FROM stage_result_operations WHERE stage_id = ${stageId}`)!.size;
    ensure(Buffer.byteLength(JSON.stringify(work), 'utf8') + stored + additionalBytes <= work.settings.processing.maxSnapshotBytes,
      'Рабочие данные и контрольные точки превышают ресурсный лимит');
  }
  function publish(stageId: number, owner?: string, automatic = false) {
    return db.transaction(() => {
      const row = owner ? assertLease(stageId, owner) : job(stageId);
      ensure(row, 'Обработка не найдена');
      if (!owner) available(stageId);
      ensure(row.state === 'draft', 'Результат ещё не готов к публикации');
      const work = row.work;
      if (automatic) {
        const item = stage(stageId);
        const event = db.select().from(events).where(eq(events.id, item.eventId)).get()!;
        if (!(item.autoPublish ?? event.autoPublish)) return;
      }
      ensure(current(work, stageId), 'Набор принятых ответов изменился. Требуется полная обработка');
      validateMeanings(work.meanings, work.sources, work.settings.processing.maxElements);
      const full = validateFull(work.full, work.meanings, work.settings.processing.maxElements);
      assertPublicText(work.short, [...work.meanings.map((meaning) => meaning.id), ...full.parts.flatMap((part) => part.items.map((item) => item.id))]);
      ensure(work.reviewVersion === currentReviewVersion, 'Результат требует новой проверки утверждений перед публикацией');
      ensure(work.short.trim() && work.checks.length > 0 && work.checks.every((check) => check.accepted), 'Автоматические проверки не пройдены');
      db.delete(publishedStageResults).where(eq(publishedStageResults.stageId, stageId)).run();
      db.insert(publishedStageResults).values({
        stageId, sourceHash: work.sourceHash, full, short: work.short, publishedAt: clock(),
        sourceCount: work.sources.length, meaningCount: work.meanings.length,
      }).run();
      const sourceIds = new Map<number, number>();
      for (const source of work.sources) sourceIds.set(source.id, db.insert(resultSources).values({ stageId, submissionId: source.id, text: source.text }).returning().get()!.id);
      const meaningIds = new Map<string, number>();
      for (const meaning of work.meanings) {
        const id = db.insert(resultMeanings).values({ stageId, key: meaning.id, text: meaning.text }).returning().get()!.id;
        meaningIds.set(meaning.id, id);
        for (const sourceId of meaning.sourceIds) db.insert(resultMeaningSources).values({ meaningId: id, sourceId: sourceIds.get(sourceId)! }).run();
      }
      for (const [partIndex, part] of full.parts.entries()) {
        for (const item of part.items) {
          const id = db.insert(resultItems).values({ stageId, key: item.id, part: partIndex, text: item.text }).returning().get()!.id;
          for (const meaningId of item.meaningIds) db.insert(resultItemMeanings).values({ itemId: id, meaningId: meaningIds.get(meaningId)! }).run();
        }
      }
      db.update(stageResultJobs).set({ state: 'published', error: null, updatedAt: clock() }).where(eq(stageResultJobs.stageId, stageId)).run();
    }, { behavior: 'immediate' });
  }
  function autoPublish(stageId: number) {
    const item = stage(stageId);
    const event = db.select().from(events).where(eq(events.id, item.eventId)).get()!;
    return item.autoPublish ?? event.autoPublish;
  }
  return {
    db, clock, stage, sources, job, current, assertLease, checkSize,
    enqueue,
    discover() {
      for (const item of db.select({ id: stages.id }).from(stages).where(eq(stages.state, 'closed')).all()) {
        if (!job(item.id)) {
          try { enqueue(item.id, 'full', true); }
          catch (error) {
            // Keep a visible failed job even if the source snapshot exceeds its configured limit.
            const eventStage = stage(item.id);
            const event = db.select().from(events).where(eq(events.id, eventStage.eventId)).get()!;
            const snapshot = settings.snapshot();
            const work: ResultWork = {
              sources: [], sourceHash: '', meanings: [], full: null, short: '', checks: [], settings: snapshot,
              context: { title: eventStage.title, description: eventStage.description, task: eventStage.task,
                aggregationInstructions: event.aggregationInstructions, generationInstructions: event.generationInstructions,
                summarizationInstructions: event.summarizationInstructions, reviewInstructions: event.reviewInstructions },
              reuseMeanings: false, manualFull: false, manualShort: false, progress: { completed: 0, total: 0 },
            };
            db.insert(stageResultJobs).values({
              stageId: item.id, state: 'failed', work, attempts: 0, requests: 0, promptTokens: 0,
              completionTokens: 0, usageComplete: true, notBefore: clock(), updatedAt: clock(),
              error: error instanceof Error ? error.message : 'Не удалось создать снимок',
            }).onConflictDoNothing().run();
          }
        }
      }
      for (const ready of db.select().from(stageResultJobs).where(eq(stageResultJobs.state, 'draft')).all()) {
        if ((!ready.leaseOwner || (ready.leaseUntil ?? 0) <= clock()) && current(ready.work, ready.stageId) && autoPublish(ready.stageId)) {
          try { publish(ready.stageId, undefined, true); }
          catch (error) {
            db.update(stageResultJobs).set({ state: 'failed', error: error instanceof Error ? error.message : 'Ошибка публикации' })
              .where(eq(stageResultJobs.stageId, ready.stageId)).run();
          }
        }
      }
    },
    claim() {
      return db.transaction(() => {
        const row = db.select().from(stageResultJobs).where(sql`${stageResultJobs.state} IN ('pending','aggregating','generating','reviewing')
          AND ${stageResultJobs.notBefore} <= ${clock()} AND (${stageResultJobs.leaseUntil} IS NULL OR ${stageResultJobs.leaseUntil} <= ${clock()})`)
          .orderBy(asc(stageResultJobs.stageId)).get();
        if (!row) return undefined;
        if (row.attempts >= row.work.settings.processing.maxAttempts) {
          db.update(stageResultJobs).set({ state: 'failed', error: 'Исчерпано количество попыток обработки',
            leaseOwner: null, leaseUntil: null, updatedAt: clock() }).where(eq(stageResultJobs.stageId, row.stageId)).run();
          return undefined;
        }
        const owner = randomUUID();
        db.update(stageResultJobs).set({
          usageComplete: row.usageComplete && row.leaseOwner === null, leaseOwner: owner, leaseUntil: clock() + row.work.settings.processing.leaseMs,
          attempts: row.attempts + 1, updatedAt: clock(),
        }).where(eq(stageResultJobs.stageId, row.stageId)).run();
        return { stageId: row.stageId, owner };
      }, { behavior: 'immediate' });
    },
    heartbeat(stageId: number, owner: string) {
      const row = assertLease(stageId, owner);
      db.update(stageResultJobs).set({ leaseUntil: clock() + row.work.settings.processing.leaseMs })
        .where(and(eq(stageResultJobs.stageId, stageId), eq(stageResultJobs.leaseOwner, owner))).run();
    },
    save(stageId: number, owner: string, work: ResultWork, state: ResultState) {
      db.transaction(() => {
        assertLease(stageId, owner);
        checkSize(stageId, work);
        db.update(stageResultJobs).set({ work, state, updatedAt: clock() }).where(eq(stageResultJobs.stageId, stageId)).run();
      }, { behavior: 'immediate' });
    },
    retry(stageId: number) {
      db.transaction(() => {
        available(stageId);
        const row = job(stageId);
        ensure(row && current(row.work, stageId), 'Требуется полная обработка актуальных ответов');
        row.work.settings = settings.snapshot();
        row.work.context = makeWork(stageId).context;
        db.delete(stageResultOperations).where(and(eq(stageResultOperations.stageId, stageId), eq(stageResultOperations.kind, 'result_review'))).run();
        db.update(stageResultJobs).set({ state: 'pending', attempts: 0, work: row.work, error: null, notBefore: clock(), updatedAt: clock(), leaseOwner: null, leaseUntil: null })
          .where(eq(stageResultJobs.stageId, stageId)).run();
      }, { behavior: 'immediate' });
    },
    edit(stageId: number, meanings: unknown, full: unknown, short: string) {
      db.transaction(() => {
        available(stageId);
        const row = job(stageId);
        ensure(row && current(row.work, stageId), 'Требуется полная обработка актуальных ответов');
        const work = row.work;
        work.meanings = validateMeanings(meanings, work.sources, settings.snapshot().processing.maxElements);
        work.full = full === null ? null : validateFull(full, work.meanings, settings.snapshot().processing.maxElements);
        ensure(typeof short === 'string', 'Некорректный краткий результат');
        work.short = short;
        work.manualFull = work.full !== null;
        work.manualShort = Boolean(short.trim());
        work.reuseMeanings = true;
        work.checks = [];
        work.settings = settings.snapshot();
        work.context = makeWork(stageId).context;
        ensure(Buffer.byteLength(JSON.stringify(work), 'utf8') <= work.settings.processing.maxSnapshotBytes, 'Рабочие данные превышают ресурсный лимит');
        db.delete(stageResultOperations).where(eq(stageResultOperations.stageId, stageId)).run();
        db.update(stageResultJobs).set({ state: 'pending', work, attempts: 0, error: null, notBefore: clock(), leaseOwner: null, leaseUntil: null, updatedAt: clock() }).where(eq(stageResultJobs.stageId, stageId)).run();
      }, { behavior: 'immediate' });
    },
    publish, autoPublish,
    publicResult(stageId: number) {
      const row = db.select().from(publishedStageResults).where(eq(publishedStageResults.stageId, stageId)).get();
      return row ? { title: row.full.title, full: publicFull(row.full), short: row.short, publishedAt: row.publishedAt,
        sourceCount: row.sourceCount, meaningCount: row.meaningCount } : null;
    },
    publishedTrace(stageId: number) {
      const sources = db.select().from(resultSources).where(eq(resultSources.stageId, stageId)).all();
      const meanings = db.select().from(resultMeanings).where(eq(resultMeanings.stageId, stageId)).all();
      const items = db.select().from(resultItems).where(eq(resultItems.stageId, stageId)).all();
      return {
        sources: sources.map((source) => ({ id: source.submissionId, text: source.text })),
        meanings: meanings.map((meaning) => ({
          id: meaning.key, text: meaning.text,
          sourceIds: db.select({ id: resultSources.submissionId }).from(resultMeaningSources)
            .innerJoin(resultSources, eq(resultSources.id, resultMeaningSources.sourceId))
            .where(eq(resultMeaningSources.meaningId, meaning.id)).all().map((source) => source.id),
        })),
        items: items.map((item) => ({
          id: item.key, text: item.text, part: item.part,
          meaningIds: db.select({ key: resultMeanings.key }).from(resultItemMeanings)
            .innerJoin(resultMeanings, eq(resultMeanings.id, resultItemMeanings.meaningId))
            .where(eq(resultItemMeanings.itemId, item.id)).all().map((meaning) => meaning.key),
        })),
      };
    },
    forSubmission(submissionId: number) {
      return db.selectDistinct({ id: resultItems.id, stageId: resultItems.stageId, text: resultItems.text, part: resultItems.part })
        .from(resultSources).innerJoin(resultMeaningSources, eq(resultMeaningSources.sourceId, resultSources.id))
        .innerJoin(resultItemMeanings, eq(resultItemMeanings.meaningId, resultMeaningSources.meaningId))
        .innerJoin(resultItems, eq(resultItems.id, resultItemMeanings.itemId))
        .where(eq(resultSources.submissionId, submissionId)).all();
    },
  };
}
export type ResultStore = ReturnType<typeof createResultStore>;
