import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { llmDailyUsage, llmModerationCache, llmModerationUsage, llmRejectedAnswers, botActions } from '../src/db/schema.ts';
import { openDatabase } from '../src/db/database.ts';
import { createLlmSettingsService, validateSettings } from '../src/modules/llm/settings.ts';
import { createLlmClient, buildChatRequest } from '../src/modules/llm/client.ts';
import { createLlmModeration } from '../src/modules/llm/moderation.ts';
import { createEventService } from '../src/modules/events/service.ts';
import { createParticipantService } from '../src/modules/participants/service.ts';
import { createSubmissionService } from '../src/modules/submissions/service.ts';
import { createBotCore } from '../src/modules/bot/core.ts';
import { createBot } from '../src/modules/bot/index.ts';
import { createTestTransport } from '../src/modules/bot/test-transport.ts';
import type { Button } from '../src/modules/bot/index.ts';

const base = Date.UTC(2032, 0, 1);
const key = 'private-test-api-key';
function fixture(t: { after: (fn: () => void | Promise<void>) => void }, fetcher?: typeof fetch) {
  const dir = mkdtempSync(join(tmpdir(), 'reality-llm-'));
  const connection = openDatabase(dir);
  let now = base;
  const settings = createLlmSettingsService(connection.db, () => now);
  const calls: { url: string; init: RequestInit }[] = [];
  let verdict = { accepted: true, reason: '' };
  const client = createLlmClient(settings, key, fetcher ?? (async (url, init) => {
    calls.push({ url: String(url), init: init! });
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'mock-model' }] });
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(verdict) } }] });
  }));
  const events = createEventService(connection.db, () => now);
  const participants = createParticipantService(connection.db, events, () => now);
  const moderation = createLlmModeration(connection.db, settings, client, events, () => now);
  const answers = createSubmissionService(connection.db, participants, events, () => now, moderation.checker);
  const eventInput = {
    title: 'Neutral event', description: 'Description', participationRules: 'Rules', moderationInstructions: 'Event instructions',
    timezone: 'UTC', startsAt: base + 1000, endsAt: base + 100000, publicationAt: base + 110000, autoPublish: true,
  };
  const event = events.createEvent(eventInput);
  const stage = events.saveStage(event.id, {
    title: 'Task', description: '', task: 'Neutral task', example: null, maxLength: 150,
    opensAt: base + 1000, closesAt: base + 100000, autoPublish: null,
  });
  events.announce(event.id);
  const participant = participants.register('test', 'user');
  participants.join(participant.id, event.id);
  now = base + 1000;
  events.reconcile();
  const input = { text: 'Neutral answer', participantId: participant.id, eventId: event.id, stageId: stage.id };
  t.after(async () => { await client.close(); connection.close(); rmSync(dir, { recursive: true, force: true }); });
  function update(change: (value: ReturnType<typeof settings.snapshot>) => void) {
    const snapshot = settings.snapshot();
    const value = structuredClone(snapshot);
    change(value);
    const { revision, updatedAt: _updatedAt, ...fields } = value;
    return settings.update(fields, revision);
  }
  return {
    dir, db: connection.db, settings, client, moderation, answers, calls, events, participants,
    event, stage, participant, input, eventInput, update,
    enable() { update((value) => { value.connection.enabled = true; value.moderation.enabled = true; }); },
    at(offset: number) { now = base + offset; },
    verdict(value: typeof verdict) { verdict = value; },
  };
}

test('settings initialize once, persist changes and expose immutable consistent snapshots', (t) => {
  const f = fixture(t);
  const first = f.settings.snapshot();
  assert.equal(first.connection.timeoutMs, 30000);
  assert.equal(first.connection.maxQueue, 50);
  assert.equal(first.profiles.moderation.temperature, null);
  assert.equal(first.moderation.checksPerParticipantStage, 5);
  assert.throws(() => { first.connection.timeoutMs = 1; });
  f.update((value) => { value.connection.timeoutMs = 12345; value.profiles.moderation.model = 'custom-model'; });
  const second = createLlmSettingsService(f.db).snapshot();
  assert.equal(second.connection.timeoutMs, 12345);
  assert.equal(second.profiles.moderation.model, 'custom-model');
  assert.equal(first.connection.timeoutMs, 30000);
  assert.throws(() => {
    const { revision: _revision, updatedAt: _updatedAt, ...input } = structuredClone(first);
    f.settings.update(input, first.revision);
  }, /другой вкладке/);
  assert.ok(!JSON.stringify(second).includes(key));
});

