import { createReplyService, parseReplyOverrides } from '../modules/replies/service.ts';
import type { ReplyOverrides } from '../modules/replies/service.ts';
import { decodeImage, normalizeImage, maximumConfigurationBytes } from '../modules/images/processing.ts';
import type { EncodedImage, NormalizedImage } from '../modules/images/processing.ts';
import { createImageService } from '../modules/images/service.ts';
import { eq, inArray } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { stageResultJobs, publishedStageResults, submissions, eventResults } from '../db/schema.ts';
import { createEventService, LifecycleError } from '../modules/events/service.ts';
import type { EventInput, StageInput } from '../modules/events/service.ts';
import type { ProcessingSettings, ModerationSettings } from '../modules/llm/types.ts';
import { initialProcessingSettings } from '../modules/results/prompts.ts';
import { utcTime } from '../modules/events/time.ts';
import { createLlmSettingsService } from '../modules/llm/settings.ts';
import { createParticipantService } from '../modules/participants/service.ts';
import { createMailingService } from '../modules/mailings/service.ts';
import { defaultTemplates, templateVariables } from '../modules/mailings/templates.ts';
import type { MailingPolicy, MailingTemplate } from '../modules/mailings/templates.ts';
import { createEventResultService } from '../modules/results/event-result.ts';
import { createLlmClient } from '../modules/llm/client.ts';

