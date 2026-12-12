import { createReplyService } from '../replies/service.ts';
import { createImageService } from '../images/service.ts';
import { and, asc, count, eq, lte } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { eventMailingPolicies, mailingDeliveries, mailingResultNotices, mailingSettings, mailings, mailingTemplates, publishedStageResults } from '../../db/schema.ts';
import type { Button, OutgoingMessage } from '../bot/index.ts';
import type { EventService, Transition } from '../events/service.ts';
import { LifecycleError } from '../events/service.ts';
import type { Participant, ParticipantService } from '../participants/service.ts';
import { defaultTemplates, normalizePolicy, renderTemplate, type DirectionFlags, type MailingPolicy, type TemplateKey } from './templates.ts';

export type MailingTransport = 'telegram' | 'vk';
export interface MailingChannel { id: number; name: string; enabled: boolean }
export interface MailingGateway {
  channels(): readonly MailingChannel[];
  running(transport: MailingTransport): boolean;
  participateUrl(transport: MailingTransport): string;
  sendDirect(transport: MailingTransport, userId: string, message: OutgoingMessage): Promise<void>;
  sendChannel(channelId: number, message: OutgoingMessage): Promise<void>;
}
export interface ManualMailingInput {
  text: string;
  audience: 'event' | 'announcements';
  eventId: number | null;
  telegram: boolean;
  vk: boolean;
  channelIds: readonly number[];
  confirm?: boolean;
}
type DeliveryOutcome = 'idle' | 'handled' | 'sent';
type MailingRow = typeof mailings.$inferSelect;
type DeliveryRow = typeof mailingDeliveries.$inferSelect;

const templateKeys = new Set(defaultTemplates.map((item) => item.key));
const kindLabels: Record<MailingRow['kind'], string> = {
  announcement: 'Анонс', stage_open: 'Открытие этапа', stage_digest: 'Этап и результат',
  stage_result: 'Результат этапа', final_result: 'Итог события', manual: 'Ручная рассылка',
};

export function deliveryClass(error: unknown): 'permanent' | 'temporary' {
  if (error && typeof error === 'object' && 'permanent' in error && (error as { permanent?: boolean }).permanent === true) return 'permanent';
  const message = error instanceof Error ? error.message : '';
  if (/нет доступа|не разрешил|Неверный токен|Задайте корректный|не найден|выключен/i.test(message)) return 'permanent';
  return 'temporary';
}

function flagsOf(policy: MailingPolicy, kind: MailingRow['kind']): DirectionFlags {
  if (kind === 'announcement') return policy.announcement;
  if (kind === 'stage_result') return policy.stageResult;
  if (kind === 'final_result') return policy.finalResult;
  return policy.stageOpen;
}

