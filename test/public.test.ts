import assert from 'node:assert/strict';
import { scryptSync } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import Fastify from 'fastify';
import fastifyView from '@fastify/view';
import ejs from 'ejs';
import { eq } from 'drizzle-orm';
import { openDatabase } from '../src/db/database.ts';
import { events, stageResultJobs, participants, eventParticipants, submissions, publishedStageResults, administrator } from '../src/db/schema.ts';
import { createEventService } from '../src/modules/events/service.ts';
import { createParticipantService } from '../src/modules/participants/service.ts';
import { createSubmissionService } from '../src/modules/submissions/service.ts';
import { createPublicSettings } from '../src/modules/public/settings.ts';
import { createPublicService } from '../src/modules/public/service.ts';
import { publicRoutes } from '../src/modules/public/index.ts';
import { createLlmSettingsService } from '../src/modules/llm/settings.ts';
import { createResultStore } from '../src/modules/results/store.ts';
import { buildApp } from '../src/app.ts';
import { readConfig } from '../src/config.ts';

const base = Date.UTC(2035, 0, 1);
function fixture(t: { after: (fn: () => unknown) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'reality-public-'));
  const connection = openDatabase(dir);
  let now = base;
  const lifecycle = createEventService(connection.db, () => now);
  const members = createParticipantService(connection.db, lifecycle, () => now);
  const answers = createSubmissionService(connection.db, members, lifecycle, () => now);
  const settings = createPublicSettings(connection.db);
  const service = createPublicService(lifecycle, members, answers, settings);
  const app = Fastify();
  app.register(fastifyView, { engine: { ejs }, root: join(process.cwd(), 'templates') });
  app.register(publicRoutes, { service, publicationsDir: join(dir, 'publications') });
  t.after(async () => { await app.close(); connection.close(); rmSync(dir, { recursive: true, force: true }); });
  function seed(slug = 'public-event') {
    const owner = lifecycle.createEvent({ slug, title: 'Публичное событие', description: '<script>description-attack</script>', timezone: 'Europe/Moscow', startsAt: base + 1000, endsAt: base + 10000, publicationAt: base + 11000, autoPublish: false, reviewInstructions: 'PRIVATE-EVENT-PROMPT' });
    const first = lifecycle.saveStage(owner.id, { title: 'Первый этап', description: 'Stage description', task: '<b>Текущее задание</b>', example: null, maxLength: 150, opensAt: base + 1000, closesAt: base + 4000, autoPublish: false });
    const next = lifecycle.saveStage(owner.id, { title: 'FUTURE-TITLE', description: 'FUTURE-DESCRIPTION', task: 'FUTURE-TASK', example: 'FUTURE-EXAMPLE', maxLength: 150, opensAt: base + 4000, closesAt: base + 8000, autoPublish: false });
    return { owner, first, next };
  }
  return { dir, db: connection.db, lifecycle, settings, service, app, seed, at(offset: number) { now = base + offset; } };
}
function noSecrets(html: string) {
  for (const secret of ['FUTURE-TITLE', 'FUTURE-TASK', 'FUTURE-DESCRIPTION', 'FUTURE-EXAMPLE', 'PRIVATE-EVENT-PROMPT', 'PRIVATE-AUTHOR', 'PRIVATE-EXTERNAL', 'PRIVATE-SOURCE', 'PRIVATE-DRAFT', 'PRIVATE-PROCESSING', 'meaningIds', 'sourceIds']) assert.ok(!html.includes(secret), secret);
}

test('public routes show a neutral placeholder and return indistinguishable 404 for drafts and unknown slugs', async (t) => {
  const f = fixture(t);
  const { owner } = f.seed();
  f.db.update(events).set({ title: 'PRIVATE-DRAFT' }).where(eq(events.id, owner.id)).run();
  const home = await f.app.inject('/');
  assert.equal(home.statusCode, 200);
  assert.match(home.body, /Публичных событий пока нет/);
  noSecrets(home.body);
  const draft = await f.app.inject('/events/' + owner.slug);
  const absent = await f.app.inject('/events/missing');
  assert.equal(draft.statusCode, 404);
  assert.equal(absent.statusCode, 404);
  assert.equal(draft.body, absent.body);
  assert.equal((await f.app.inject('/events/' + owner.slug + '/state')).statusCode, 404);
});

