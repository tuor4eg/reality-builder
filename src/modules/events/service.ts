import { LifecycleError } from './error.ts';
import { UserReplyError } from '../replies/error.ts';
import { cleanupImages } from '../images/service.ts';
import { publicFull } from '../results/validation.ts';
import { randomUUID } from 'node:crypto';
import { and, asc, eq, ne, inArray, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { events, stages, llmModerationCache, publishedStageResults, eventResults, eventMailingPolicies, mailings } from '../../db/schema.ts';

export type Event = typeof events.$inferSelect;
export type Stage = typeof stages.$inferSelect;
export type EventInput = Pick<Event, 'title' | 'description' | 'timezone' | 'startsAt' | 'endsAt' | 'publicationAt' | 'autoPublish'> & { slug?: string; welcomeMessage?: string; participationRules?: string; informationUrl?: string | null; moderationInstructions?: string; aggregationInstructions?: string; generationInstructions?: string; summarizationInstructions?: string; reviewInstructions?: string };
export type StageInput = Pick<Stage, 'title' | 'description' | 'task' | 'example' | 'maxLength' | 'opensAt' | 'closesAt' | 'autoPublish'> & { position?: number };
export interface Transition {
  entity: 'event' | 'stage';
  id: number;
  from: string;
  to: string;
  at: number;
}
export { LifecycleError } from './error.ts';

function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) throw new LifecycleError(message);
}
function text(value: unknown, label: string, maximum = 10000) {
  requireCondition(typeof value === 'string' && value.trim().length > 0 && value.length <= maximum, label);
}
function instant(value: number) {
  requireCondition(Number.isSafeInteger(value) && value >= 0 && value <= 8640000000000000, 'Некорректная дата');
}

