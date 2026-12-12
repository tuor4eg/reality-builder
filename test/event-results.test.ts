import { scryptSync } from 'node:crypto';
import { buildApp } from '../src/app.ts';
import { readConfig } from '../src/config.ts';
import assert from 'node:assert/strict';
import BetterSqlite3 from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { mkdtempSync, rmSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { openDatabase } from '../src/db/database.ts';
import { administrator, eventResults, events as eventTable, participants, eventParticipants, submissions, publishedStageResults, mailings as mailingTable } from '../src/db/schema.ts';
import { createEventService } from '../src/modules/events/service.ts';
import { createParticipantService } from '../src/modules/participants/service.ts';
import { createLlmSettingsService } from '../src/modules/llm/settings.ts';
import { createLlmClient } from '../src/modules/llm/client.ts';
import { createEventResultService, parseEventFinal } from '../src/modules/results/event-result.ts';
import { createMailingService } from '../src/modules/mailings/service.ts';
import { createPublicService } from '../src/modules/public/service.ts';
import { createPublicSettings } from '../src/modules/public/settings.ts';
import { createSubmissionService } from '../src/modules/submissions/service.ts';

const final = { title: 'Общий мир', introduction: 'Участники предложили разные пути.', sections: [{ title: 'Ритмы', text: 'Тишина соседствует с шумными праздниками; необычный сад связывает их.' }], conclusion: 'Различия сохранены.', short: 'Тишина, праздники и необычный сад.' };
function fixture(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'event-final-'));
  let connection = openDatabase(dir);
  let now = Date.UTC(2035, 0, 1);
  const base = now;
  let settings = createLlmSettingsService(connection.db, () => now);
  const snapshot = structuredClone(settings.snapshot());
  snapshot.connection.enabled = true; snapshot.connection.retries = 0;
  snapshot.processing.retryDelayMs = 0; snapshot.processing.maxAttempts = 2;
  for (const [name, profile] of Object.entries(snapshot.profiles)) { profile.model = name; profile.maxOutputTokens = 128; }
  const { revision, updatedAt: _updated, ...input } = snapshot;
  settings.update(input, revision);
  const calls: { profile: string; payload: Record<string, unknown> }[] = [];
  let respond: (profile: string, payload: Record<string, unknown>) => unknown | Promise<unknown> = (profile) => profile === 'event_generation' ? final : profile === 'summarization' ? { summary: 'Тишина, шумные праздники, необычный сад.' } : { violations: [], editorialNotes: ['Можно изменить ритм текста.'] };
  const fetcher: typeof fetch = async (_url, init) => {
    const request = JSON.parse(String(init!.body));
    const payload = JSON.parse(request.messages[1].content);
    calls.push({ profile: request.model, payload });
    const output = await respond(request.model, payload);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }] });
  };
  let client = createLlmClient(settings, 'offline-test-key', fetcher);
  let events = createEventService(connection.db, () => now);
  const event = events.createEvent({ title: 'Событие', description: 'Общий мир', timezone: 'UTC', startsAt: base + 1000, endsAt: base + 5000, publicationAt: base + 8000, autoPublish: false });
  const first = events.saveStage(event.id, { title: 'Первый', description: '', task: 'Предложите ритм', example: null, maxLength: 150, opensAt: base + 1000, closesAt: base + 3000, autoPublish: false });
  const second = events.saveStage(event.id, { title: 'Второй', description: '', task: 'Предложите место', example: null, maxLength: 150, opensAt: base + 3000, closesAt: base + 5000, autoPublish: false });
  events.announce(event.id);
  const members = createParticipantService(connection.db, events, () => now);
  for (let index = 0; index < 3; index++) {
    const participant = connection.db.insert(participants).values({ transport: 'telegram', externalUserId: 'private-id-' + index, displayName: 'Private Person ' + index, registeredAt: now, lastActiveAt: now }).returning().get()!;
    connection.db.insert(eventParticipants).values({ eventId: event.id, participantId: participant.id, joinedAt: now }).run();
    if (index < 2) connection.db.insert(submissions).values({ stageId: first.id, participantId: participant.id, text: 'PRIVATE RAW ANSWER ' + index, confirmedAt: base + 1000 }).run();
  }
  const mailings = createMailingService(connection.db, events, members, { channels: () => [], running: () => false, participateUrl: () => '', async sendDirect() { throw new Error('Must not send'); }, async sendChannel() { throw new Error('Must not send'); } }, () => 'https://public.example', () => now);
  mailings.savePolicy(event.id, { announcement: { telegram: false, vk: false, channels: false }, stageOpen: { telegram: false, vk: false, channels: false }, stageResult: { telegram: false, vk: false, channels: false }, finalResult: { telegram: true, vk: false, channels: false } });
  let service = createEventResultService(connection.db, settings, client, (id, summary) => { mailings.scheduleFinalResult(id, summary); }, () => now);
  t.after(async () => { await client.close(); connection.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, base, event, first, second, calls, events, settings, members,
    get db() { return connection.db; }, get service() { return service; },
    at(offset: number) { now = base + offset; events.reconcile(); },
    respond(handler: typeof respond) { respond = handler; },
    update(change: (value: typeof snapshot) => void) { const value = structuredClone(settings.snapshot()); change(value); const { revision, updatedAt: _updated, ...input } = value; settings.update(input, revision); },
    current() { return service.initialize(event.id); },
    async restart() {
      await client.close(); connection.close(); connection = openDatabase(dir);
      settings = createLlmSettingsService(connection.db, () => now); events = createEventService(connection.db, () => now);
      client = createLlmClient(settings, 'offline-test-key', fetcher);
      service = createEventResultService(connection.db, settings, client, () => {}, () => now);
    },
    publishStage(stageId: number, content = 'Тишина, шумные праздники и необычный сад') {
      connection.db.insert(publishedStageResults).values({ stageId, sourceHash: 'published', full: { title: 'Опубликованный результат', parts: [{ title: 'Идеи', items: [{ id: 'internal-item', text: content, meaningIds: ['internal-meaning'] }] }] }, short: 'Промежуточный итог', sourceCount: 2, meaningCount: 3, publishedAt: now }).onConflictDoUpdate({ target: publishedStageResults.stageId, set: { full: { title: 'Новый результат', parts: [{ title: 'Идеи', items: [{ id: 'internal-new', text: content, meaningIds: [] }] }] } } }).run();
    },
  };
}

