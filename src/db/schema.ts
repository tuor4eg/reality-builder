import { sql } from 'drizzle-orm';
import { blob, integer, sqliteTable, text, uniqueIndex, index } from 'drizzle-orm/sqlite-core';

export const administrator = sqliteTable('administrator', {
  id: integer('id').primaryKey(),
  username: text('username').notNull(),
  passwordHash: text('password_hash').notNull(),
  salt: text('salt').notNull(),
  mustChangePassword: integer('must_change_password', { mode: 'boolean' }).notNull(),
});

export const images = sqliteTable('images', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  data: blob('data', { mode: 'buffer' }).notNull(),
  mimeType: text('mime_type').notNull(),
  width: integer('width').notNull(),
  height: integer('height').notNull(),
  byteSize: integer('byte_size').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const events = sqliteTable('events', {
  imageId: integer('image_id').references(() => images.id),
  finalImageId: integer('final_image_id').references(() => images.id),
  id: integer('id').primaryKey({ autoIncrement: true }),
  slug: text('slug').notNull().unique(),
  title: text('title').notNull(),
  description: text('description').notNull(),
  welcomeMessage: text('welcome_message').notNull().default(''),
  moderationInstructions: text('moderation_instructions').notNull().default(''),
  aggregationInstructions: text('aggregation_instructions').notNull().default(''),
  generationInstructions: text('generation_instructions').notNull().default(''),
  summarizationInstructions: text('summarization_instructions').notNull().default(''),
  reviewInstructions: text('review_instructions').notNull().default(''),
  participationRules: text('participation_rules').notNull().default(''),
  informationUrl: text('information_url'),
  timezone: text('timezone').notNull(),
  startsAt: integer('starts_at').notNull(),
  endsAt: integer('ends_at').notNull(),
  publicationAt: integer('publication_at').notNull(),
  state: text('state', { enum: ['draft', 'announced', 'active', 'finalizing', 'completed'] }).notNull().default('draft'),
  paused: integer('paused', { mode: 'boolean' }).notNull().default(false),
  autoPublish: integer('auto_publish', { mode: 'boolean' }).notNull().default(true),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (table) => [
  uniqueIndex('events_single_current').on(sql`(1)`).where(sql`${table.state} IN ('announced', 'active', 'finalizing')`),
]);

export const stages = sqliteTable('stages', {
  imageId: integer('image_id').references(() => images.id),
  id: integer('id').primaryKey({ autoIncrement: true }),
  eventId: integer('event_id').notNull().references(() => events.id),
  position: integer('position').notNull(),
  title: text('title').notNull(),
  description: text('description').notNull(),
  task: text('task').notNull(),
  example: text('example'),
  maxLength: integer('max_length').notNull().default(150),
  opensAt: integer('opens_at').notNull(),
  closesAt: integer('closes_at').notNull(),
  openedAt: integer('opened_at'),
  closedAt: integer('closed_at'),
  state: text('state', { enum: ['pending', 'open', 'closed'] }).notNull().default('pending'),
  autoPublish: integer('auto_publish', { mode: 'boolean' }),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (table) => [
  uniqueIndex('stages_single_open').on(sql`(1)`).where(sql`${table.state} = 'open'`),
  uniqueIndex('stages_event_position').on(table.eventId, table.position),
]);

export const adminSessions = sqliteTable('admin_sessions', {
  idHash: text('id_hash').primaryKey(),
  authenticated: integer('authenticated', { mode: 'boolean' }).notNull(),
  expires: integer('expires').notNull(),
  csrf: text('csrf').notNull(),
}, (table) => [index('admin_sessions_expires').on(table.expires)]);

export const participants = sqliteTable('participants', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  transport: text('transport').notNull(),
  externalUserId: text('external_user_id').notNull(),
  displayName: text('display_name'),
  announcements: integer('announcements', { mode: 'boolean' }).notNull().default(false),
  blocked: integer('blocked', { mode: 'boolean' }).notNull().default(false),
  registeredAt: integer('registered_at').notNull(),
  lastActiveAt: integer('last_active_at').notNull(),
}, (table) => [uniqueIndex('participants_transport_user').on(table.transport, table.externalUserId)]);

export const eventParticipants = sqliteTable('event_participants', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  eventId: integer('event_id').notNull().references(() => events.id),
  participantId: integer('participant_id').notNull().references(() => participants.id),
  joinedAt: integer('joined_at').notNull(),
  notifications: integer('notifications', { mode: 'boolean' }).notNull().default(true),
}, (table) => [
  uniqueIndex('event_participants_event_user').on(table.eventId, table.participantId),
  index('event_participants_user').on(table.participantId),
]);

export const submissions = sqliteTable('submissions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  participantId: integer('participant_id').notNull().references(() => participants.id),
  stageId: integer('stage_id').notNull().references(() => stages.id),
  text: text('text').notNull(),
  status: text('status', { enum: ['accepted', 'excluded'] }).notNull().default('accepted'),
  confirmedAt: integer('confirmed_at').notNull(),
  excludedAt: integer('excluded_at'),
  exclusionReason: text('exclusion_reason'),
}, (table) => [
  uniqueIndex('submissions_participant_stage').on(table.participantId, table.stageId),
  index('submissions_stage_status').on(table.stageId, table.status),
]);

