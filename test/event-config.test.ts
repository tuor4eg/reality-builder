import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { eq } from 'drizzle-orm';
import { openDatabase } from '../src/db/database.ts';
import { events, stages, participants, submissions, stageResultJobs, publishedStageResults, mailings, mailingDeliveries, eventResults, llmSettings } from '../src/db/schema.ts';
import { createEventService } from '../src/modules/events/service.ts';
import { createLlmSettingsService } from '../src/modules/llm/settings.ts';
import { importEventConfiguration, parseEventConfiguration } from '../src/event-config/import.ts';
import { openConfigurationPreview } from '../src/event-config/preview.ts';
import { utcTime } from '../src/modules/events/time.ts';

const now = Date.UTC(2026, 11, 1);
function config() { return parseEventConfiguration(JSON.parse(readFileSync(new URL('../events/2027-community-edition.json', import.meta.url), 'utf8'))); }
function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'event-config-'));
  const connection = openDatabase(dir);
  t.after(() => { connection.close(); rmSync(dir, { recursive: true, force: true }); });
  return { ...connection, dir };
}

test('creates the real configuration as a draft with all 14 stages, correct Moscow times and disabled delivery', async (t) => {
  const f = fixture(t); const input = config();
  const result = await importEventConfiguration(f.db, input, () => now);
  assert.equal(result.created, true); assert.equal(result.stages.length, 14);
  const event = f.db.select().from(events).get()!;
  assert.equal(event.slug, '2027-community-edition'); assert.equal(event.state, 'draft');
  assert.equal(new Date(event.startsAt).toISOString(), '2026-12-17T07:00:00.000Z');
  assert.equal(new Date(event.endsAt).toISOString(), '2026-12-31T06:30:00.000Z');
  assert.equal(new Date(event.publicationAt).toISOString(), '2026-12-31T15:00:00.000Z');
  for (const [index, stage] of f.db.select().from(stages).all().entries()) {
    assert.equal(stage.position, index + 1); assert.equal(stage.state, 'pending'); assert.equal(stage.maxLength, 150);
    assert.equal(stage.closesAt - stage.opensAt, 23.5 * 3600000);
    assert.equal(stage.opensAt, event.startsAt + index * 86400000);
    assert.equal(stage.task, input.stages[index]!.task); assert.equal(stage.example, input.stages[index]!.example);
    assert.ok(stage.description.length > 50); assert.equal(stage.autoPublish, null);
  }
  assert.equal(createLlmSettingsService(f.db).snapshot().processing.reviewMode, 'standard');
  const final = f.db.select().from(eventResults).get()!;
  assert.ok(final.instructions.includes('новогодним')); assert.equal(final.autoPublish, false); assert.equal(final.work, null);
  for (const table of [submissions, stageResultJobs, publishedStageResults, mailings, mailingDeliveries]) assert.equal(f.db.select().from(table).all().length, 0);
  assert.match(event.generationInstructions, /Пиши лаконично, в формате настоящего changelog/);
});

test('identical repeated import is a no-op preserving IDs, timestamps, custom connection and model settings', async (t) => {
  const f = fixture(t); const settings = createLlmSettingsService(f.db, () => now);
  const { revision, updatedAt: _updated, ...value } = structuredClone(settings.snapshot());
  value.profiles.stage_generation.model = 'custom-model'; value.connection.enabled = true;
  settings.update(value, revision);
  const first = await importEventConfiguration(f.db, config(), () => now);
  const before = f.db.select().from(events).all(); const stageBefore = f.db.select().from(stages).all();
  const second = await importEventConfiguration(f.db, config(), () => now + 1000);
  assert.deepEqual(second.changes, []); assert.equal(second.created, false); assert.equal(second.eventId, first.eventId);
  assert.deepEqual(f.db.select().from(events).all(), before); assert.deepEqual(f.db.select().from(stages).all(), stageBefore);
  assert.equal(settings.snapshot().profiles.stage_generation.model, 'custom-model'); assert.equal(settings.snapshot().connection.enabled, true);
});

test('updates future content and shifts schedule in both directions without replacing stages', async (t) => {
  const f = fixture(t); const original = config(); const first = await importEventConfiguration(f.db, original, () => now);
  const next = structuredClone(original); next.event.description += '\nНовая редакция.'; next.stages[0]!.task = 'Изменённое задание';
  const shift = (value: string) => new Date(Date.parse(value + 'Z') + 86400000).toISOString().slice(0, 16);
  next.event.startsAt = shift(next.event.startsAt); next.event.endsAt = shift(next.event.endsAt); next.event.publicationAt = shift(next.event.publicationAt);
  for (const stage of next.stages) { stage.opensAt = shift(stage.opensAt); stage.closesAt = shift(stage.closesAt); }
  await importEventConfiguration(f.db, next, () => now);
  assert.deepEqual(f.db.select().from(stages).all().map((stage) => stage.id), first.stages.map((stage) => stage.id));
  assert.equal(f.db.select().from(stages).get()!.task, 'Изменённое задание');
  await importEventConfiguration(f.db, original, () => now);
  assert.equal(f.db.select().from(events).get()!.startsAt, utcTime(original.event.startsAt, 'Europe/Moscow'));
});