test('final waits for every published stage; snapshot contains ordered public text and anonymous counts', async (t) => {
  const f = fixture(t);
  f.at(5000); f.publishStage(f.first.id);
  f.service.discover();
  assert.match(f.service.readiness(f.event.id), /Второй/);
  assert.equal(f.current().work, null);
  assert.throws(() => f.service.enqueue(f.event.id, f.current().revision), /Ожидание публикации/);
  f.publishStage(f.second.id);
  f.service.discover();
  const work = f.current().work!;
  assert.deepEqual(work.source.statistics, { participants: 3, contributors: 2, acceptedAnswers: 2, completedStages: 2 });
  assert.deepEqual(work.source.stages.map((stage) => stage.title), ['Первый', 'Второй']);
  assert.doesNotMatch(JSON.stringify(work.source), /PRIVATE|Private|private-id|internal-item|internal-meaning/);
  await f.service.runNext();
  assert.equal(f.current().state, 'draft');
  assert.equal(f.current().work!.checks[0]!.accepted, true);
  assert.deepEqual(f.calls.map((call) => call.profile), ['event_generation', 'result_review']);
  assert.doesNotMatch(JSON.stringify(f.calls), /PRIVATE|Private|private-id|internal-item|claim|sourceIds/);
});

test('publication is atomic, keeps old public final during regeneration and schedules only one mailing', async (t) => {
  const f = fixture(t); f.at(5000); f.publishStage(f.first.id); f.publishStage(f.second.id);
  await f.service.runNext();
  f.service.publish(f.event.id, f.current().revision);
  assert.equal(f.db.select().from(eventTable).where(eq(eventTable.id, f.event.id)).get()!.state, 'completed');
  assert.equal(f.db.select().from(mailingTable).all().length, 1);
  const before = f.service.published(f.event.id);
  f.service.enqueue(f.event.id, f.current().revision);
  assert.deepEqual(f.service.published(f.event.id), before);
  await f.service.runNext();
  f.service.edit(f.event.id, f.current().revision, { ...final, title: 'Новая версия' });
  assert.throws(() => f.service.publish(f.event.id, f.current().revision), /не готов/);
  await f.service.runNext(); f.service.publish(f.event.id, f.current().revision);
  assert.equal(f.service.published(f.event.id)!.result.title, 'Новая версия');
  assert.equal(f.db.select().from(mailingTable).all().length, 1);
  const publicService = createPublicService(f.events, f.members, createSubmissionService(f.db, f.members, f.events), createPublicSettings(f.db), f.service);
  const page = publicService.page(f.event.slug);
  assert.equal(page.event!.final!.result.title, 'Новая версия');
  assert.equal(page.event!.results.length, 2);
  assert.doesNotMatch(JSON.stringify(page), /operations|sourceHash|PRIVATE|instructions|checks/);
});