test('announced, active, paused, between-stage, finalizing and completed states share the public template', async (t) => {
  const f = fixture(t);
  const { owner, first } = f.seed();
  f.lifecycle.announce(owner.id);
  let page = await f.app.inject('/');
  assert.match(page.body, /Скоро начало/);
  assert.ok(!page.body.includes('Текущее задание&lt;'));
  assert.ok(!page.body.includes('&lt;b&gt;Текущее задание'));
  noSecrets(page.body);
  f.at(2000);
  page = await f.app.inject('/events/' + owner.slug);
  assert.match(page.body, /Идёт событие/);
  assert.match(page.body, /&lt;b&gt;Текущее задание&lt;\/b&gt;/);
  assert.match(page.body, /Europe\/Moscow/);
  assert.ok(!page.body.includes('<script>description-attack'));
  noSecrets(page.body);
  f.lifecycle.setPaused(owner.id, true);
  page = await f.app.inject('/state');
  assert.match(page.body, /Событие приостановлено/);
  assert.match(page.body, /Приём ответов временно недоступен/);
  f.lifecycle.setPaused(owner.id, false);
  f.lifecycle.controlStage(first.id, 'close');
  page = await f.app.inject('/state');
  assert.match(page.body, /Сейчас нет открытого этапа/);
  noSecrets(page.body);
  f.at(10001);
  page = await f.app.inject('/');
  assert.match(page.body, /Подводим итоги/);
  f.db.update(events).set({ state: 'completed' }).where(eq(events.id, owner.id)).run();
  page = await f.app.inject('/');
  assert.match(page.body, /Событие завершено/);
  assert.match(page.body, /Итог события/);
});

test('home prefers a current public event and otherwise selects the latest completed event', async (t) => {
  const f = fixture(t);
  const older = f.seed('older').owner;
  const newer = f.seed('newer').owner;
  f.db.update(events).set({ state: 'completed', publicationAt: base - 500 }).where(eq(events.id, older.id)).run();
  f.db.update(events).set({ state: 'completed', publicationAt: base - 100 }).where(eq(events.id, newer.id)).run();
  assert.equal(f.service.page().event!.slug, 'newer');
  const current = f.seed('current').owner;
  f.lifecycle.announce(current.id);
  assert.equal(f.service.page().event!.slug, 'current');
  assert.equal(f.service.page('older').event!.slug, 'older');
});

