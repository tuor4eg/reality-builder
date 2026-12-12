import { createReplyService } from '../modules/replies/service.ts';
import { maximumConfigurationBytes } from '../modules/images/processing.ts';
import { createImageService } from '../modules/images/service.ts';
import { eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { events, stages, eventResults, llmSettings, mailingTemplates, mailingSettings, eventMailingPolicies } from '../db/schema.ts';
import { normalizePolicy } from '../modules/mailings/templates.ts';
import { LifecycleError } from '../modules/events/service.ts';
import { parseEventConfiguration } from './import.ts';
import type { EventConfiguration } from './import.ts';

// Explicit projection: no database records, profiles, recipients or runtime state.
export function exportEventConfiguration(db: BetterSQLite3Database, eventId: number): EventConfiguration {
  return db.transaction(() => {
    const event = db.select().from(events).where(eq(events.id, eventId)).get();
    if (!event) throw new LifecycleError('Событие не найдено');
    const llm = db.select().from(llmSettings).get();
    const mailing = db.select().from(mailingSettings).get();
    if (!llm?.processing || !mailing) throw new LifecycleError('Настройки приложения ещё не инициализированы');
    const images = createImageService(db);
    function image(id: number | null | undefined) {
      const value = id ? images.get(id) : null;
      return value ? { mimeType: value.mimeType, base64: value.data.toString('base64') } : null;
    }
    const final = db.select().from(eventResults).where(eq(eventResults.eventId, eventId)).get();
    const config = parseEventConfiguration({
      formatVersion: 1,
      replyOverrides: createReplyService(db).overrides(eventId),
      event: {
        image: image(event.imageId), title: event.title, slug: event.slug, description: event.description, timezone: event.timezone,
        startsAt: new Date(event.startsAt).toISOString(), endsAt: new Date(event.endsAt).toISOString(), publicationAt: new Date(event.publicationAt).toISOString(),
        autoPublish: event.autoPublish, welcomeMessage: event.welcomeMessage, participationRules: event.participationRules, informationUrl: event.informationUrl,
        moderationInstructions: event.moderationInstructions, aggregationInstructions: event.aggregationInstructions, generationInstructions: event.generationInstructions,
        summarizationInstructions: event.summarizationInstructions, reviewInstructions: event.reviewInstructions,
      },
      stages: db.select().from(stages).where(eq(stages.eventId, eventId)).all().sort((a, b) => a.position - b.position).map((stage) => ({
        image: image(stage.imageId), position: stage.position, title: stage.title, task: stage.task, description: stage.description, example: stage.example,
        opensAt: new Date(stage.opensAt).toISOString(), closesAt: new Date(stage.closesAt).toISOString(), maxLength: stage.maxLength, autoPublish: stage.autoPublish,
      })),
      finalResult: { image: image(event.finalImageId), instructions: final?.instructions ?? '', autoPublish: final?.autoPublish ?? false },
      reviewMode: llm.processing.reviewMode, processing: llm.processing, moderation: llm.moderation,
      mailings: { scope: 'global', options: mailing.options,
        policy: normalizePolicy(db.select().from(eventMailingPolicies).where(eq(eventMailingPolicies.eventId, eventId)).get()?.policy),
        templates: db.select().from(mailingTemplates).all().map(({ key, body, actionLabel, resultLabel }) => ({ key, body, actionLabel, resultLabel })),
      },
    });
    if (Buffer.byteLength(JSON.stringify(config, null, 2) + '\n') > maximumConfigurationBytes) throw new LifecycleError('Экспорт превышает лимит конфигурации 40 МиБ');
    return config;
  });
}
