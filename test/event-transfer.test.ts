import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { scryptSync } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { openDatabase } from '../src/db/database.ts';
import { administrator, events, stages, participants, submissions, eventParticipants, eventResults, publishedStageResults, llmSettings, mailingSettings, mailingTemplates, mailings, stageResultJobs } from '../src/db/schema.ts';
import { createEventService } from '../src/modules/events/service.ts';
import { createLlmSettingsService } from '../src/modules/llm/settings.ts';
import { exportEventConfiguration } from '../src/event-config/export.ts';
import { importEventConfiguration, parseEventConfiguration } from '../src/event-config/import.ts';
import { buildApp } from '../src/app.ts';
import { readConfig } from '../src/config.ts';

const at = Date.UTC(2098, 0, 1);
function config() {
  const value = parseEventConfiguration(JSON.parse(readFileSync(new URL('../events/2027-community-edition.json', import.meta.url), 'utf8')));
  for (const key of ['startsAt', 'endsAt', 'publicationAt'] as const) value.event[key] = value.event[key].replace('2026-', '2099-');
  for (const stage of value.stages) { stage.opensAt = stage.opensAt.replace('2026-', '2099-'); stage.closesAt = stage.closesAt.replace('2026-', '2099-'); }
  return value;
}
async function fixture(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'event-transfer-')); const connection = openDatabase(dir);
  const report = await importEventConfiguration(connection.db, config(), () => at);
  t.after(() => { connection.close(); rmSync(dir, { recursive: true, force: true }); });
  return { ...connection, dir, report };
}

test('export whitelists portable settings and omits private records, jobs, recipients and credentials', async (t) => {
  const f = await fixture(t); const db = f.db;
  const person = db.insert(participants).values({ transport: 'telegram', externalUserId: 'PRIVATE_RECIPIENT', displayName: 'PRIVATE_NAME', registeredAt: at, lastActiveAt: at }).returning().get()!;
  db.insert(eventParticipants).values({ eventId: f.report.eventId, participantId: person.id, joinedAt: at }).run();
  db.insert(submissions).values({ stageId: f.report.stages[0]!.id, participantId: person.id, text: 'PRIVATE_ANSWER', confirmedAt: at }).run();
  db.insert(publishedStageResults).values({ stageId: f.report.stages[0]!.id, sourceHash: 'PRIVATE_HASH', full: { title: 'PRIVATE_GENERATION', parts: [] }, short: 'PRIVATE_RESULT', publishedAt: at, sourceCount: 1, meaningCount: 0 }).run();
  db.run(sql`UPDATE event_results SET work = '{"private":"PRIVATE_WORK"}', published = '{"private":"PRIVATE_FINAL"}' WHERE event_id = ${f.report.eventId}`);
  const settings = createLlmSettingsService(db, () => at); const { revision, updatedAt: _updated, ...input } = structuredClone(settings.snapshot());
  input.connection.baseUrl = 'https://PRIVATE_ENDPOINT.example'; input.profiles.event_generation.extraParameters = { custom: 'PRIVATE_TOKEN' }; input.processing.reviewMode = 'extended'; input.processing.batchTokenBudget = 19000; settings.update(input, revision);
  const data = exportEventConfiguration(db, f.report.eventId);
  assert.doesNotMatch(JSON.stringify(data), /PRIVATE_|participantId|channelIds|externalUserId|leaseOwner|sourceHash|connection|profiles/);
  assert.equal(data.formatVersion, 1); assert.equal(data.processing!.batchTokenBudget, 19000); assert.equal(data.reviewMode, 'extended');
  assert.equal(data.stages.length, 14); assert.equal(data.finalResult.instructions, config().finalResult.instructions); assert.equal(data.mailings.templates.length, 5);
});