test('automatic publication requires checks and configured time; editorial notes do not block', async (t) => {
  const f = fixture(t); f.at(5000); f.publishStage(f.first.id); f.publishStage(f.second.id);
  f.service.configure(f.event.id, f.current().revision, 'Напиши образно', true, f.base + 8000);
  await f.service.runNext(); f.service.discover();
  assert.equal(f.service.published(f.event.id), null);
  f.at(8000); f.service.discover();
  assert.ok(f.service.published(f.event.id));
});

test('material review failures and stale sources block publication; manual edits are rechecked', async (t) => {
  const f = fixture(t); f.at(5000); f.publishStage(f.first.id); f.publishStage(f.second.id);
  f.respond((profile) => profile === 'event_generation' ? final : { violations: [{ code: 'privacy', message: 'Найдены личные данные', severity: 'material' }], editorialNotes: [] });
  await f.service.runNext();
  assert.equal(f.current().work!.checks[0]!.accepted, false);
  assert.throws(() => f.service.publish(f.event.id, f.current().revision), /проверки/);
  const oldRevision = f.current().revision;
  f.service.edit(f.event.id, oldRevision, final);
  assert.throws(() => f.service.edit(f.event.id, oldRevision, final), /изменился/);
  f.respond(() => ({ violations: [], editorialNotes: [] }));
  await f.service.runNext();
  f.publishStage(f.first.id, 'Существенно новый опубликованный текст');
  assert.throws(() => f.service.publish(f.event.id, f.current().revision), /Исходные данные изменились/);
});

test('expired lease and saved successful generation recover after reopening SQLite', async (t) => {
  const f = fixture(t); f.at(5000); f.publishStage(f.first.id); f.publishStage(f.second.id);
  let reviewAttempts = 0;
  f.respond((profile) => { if (profile === 'event_generation') return final; if (++reviewAttempts === 1) throw new Error('offline'); return { violations: [], editorialNotes: [] }; });
  await f.service.runNext();
  assert.equal(f.current().state, 'pending');
  assert.ok(Object.keys(f.current().work!.operations).length);
  f.db.update(eventResults).set({ state: 'generating', leaseOwner: 'dead-process', leaseUntil: f.base + 6000 }).where(eq(eventResults.eventId, f.event.id)).run();
  f.at(7000); await f.restart();
  await f.service.runNext();
  assert.equal(f.current().state, 'draft');
  assert.equal(f.calls.filter((call) => call.profile === 'event_generation').length, 1);
});