test('extra parameters reject protected fields and allow provider-specific thinking controls', (t) => {
  const f = fixture(t);
  for (const extra of [
    { model: 'override' }, { messages: [] }, { Authorization: 'secret' }, { headers: {} },
    { base_url: 'https://other.invalid' }, { api_key: 'secret' }, { temperature: 1 },
    { nested: { messages: [] } }, JSON.parse('{"__proto__":{}}'), { extra_body: {} },
  ]) {
    assert.throws(() => f.update((value) => { value.profiles.moderation.extraParameters = extra; }), /защищённое поле/);
  }
  f.update((value) => { value.profiles.moderation.extraParameters = { thinking: { type: 'enabled' }, reasoning_effort: 'high' }; });
  assert.equal(f.settings.snapshot().profiles.moderation.extraParameters.reasoning_effort, 'high');
  const snapshot = f.settings.snapshot();
  const { revision: _revision, updatedAt: _updatedAt, ...input } = structuredClone(snapshot);
  input.connection.baseUrl = 'https://user:password@example.com';
  assert.throws(() => validateSettings(input), /Base URL/);
  input.connection.baseUrl = 'file:///tmp/test';
  assert.throws(() => validateSettings(input), /Base URL/);
});

test('unset optional fields are absent from API payload, with zero preserved when explicitly set', (t) => {
  const f = fixture(t);
  let body = buildChatRequest(f.settings.snapshot(), [{ role: 'user', content: 'Test' }]);
  assert.ok(!('temperature' in body));
  assert.ok(!('top_p' in body));
  assert.deepEqual(body.thinking, { type: 'disabled' });
  f.update((value) => {
    value.profiles.moderation.temperature = 0;
    value.profiles.moderation.topP = 0.5;
    value.profiles.moderation.responseFormat = null;
  });
  body = buildChatRequest(f.settings.snapshot(), [{ role: 'user', content: 'Test' }]);
  assert.equal(body.temperature, 0);
  assert.equal(body.top_p, 0.5);
  assert.ok(!('response_format' in body));
});

test('connection and profile probes work while disabled and count only daily API usage', async (t) => {
  const f = fixture(t);
  assert.deepEqual(await f.client.testConnection(), { modelCount: 1 });
  const result = await f.moderation.testProfile('Test answer', f.event.id);
  assert.equal(result.accepted, true);
  assert.equal(f.settings.usage().requests, 2);
  assert.equal(f.db.select().from(llmModerationUsage).all().length, 0);
  assert.ok(f.calls.every((call) => call.init.redirect === 'error'));
  assert.ok(f.calls.every((call) => new Headers(call.init.headers).get('authorization') === 'Bearer ' + key));
  assert.ok(f.calls[1]!.init.body?.toString().includes('Event instructions'));
});

test('daily limits survive configuration changes and restart and reset only at a UTC day boundary', async (t) => {
  const f = fixture(t);
  f.update((value) => { value.connection.dailyLimit = 1; });
  await f.client.testConnection();
  await assert.rejects(f.client.testConnection(), /Суточный лимит/);
  f.update((value) => { value.connection.timeoutMs = 5000; });
  assert.equal(f.settings.usage().requests, 1);
  assert.equal(createLlmSettingsService(f.db, () => base + 1000).usage().requests, 1);
  f.at(86400000);
  await f.client.testConnection();
  assert.equal(f.settings.usage().requests, 1);
  assert.equal(f.db.select().from(llmDailyUsage).all().length, 2);
});

test('retryable failures consume one daily request per HTTP attempt, without leaking provider error bodies', async (t) => {
  let attempts = 0;
  const f = fixture(t, async () => {
    attempts++;
    if (attempts <= 2) return new Response('Provider echoed ' + key, { status: 500 });
    return Response.json({ data: [] });
  });
  await f.client.testConnection();
  assert.equal(attempts, 3);
  assert.equal(f.settings.usage().requests, 3);
  const bad = createLlmClient(f.settings, key, async () => new Response(key, { status: 401 }));
  try { await assert.rejects(bad.testConnection(), (error: unknown) => error instanceof Error && !error.message.includes(key) && /401/.test(error.message)); }
  finally { await bad.close(); }
});