test('published texts, counts and stable anchors update through escaped server fragments without private data', async (t) => {
  const f = fixture(t);
  const { owner, first } = f.seed();
  f.lifecycle.announce(owner.id);
  f.at(2000);
  const person = f.db.insert(participants).values({ transport: 'test', externalUserId: 'PRIVATE-EXTERNAL', displayName: 'PRIVATE-AUTHOR', registeredAt: base, lastActiveAt: base }).returning().get();
  f.db.insert(eventParticipants).values({ participantId: person.id, eventId: owner.id, joinedAt: base, notifications: false }).run();
  f.db.insert(submissions).values({ participantId: person.id, stageId: first.id, text: 'PRIVATE-SOURCE', confirmedAt: base, status: 'accepted' }).run();
  assert.equal(f.service.page().event!.participants, 1);
  assert.equal(f.service.page().event!.acceptedAnswers, 1);
  let fragment = await f.app.inject('/events/' + owner.slug + '/state');
  assert.match(fragment.body, /Опубликованных результатов пока нет/);
  f.lifecycle.controlStage(first.id, 'close');
  const store = createResultStore(f.db, createLlmSettingsService(f.db), () => base + 2500);
  store.enqueue(first.id, 'full');
  f.db.update(stageResultJobs).set({ error: 'PRIVATE-PROCESSING', state: 'failed' }).where(eq(stageResultJobs.stageId, first.id)).run();
  const unpublished = await f.app.inject('/events/' + owner.slug + '/state');
  assert.match(unpublished.body, /Опубликованных результатов пока нет/);
  noSecrets(unpublished.body);
  const full = { title: '<script>result-title</script>', parts: [{ title: 'Часть', introduction: '<img src=x onerror=alert(1)>', items: [{ id: 'PRIVATE-ITEM', text: '<b>Полный результат</b>', meaningIds: ['PRIVATE-MEANING'] }], conclusion: 'Заключение' }] };
  f.db.insert(publishedStageResults).values({ stageId: first.id, sourceHash: 'PRIVATE-HASH', full, short: 'PRIVATE-SHORT-NOT-REQUESTED', publishedAt: base + 2500, sourceCount: 1, meaningCount: 2 }).run();
  fragment = await f.app.inject('/events/' + owner.slug + '/state');
  assert.equal(fragment.statusCode, 200);
  assert.match(fragment.headers['cache-control']!, /no-store/);
  assert.equal(fragment.headers['x-robots-tag'], 'noindex');
  assert.ok(!fragment.body.includes('<html'));
  assert.match(fragment.body, new RegExp('id="stage-' + first.id + '"'));
  assert.match(fragment.body, /&lt;b&gt;Полный результат&lt;\/b&gt;/);
  assert.ok(!fragment.body.includes('<img src=x'));
  assert.ok(!fragment.body.includes('PRIVATE-MEANING'));
  assert.ok(!fragment.body.includes('PRIVATE-ITEM'));
  noSecrets(fragment.body);
  const fullPage = await f.app.inject('/events/' + owner.slug);
  assert.ok(fullPage.body.includes(fragment.body));
  assert.match(fullPage.headers['content-security-policy']!, /connect-src 'self'/);
});

test('transport settings validate URLs, preserve order and availability, and produce canonical Open Graph metadata', async (t) => {
  const f = fixture(t);
  f.lifecycle.announce(f.seed().owner.id);
  f.settings.save(45, 'https://public.example');
  f.settings.saveLink({ name: 'Второй', url: 'https://example.com/two', position: 2, enabled: true });
  f.settings.saveLink({ name: '<img onerror=alert(1)>', url: 'https://example.com/one?a=1&b=2', position: 1, enabled: true });
  f.settings.saveLink({ name: 'HIDDEN-TRANSPORT', url: 'https://example.com/hidden', position: 0, enabled: false });
  const page = await f.app.inject('/');
  assert.match(page.body, /data-refresh-seconds="45"/);
  assert.match(page.body, /rel="canonical" href="https:\/\/public.example\/events\/public-event"/);
  assert.match(page.body, /property="og:title"/);
  assert.ok(page.body.indexOf('https://example.com/one') < page.body.indexOf('https://example.com/two'));
  assert.ok(!page.body.includes('HIDDEN-TRANSPORT'));
  assert.match(page.body, /&lt;img onerror=alert\(1\)&gt;/);
  for (const url of ['javascript:alert(1)', 'data:text/html,test', 'https://user:password@example.com']) {
    assert.throws(() => f.settings.saveLink({ name: 'bad', url, position: 0, enabled: true }));
  }
  assert.throws(() => f.settings.save(1, ''));
  assert.throws(() => f.settings.save(30, 'https://example.com/path'));
  const reopened = openDatabase(f.dir);
  try { assert.equal(createPublicSettings(reopened.db).get().refreshSeconds, 45); assert.equal(createPublicSettings(reopened.db).links().length, 3); }
  finally { reopened.close(); }
});