export function createEventService(db: BetterSQLite3Database, clock = Date.now) {
  function event(id: number) {
    const value = db.select().from(events).where(eq(events.id, id)).get();
    if (!value) throw new UserReplyError('error.event_missing');
    return value;
  }
  function stage(id: number) {
    const value = db.select().from(stages).where(eq(stages.id, id)).get();
    if (!value) throw new UserReplyError('error.stage_missing');
    return value;
  }
  function listStages(eventId: number) {
    return db.select().from(stages).where(eq(stages.eventId, eventId)).orderBy(asc(stages.position)).all();
  }
  function validateEvent(input: EventInput & { slug: string }, id = -1) {
    text(input.slug, 'Укажите slug', 100);
    requireCondition(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(input.slug), 'Slug должен содержать латинские буквы, цифры и дефисы');
    text(input.title, 'Укажите название', 200);
    requireCondition(typeof input.description === 'string' && input.description.length <= 10000, 'Слишком длинное описание');
    for (const value of [input.welcomeMessage, input.participationRules, input.moderationInstructions, input.aggregationInstructions, input.generationInstructions, input.summarizationInstructions, input.reviewInstructions]) {
      requireCondition(value === undefined || (typeof value === 'string' && value.length <= 10000), 'Сообщение должно содержать не более 10000 символов');
    }
    if (input.informationUrl !== undefined && input.informationUrl !== null) {
      try {
        const url = new URL(input.informationUrl);
        requireCondition(['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && input.informationUrl.length <= 2000, 'Укажите публичную HTTP(S)-ссылку');
      } catch { throw new LifecycleError('Укажите публичную HTTP(S)-ссылку'); }
    }
    try { new Intl.DateTimeFormat('ru', { timeZone: input.timezone }); }
    catch { throw new LifecycleError('Некорректный часовой пояс'); }
    for (const value of [input.startsAt, input.endsAt, input.publicationAt]) instant(value);
    requireCondition(input.startsAt < input.endsAt && input.publicationAt >= input.endsAt, 'Проверьте порядок дат события');
    requireCondition(typeof input.autoPublish === 'boolean', 'Некорректная настройка публикации');
    requireCondition(!db.select().from(events).where(and(eq(events.slug, input.slug), ne(events.id, id))).get(), 'Slug уже занят');
  }
  function validateStage(input: StageInput & { position: number }, owner: Event, id = -1) {
    requireCondition(Number.isSafeInteger(input.position) && input.position > 0, 'Порядковый номер должен быть положительным целым');
    text(input.title, 'Укажите название этапа', 200);
    text(input.task, 'Укажите задание');
    requireCondition(typeof input.description === 'string' && input.description.length <= 10000, 'Некорректное описание');
    requireCondition(input.example === null || (typeof input.example === 'string' && input.example.length <= 10000), 'Некорректный пример');
    requireCondition(Number.isSafeInteger(input.maxLength) && input.maxLength > 0 && input.maxLength <= 10000, 'Лимит ответа должен быть от 1 до 10000');
    requireCondition(input.autoPublish === null || typeof input.autoPublish === 'boolean', 'Некорректная настройка публикации');
    instant(input.opensAt);
    instant(input.closesAt);
    requireCondition(input.opensAt < input.closesAt && input.opensAt >= owner.startsAt && input.closesAt <= owner.endsAt, 'Этап должен находиться в периоде события');
    for (const existing of listStages(owner.id).filter((value) => value.id !== id)) {
      requireCondition(existing.position !== input.position, 'Порядковый номер уже занят');
      requireCondition(input.closesAt <= existing.opensAt || input.opensAt >= existing.closesAt, 'Интервалы этапов пересекаются');
    }
  }

  function deletionReason(id: number) {
    event(id);
    const linked = db.get<{ protected: number }>(sql`SELECT (
      EXISTS (SELECT 1 FROM event_participants WHERE event_id = ${id}) OR
      EXISTS (SELECT 1 FROM mailings WHERE event_id = ${id} OR stage_id IN (SELECT id FROM stages WHERE event_id = ${id})) OR
      EXISTS (SELECT 1 FROM bot_actions WHERE event_id = ${id} OR stage_id IN (SELECT id FROM stages WHERE event_id = ${id})) OR
      EXISTS (SELECT 1 FROM submissions WHERE stage_id IN (SELECT id FROM stages WHERE event_id = ${id})) OR
      EXISTS (SELECT 1 FROM submission_drafts WHERE stage_id IN (SELECT id FROM stages WHERE event_id = ${id})) OR
      EXISTS (SELECT 1 FROM stage_result_jobs WHERE stage_id IN (SELECT id FROM stages WHERE event_id = ${id})) OR
      EXISTS (SELECT 1 FROM published_stage_results WHERE stage_id IN (SELECT id FROM stages WHERE event_id = ${id})) OR
      EXISTS (SELECT 1 FROM llm_moderation_usage WHERE stage_id IN (SELECT id FROM stages WHERE event_id = ${id})) OR
      EXISTS (SELECT 1 FROM llm_rejected_answers WHERE stage_id IN (SELECT id FROM stages WHERE event_id = ${id})) OR
      EXISTS (SELECT 1 FROM llm_moderation_cache WHERE event_id = ${id}) OR
      EXISTS (SELECT 1 FROM event_results WHERE event_id = ${id} AND (work IS NOT NULL OR published IS NOT NULL OR lease_owner IS NOT NULL))
    ) AS protected`)!;
    return linked.protected ? 'Удаление недоступно: у события есть участники, ответы, обработка результатов, история рассылок или связанные действия. Эти данные необходимо сохранить.' : '';
  }

  // Subscribers run after commit. A future durable delivery mechanism can consume transitions separately.
  const listeners = new Set<(transition: Transition) => void>();
  function notify(transitions: Transition[]) {
    for (const transition of transitions) for (const listener of listeners) listener(transition);
  }
  function reconcile() {
    const now = clock();
    const changes: Transition[] = [];
    db.transaction(() => {
      const current = db.select().from(events).where(ne(events.state, 'draft')).all();
      for (let owner of current) {
        if (owner.state === 'completed') continue;
        if (owner.state === 'announced' && now >= owner.startsAt) {
          db.update(events).set({ state: 'active', updatedAt: now }).where(eq(events.id, owner.id)).run();
          changes.push({ entity: 'event', id: owner.id, from: 'announced', to: 'active', at: now });
          owner = { ...owner, state: 'active' };
        }
        if (owner.state !== 'active') continue;
        for (const item of listStages(owner.id)) {
          if (item.state !== 'closed' && (now >= item.closesAt || now >= owner.endsAt)) {
            db.update(stages).set({ state: 'closed', closedAt: now, updatedAt: now }).where(eq(stages.id, item.id)).run();
            changes.push({ entity: 'stage', id: item.id, from: item.state, to: 'closed', at: now });
          }
        }
        if (now >= owner.endsAt) {
          db.update(events).set({ state: 'finalizing', updatedAt: now }).where(eq(events.id, owner.id)).run();
          changes.push({ entity: 'event', id: owner.id, from: 'active', to: 'finalizing', at: now });
          continue;
        }
        for (const item of listStages(owner.id)) {
          if (item.state === 'pending' && now >= item.opensAt && now < item.closesAt) {
            db.update(stages).set({ state: 'open', openedAt: now, updatedAt: now }).where(eq(stages.id, item.id)).run();
            changes.push({ entity: 'stage', id: item.id, from: 'pending', to: 'open', at: now });
          }
        }
      }
    }, { behavior: 'immediate' });
    notify(changes);
    return changes;
  }

  return {
    event, stage, listStages, reconcile,
    subscribe(listener: (transition: Transition) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    list() { return db.select().from(events).orderBy(asc(events.startsAt)).all(); },
    deletionReason,
    deleteEvent(id: number, expectedUpdatedAt: number) {
      db.transaction(() => {
        const owner = event(id);
        requireCondition(owner.updatedAt === expectedUpdatedAt, 'Событие изменилось. Откройте подтверждение удаления заново');
        const reason = deletionReason(id);
        requireCondition(!reason, reason);
        db.delete(eventResults).where(eq(eventResults.eventId, id)).run();
        db.delete(eventMailingPolicies).where(eq(eventMailingPolicies.eventId, id)).run();
        db.delete(stages).where(eq(stages.eventId, id)).run();
        db.delete(events).where(eq(events.id, id)).run();
        cleanupImages(db);
      }, { behavior: 'immediate' });
    },
    createEvent(input: EventInput) {
      return db.transaction(() => {
        text(input.title, 'Укажите название', 200);
        const titleSlug = input.title.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50).replace(/-$/, '');
        const values = { ...input, slug: input.slug ?? (titleSlug || 'event') + '-' + randomUUID() };
        validateEvent(values);
        const now = clock();
        return db.insert(events).values({ ...values, createdAt: now, updatedAt: now }).returning().get()!;
      }, { behavior: 'immediate' });
    },
    updateEvent(id: number, input: EventInput) {
      reconcile();
      return db.transaction(() => {
        const owner = event(id);
        requireCondition(owner.state !== 'completed', 'Завершённое событие нельзя редактировать');
        const values = { ...input, slug: owner.slug };
        validateEvent(values, id);
        if (owner.state === 'announced') {
          requireCondition(input.startsAt > clock(), 'Начало анонсированного события должно быть в будущем');
        }
        if (owner.state === 'active' || owner.state === 'finalizing') {
          requireCondition(input.startsAt === owner.startsAt, 'Время начала уже зафиксировано');
        }
        if (owner.state === 'active') {
          requireCondition(input.endsAt > clock(), 'Окончание приёма должно быть в будущем');
        }
        if (owner.state === 'finalizing') {
          requireCondition(input.endsAt === owner.endsAt, 'Приём ответов завершён');
        }
        for (const item of listStages(id)) {
          requireCondition(item.opensAt >= input.startsAt && item.closesAt <= input.endsAt, 'Существующие этапы выходят за период события');
        }
        if (input.moderationInstructions !== undefined && input.moderationInstructions !== owner.moderationInstructions ||
            input.title !== owner.title || input.description !== owner.description ||
            input.participationRules !== undefined && input.participationRules !== owner.participationRules) {
          db.delete(llmModerationCache).where(eq(llmModerationCache.eventId, id)).run();
        }
        return db.update(events).set({ ...values, updatedAt: clock() }).where(eq(events.id, id)).returning().get()!;
      }, { behavior: 'immediate' });
    },
    returnToDraft(id: number) {
      db.transaction(() => {
        const owner = event(id);
        requireCondition(owner.state === 'announced' && owner.startsAt > clock() && listStages(id).every((item) => item.state === 'pending' && item.opensAt > clock()), 'В черновик можно вернуть только ещё не начавшееся событие');
        requireCondition(!db.select({ id: mailings.id }).from(mailings).where(eq(mailings.eventId, id)).get(), 'У анонсированного события есть история рассылок. Возврат в черновик запрещён');
        db.update(events).set({ state: 'draft', updatedAt: clock() }).where(eq(events.id, id)).run();
      }, { behavior: 'immediate' });
    },
    announce(id: number) {
      reconcile();
      db.transaction(() => {
        const owner = event(id);
        requireCondition(owner.state === 'draft', 'Анонсировать можно только черновик');
        requireCondition(owner.startsAt > clock(), 'Начало события должно быть в будущем');
        requireCondition(!db.select().from(events).all().some((value) => ['announced', 'active', 'finalizing'].includes(value.state)), 'Уже существует текущее событие');
        db.update(events).set({ state: 'announced', updatedAt: clock() }).where(eq(events.id, id)).run();
      }, { behavior: 'immediate' });
      notify([{ entity: 'event', id, from: 'draft', to: 'announced', at: clock() }]);
    },
    setPaused(id: number, paused: boolean) {
      reconcile();
      db.transaction(() => {
        requireCondition(['announced', 'active', 'finalizing'].includes(event(id).state), 'Приостановка доступна для текущего события');
        db.update(events).set({ paused, updatedAt: clock() }).where(eq(events.id, id)).run();
      }, { behavior: 'immediate' });
    },
    saveStage(eventId: number, input: StageInput, id?: number) {
      reconcile();
      return db.transaction(() => {
        const owner = event(eventId);
        requireCondition(['draft', 'announced', 'active'].includes(owner.state), 'Добавление и редактирование этапов завершено');
        const existing = id === undefined ? undefined : stage(id);
        requireCondition(!existing || (existing.eventId === eventId && existing.state === 'pending' && existing.opensAt > clock()), 'Изменять можно только будущие этапы');
        requireCondition(input.opensAt > clock(), 'Начало этапа должно быть в будущем');
        const position = input.position ?? existing?.position ??
          Math.max(0, ...listStages(eventId).map((stage) => stage.position)) + 1;
        const values = { ...input, position };
        validateStage(values, owner, id);
        const now = clock();
        if (existing) return db.update(stages).set({ ...values, updatedAt: now }).where(eq(stages.id, existing.id)).returning().get()!;
        return db.insert(stages).values({ ...values, eventId, createdAt: now, updatedAt: now }).returning().get()!;
      }, { behavior: 'immediate' });
    },
    reorderStages(eventId: number, ids: readonly number[], previousIds: readonly number[]) {
      reconcile();
      return db.transaction(() => {
        requireCondition(['draft', 'announced', 'active'].includes(event(eventId).state), 'Изменение порядка этапов завершено');
        const current = listStages(eventId);
        const validIds = (value: readonly number[]) => Array.isArray(value) &&
          value.length === current.length && new Set(value).size === current.length &&
          value.every((id) => Number.isSafeInteger(id) && current.some((stage) => stage.id === id));
        requireCondition(validIds(ids), 'Укажите все этапы этого события без повторений');
        if (ids.every((id, index) => id === current[index]?.id)) return current;
        if (!validIds(previousIds) || previousIds.some((id, index) => id !== current[index]?.id)) {
          throw Object.assign(new LifecycleError('Список этапов изменился. Обновите страницу.'), { statusCode: 409 });
        }
        const maximum = Math.max(0, ...current.map((stage) => stage.position));
        requireCondition(Number.isSafeInteger(maximum + current.length), 'Порядок этапов выходит за допустимый диапазон');
        for (const [index, stage] of current.entries()) {
          db.update(stages).set({ position: maximum + index + 1 }).where(eq(stages.id, stage.id)).run();
        }
        const now = clock();
        for (const [index, id] of ids.entries()) {
          db.update(stages).set({ position: index + 1, updatedAt: now }).where(eq(stages.id, id)).run();
        }
        return listStages(eventId);
      }, { behavior: 'immediate' });
    },
    setStageAutoPublish(id: number, autoPublish: boolean | null) {
      requireCondition(autoPublish === null || typeof autoPublish === 'boolean', 'Некорректная настройка публикации');
      db.transaction(() => {
        const item = stage(id);
        requireCondition(event(item.eventId).state !== 'completed', 'Событие завершено');
        db.update(stages).set({ autoPublish, updatedAt: clock() }).where(eq(stages.id, id)).run();
      }, { behavior: 'immediate' });
    },
    deleteStage(id: number) {
      reconcile();
      db.transaction(() => {
        const item = stage(id);
        requireCondition(item.state === 'pending' && item.opensAt > clock(), 'Удалять можно только будущие этапы');
        requireCondition(['draft', 'announced', 'active'].includes(event(item.eventId).state), 'Событие завершает работу');
        db.delete(stages).where(eq(stages.id, id)).run();
        cleanupImages(db);
      }, { behavior: 'immediate' });
    },
    controlStage(id: number, action: 'open' | 'close') {
      reconcile();
      const change = db.transaction(() => {
        const item = stage(id);
        const owner = event(item.eventId);
        const now = clock();
        requireCondition(owner.state === 'active', 'Событие должно быть активно');
        if (action === 'open') {
          requireCondition(!owner.paused, 'Событие приостановлено');
          requireCondition(item.state === 'pending' && now < item.closesAt, 'Этап нельзя открыть');
          requireCondition(!db.select().from(stages).where(eq(stages.state, 'open')).get(), 'Сначала закройте открытый этап');
          db.update(stages).set({ state: 'open', openedAt: now, updatedAt: now }).where(eq(stages.id, id)).run();
        } else {
          requireCondition(item.state === 'open', 'Закрыть можно только открытый этап');
          db.update(stages).set({ state: 'closed', closedAt: now, updatedAt: now }).where(eq(stages.id, id)).run();
        }
        return { entity: 'stage' as const, id, from: item.state, to: action === 'open' ? 'open' : 'closed', at: now };
      }, { behavior: 'immediate' });
      notify([change]);
    },
    publicState(id: number) {
      reconcile();
      const owner = event(id);
      if (owner.state === 'draft') throw new UserReplyError('error.event_draft');
      const items = listStages(id);
      const current = items.find((item) => item.state === 'open');
      const now = clock();
      return {
        id: owner.id, slug: owner.slug, title: owner.title, description: owner.description,
        welcomeMessage: owner.welcomeMessage, participationRules: owner.participationRules, informationUrl: owner.informationUrl,
        timezone: owner.timezone, startsAt: owner.startsAt, endsAt: owner.endsAt,
        publicationAt: owner.publicationAt, state: owner.state, paused: owner.paused,
        stageCount: items.length,
        progress: { closed: items.filter((item) => item.state === 'closed').length, total: items.length },
        pastStages: items.filter((item) => item.state === 'closed').map((item) =>
          item.openedAt === null
            ? { id: item.id, position: item.position, state: item.state, openedAt: null, closedAt: item.closedAt }
            : item),
        currentStage: current ?? null,
        publishedResults: items.length ? db.select().from(publishedStageResults)
          .where(inArray(publishedStageResults.stageId, items.map((item) => item.id))).all()
          .map((result) => ({ stageId: result.stageId, title: result.full.title, full: publicFull(result.full),
            short: result.short, publishedAt: result.publishedAt, sourceCount: result.sourceCount, meaningCount: result.meaningCount })) : [],
        nextOpensAt: items.filter((item) => item.state === 'pending').sort((a, b) => a.opensAt - b.opensAt)[0]?.opensAt ?? null,
        acceptingAnswers: Boolean(current && owner.state === 'active' && !owner.paused &&
          now >= (current.openedAt ?? current.opensAt) && now < current.closesAt && now < owner.endsAt),
      };
    },
  };
}
export type EventService = ReturnType<typeof createEventService>;