test('export and import preserve UTC milliseconds, gapped order, all settings and inactive state', async (t) => {
  const source = await fixture(t); const db = source.db;
  db.run(sql`UPDATE stages SET position = 50 WHERE event_id = ${source.report.eventId} AND position = 14`);
  db.run(sql`UPDATE events SET starts_at = starts_at - 123, publication_at = publication_at + 789 WHERE id = ${source.report.eventId}`);
  const value = exportEventConfiguration(db, source.report.eventId);
  const dir = mkdtempSync(join(tmpdir(), 'event-transfer-target-')); const target = openDatabase(dir);
  try {
    const result = await importEventConfiguration(target.db, value, () => at);
    assert.equal(target.db.select().from(events).get()!.state, 'draft');
    assert.equal(target.db.select().from(events).get()!.publicationAt, Date.parse(value.event.publicationAt));
    assert.deepEqual(exportEventConfiguration(target.db, result.eventId), value);
    assert.deepEqual((await importEventConfiguration(target.db, value, () => at)).changes, []);
    assert.equal(target.db.select().from(stages).all().length, 14);
  } finally { target.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('empty events roundtrip and unknown, secret-bearing or invalid settings are rejected atomically', async (t) => {
  const f = await fixture(t); const eventsService = createEventService(f.db, () => at);
  const empty = eventsService.createEvent({ title: 'Empty', description: '', timezone: 'UTC', startsAt: at + 1000, endsAt: at + 2000, publicationAt: at + 3000, autoPublish: false });
  assert.deepEqual(exportEventConfiguration(f.db, empty.id).stages, []);
  for (const patch of [{ tokens: 'secret' }, { formatVersion: 999 }, { recipients: [1] }]) assert.throws(() => parseEventConfiguration({ ...config(), ...patch }));
  const bad = exportEventConfiguration(f.db, f.report.eventId); bad.processing!.maxAttempts = 0;
  const before = f.db.select().from(events).all();
  await assert.rejects(async () => await importEventConfiguration(f.db, bad, () => at)); assert.deepEqual(f.db.select().from(events).all(), before);
  const raw = config() as unknown as Record<string, unknown>;
  (raw.mailings as Record<string, unknown>).channelIds = [123]; assert.throws(() => parseEventConfiguration(raw), /поля/);
});

test('import resets an unstarted announced event to draft and rejects begun events and announcement history', async (t) => {
  const f = await fixture(t); const service = createEventService(f.db, () => at); service.announce(f.report.eventId);
  await importEventConfiguration(f.db, config(), () => at);
  assert.equal(service.event(f.report.eventId).state, 'draft');
  service.announce(f.report.eventId);
  f.db.insert(mailings).values({ kind: 'announcement', audience: 'announcements', eventId: f.report.eventId, stageId: null, text: 'History', directions: { telegram: false, vk: false, channelIds: [] }, createdAt: at }).run();
  await assert.rejects(async () => await importEventConfiguration(f.db, config(), () => at), /история рассылок/);
  assert.equal(service.event(f.report.eventId).state, 'announced');
  f.db.update(events).set({ state: 'active' }).where(eq(events.id, f.report.eventId)).run();
  await assert.rejects(async () => await importEventConfiguration(f.db, config(), () => at), /Начавшееся/);
});

async function httpFixture(t: Parameters<typeof fixture>[0]) {
  const f = await fixture(t); const password = 'transfer-test-password';
  f.db.insert(administrator).values({ id: 1, username: 'admin', salt: 'transfer-test', passwordHash: scryptSync(password, 'transfer-test', 64).toString('hex'), mustChangePassword: false }).run();
  const app = buildApp(readConfig({ DATA_DIR: f.dir, LOG_LEVEL: 'silent' }));
  t.after(async () => { await app.close(); });
  async function login() {
    const page = await app.inject('/admin/login'); let cookie = String(page.headers['set-cookie']).split(';')[0]!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.body)![1]!;
    const auth = await app.inject({ method: 'POST', url: '/admin/login', headers: { cookie }, payload: { username: 'admin', password, csrf } });
    cookie = String(auth.headers['set-cookie']).split(';')[0]!;
    const form = await app.inject({ url: '/admin/events/import', headers: { cookie } });
    return { cookie, csrf: /name="csrf" value="([^"]+)"/.exec(form.body)![1]! };
  }
  return { ...f, app, login };
}

test('admin export requires auth and downloads JSON; preview writes nothing; apply requires CSRF and confirmation', async (t) => {
  const f = await httpFixture(t); const { cookie, csrf } = await f.login();
  const exportUrl = '/admin/events/' + f.report.eventId + '/export';
  assert.equal((await f.app.inject(exportUrl)).headers.location, '/admin/login');
  const exported = await f.app.inject({ url: exportUrl, headers: { cookie } }); assert.equal(exported.statusCode, 200);
  assert.match(String(exported.headers['content-disposition']), /attachment.*\.json/); assert.equal(JSON.parse(exported.body).formatVersion, 1);
  const value = JSON.parse(exported.body); value.event.slug = 'new-transfer'; value.event.title = '<script>transferAttack()</script>';
  const post = (url: string, payload: Record<string, unknown>) => f.app.inject({ method: 'POST', url, headers: { cookie }, payload });
  assert.equal((await post('/admin/events/import/preview', { config: JSON.stringify(value) })).statusCode, 403);
  const before = f.db.select().from(events).all(); const llmBefore = f.db.select().from(llmSettings).get();
  const preview = await post('/admin/events/import/preview', { config: JSON.stringify(value), csrf }); assert.equal(preview.statusCode, 200, preview.body);
  assert.match(preview.body, /&lt;script&gt;transferAttack/); assert.doesNotMatch(preview.body, /<script>transferAttack/);
  assert.deepEqual(f.db.select().from(events).all(), before); assert.deepEqual(f.db.select().from(llmSettings).get(), llmBefore);
  const previewToken = /name="previewToken" value="([^"]+)"/.exec(preview.body)![1]!;
  assert.equal((await post('/admin/events/import/apply', { csrf, previewToken })).statusCode, 400);
  assert.equal((await post('/admin/events/import/apply', { csrf, previewToken, confirmation: 'import', config: '{"event":{"slug":"attacker"}}' })).statusCode, 302);
  assert.equal(f.db.select().from(events).where(eq(events.slug, 'new-transfer')).get()!.state, 'draft');
  assert.equal(f.db.select().from(events).where(eq(events.slug, 'attacker')).get(), undefined);
  assert.equal((await post('/admin/events/import/apply', { csrf, previewToken, confirmation: 'import' })).statusCode, 400);
  assert.equal(f.db.select().from(mailings).all().length, 0); assert.equal(f.db.select().from(stageResultJobs).all().length, 0);
});