test('timeouts abort the request and do not leave a concurrency slot occupied', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let started!: () => void;
  const ready = new Promise<void>((resolve) => { started = resolve; });
  const f = fixture(t, async (_url, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
    started();
  }));
  f.update((value) => { value.connection.retries = 0; value.connection.timeoutMs = 1000; });
  const pending = f.client.testConnection();
  const assertion = assert.rejects(pending, /таймаут/);
  await ready;
  t.mock.timers.tick(1000);
  await assertion;
  await Promise.resolve();
  assert.deepEqual(f.client.status(), { active: 0, queued: 0 });
});

test('queue is bounded and each queued request keeps its original model and prompt snapshot', async (t) => {
  const releases: (() => void)[] = [];
  const models: string[] = [];
  const f = fixture(t, async (_url, init) => {
    models.push(JSON.parse(String(init!.body)).model);
    return new Promise((resolve) => { releases.push(() => resolve(Response.json({ choices: [{ message: { content: '{}' } }] }))); });
  });
  f.enable();
  f.update((value) => { value.connection.maxConcurrent = 1; value.connection.maxQueue = 1; value.profiles.moderation.model = 'old-model'; });
  const snapshot = f.settings.snapshot();
  const first = f.client.chat(snapshot, [{ role: 'user', content: 'First' }]);
  while (models.length < 1) await Promise.resolve();
  const second = f.client.chat(snapshot, [{ role: 'user', content: 'Second' }]);
  await assert.rejects(f.client.chat(snapshot, [{ role: 'user', content: 'Overflow' }]), /Очередь/);
  f.update((value) => { value.profiles.moderation.model = 'new-model'; value.connection.maxConcurrent = 2; });
  while (models.length < 2) await Promise.resolve();
  releases.forEach((release) => release());
  await Promise.all([first, second]);
  assert.deepEqual(models, ['old-model', 'old-model']);
});

test('disabled moderation allows text without API usage and enabling it invalidates a prior draft', async (t) => {
  const f = fixture(t);
  await f.answers.prepare(f.participant.id, f.stage.id, 'Before enabling');
  const stored = f.answers.draft(f.participant.id, f.stage.id)!;
  assert.equal(f.calls.length, 0);
  f.enable();
  const tokenHash = 'test-confirm';
  f.db.insert(botActions).values({
    tokenHash, participantId: f.participant.id, eventId: f.event.id, action: 'submission-confirm',
    stageId: f.stage.id, draftId: stored.id, draftRevision: stored.revision, expiresAt: f.stage.closesAt,
  }).run();
  assert.throws(() => f.answers.confirm(f.participant.id, tokenHash), /Настройки модерации изменились/);
});

test('moderation caches verdicts by task settings and invalidates affected caches without resetting usage', async (t) => {
  const f = fixture(t);
  f.enable();
  await f.moderation.checker.check(f.input);
  await f.moderation.checker.check(f.input);
  assert.equal(f.calls.length, 1);
  assert.equal(f.db.select().from(llmModerationUsage).get()?.checks, 2);
  f.update((value) => { value.connection.timeoutMs = 10000; });
  assert.equal(f.db.select().from(llmModerationCache).all().length, 1);
  f.update((value) => { value.profiles.moderation.systemPrompt += ' Updated instruction.'; });
  assert.equal(f.db.select().from(llmModerationCache).all().length, 0);
  await f.moderation.checker.check(f.input);
  assert.equal(f.calls.length, 2);
  assert.equal(f.db.select().from(llmModerationUsage).get()?.checks, 3);
  f.events.updateEvent(f.event.id, { ...f.eventInput, moderationInstructions: 'Changed event instruction' });
  assert.equal(f.db.select().from(llmModerationCache).all().length, 0);
  assert.ok(!JSON.stringify(f.events.publicState(f.event.id)).includes('Changed event instruction'));
});

test('rejections stop at participant-stage limits, preserve usage across changes and expire original rejected text', async (t) => {
  const f = fixture(t);
  f.enable();
  f.update((value) => { value.moderation.rejectionsPerParticipantStage = 1; value.moderation.rejectedRetentionDays = 1; });
  f.verdict({ accepted: false, reason: 'Reason' });
  assert.equal((await f.moderation.checker.check(f.input)).accepted, false);
  await assert.rejects(f.moderation.checker.check({ ...f.input, text: 'Another' }), /Лимит отклонённых/);
  assert.equal(f.db.select().from(llmRejectedAnswers).all().length, 1);
  f.update((value) => { value.moderation.checksPerParticipantStage = 50; });
  assert.equal(f.db.select().from(llmModerationUsage).get()?.rejected, 1);
  f.at(86400000 + 1001);
  f.moderation.cleanup();
  assert.equal(f.db.select().from(llmRejectedAnswers).all().length, 0);
  assert.equal(f.db.select().from(llmModerationCache).all().length, 0);
  assert.equal(f.db.select().from(llmModerationUsage).get()?.rejected, 1);
});