export function createMailingService(
  db: BetterSQLite3Database,
  events: EventService,
  participants: ParticipantService,
  gateway: MailingGateway,
  siteUrl: () => string,
  clock = Date.now,
) {
  const replies = createReplyService(db);
  const images = createImageService(db, clock);
  db.insert(mailingSettings).values({ id: 1, options: { retries: 2, retryDelayMs: 1000, intervalMs: 50 } }).onConflictDoNothing().run();
  for (const template of defaultTemplates) {
    db.insert(mailingTemplates).values(template).onConflictDoNothing().run();
  }
  const settings = () => db.select().from(mailingSettings).where(eq(mailingSettings.id, 1)).get()!;
  const template = (key: TemplateKey) => db.select().from(mailingTemplates).where(eq(mailingTemplates.key, key)).get()!;
  function policy(eventId: number): MailingPolicy {
    return normalizePolicy(db.select().from(eventMailingPolicies).where(eq(eventMailingPolicies.eventId, eventId)).get()?.policy);
  }
  function eventLink(slug: string, hash = '') {
    const base = siteUrl().replace(/\/$/, '');
    return base ? base + '/events/' + encodeURIComponent(slug) + hash : '';
  }
  function when(ms: number, timezone: string) {
    return new Intl.DateTimeFormat('ru', { timeZone: timezone, dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ms));
  }
  function published(stageId: number) {
    return db.select().from(publishedStageResults).where(eq(publishedStageResults.stageId, stageId)).get();
  }
  function noticed(stageId: number) {
    return db.select().from(mailingResultNotices).where(eq(mailingResultNotices.stageId, stageId)).get();
  }
  function bySource(sourceKey: string) {
    return db.select().from(mailings).where(eq(mailings.sourceKey, sourceKey)).get();
  }
  function targets(eventId: number, chosen: DirectionFlags) {
    const channelIds = chosen.channels ? gateway.channels().filter((item) => item.enabled).map((item) => item.id) : [];
    if (!chosen.telegram && !chosen.vk && !channelIds.length) return null;
    return { telegram: chosen.telegram, vk: chosen.vk, channelIds };
  }
  function enqueue(row: Omit<MailingRow, 'id' | 'status' | 'createdAt' | 'imageId'>, people: readonly Participant[], notice?: { stageId: number; mode: 'combined' | 'separate' }) {
    return db.transaction(() => {
      if (row.sourceKey && bySource(row.sourceKey)) return bySource(row.sourceKey)!;
      const imageId = row.kind === 'announcement' && row.eventId ? events.event(row.eventId).imageId
        : row.kind === 'final_result' && row.eventId ? events.event(row.eventId).finalImageId
        : ['stage_open', 'stage_digest'].includes(row.kind) && row.stageId ? events.stage(row.stageId).imageId : null;
      const mailing = db.insert(mailings).values({ ...row, imageId, status: 'active', createdAt: clock() }).onConflictDoNothing().returning().get();
      if (!mailing) return row.sourceKey ? bySource(row.sourceKey)! : undefined;
      const now = clock();
      for (const person of people) {
        if (person.transport !== 'telegram' && person.transport !== 'vk') continue;
        if (person.transport === 'telegram' && !row.directions.telegram) continue;
        if (person.transport === 'vk' && !row.directions.vk) continue;
        db.insert(mailingDeliveries).values({
          mailingId: mailing.id, participantId: person.id, transport: person.transport, notBefore: now, updatedAt: now,
        }).onConflictDoNothing().run();
      }
      for (const channelId of row.directions.channelIds) {
        db.insert(mailingDeliveries).values({
          mailingId: mailing.id, channelId, transport: 'telegram', notBefore: now, updatedAt: now,
        }).onConflictDoNothing().run();
      }
      if (notice) db.insert(mailingResultNotices).values({ stageId: notice.stageId, mailingId: mailing.id, mode: notice.mode }).onConflictDoNothing().run();
      return mailing;
    }, { behavior: 'immediate' });
  }
  function valuesFor(owner: ReturnType<EventService['event']>, stage?: ReturnType<EventService['stage']>, extra: Record<string, string> = {}) {
    return {
      eventTitle: owner.title, eventDescription: owner.description, eventUrl: eventLink(owner.slug),
      stageTitle: stage?.title ?? '', stageTask: stage?.task ?? '', stageDescription: stage?.description ?? '',
      stageExample: stage?.example ?? '', closesAt: stage ? when(stage.closesAt, owner.timezone) : '',
      previousStageTitle: '', shortResult: '', resultUrl: '', ...extra,
    };
  }
  function planAnnouncement(eventId: number) {
    const owner = events.event(eventId);
    if (!['announced', 'active'].includes(owner.state)) return;
    const chosen = targets(eventId, policy(eventId).announcement);
    if (!chosen || bySource('announcement:' + eventId)) return;
    const item = template('announcement');
    const text = renderTemplate(item.body, valuesFor(owner));
    if (!text) return;
    enqueue({
      kind: 'announcement', audience: 'announcements', eventId, stageId: null, sourceKey: 'announcement:' + eventId,
      text, eventUrl: eventLink(owner.slug), resultUrl: '', actionLabel: item.actionLabel, resultLabel: item.resultLabel, directions: chosen,
    }, participants.announcementRecipients());
  }
  function planStageOpen(stageId: number) {
    const stage = events.stage(stageId);
    if (stage.state !== 'open' || bySource('stage-open:' + stageId)) return;
    const owner = events.event(stage.eventId);
    const chosen = targets(stage.eventId, policy(stage.eventId).stageOpen);
    if (!chosen) return;
    const ordered = events.listStages(stage.eventId);
    const previous = [...ordered].reverse().find((item) => item.position < stage.position);
    const result = previous && !noticed(previous.id) ? published(previous.id) : undefined;
    const item = template(result ? 'stage_digest' : 'stage_open');
    const resultUrl = result ? eventLink(owner.slug, '#stage-' + previous!.id) : '';
    const text = renderTemplate(item.body, valuesFor(owner, stage, {
      previousStageTitle: previous?.title ?? '', shortResult: result?.short ?? '', resultUrl,
    }));
    if (!text) return;
    enqueue({
      kind: result ? 'stage_digest' : 'stage_open', audience: 'event', eventId: owner.id, stageId, sourceKey: 'stage-open:' + stageId,
      text, eventUrl: eventLink(owner.slug), resultUrl, actionLabel: item.actionLabel, resultLabel: result ? item.resultLabel : '', directions: chosen,
    }, participants.eventRecipients(owner.id), result && previous ? { stageId: previous.id, mode: 'combined' } : undefined);
  }
  function planStageResult(stageId: number) {
    if (noticed(stageId) || !published(stageId)) return;
    const stage = events.stage(stageId);
    const ordered = events.listStages(stage.eventId);
    const nextPending = ordered.find((item) => item.position > stage.position && item.state === 'pending');
    const beforePending = nextPending ? [...ordered].reverse().find((item) => item.position < nextPending.position) : undefined;
    if (beforePending?.id === stageId) return;
    const chosen = targets(stage.eventId, policy(stage.eventId).stageResult);
    if (!chosen || bySource('stage-result:' + stageId)) return;
    const owner = events.event(stage.eventId);
    const item = template('stage_result');
    const resultUrl = eventLink(owner.slug, '#stage-' + stageId);
    const text = renderTemplate(item.body, valuesFor(owner, stage, { shortResult: published(stageId)!.short, resultUrl }));
    if (!text) return;
    enqueue({
      kind: 'stage_result', audience: 'event', eventId: owner.id, stageId, sourceKey: 'stage-result:' + stageId,
      text, eventUrl: eventLink(owner.slug), resultUrl, actionLabel: item.actionLabel, resultLabel: item.resultLabel, directions: chosen,
    }, participants.eventRecipients(owner.id), { stageId, mode: 'separate' });
  }
  function reconcile() {
    for (const owner of events.list()) if (['announced', 'active'].includes(owner.state)) planAnnouncement(owner.id);
    for (const owner of events.list()) for (const stage of events.listStages(owner.id)) if (stage.state === 'open') planStageOpen(stage.id);
    for (const row of db.select({ stageId: publishedStageResults.stageId }).from(publishedStageResults).all()) planStageResult(row.stageId);
  }
  function onTransition(transition: Transition) {
    if (transition.entity === 'event' && transition.to === 'announced') planAnnouncement(transition.id);
    if (transition.entity === 'stage' && transition.to === 'open') planStageOpen(transition.id);
  }
  function buttons(mailing: MailingRow, transport: MailingTransport): Button[] {
    const links: Button[] = [];
    if (mailing.resultLabel && mailing.resultUrl) links.push({ kind: 'link', label: mailing.resultLabel, url: mailing.resultUrl });
    const participate = gateway.participateUrl(transport);
    if (mailing.actionLabel && participate) links.push({ kind: 'link', label: mailing.actionLabel, url: participate });
    return links;
  }
  function eligible(delivery: DeliveryRow, mailing: MailingRow) {
    if (delivery.channelId) {
      const channel = gateway.channels().find((item) => item.id === delivery.channelId);
      return channel?.enabled ? '' : 'Канал выключен или удалён';
    }
    if (!delivery.participantId) return 'Получатель не найден';
    let participant: Participant;
    try { participant = participants.participant(delivery.participantId); }
    catch { return 'Участник недоступен'; }
    if (participant.blocked) return 'Участник недоступен';
    if (participant.transport !== delivery.transport) return 'Транспорт не совпадает';
    if (mailing.audience === 'announcements') return participant.announcements ? '' : 'Подписка на анонсы выключена';
    if (!mailing.eventId || !participants.membership(delivery.participantId, mailing.eventId)) return 'Участник не состоит в событии';
    return participants.membership(delivery.participantId, mailing.eventId)?.notifications ? '' : 'Уведомления события выключены';
  }
  async function finish(delivery: DeliveryRow, status: DeliveryRow['status'], lastError = '') {
    db.update(mailingDeliveries).set({ status, lastError: lastError.slice(0, 300), updatedAt: clock() }).where(eq(mailingDeliveries.id, delivery.id)).run();
  }
  async function deliverOne(scope: MailingTransport): Promise<DeliveryOutcome> {
    if (settings().paused) return 'idle';
    const claimed = db.transaction(() => {
      const row = db.select({ delivery: mailingDeliveries, mailing: mailings }).from(mailingDeliveries)
        .innerJoin(mailings, eq(mailings.id, mailingDeliveries.mailingId))
        .where(and(eq(mailingDeliveries.status, 'pending'), eq(mailingDeliveries.transport, scope), lte(mailingDeliveries.notBefore, clock()), eq(mailings.status, 'active')))
        .orderBy(asc(mailingDeliveries.id)).get();
      if (!row) return undefined;
      db.update(mailingDeliveries).set({ status: 'sending', updatedAt: clock() }).where(eq(mailingDeliveries.id, row.delivery.id)).run();
      return row;
    }, { behavior: 'immediate' });
    if (!claimed) return 'idle';
    const current = db.select().from(mailings).where(eq(mailings.id, claimed.mailing.id)).get()!;
    if (current.status === 'cancelled') { await finish(claimed.delivery, 'cancelled'); return 'handled'; }
    const reason = eligible(claimed.delivery, current);
    if (reason) { await finish(claimed.delivery, 'skipped', reason); return 'handled'; }
    const options = settings().options;
    try {
      const transport = claimed.delivery.transport;
      const image = current.imageId ? images.get(current.imageId) : null;
      if (current.imageId && !image) throw new Error('Изображение рассылки недоступно');
      const message: OutgoingMessage = { text: current.text, buttons: buttons(current, transport), additionalActionsText: replies.render('menu.additional_actions', current.eventId),
        ...(image ? { image: { data: image.data, mimeType: image.mimeType } } : {}) };
      if (claimed.delivery.channelId) await gateway.sendChannel(claimed.delivery.channelId, message);
      else {
        if (!gateway.running(transport)) throw new Error('Транспорт не запущен');
        const person = participants.participant(claimed.delivery.participantId!);
        await gateway.sendDirect(transport, person.externalUserId, message);
      }
      await finish(claimed.delivery, 'delivered');
      return 'sent';
    } catch (error) {
      const attempts = claimed.delivery.attempts + 1;
      const permanent = deliveryClass(error) === 'permanent' || attempts > options.retries;
      await finish(claimed.delivery, permanent ? 'failed' : 'pending', error instanceof Error ? error.message : 'Ошибка доставки');
      if (!permanent) db.update(mailingDeliveries).set({ status: 'pending', attempts, notBefore: clock() + options.retryDelayMs, updatedAt: clock() }).where(eq(mailingDeliveries.id, claimed.delivery.id)).run();
      else db.update(mailingDeliveries).set({ attempts, updatedAt: clock() }).where(eq(mailingDeliveries.id, claimed.delivery.id)).run();
      return 'handled';
    }
  }
  function counts(mailingId: number) {
    const rows = db.select({ status: mailingDeliveries.status, total: count() }).from(mailingDeliveries)
      .where(eq(mailingDeliveries.mailingId, mailingId)).groupBy(mailingDeliveries.status).all();
    const value = { pending: 0, sending: 0, delivered: 0, skipped: 0, cancelled: 0, failed: 0 };
    for (const row of rows) value[row.status] = row.total;
    return { ...value, total: Object.values(value).reduce((sum, item) => sum + item, 0) };
  }
  function manualAudience(input: ManualMailingInput) {
    if (input.audience === 'event') {
      if (!input.eventId) throw new LifecycleError('Выберите событие');
      events.event(input.eventId);
      return participants.eventRecipients(input.eventId);
    }
    return participants.announcementRecipients();
  }
  function manualDirections(input: ManualMailingInput) {
    const known = new Set(gateway.channels().filter((item) => item.enabled).map((item) => item.id));
    const channelIds = [...new Set(input.channelIds)].filter((id) => known.has(id));
    if (!input.telegram && !input.vk && !channelIds.length) throw new LifecycleError('Выберите транспорт или канал');
    return { telegram: input.telegram, vk: input.vk, channelIds };
  }
  let stopping = false;
  let started = false;
  const jobs = new Set<Promise<void>>();
  const abort = new AbortController();
  function sleep(ms: number) {
    return new Promise<void>((resolve) => {
      if (abort.signal.aborted) { resolve(); return; }
      const finish = () => { clearTimeout(timer); abort.signal.removeEventListener('abort', finish); resolve(); };
      const timer = setTimeout(finish, ms);
      abort.signal.addEventListener('abort', finish, { once: true });
    });
  }
  function previewManual(input: ManualMailingInput) {
    const text = input.text.trim();
    if (!text || text.length > 4000) throw new LifecycleError('Введите текст до 4000 символов');
    const directions = manualDirections(input);
    const people = manualAudience(input).filter((person) => (person.transport === 'telegram' && directions.telegram) || (person.transport === 'vk' && directions.vk));
    return { text, personal: people.length, channels: directions.channelIds.length, directions };
  }
  return {
    policy, template, templates: () => db.select().from(mailingTemplates).orderBy(asc(mailingTemplates.key)).all(),
    channels: () => gateway.channels(),
    settings, counts, reconcile, onTransition, deliverOne, kindLabels,
    list: () => db.select().from(mailings).orderBy(asc(mailings.id)).all().reverse().slice(0, 100),
    get: (id: number) => {
      const mailing = db.select().from(mailings).where(eq(mailings.id, id)).get();
      if (!mailing) throw new LifecycleError('Рассылка не найдена');
      return mailing;
    },
    failures: (id: number) => db.select().from(mailingDeliveries).where(and(eq(mailingDeliveries.mailingId, id), eq(mailingDeliveries.status, 'failed'))).limit(50).all(),
    savePolicy(eventId: number, value: MailingPolicy) {
      events.event(eventId);
      const normalized = normalizePolicy(value);
      db.insert(eventMailingPolicies).values({ eventId, policy: normalized }).onConflictDoUpdate({
        target: eventMailingPolicies.eventId, set: { policy: normalized },
      }).run();
    },
    saveTemplate(key: string, body: string, actionLabel: string, resultLabel: string) {
      if (!templateKeys.has(key as TemplateKey)) throw new LifecycleError('Неизвестный шаблон');
      if (!body.trim() || body.length > 4000 || actionLabel.length > 40 || resultLabel.length > 40) throw new LifecycleError('Проверьте текст и подписи кнопок');
      db.update(mailingTemplates).set({ body, actionLabel: actionLabel.trim(), resultLabel: resultLabel.trim() }).where(eq(mailingTemplates.key, key)).run();
    },
    saveOptions(paused: boolean, options: { retries: number; retryDelayMs: number; intervalMs: number }) {
      for (const [key, value] of Object.entries(options)) {
        const [min, max] = key === 'retries' ? [0, 10] : key === 'retryDelayMs' ? [0, 60000] : [0, 60000];
        if (!Number.isSafeInteger(value) || value < min! || value > max!) throw new LifecycleError('Некорректные ограничения доставки');
      }
      db.update(mailingSettings).set({ paused, options }).where(eq(mailingSettings.id, 1)).run();
    },
    previewManual,
    queueManual(input: ManualMailingInput) {
      const preview = previewManual(input);
      if (!input.confirm) throw new LifecycleError('Подтвердите отправку');
      if (!preview.personal && !preview.channels) throw new LifecycleError('Нет получателей');
      const owner = input.eventId ? events.event(input.eventId) : undefined;
      const eventUrl = owner ? eventLink(owner.slug) : '';
      const mailing = enqueue({
        kind: 'manual', audience: input.audience, eventId: input.eventId, stageId: null, sourceKey: null,
        text: preview.text, eventUrl, resultUrl: eventUrl, actionLabel: 'Участвовать', resultLabel: eventUrl ? 'Страница события' : '',
        directions: preview.directions,
      }, manualAudience(input));
      if (!mailing) throw new LifecycleError('Не удалось создать рассылку');
      return mailing;
    },
    scheduleFinalResult(eventId: number, summary: string) {
      const owner = events.event(eventId);
      if (typeof summary !== 'string' || summary.length > 20000) throw new LifecycleError('Некорректный текст итога');
      const chosen = targets(eventId, policy(eventId).finalResult);
      if (!chosen || bySource('final:' + eventId)) return bySource('final:' + eventId);
      const item = template('final_result');
      const resultUrl = eventLink(owner.slug, '#final-result');
      const text = renderTemplate(item.body, valuesFor(owner, undefined, { shortResult: summary.trim(), resultUrl }));
      if (!text) return undefined;
      return enqueue({
        kind: 'final_result', audience: 'event', eventId, stageId: null, sourceKey: 'final:' + eventId,
        text, eventUrl: eventLink(owner.slug), resultUrl, actionLabel: item.actionLabel, resultLabel: item.resultLabel, directions: chosen,
      }, participants.eventRecipients(eventId));
    },
    cancel(id: number) {
      const mailing = this.get(id);
      db.transaction(() => {
        db.update(mailings).set({ status: 'cancelled' }).where(eq(mailings.id, mailing.id)).run();
        db.update(mailingDeliveries).set({ status: 'cancelled', updatedAt: clock() }).where(and(eq(mailingDeliveries.mailingId, mailing.id), eq(mailingDeliveries.status, 'pending'))).run();
      }, { behavior: 'immediate' });
    },
    recover() {
      db.update(mailingDeliveries).set({ status: 'pending', updatedAt: clock() }).where(eq(mailingDeliveries.status, 'sending')).run();
    },
    start(reportError: (error: unknown) => void = () => {}) {
      if (started) return;
      started = true;
      this.recover();
      try { reconcile(); } catch (error) { reportError(error); }
      for (const scope of ['telegram', 'vk'] as const) {
        const job = (async () => {
          while (!stopping) {
            let outcome: DeliveryOutcome = 'idle';
            try {
              if (scope === 'telegram') reconcile();
              outcome = await deliverOne(scope);
            } catch (error) { reportError(error); }
            await sleep(outcome === 'sent' ? settings().options.intervalMs : 1000);
          }
        })();
        jobs.add(job);
        void job.finally(() => jobs.delete(job));
      }
    },
    async stop() {
      stopping = true;
      abort.abort();
      await Promise.allSettled([...jobs]);
    },
  };
}
export type MailingService = ReturnType<typeof createMailingService>;