test('preview is session-bound, cannot apply tampered config, and rejects stale global settings', async (t) => {
  const f = await httpFixture(t); const first = await f.login(); const second = await f.login();
  const value = exportEventConfiguration(f.db, f.report.eventId); value.event.slug = 'owned-preview';
  const preview = await f.app.inject({ method: 'POST', url: '/admin/events/import/preview', headers: { cookie: first.cookie }, payload: { csrf: first.csrf, config: JSON.stringify(value) } });
  const key = /name="previewToken" value="([^"]+)"/.exec(preview.body)![1]!;
  const other = await f.app.inject({ method: 'POST', url: '/admin/events/import/apply', headers: { cookie: second.cookie }, payload: { csrf: second.csrf, previewToken: key, confirmation: 'import' } }); assert.equal(other.statusCode, 400);
  f.db.update(mailingTemplates).set({ body: 'Changed after preview' }).where(eq(mailingTemplates.key, 'announcement')).run();
  const stale = await f.app.inject({ method: 'POST', url: '/admin/events/import/apply', headers: { cookie: first.cookie }, payload: { csrf: first.csrf, previewToken: key, confirmation: 'import', config: '{}' } });
  assert.equal(stale.statusCode, 400); assert.match(stale.body, /изменились после предпросмотра/);
  assert.equal(f.db.select().from(events).where(eq(events.slug, value.event.slug)).get(), undefined);
});

test('HTTP reports invalid format, excessive size and protected events without storing uploads', async (t) => {
  const f = await httpFixture(t); const { cookie, csrf } = await f.login();
  for (const content of ['{', JSON.stringify({ ...config(), state: 'active' }), 'x'.repeat(256 * 1024 + 1)]) {
    const response = await f.app.inject({ method: 'POST', url: '/admin/events/import/preview', headers: { cookie }, payload: { csrf, config: content } }); assert.equal(response.statusCode, 400);
  }
  f.db.update(events).set({ state: 'completed' }).where(eq(events.id, f.report.eventId)).run();
  const response = await f.app.inject({ method: 'POST', url: '/admin/events/import/preview', headers: { cookie }, payload: { csrf, config: JSON.stringify(config()) } });
  assert.equal(response.statusCode, 400); assert.match(response.body, /Начавшееся/);
});


test('expired previews cannot be applied', async (t) => {
  const f = await httpFixture(t); const { cookie, csrf } = await f.login();
  const value = exportEventConfiguration(f.db, f.report.eventId); value.event.slug = 'expired-preview';
  const preview = await f.app.inject({ method: 'POST', url: '/admin/events/import/preview', headers: { cookie }, payload: { csrf, config: JSON.stringify(value) } });
  const key = /name="previewToken" value="([^"]+)"/.exec(preview.body)![1]!;
  const later = Date.now() + 11 * 60000;
  t.mock.method(Date, 'now', () => later);
  const response = await f.app.inject({ method: 'POST', url: '/admin/events/import/apply', headers: { cookie }, payload: { csrf, previewToken: key, confirmation: 'import' } });
  assert.equal(response.statusCode, 400);
  assert.equal(f.db.select().from(events).where(eq(events.slug, value.event.slug)).get(), undefined);
});