test('concurrent moderation reserves rejection capacity and releases it after API errors', async (t) => {
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const f = fixture(t, async () => {
    entered();
    return new Promise((_resolve, reject) => { release = () => reject(new Error('Failure')); });
  });
  f.enable();
  f.update((value) => { value.connection.retries = 0; value.moderation.rejectionsPerParticipantStage = 1; });
  const pending = f.moderation.checker.check(f.input);
  const failure = assert.rejects(pending, /ошибка соединения/);
  await ready;
  await assert.rejects(f.moderation.checker.check({ ...f.input, text: 'Concurrent' }), /Лимит отклонённых/);
  release();
  await failure;
  const usage = f.db.select().from(llmModerationUsage).get()!;
  assert.equal(usage.pending, 0);
  assert.equal(usage.checks, 1);
  assert.equal(usage.rejected, 0);
});

test('invalid model output cannot create a confirmable draft and API keys are redacted from reasons', async (t) => {
  const f = fixture(t, async () => Response.json({ choices: [{ message: { content: 'not JSON' } }] }));
  f.enable();
  await assert.rejects(f.answers.prepare(f.participant.id, f.stage.id, 'Answer'), /некорректный JSON/);
  assert.equal(f.answers.draft(f.participant.id, f.stage.id)?.text, '');
  assert.equal(f.answers.counts(f.stage.id).total, 0);
  const redacted = fixture(t);
  redacted.verdict({ accepted: false, reason: 'Provider echoed ' + key });
  const result = await redacted.moderation.testProfile('Test');
  assert.ok(!result.reason?.includes(key));
});

test('enabled LLM moderation integrates with the test transport and keeps accepted answers immutable', async (t) => {
  const f = fixture(t);
  f.enable();
  const transport = createTestTransport('test');
  const core = createBotCore(f.db, f.participants, f.events, async (id, message) => {
    await bot.send('test', { userId: f.participants.participant(id).externalUserId }, message);
  }, () => base + 1000, f.answers);
  const bot = createBot([transport.transport], core.receive);
  await bot.start();
  try {
    await transport.receive({ kind: 'text', userId: 'user', conversationId: 'room', text: 'Answer through bot' });
    const button = transport.messages.at(-1)!.message.buttons?.find((value: Button) => value.kind === 'action' && value.actionId === 'submission-confirm');
    assert.ok(button && button.kind === 'action');
    await transport.receive({ kind: 'action', userId: 'user', conversationId: 'room', actionId: button.actionId, params: button.params });
    assert.equal(f.answers.ownSubmission(f.participant.id, f.stage.id)?.text, 'Answer through bot');
    assert.equal(f.calls.length, 1);
  } finally { await bot.stop(); }
});

test('in-flight results from obsolete settings cannot refill cache or create a confirmable draft', async (t) => {
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const f = fixture(t, async () => {
    entered();
    return new Promise((resolve) => { release = () => resolve(Response.json({ choices: [{ message: { content: '{"accepted":true}' } }] })); });
  });
  f.enable();
  const pending = f.answers.prepare(f.participant.id, f.stage.id, 'In-flight answer');
  const stale = assert.rejects(pending, /Настройки модерации изменились/);
  await ready;
  f.update((value) => { value.profiles.moderation.systemPrompt += ' Changed while running.'; });
  release();
  await stale;
  assert.equal(f.db.select().from(llmModerationCache).all().length, 0);
  assert.equal(f.answers.draft(f.participant.id, f.stage.id)?.text, '');
  assert.equal(f.db.select().from(llmModerationUsage).get()?.checks, 1);
});