export interface EventConfiguration {
  formatVersion?: 1;
  replyOverrides?: ReplyOverrides;
  processing?: ProcessingSettings;
  moderation?: ModerationSettings;
  event: Omit<EventInput, 'startsAt' | 'endsAt' | 'publicationAt'> & { slug: string; startsAt: string; endsAt: string; publicationAt: string; image?: EncodedImage | null };
  stages: (Omit<StageInput, 'opensAt' | 'closesAt'> & { position: number; opensAt: string; closesAt: string; image?: EncodedImage | null })[];
  finalResult: { instructions: string; autoPublish: boolean; image?: EncodedImage | null };
  reviewMode: 'standard' | 'extended';
  mailings: { scope: 'global'; policy: MailingPolicy; templates: MailingTemplate[]; options?: { retries: number; retryDelayMs: number; intervalMs: number } };
}
export interface ImportReport {
  eventId: number; slug: string; created: boolean; changes: string[];
  stages: { id: number; position: number; title: string; opensAt: number; closesAt: number; maxLength: number }[];
  warnings: string[];
}
function requireValue(value: unknown, message: string): asserts value {
  if (!value) throw new LifecycleError(message);
}
function object(value: unknown): asserts value is Record<string, unknown> {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value), 'Ожидается объект конфигурации');
}
function fields(value: unknown, required: string[], optional: string[] = []) {
  object(value);
  requireValue(required.every((key) => Object.hasOwn(value, key)) && Object.keys(value).every((key) => [...required, ...optional].includes(key)), 'Некорректные поля конфигурации');
}
function string(value: unknown, maximum: number, nonempty = false) {
  requireValue(typeof value === 'string' && value.length <= maximum && (!nonempty || value.trim().length > 0), 'Некорректный текст конфигурации');
}
export function configurationTime(value: string, timezone: string): number {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    const timestamp = Date.parse(value);
    requireValue(Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value, 'Некорректная дата UTC');
    return timestamp;
  }
  return utcTime(value, timezone);
}
export function parseEventConfiguration(raw: unknown): EventConfiguration {
  requireValue(Buffer.byteLength(JSON.stringify(raw) ?? '') <= maximumConfigurationBytes, 'Конфигурация должна быть не более 40 МиБ');
  fields(raw, ['event', 'stages', 'finalResult', 'reviewMode', 'mailings'], ['formatVersion', 'processing', 'moderation', 'replyOverrides']);
  if ((raw as Record<string, unknown>).replyOverrides !== undefined) parseReplyOverrides((raw as Record<string, unknown>).replyOverrides);
  object(raw); object(raw.event); object(raw.finalResult); object(raw.mailings);
  requireValue(raw.formatVersion === undefined || raw.formatVersion === 1, 'Неподдерживаемая версия конфигурации');
  fields(raw.event, ['slug', 'title', 'description', 'timezone', 'startsAt', 'endsAt', 'publicationAt', 'autoPublish'], ['image', 'welcomeMessage', 'participationRules', 'informationUrl', 'moderationInstructions', 'aggregationInstructions', 'generationInstructions', 'summarizationInstructions', 'reviewInstructions']);
  string(raw.event.slug, 100, true); string(raw.event.title, 200, true); string(raw.event.description, 10000);
  string(raw.event.timezone, 100, true);
  try { new Intl.DateTimeFormat('ru', { timeZone: raw.event.timezone as string }); }
  catch { throw new LifecycleError('Некорректный часовой пояс'); }
  requireValue(typeof raw.event.autoPublish === 'boolean', 'Некорректная автопубликация события');
  for (const name of ['startsAt', 'endsAt', 'publicationAt']) string(raw.event[name], 100, true);
  for (const name of ['welcomeMessage', 'participationRules', 'moderationInstructions', 'aggregationInstructions', 'generationInstructions', 'summarizationInstructions', 'reviewInstructions']) if (raw.event[name] !== undefined) string(raw.event[name], name.endsWith('Instructions') ? 32000 : 10000);
  if (raw.event.informationUrl !== undefined && raw.event.informationUrl !== null) string(raw.event.informationUrl, 2000);
  requireValue(['standard', 'extended'].includes(String(raw.reviewMode)), 'Режим проверки: standard или extended');
  if (raw.processing !== undefined) { fields(raw.processing, Object.keys(initialProcessingSettings)); object(raw.processing); requireValue(raw.processing.reviewMode === raw.reviewMode, 'Режимы проверки в processing и reviewMode должны совпадать'); }
  if (raw.moderation !== undefined) fields(raw.moderation, ['enabled', 'checksPerParticipantStage', 'rejectionsPerParticipantStage', 'rejectedRetentionDays']);
  fields(raw.finalResult, ['instructions', 'autoPublish'], ['image']);
  requireValue(typeof raw.finalResult.instructions === 'string' && raw.finalResult.instructions.length <= 32000 && typeof raw.finalResult.autoPublish === 'boolean', 'Некорректные настройки финала');
  requireValue(Array.isArray(raw.stages) && raw.stages.length <= 500, 'Укажите не более 500 этапов');
  for (const [index, stage] of raw.stages.entries()) {
    fields(stage, ['position', 'title', 'description', 'task', 'example', 'opensAt', 'closesAt', 'maxLength', 'autoPublish'], ['image']); object(stage);
    if (stage.image !== undefined && stage.image !== null) decodeImage(stage.image);
    requireValue(Number.isSafeInteger(stage.position) && Number(stage.position) > 0 && (index === 0 || Number(raw.stages[index - 1].position) < Number(stage.position)) && typeof stage.opensAt === 'string' && typeof stage.closesAt === 'string', 'Этапы должны иметь возрастающие положительные позиции и локальные даты либо даты UTC');
    string(stage.title, 200, true); string(stage.description, 10000); string(stage.task, 10000, true);
    if (stage.example !== null) string(stage.example, 10000);
    requireValue(Number.isSafeInteger(stage.maxLength) && Number(stage.maxLength) > 0 && Number(stage.maxLength) <= 10000, 'Лимит ответа должен быть от 1 до 10000');
    requireValue(stage.autoPublish === null || typeof stage.autoPublish === 'boolean', 'Некорректная автопубликация этапа');
  }
  fields(raw.mailings, ['scope', 'policy', 'templates'], ['options']);
  requireValue(raw.mailings.scope === 'global', 'Область шаблонов: global');
  fields(raw.mailings.policy, ['announcement', 'stageOpen', 'stageResult', 'finalResult']); object(raw.mailings.policy);
  for (const key of ['announcement', 'stageOpen', 'stageResult', 'finalResult']) {
    const flags = raw.mailings.policy[key]; fields(flags, ['telegram', 'vk', 'channels']); object(flags);
    requireValue(['telegram', 'vk', 'channels'].every((name) => typeof flags[name] === 'boolean'), 'Укажите направления рассылок явно');
  }
  if (raw.mailings.options !== undefined) fields(raw.mailings.options, ['retries', 'retryDelayMs', 'intervalMs']);
  requireValue(Array.isArray(raw.mailings.templates) && raw.mailings.templates.length === defaultTemplates.length, 'Укажите все шаблоны рассылок');
  const keys = new Set<string>();
  for (const template of raw.mailings.templates) {
    fields(template, ['key', 'body', 'actionLabel', 'resultLabel']); object(template);
    requireValue(typeof template.key === 'string' && defaultTemplates.some((item) => item.key === template.key) && !keys.has(template.key), 'Неизвестный или повторный шаблон');
    keys.add(template.key);
    string(template.body, 4000, true); string(template.actionLabel, 40); string(template.resultLabel, 40);
    for (const match of (template.body as string).matchAll(/\{([^{}]+)\}/g)) requireValue(templateVariables.some((item) => item.key === match[1]), 'Неизвестная переменная шаблона: ' + match[1]);
  }
  for (const owner of [raw.event, raw.finalResult]) if (owner.image !== undefined && owner.image !== null) decodeImage(owner.image);
  return structuredClone(raw) as unknown as EventConfiguration;
}