export const submissionDrafts = sqliteTable('submission_drafts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  participantId: integer('participant_id').notNull().references(() => participants.id),
  stageId: integer('stage_id').notNull().references(() => stages.id),
  text: text('text').notNull(),
  revision: integer('revision').notNull(),
  validationKey: text('validation_key'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
}, (table) => [uniqueIndex('submission_drafts_participant_stage').on(table.participantId, table.stageId)]);

export const botActions = sqliteTable('bot_actions', {
  tokenHash: text('token_hash').primaryKey(),
  participantId: integer('participant_id').notNull().references(() => participants.id),
  eventId: integer('event_id').references(() => events.id),
  action: text('action').notNull(),
  stageId: integer('stage_id').references(() => stages.id),
  draftId: integer('draft_id').references(() => submissionDrafts.id, { onDelete: 'cascade' }),
  draftRevision: integer('draft_revision'),
  expiresAt: integer('expires_at').notNull(),
}, (table) => [index('bot_actions_expires').on(table.expiresAt)]);

export const llmSettings = sqliteTable('llm_settings', {
  id: integer('id').primaryKey(),
  revision: integer('revision').notNull(),
  connection: text('connection', { mode: 'json' }).$type<import('../modules/llm/types.ts').ConnectionSettings>().notNull(),
  profiles: text('profiles', { mode: 'json' }).$type<import('../modules/llm/types.ts').LlmSettingsInput['profiles']>().notNull(),
  processing: text('processing', { mode: 'json' }).$type<import('../modules/llm/types.ts').ProcessingSettings | null>(),
  moderation: text('moderation', { mode: 'json' }).$type<import('../modules/llm/types.ts').ModerationSettings>().notNull(),
  updatedAt: integer('updated_at').notNull(),
});
export const llmDailyUsage = sqliteTable('llm_daily_usage', {
  day: text('day').primaryKey(),
  requests: integer('requests').notNull(),
});
export const llmModerationUsage = sqliteTable('llm_moderation_usage', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  participantId: integer('participant_id').notNull().references(() => participants.id),
  stageId: integer('stage_id').notNull().references(() => stages.id),
  checks: integer('checks').notNull(),
  pending: integer('pending').notNull().default(0),
  rejected: integer('rejected').notNull(),
}, (table) => [uniqueIndex('llm_moderation_usage_user_stage').on(table.participantId, table.stageId)]);
export const llmModerationCache = sqliteTable('llm_moderation_cache', {
  key: text('key').primaryKey(),
  eventId: integer('event_id').notNull().references(() => events.id),
  accepted: integer('accepted', { mode: 'boolean' }).notNull(),
  reason: text('reason'),
  createdAt: integer('created_at').notNull().default(0),
  expiresAt: integer('expires_at'),
});
export const llmRejectedAnswers = sqliteTable('llm_rejected_answers', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  participantId: integer('participant_id').notNull().references(() => participants.id),
  stageId: integer('stage_id').notNull().references(() => stages.id),
  text: text('text').notNull(),
  reason: text('reason').notNull(),
  createdAt: integer('created_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, (table) => [index('llm_rejected_answers_expires').on(table.expiresAt)]);

export const stageResultJobs = sqliteTable('stage_result_jobs', {
  stageId: integer('stage_id').primaryKey().references(() => stages.id),
  state: text('state').$type<import('../modules/results/types.ts').ResultState>().notNull(),
  work: text('work', { mode: 'json' }).$type<import('../modules/results/types.ts').ResultWork>().notNull(),
  attempts: integer('attempts').notNull(),
  requests: integer('requests').notNull(),
  promptTokens: integer('prompt_tokens').notNull(),
  completionTokens: integer('completion_tokens').notNull(),
  usageComplete: integer('usage_complete', { mode: 'boolean' }).notNull(),
  error: text('error'),
  notBefore: integer('not_before').notNull(),
  leaseOwner: text('lease_owner'),
  leaseUntil: integer('lease_until'),
  updatedAt: integer('updated_at').notNull(),
});
export const stageResultOperations = sqliteTable('stage_result_operations', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  stageId: integer('stage_id').notNull().references(() => stageResultJobs.stageId, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  kind: text('kind').notNull(),
  output: text('output', { mode: 'json' }).$type<unknown>().notNull(),
}, (table) => [uniqueIndex('stage_result_operations_key').on(table.stageId, table.key)]);
export const publishedStageResults = sqliteTable('published_stage_results', {
  stageId: integer('stage_id').primaryKey().references(() => stages.id),
  sourceHash: text('source_hash').notNull(),
  full: text('full', { mode: 'json' }).$type<import('../modules/results/types.ts').FullResult>().notNull(),
  short: text('short').notNull(),
  publishedAt: integer('published_at').notNull(),
  sourceCount: integer('source_count').notNull(),
  meaningCount: integer('meaning_count').notNull(),
});
export const resultSources = sqliteTable('result_sources', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  stageId: integer('stage_id').notNull().references(() => publishedStageResults.stageId, { onDelete: 'cascade' }),
  submissionId: integer('submission_id').notNull().references(() => submissions.id),
  text: text('text').notNull(),
}, (table) => [uniqueIndex('result_sources_submission').on(table.stageId, table.submissionId)]);
export const resultMeanings = sqliteTable('result_meanings', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  stageId: integer('stage_id').notNull().references(() => publishedStageResults.stageId, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  text: text('text').notNull(),
}, (table) => [uniqueIndex('result_meanings_key').on(table.stageId, table.key)]);
export const resultMeaningSources = sqliteTable('result_meaning_sources', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  meaningId: integer('meaning_id').notNull().references(() => resultMeanings.id, { onDelete: 'cascade' }),
  sourceId: integer('source_id').notNull().references(() => resultSources.id, { onDelete: 'cascade' }),
}, (table) => [uniqueIndex('result_meaning_sources_pair').on(table.meaningId, table.sourceId)]);
export const resultItems = sqliteTable('result_items', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  stageId: integer('stage_id').notNull().references(() => publishedStageResults.stageId, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  part: integer('part').notNull(),
  text: text('text').notNull(),
}, (table) => [uniqueIndex('result_items_key').on(table.stageId, table.key)]);
export const resultItemMeanings = sqliteTable('result_item_meanings', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  itemId: integer('item_id').notNull().references(() => resultItems.id, { onDelete: 'cascade' }),
  meaningId: integer('meaning_id').notNull().references(() => resultMeanings.id, { onDelete: 'cascade' }),
}, (table) => [uniqueIndex('result_item_meanings_pair').on(table.itemId, table.meaningId)]);