test('rejects changes after start, removals and history-bearing events without overwriting data', async (t) => {
  const f = fixture(t); const initial = config(); const report = await importEventConfiguration(f.db, initial, () => now);
  const changed = structuredClone(initial); changed.stages[0]!.title += ' новое';
  await assert.rejects(async () => await importEventConfiguration(f.db, changed, () => Date.UTC(2026, 11, 18)), /будущее|Начавшееся/);
  const fewer = structuredClone(initial); fewer.stages.pop();
  await assert.rejects(async () => await importEventConfiguration(f.db, fewer, () => now), /Удаление этапов/);
  const participant = f.db.insert(participants).values({ transport: 'test', externalUserId: 'private-test', registeredAt: now, lastActiveAt: now }).returning().get()!;
  f.db.insert(submissions).values({ stageId: report.stages[0]!.id, participantId: participant.id, text: 'Не переписывать', confirmedAt: now }).run();
  await assert.rejects(async () => await importEventConfiguration(f.db, changed, () => now), /есть ответы или результаты/);
  assert.equal(f.db.select().from(submissions).get()!.text, 'Не переписывать');
  assert.equal(f.db.select().from(stages).get()!.title, initial.stages[0]!.title);
});

test('invalid changes roll back the whole import including earlier stage updates and global settings', async (t) => {
  const f = fixture(t); await importEventConfiguration(f.db, config(), () => now);
  const before = f.db.select().from(stages).all(); const settings = f.db.select().from(llmSettings).get()!;
  const invalid = config(); invalid.stages[0]!.title = 'Не сохранять'; invalid.stages[13]!.maxLength = 0;
  invalid.mailings.templates[0]!.body = 'Не сохранять';
  await assert.rejects(async () => await importEventConfiguration(f.db, invalid, () => now), /Лимит ответа/);
  assert.deepEqual(f.db.select().from(stages).all(), before); assert.deepEqual(f.db.select().from(llmSettings).get(), settings);
});

test('preview simulates services on an in-memory copy, preserves an existing database and never creates a missing DATA_DIR', async (t) => {
  const f = fixture(t);
  const existing = createEventService(f.db, () => now).createEvent({ title: 'Существующее тестовое событие', description: 'Не удалять', timezone: 'UTC', startsAt: now + 1000, endsAt: now + 2000, publicationAt: now + 3000, autoPublish: false });
  const before = f.db.select().from(events).all();
  const preview = openConfigurationPreview(f.dir);
  try { const report = await importEventConfiguration(preview.db, config(), () => now); assert.equal(report.created, true); assert.equal(report.stages.length, 14); } finally { preview.close(); }
  assert.deepEqual(f.db.select().from(events).all(), before); assert.equal(f.db.select().from(events).get()!.id, existing.id);
  assert.equal(f.db.select().from(stages).all().length, 0);
  const missing = join(f.dir, 'does-not-exist'); const empty = openConfigurationPreview(missing);
  try { assert.equal((await importEventConfiguration(empty.db, config(), () => now)).stages.length, 14); } finally { empty.close(); }
  assert.equal(existsSync(missing), false);
});

test('CLI dry-run and apply are idempotent and do not enqueue generation or delivery', async (t) => {
  const f = fixture(t); const target = join(f.dir, 'cli');
  const future = config();
  for (const key of ['startsAt', 'endsAt', 'publicationAt'] as const) future.event[key] = future.event[key].replace('2026-', '2099-');
  for (const stage of future.stages) { stage.opensAt = stage.opensAt.replace('2026-', '2099-'); stage.closesAt = stage.closesAt.replace('2026-', '2099-'); }
  const configPath = join(f.dir, 'future.json'); writeFileSync(configPath, JSON.stringify(future));
  const run = async (flag: string) => (await promisify(execFile)(process.execPath, ['src/event-config/cli.ts', '--config', configPath, '--data-dir', target, flag], { encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined, LLM_API_KEY: '', TELEGRAM_BOT_TOKEN: '', VK_BOT_TOKEN: '' } })).stdout;
  await run('--dry-run'); assert.equal(existsSync(target), false);
  await run('--apply'); await run('--apply');
  const result = openDatabase(target);
  try { assert.equal(result.db.select().from(events).get()!.state, 'draft'); assert.equal(result.db.select().from(stages).all().length, 14); assert.equal(result.db.select().from(mailings).all().length, 0); } finally { result.close(); }
});

test('rejects malformed configuration instead of silently normalizing delivery flags and unknown variables', async () => {
  const invalid = config(); (invalid.mailings.policy.finalResult as unknown as Record<string, unknown>).telegram = 'true';
  assert.throws(() => parseEventConfiguration(invalid), /направления/);
  const template = config(); template.mailings.templates[0]!.body = '{unknownVariable}';
  assert.throws(() => parseEventConfiguration(template), /Неизвестная переменная/);
});