test('live lease prevents concurrent generation, editing and publication', async (t) => {
  const f = fixture(t); f.at(5000); f.publishStage(f.first.id); f.publishStage(f.second.id);
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const wait = new Promise<void>((resolve) => { release = resolve; });
  f.respond(async (profile) => { if (profile === 'event_generation') { entered(); await wait; return final; } return { violations: [], editorialNotes: [] }; });
  const running = f.service.runNext(); await ready;
  assert.equal(await f.service.runNext(), false);
  assert.throws(() => f.service.enqueue(f.event.id, f.current().revision), /обрабатывается/);
  assert.throws(() => f.service.edit(f.event.id, f.current().revision, final), /обрабатывается/);
  release(); await running;
  assert.equal(f.current().state, 'draft');
});

test('over-budget indivisible inputs fail explicitly without sending or truncating data', async (t) => {
  const f = fixture(t); f.at(5000); f.publishStage(f.first.id, 'x'.repeat(20000)); f.publishStage(f.second.id);
  f.update((value) => { value.processing.batchTokenBudget = 5000; });
  await f.service.runNext();
  assert.equal(f.current().state, 'failed');
  assert.match(f.current().error!, /бюджет/);
  assert.equal(f.calls.length, 0);
  assert.ok(JSON.stringify(f.current().work!.source).includes('x'.repeat(20000)));
});

test('large published results use hierarchical summaries and general local reviews', async (t) => {
  const f = fixture(t); f.at(5000);
  // Many individually bounded units force batching instead of dropping a stage.
  for (const stageId of [f.first.id, f.second.id]) {
    f.publishStage(stageId);
    f.db.update(publishedStageResults).set({ full: { title: 'Большой итог', parts: [{ title: 'Темы', items: Array.from({ length: 30 }, (_, index) => ({ id: 'i' + index, text: ('Идея ' + index + ' ').repeat(50), meaningIds: [] })) }] } }).where(eq(publishedStageResults.stageId, stageId)).run();
  }
  f.update((value) => { value.processing.batchTokenBudget = 6000; value.processing.maxRequests = 100; });
  await f.service.runNext();
  assert.equal(f.current().state, 'draft', f.current().error ?? '');
  assert.ok(f.calls.some((call) => call.profile === 'summarization'));
  assert.ok(f.calls.some((call) => call.profile === 'result_review' && call.payload.scope === 'local'));
  assert.equal(f.current().work!.source.stages.length, 2);
});

test('structure validation rejects malformed finals and removes extra internal fields', () => {
  assert.throws(() => parseEventFinal({ ...final, sections: [] }, 10), /разделы/);
  assert.throws(() => parseEventFinal({ ...final, short: '' }, 10), /Пустой/);
  assert.deepEqual(parseEventFinal({ ...final, private: 'secret' }, 10), final);
});


test('admin and public HTTP render final safely, preserve navigation, require authentication, CSRF and revision', async (t) => {
  const f = fixture(t); f.at(5000); f.publishStage(f.first.id); f.publishStage(f.second.id);
  await f.service.runNext();
  f.service.edit(f.event.id, f.current().revision, { ...final, introduction: '<script>privateAttack()</script>' });
  await f.service.runNext(); f.service.publish(f.event.id, f.current().revision);
  f.update((value) => { value.connection.enabled = false; });
  f.db.insert(administrator).values({ id: 1, username: 'admin', salt: 'test-salt', passwordHash: scryptSync('test-password', 'test-salt', 64).toString('hex'), mustChangePassword: false }).run();
  const app = buildApp(readConfig({ DATA_DIR: f.dir, LOG_LEVEL: 'silent' }));
  try {
    const url = '/admin/events/' + f.event.id + '/result';
    assert.equal((await app.inject(url)).headers.location, '/admin/login');
    const login = await app.inject('/admin/login');
    let cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(login.body)![1]!;
    const auth = await app.inject({ method: 'POST', url: '/admin/login', headers: { cookie }, payload: { username: 'admin', password: 'test-password', csrf } });
    cookie = String(auth.headers['set-cookie']).split(';')[0]!;
    const page = await app.inject({ url, headers: { cookie } });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Предпросмотр/);
    assert.match(page.body, /&lt;script&gt;privateAttack/);
    const token = /name="csrf" value="([^"]+)"/.exec(page.body)![1]!;
    assert.equal((await app.inject({ method: 'POST', url, headers: { cookie }, payload: { action: 'generate' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url, headers: { cookie }, payload: { action: 'generate', csrf: token, revision: '0' } })).statusCode, 400);
    assert.match((await app.inject({ url: '/admin/events/' + f.event.id, headers: { cookie } })).body, /Финальный результат/);
    assert.equal((await app.inject({ url: '/admin/settings/llm/profiles/event_generation', headers: { cookie } })).statusCode, 200);
    const publicPage = await app.inject('/events/' + f.event.slug);
    assert.equal(publicPage.statusCode, 200);
    assert.match(publicPage.body, /&lt;script&gt;privateAttack/);
    assert.doesNotMatch(publicPage.body, /<script>privateAttack|PRIVATE RAW|Private Person|operations|sourceHash|Место для будущего/);
    assert.ok(publicPage.body.indexOf('id="final-result"') < publicPage.body.indexOf('id="stage-results"'));
    assert.match(publicPage.body, /href="#stage-results"/);
    assert.match(publicPage.body, /С принятыми ответами: 2/);
  } finally { await app.close(); }
});