export const publicSettings = sqliteTable('public_settings', {
  id: integer('id').primaryKey(),
  refreshSeconds: integer('refresh_seconds').notNull().default(30),
  siteUrl: text('site_url').notNull().default(''),
});
export const publicTransportLinks = sqliteTable('public_transport_links', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  url: text('url').notNull(),
  position: integer('position').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
});

export const telegramSettings = sqliteTable('telegram_settings', {
  id: integer('id').primaryKey(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  offset: integer('offset').notNull().default(0),
  options: text('options', { mode: 'json' }).$type<{
    retries: number; retryDelayMs: number; timeoutSeconds: number; concurrency: number; maxPending: number;
  }>().notNull(),
});
export const telegramChannels = sqliteTable('telegram_channels', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  name: text('name').notNull(),
  destination: text('destination').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
});
export const telegramInbox = sqliteTable('telegram_inbox', {
  id: integer('id').primaryKey(),
  update: text('update', { mode: 'json' }).$type<import('grammy/types').Update>().notNull(),
});
export const vkSettings = sqliteTable('vk_settings', {
  id: integer('id').primaryKey(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(false),
  groupId: integer('group_id'),
  ts: text('ts').notNull().default(''),
  options: text('options', { mode: 'json' }).$type<{
    retries: number; retryDelayMs: number; timeoutSeconds: number; concurrency: number; maxPending: number;
  }>().notNull(),
});
export const vkInbox = sqliteTable('vk_inbox', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  eventId: text('event_id').notNull(),
  update: text('update', { mode: 'json' }).$type<import('../modules/vk/format.ts').VkUpdate>().notNull(),
}, (table) => [uniqueIndex('vk_inbox_event').on(table.eventId)]);