test('public settings HTTP forms require admin authentication and CSRF and support editing and deleting links', async (t) => {
  const f = fixture(t);
  const password = 'public-admin-test-password';
  f.db.insert(administrator).values({ id: 1, username: 'admin', salt: 'test', passwordHash: scryptSync(password, 'test', 64).toString('hex'), mustChangePassword: false }).run();
  const app = buildApp(readConfig({ DATA_DIR: f.dir, LOG_LEVEL: 'silent' }));
  try {
    const url = '/admin/settings/public';
    assert.equal((await app.inject(url)).headers.location, '/admin/login');
    const login = await app.inject('/admin/login');
    let cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(login.body)![1]!;
    const auth = await app.inject({ method: 'POST', url: '/admin/login', headers: { cookie }, payload: { username: 'admin', password, csrf } });
    cookie = String(auth.headers['set-cookie']).split(';')[0]!;
    const page = await app.inject({ url, headers: { cookie } });
    assert.equal(page.statusCode, 200);
    const token = /name="csrf" value="([^"]+)"/.exec(page.body)![1]!;
    assert.equal((await app.inject({ method: 'POST', url, headers: { cookie }, payload: { action: 'add' } })).statusCode, 403);
    const post = (payload: Record<string, string>) => app.inject({ method: 'POST', url, headers: { cookie }, payload: { ...payload, csrf: token } });
    assert.equal((await post({ action: 'add', name: 'Участие', url: 'https://example.com', position: '1', enabled: 'on' })).statusCode, 302);
    const id = String(f.settings.links()[0]!.id);
    assert.equal((await post({ action: 'save', id, name: 'Переименовано', url: 'https://example.com/new', position: '2' })).statusCode, 302);
    assert.equal(f.settings.links()[0]!.enabled, false);
    assert.equal((await post({ action: 'settings', siteUrl: 'https://public.example', refreshSeconds: '60' })).statusCode, 302);
    assert.equal((await post({ action: 'add', name: 'Invalid', url: 'javascript:alert(1)', position: '1' })).statusCode, 400);
    assert.equal((await post({ action: 'delete', id })).statusCode, 302);
    assert.equal(f.settings.links().length, 0);
  } finally { await app.close(); }
});

test('browser refresh schedules 30 seconds, replaces only the public fragment, updates SEO and retries failures', async () => {
  const source = readFileSync(join(process.cwd(), 'assets/scripts/public-event.js'), 'utf8');
  interface Fragment { outerHTML: string; dataset: Record<string, string>; replaceWith(next: Fragment): void }
  let fragment: Fragment = { outerHTML: 'old', dataset: { refreshSeconds: '30' }, replaceWith(next: Fragment) { fragment = next; } };
  const next = { ...fragment, outerHTML: 'new', dataset: { refreshSeconds: '45', title: 'New title', description: 'New description', canonical: '/events/new', absoluteUrl: 'https://example.com/events/new' } };
  const nodes = new Map<string, Record<string, unknown>>();
  const page = { querySelector: () => fragment };
  const status = { textContent: '' };
  const timers: { callback: () => unknown; delay: number }[] = [];
  const listeners: Record<string, () => unknown> = {};
  let fail = false;
  let fetches = 0;
  const document = { hidden: false, title: '', querySelector(selector: string) { if (selector === '[data-public-page]') return page; if (selector === '[data-refresh-status]') return status; if (!nodes.has(selector)) nodes.set(selector, {}); return nodes.get(selector); }, importNode: (value: unknown) => value, addEventListener(name: string, fn: () => unknown) { listeners[name] = fn; } };
  runInNewContext(source, {
    document, location: { pathname: '/' }, window: { addEventListener(name: string, fn: () => unknown) { listeners[name] = fn; } }, AbortController,
    setTimeout(callback: () => unknown, delay: number) { timers.push({ callback, delay }); return timers.length; }, clearTimeout() {},
    DOMParser: class { parseFromString() { return { querySelector: () => next }; } },
    fetch: async (url: string, options: RequestInit) => { fetches++; assert.equal(url, '/state'); assert.equal(options.cache, 'no-store'); if (fail) throw new Error('offline'); return { ok: true, text: async () => 'safe server fragment' }; },
  });
  assert.equal(timers[0]!.delay, 30000);
  await timers[0]!.callback();
  assert.equal(fragment.outerHTML, 'new');
  assert.equal(document.title, 'New title');
  assert.equal(timers.at(-1)!.delay, 45000);
  assert.equal(nodes.get('link[rel="canonical"]')!.href, '/events/new');
  fail = true;
  await timers.at(-1)!.callback();
  assert.match(status.textContent, /Не удалось/);
  assert.equal(fragment.outerHTML, 'new');
  document.hidden = true;
  await timers.at(-1)!.callback();
  assert.equal(fetches, 2);
});