// Only service methods mutate data. The caller uses an in-memory copy for preview.
// No app, transport, worker, subscription or delivery loop is constructed here.
export async function importEventConfiguration(db: BetterSQLite3Database, raw: unknown, clock = Date.now, beforeWrite: () => void = () => {}): Promise<ImportReport> {
  const config = parseEventConfiguration(raw);
  const replies = createReplyService(db);
  const imageService = createImageService(db, clock);
  const normalize = async (value: EncodedImage | null | undefined) => value ? normalizeImage(decodeImage(value), value.mimeType) : value;
  const eventImage = await normalize(config.event.image);
  const finalImage = await normalize(config.finalResult.image);
  const stageImages: (NormalizedImage | null | undefined)[] = [];
  for (const stage of config.stages) stageImages.push(await normalize(stage.image));
  const normalizedBytes = [eventImage, finalImage, ...stageImages].reduce((total, image) => total + (image ? 4 * Math.ceil(image.byteSize / 3) : 0), 0);
  requireValue(normalizedBytes <= maximumConfigurationBytes - 256 * 1024, 'Нормализованные изображения превышают лимит конфигурации 40 МиБ');
  const now = clock();
  const service = createEventService(db, () => now);
  const input: EventInput = {
    slug: config.event.slug, title: config.event.title, description: config.event.description, timezone: config.event.timezone,
    startsAt: configurationTime(config.event.startsAt, config.event.timezone), endsAt: configurationTime(config.event.endsAt, config.event.timezone),
    publicationAt: configurationTime(config.event.publicationAt, config.event.timezone), autoPublish: config.event.autoPublish,
    welcomeMessage: config.event.welcomeMessage ?? '', participationRules: config.event.participationRules ?? '', informationUrl: config.event.informationUrl ?? null,
    moderationInstructions: config.event.moderationInstructions ?? '', aggregationInstructions: config.event.aggregationInstructions ?? '',
    generationInstructions: config.event.generationInstructions ?? '', summarizationInstructions: config.event.summarizationInstructions ?? '', reviewInstructions: config.event.reviewInstructions ?? '',
  };
  const desired: StageInput[] = config.stages.map((stage) => ({
    position: stage.position, title: stage.title, task: stage.task, description: stage.description, example: stage.example,
    opensAt: configurationTime(stage.opensAt, input.timezone), closesAt: configurationTime(stage.closesAt, input.timezone), maxLength: stage.maxLength, autoPublish: stage.autoPublish,
  }));
  const changedFields = (current: object | undefined, target: object) => Object.entries(target).filter(([key, value]) => !current || JSON.stringify((current as Record<string, unknown>)[key]) !== JSON.stringify(value)).map(([key]) => key);
  return db.transaction(() => {
    beforeWrite();
    const existing = service.list().find((item) => item.slug === input.slug);
    if (existing) requireValue(['draft', 'announced'].includes(existing.state) && existing.startsAt > now, 'Начавшееся событие нельзя изменять импортом');
    const currentStages = existing ? service.listStages(existing.id) : [];
    requireValue(currentStages.every((stage) => desired.some((item) => item.position === stage.position)), 'Удаление этапов импортом запрещено');
    const changes: string[] = [];
    const replyChanges = config.replyOverrides !== undefined && JSON.stringify(Object.entries(config.replyOverrides).sort()) !== JSON.stringify(Object.entries(existing ? replies.overrides(existing.id) : {}).sort());
    if (replyChanges) changes.push('Переопределения реплик бота события');
    function differs(id: number | null | undefined, image: NormalizedImage | null | undefined) {
      if (image === undefined) return false;
      if (!image) return Boolean(id);
      return !id || !imageService.get(id)?.data.equals(image.data);
    }
    const imagesChanged = differs(existing?.imageId, eventImage) || differs(existing?.finalImageId, finalImage) ||
      config.stages.some((stage, index) => differs(currentStages.find((item) => item.position === stage.position)?.imageId, stageImages[index]));
    if (imagesChanged) changes.push('Изображения события, этапов или финала');
    const eventChanges = changedFields(existing, input);
    if (eventChanges.length) changes.push('Событие: ' + eventChanges.join(', '));
    for (const stage of desired) {
      const previous = currentStages.find((item) => item.position === stage.position);
      const fields = changedFields(previous, stage);
      if (fields.length) changes.push('Этап ' + stage.position + (previous ? ': ' + fields.join(', ') : ': создать'));
    }
    // These constructors only initialize missing settings; every write stays in this transaction.
    const settings = createLlmSettingsService(db, () => now);
    const members = createParticipantService(db, service, () => now);
    const mailings = createMailingService(db, service, members, {
      channels: () => [], running: () => false, participateUrl: () => '',
      async sendDirect() { throw new Error('Доставка недоступна при импорте'); },
      async sendChannel() { throw new Error('Доставка недоступна при импорте'); },
    }, () => '', () => now);
    if (settings.snapshot().processing.reviewMode !== config.reviewMode) changes.push('Глобальная настройка: processing.reviewMode → ' + config.reviewMode);
    if (config.processing && changedFields(settings.snapshot().processing, config.processing).length) changes.push('Глобальные настройки обработки');
    if (config.moderation && changedFields(settings.snapshot().moderation, config.moderation).length) changes.push('Глобальные настройки модерации');
    if (config.mailings.options && changedFields(mailings.settings().options, config.mailings.options).length) changes.push('Глобальные ограничения рассылок');
    if (existing?.state === 'announced') changes.push('Статус события: вернуть в черновик');
    for (const template of config.mailings.templates) if (changedFields(mailings.template(template.key), template).length) changes.push('Глобальный шаблон: ' + template.key);
    if (!existing || JSON.stringify(mailings.policy(existing.id)) !== JSON.stringify(config.mailings.policy)) changes.push('Политика рассылок события');
    const previousFinal = existing ? db.select().from(eventResults).where(eq(eventResults.eventId, existing.id)).get() : undefined;
    if (!previousFinal || previousFinal.instructions !== config.finalResult.instructions || previousFinal.autoPublish !== config.finalResult.autoPublish) changes.push('Инструкции и автопубликация финала');
    if (existing && changes.length === 0) return report(existing.id, false);
    requireValue(input.startsAt > now && desired.every((stage) => stage.opensAt > now), 'Импортировать можно только будущее событие');
    if (existing) {
      requireValue(['draft', 'announced'].includes(existing.state) && existing.startsAt > now && currentStages.every((stage) => stage.state === 'pending' && stage.opensAt > now), 'Начавшееся событие нельзя изменять импортом');
      const ids = currentStages.map((stage) => stage.id);
      const hasHistory = ids.length > 0 && (
        db.select({ id: submissions.id }).from(submissions).where(inArray(submissions.stageId, ids)).get() ||
        db.select({ id: stageResultJobs.stageId }).from(stageResultJobs).where(inArray(stageResultJobs.stageId, ids)).get() ||
        db.select({ id: publishedStageResults.stageId }).from(publishedStageResults).where(inArray(publishedStageResults.stageId, ids)).get());
      requireValue(!hasHistory && !previousFinal?.work && !previousFinal?.published, 'У события есть ответы или результаты. Импорт изменений запрещён');
    }
    const owner = existing ?? service.createEvent(input);
    if (existing?.state === 'announced') service.returnToDraft(owner.id);
    if (existing && eventChanges.length) service.updateEvent(owner.id, { ...input, startsAt: Math.min(input.startsAt, owner.startsAt), endsAt: Math.max(input.endsAt, owner.endsAt), publicationAt: Math.max(input.publicationAt, owner.endsAt) });
    let pending = desired.filter((stage) => changedFields(currentStages.find((item) => item.position === stage.position), stage).length > 0);
    while (pending.length) {
      const before = pending.length;
      for (const stage of [...pending]) {
        const previous = currentStages.find((item) => item.position === stage.position);
        const conflict = service.listStages(owner.id).some((item) => item.id !== previous?.id && stage.opensAt < item.closesAt && stage.closesAt > item.opensAt);
        if (conflict) continue;
        service.saveStage(owner.id, stage, previous?.id);
        pending = pending.filter((item) => item !== stage);
      }
      requireValue(pending.length < before, 'Невозможно безопасно обновить пересекающиеся расписания. Изменения отменены');
    }
    if (existing && eventChanges.length) service.updateEvent(owner.id, input);
    if (settings.snapshot().processing.reviewMode !== config.reviewMode || config.processing && changedFields(settings.snapshot().processing, config.processing).length || config.moderation && changedFields(settings.snapshot().moderation, config.moderation).length) {
      const { revision, updatedAt: _updated, ...value } = structuredClone(settings.snapshot());
      settings.update({ ...value, processing: config.processing ?? { ...value.processing, reviewMode: config.reviewMode }, moderation: config.moderation ?? value.moderation }, revision);
    }
    for (const template of config.mailings.templates) if (changedFields(mailings.template(template.key), template).length) mailings.saveTemplate(template.key, template.body, template.actionLabel, template.resultLabel);
    if (config.mailings.options && changedFields(mailings.settings().options, config.mailings.options).length) mailings.saveOptions(mailings.settings().paused, config.mailings.options);
    if (!existing || JSON.stringify(mailings.policy(owner.id)) !== JSON.stringify(config.mailings.policy)) mailings.savePolicy(owner.id, config.mailings.policy);
    // The existing final-result service requires a client dependency, but never calls it for configuration.
    const client = createLlmClient(settings, undefined, async () => { throw new Error('Сеть недоступна при импорте'); });
    const final = createEventResultService(db, settings, client, () => { throw new Error('Публикация недоступна при импорте'); }, () => now);
    const current = final.initialize(owner.id);
    if (current.instructions !== config.finalResult.instructions || current.autoPublish !== config.finalResult.autoPublish) final.configure(owner.id, current.revision, config.finalResult.instructions, config.finalResult.autoPublish, input.publicationAt);
    if (differs(imageService.reference('event', owner.id), eventImage)) imageService.replace('event', owner.id, imageService.reference('event', owner.id), eventImage ?? null);
    if (differs(imageService.reference('final', owner.id), finalImage)) imageService.replace('final', owner.id, imageService.reference('final', owner.id), finalImage ?? null);
    for (const [index, stage] of config.stages.entries()) {
      const target = service.listStages(owner.id).find((item) => item.position === stage.position)!;
      if (differs(target.imageId, stageImages[index])) imageService.replace('stage', target.id, target.imageId, stageImages[index] ?? null);
    }
    if (config.replyOverrides !== undefined) replies.replace(owner.id, config.replyOverrides);
    return report(owner.id, !existing);

    function report(eventId: number, created: boolean): ImportReport {
      return { eventId, slug: config.event.slug, created, changes,
        stages: service.listStages(eventId).map(({ id, position, title, opensAt, closesAt, maxLength }) => ({ id, position, title, opensAt, closesAt, maxLength })),
        warnings: ['Шаблоны и ограничения рассылок, настройки обработки и модерации глобальны: они применяются и к другим событиям. Уже поставленные рассылки не переписываются.',
          'Импорт не анонсирует событие, не запускает генерацию и не доставляет сообщения. Подписки и история сохраняются.'] };
    }
  }, { behavior: 'immediate' });
}