export const mailingSettings = sqliteTable('mailing_settings', {
  id: integer('id').primaryKey(),
  paused: integer('paused', { mode: 'boolean' }).notNull().default(false),
  options: text('options', { mode: 'json' }).$type<{ retries: number; retryDelayMs: number; intervalMs: number }>().notNull(),
});
export const mailingTemplates = sqliteTable('mailing_templates', {
  key: text('key').primaryKey(),
  body: text('body').notNull(),
  actionLabel: text('action_label').notNull().default(''),
  resultLabel: text('result_label').notNull().default(''),
});
export const eventMailingPolicies = sqliteTable('event_mailing_policies', {
  eventId: integer('event_id').primaryKey().references(() => events.id),
  policy: text('policy', { mode: 'json' }).$type<import('../modules/mailings/templates.ts').MailingPolicy>().notNull(),
});
export const mailings = sqliteTable('mailings', {
  imageId: integer('image_id').references(() => images.id, { onDelete: 'set null' }),
  id: integer('id').primaryKey({ autoIncrement: true }),
  kind: text('kind', { enum: ['announcement', 'stage_open', 'stage_digest', 'stage_result', 'final_result', 'manual'] }).notNull(),
  audience: text('audience', { enum: ['event', 'announcements'] }).notNull(),
  eventId: integer('event_id').references(() => events.id),
  stageId: integer('stage_id'),
  sourceKey: text('source_key'),
  text: text('text').notNull(),
  eventUrl: text('event_url').notNull().default(''),
  resultUrl: text('result_url').notNull().default(''),
  actionLabel: text('action_label').notNull().default(''),
  resultLabel: text('result_label').notNull().default(''),
  directions: text('directions', { mode: 'json' }).$type<{ telegram: boolean; vk: boolean; channelIds: number[] }>().notNull(),
  status: text('status', { enum: ['active', 'cancelled'] }).notNull().default('active'),
  createdAt: integer('created_at').notNull(),
}, (table) => [uniqueIndex('mailings_source_key').on(table.sourceKey)]);
export const mailingDeliveries = sqliteTable('mailing_deliveries', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  mailingId: integer('mailing_id').notNull().references(() => mailings.id),
  participantId: integer('participant_id').references(() => participants.id),
  channelId: integer('channel_id'),
  transport: text('transport', { enum: ['telegram', 'vk'] }).notNull(),
  status: text('status', { enum: ['pending', 'sending', 'delivered', 'skipped', 'cancelled', 'failed'] }).notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  notBefore: integer('not_before').notNull(),
  lastError: text('last_error').notNull().default(''),
  updatedAt: integer('updated_at').notNull(),
}, (table) => [
  uniqueIndex('mailing_delivery_participant').on(table.mailingId, table.participantId).where(sql`${table.participantId} IS NOT NULL`),
  uniqueIndex('mailing_delivery_channel').on(table.mailingId, table.channelId).where(sql`${table.channelId} IS NOT NULL`),
  index('mailing_delivery_claim').on(table.status, table.transport, table.notBefore),
]);
export const mailingResultNotices = sqliteTable('mailing_result_notices', {
  stageId: integer('stage_id').primaryKey(),
  mailingId: integer('mailing_id').notNull().references(() => mailings.id),
  mode: text('mode', { enum: ['combined', 'separate'] }).notNull(),
});

// Independent draft and public version: regeneration never removes a published final.
export const eventResults = sqliteTable('event_results', {
  eventId: integer('event_id').primaryKey().references(() => events.id),
  instructions: text('instructions').notNull().default(''),
  autoPublish: integer('auto_publish', { mode: 'boolean' }).notNull().default(false),
  revision: integer('revision').notNull().default(1),
  state: text('state', { enum: ['pending', 'generating', 'draft', 'published', 'failed'] }).notNull().default('pending'),
  work: text('work', { mode: 'json' }).$type<import('../modules/results/event-result.ts').EventResultWork>(),
  published: text('published', { mode: 'json' }).$type<import('../modules/results/event-result.ts').PublishedEventResult>(),
  attempts: integer('attempts').notNull().default(0),
  notBefore: integer('not_before').notNull().default(0),
  leaseOwner: text('lease_owner'),
  leaseUntil: integer('lease_until'),
  error: text('error'),
});


// Only explicit overrides are persisted; NULL event_id denotes global scope.
export const botReplyOverrides = sqliteTable('bot_reply_overrides', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  eventId: integer('event_id').references(() => events.id, { onDelete: 'cascade' }),
  key: text('key').notNull(),
  value: text('value').notNull(),
}, (table) => [
  uniqueIndex('bot_reply_global_key').on(table.key).where(sql`${table.eventId} IS NULL`),
  uniqueIndex('bot_reply_event_key').on(table.eventId, table.key),
]);

export const adminSecuritySettings = sqliteTable('admin_security_settings', {
  id: integer('id').primaryKey(),
  options: text('options', { mode: 'json' }).$type<import('../modules/admin/security.ts').AdminSecurityOptions>().notNull(),
});
export const adminRateLimits = sqliteTable('admin_rate_limits', {
  key: text('key').primaryKey(),
  attempts: integer('attempts').notNull(),
  expiresAt: integer('expires_at').notNull(),
}, (table) => [index('admin_rate_limits_expires').on(table.expiresAt)]);