test('zero retention avoids rejected content storage and shorter retention applies immediately', async (t) => {
  const f = fixture(t);
  f.enable();
  f.verdict({ accepted: false, reason: 'Reason' });
  await f.moderation.checker.check(f.input);
  f.update((value) => { value.moderation.rejectedRetentionDays = 0; });
  f.moderation.cleanup();
  assert.equal(f.db.select().from(llmRejectedAnswers).all().length, 0);
  assert.equal(f.db.select().from(llmModerationCache).all().length, 0);
  await f.moderation.checker.check({ ...f.input, text: 'Different rejected answer' });
  assert.equal(f.db.select().from(llmRejectedAnswers).all().length, 0);
  assert.equal(f.db.select().from(llmModerationUsage).get()?.rejected, 2);
});

test('disabling LLM cancels queued admissions and shutdown aborts active network calls', async (t) => {
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const f = fixture(t, async (_url, init) => new Promise((_resolve, reject) => {
    init!.signal!.addEventListener('abort', () => reject(new Error('Stopped')), { once: true });
    entered();
  }));
  f.enable();
  f.update((value) => { value.connection.maxConcurrent = 1; });
  const snapshot = f.settings.snapshot();
  const first = f.client.chat(snapshot, [{ role: 'user', content: 'First' }]);
  const firstError = assert.rejects(first);
  await ready;
  const second = f.client.chat(snapshot, [{ role: 'user', content: 'Second' }]);
  const secondError = assert.rejects(second, /LLM выключен/);
  f.update((value) => { value.connection.enabled = false; });
  await secondError;
  await f.client.close();
  await firstError;
  assert.deepEqual(f.client.status(), { active: 0, queued: 0 });
});

test('drafts created before LLM configuration remain valid while automatic moderation is disabled', (t) => {
  const f = fixture(t);
  assert.equal(f.moderation.checker.isCurrent?.(f.input, null), true);
  f.enable();
  assert.equal(f.moderation.checker.isCurrent?.(f.input, null), false);
});

test('model discovery returns unique API identifiers in sorted order and filters malformed entries', async (t) => {
  const f = fixture(t, async () => Response.json({
    data: [{ id: 'model-b' }, { id: 'model-a' }, { id: 'model-b' }, null, { id: 7 }, { id: '' }],
  }));
  assert.deepEqual(await f.client.listModels(), ['model-a', 'model-b']);
  assert.equal(f.settings.usage().requests, 1);
});

test('model discovery rejects malformed API payloads without exposing secrets', async (t) => {
  const f = fixture(t, async () => Response.json({ data: [{ id: key }] }));
  await assert.rejects(f.client.listModels(), (error: unknown) =>
    error instanceof Error && !error.message.includes(key) && /идентификатор/.test(error.message));
  const malformed = createLlmClient(f.settings, key, async () => Response.json({ data: [{ id: 1 }] }));
  try { await assert.rejects(malformed.listModels(), /идентификаторы/); }
  finally { await malformed.close(); }
});

test('JSON object mode adds its format instruction to missing messages without changing saved profiles or caller data', (t) => {
  const f = fixture(t);
  f.update((value) => { value.profiles.result_review.systemPrompt = 'Верни объект проверки.'; });
  const before = f.settings.snapshot();
  const messages = [{ role: 'system' as const, content: before.profiles.result_review.systemPrompt }, { role: 'user' as const, content: '{"mode":"aggregation"}' }];
  const original = structuredClone(messages);
  const first = buildChatRequest(before, messages, 'result_review');
  const normalized = first.messages as { role: 'system' | 'user'; content: string }[];
  assert.ok(normalized.some((message) => /\bjson\b/i.test(message.content)));
  assert.equal(normalized.length, 2);
  assert.equal(normalized[1]!.content, messages[1]!.content);
  assert.deepEqual(messages, original);
  assert.deepEqual(f.settings.snapshot(), before);
  assert.deepEqual(buildChatRequest(before, normalized, 'result_review'), first, 'normalization is idempotent');
  const userOnly = buildChatRequest(before, [{ role: 'user', content: 'Данные' }], 'result_review');
  assert.match((userOnly.messages as { content: string }[])[0]!.content, /JSON/);
  assert.throws(() => buildChatRequest(before, [], 'result_review'), /непустой/);
  const explicit = [{ role: 'system' as const, content: 'Верни json.' }, { role: 'user' as const, content: 'Данные' }];
  assert.deepEqual(buildChatRequest(before, explicit, 'result_review').messages, explicit);
  f.update((value) => { value.profiles.result_review.responseFormat = null; });
  assert.deepEqual(buildChatRequest(f.settings.snapshot(), messages, 'result_review').messages, messages);
});