test('migration upgrades an existing database while preserving published stage data and custom LLM profiles', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'event-final-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const migrations = join(dir, 'legacy-migrations');
  cpSync(new URL('../drizzle/', import.meta.url), migrations, { recursive: true });
  const journalPath = join(migrations, 'meta/_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
  journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 13);
  writeFileSync(journalPath, JSON.stringify(journal));
  const sqlite = new BetterSqlite3(join(dir, 'reality-builder.sqlite'));
  const legacy = drizzle(sqlite);
  migrate(legacy, { migrationsFolder: migrations });
  const now = Date.UTC(2035, 0, 1);
  // Populate the historical schema with historical SQL, not today's service projection.
  sqlite.prepare(`INSERT INTO events (id, slug, title, description, timezone, starts_at, ends_at, publication_at, auto_publish, created_at, updated_at)
    VALUES (1, 'legacy', 'Существующее событие', 'Данные сохраняются', 'UTC', ?, ?, ?, 0, ?, ?)`)
    .run(now + 1000, now + 5000, now + 6000, now, now);
  sqlite.prepare(`INSERT INTO stages (id, event_id, position, title, description, task, max_length, opens_at, closes_at, auto_publish, created_at, updated_at)
    VALUES (1, 1, 1, 'Этап', '', 'Задание', 150, ?, ?, 0, ?, ?)`)
    .run(now + 1000, now + 5000, now, now);
  const stage = { id: 1 };
  legacy.insert(publishedStageResults).values({ stageId: stage.id, full: { title: 'Сохранённый результат', parts: [] }, sourceHash: 'old', short: 'Сохранённое резюме', publishedAt: now, sourceCount: 0, meaningCount: 0 }).run();
  // Old installations contain five profiles. Preserve their custom values during backfill.
  const settings = createLlmSettingsService(legacy, () => now);
  const profiles = structuredClone(settings.snapshot().profiles) as Partial<ReturnType<typeof settings.snapshot>['profiles']>;
  delete profiles.event_generation;
  profiles.stage_generation!.systemPrompt = 'Сохранённый пользовательский промпт';
  sqlite.prepare('UPDATE llm_settings SET profiles = ?').run(JSON.stringify(profiles));
  sqlite.close();
  const upgraded = openDatabase(dir);
  try {
    assert.equal(upgraded.db.select().from(publishedStageResults).get()!.short, 'Сохранённое резюме');
    const next = createLlmSettingsService(upgraded.db, () => now).snapshot();
    assert.equal(next.profiles.stage_generation.systemPrompt, 'Сохранённый пользовательский промпт');
    assert.ok(next.profiles.event_generation.systemPrompt.includes('итоговое произведение'));
    assert.equal(upgraded.db.select().from(eventResults).all().length, 0);
  } finally { upgraded.close(); }
});
