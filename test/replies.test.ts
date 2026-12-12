import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, scryptSync } from 'node:crypto';
import { openDatabase } from '../src/db/database.ts';
import { createReplyService, validateReply, parseReplyOverrides } from '../src/modules/replies/service.ts';
import { replyCatalog } from '../src/modules/replies/catalog.ts';
import type { ReplyKey } from '../src/modules/replies/catalog.ts';
import { UserReplyError } from '../src/modules/replies/error.ts';
import { LifecycleError, createEventService } from '../src/modules/events/service.ts';
import { createParticipantService } from '../src/modules/participants/service.ts';
import { createBotCore } from '../src/modules/bot/core.ts';
import type { OutgoingMessage } from '../src/modules/bot/index.ts';
import { botReplyOverrides, administrator, adminSessions } from '../src/db/schema.ts';
import { exportEventConfiguration } from '../src/event-config/export.ts';
import { importEventConfiguration } from '../src/event-config/import.ts';
import { buildApp } from '../src/app.ts';
import { readConfig } from '../src/config.ts';
import { messages as telegramMessages } from '../src/modules/telegram/format.ts';
import { messages as vkMessages } from '../src/modules/vk/format.ts';

const base = Date.UTC(2035, 0, 1);
function fixture(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'replies-')); const f = openDatabase(dir); let now = base;
  const events = createEventService(f.db, () => now);
  const create = (slug: string) => events.createEvent({ slug, title: slug, description: 'Description', welcomeMessage: 'Welcome', participationRules: 'Rules', timezone: 'UTC', startsAt: base + 1000, endsAt: base + 10000, publicationAt: base + 11000, autoPublish: false });
  const owner = create('first'); const second = create('second');
  const replies = createReplyService(f.db);
  t.after(() => { f.close(); rmSync(dir, { recursive: true, force: true }); });
  return { ...f, dir, events, owner, second, replies, at: (value: number) => { now = value; }, clock: () => now };
}

test('only overrides are stored; event/global/builtin inheritance and reset are live and isolated', (t) => {
  const w = fixture(t); assert.deepEqual(w.db.select().from(botReplyOverrides).all(), []);
  assert.deepEqual(w.replies.resolve('button.info', w.owner.id), { value: 'О событии', source: 'builtin' });
  w.replies.save(null, 'button.info', 'Глобально', null);
  assert.deepEqual(w.replies.resolve('button.info', w.owner.id), { value: 'Глобально', source: 'global' });
  w.replies.save(w.owner.id, 'button.info', 'Событие', null);
  assert.deepEqual(w.replies.resolve('button.info', w.owner.id), { value: 'Событие', source: 'event' });
  assert.equal(w.replies.render('button.info', w.second.id), 'Глобально');
  w.replies.save(null, 'button.info', 'Новое глобальное', 'Глобально');
  assert.equal(w.replies.render('button.info', w.owner.id), 'Событие');
  w.replies.save(w.owner.id, 'button.info', null, 'Событие');
  assert.equal(w.replies.render('button.info', w.owner.id), 'Новое глобальное');
  assert.equal(createReplyService(w.db).render('button.info', w.owner.id), 'Новое глобальное');
  w.replies.save(null, 'button.info', null, 'Новое глобальное'); assert.equal(w.replies.render('button.info', w.owner.id), 'О событии');
  assert.deepEqual(w.db.select().from(botReplyOverrides).all(), []);
  w.replies.save(w.second.id, 'button.info', 'Удалится с событием', null);
  w.events.deleteEvent(w.second.id, w.second.updatedAt);
  assert.deepEqual(w.db.select().from(botReplyOverrides).all(), []);
});

test('named substitution is one-pass, validates keys/variables/limits and preserves transport escaping', (t) => {
  const w = fixture(t);
  w.replies.save(null, 'answer.preview', '<Header>\n{answer} {answer}', null);
  const untrusted = '<script>& {answer} $& ${process.exit()}';
  const text = w.replies.render('answer.preview', null, { answer: untrusted });
  assert.equal(text, '<Header>\n' + untrusted + ' ' + untrusted);
  assert.match(telegramMessages({ text })[0]!.text, /&lt;script&gt;&amp;/);
  assert.equal(vkMessages({ text })[0]!.text, text);
  for (const value of ['{unknown}', '{{answer}}', '{answer.toUpperCase()}', '{', '{ answer }', '${process.exit()}']) assert.throws(() => validateReply('answer.preview', value));
  assert.throws(() => validateReply('not.a.key', 'x')); assert.throws(() => validateReply('button.info', 'x'.repeat(41)));
  assert.throws(() => validateReply('event.none', '  ')); assert.throws(() => parseReplyOverrides(JSON.parse('{"__proto__":"x"}')));
  assert.throws(() => w.replies.render('answer.preview'), /Missing reply variable/);
  const documentation = readFileSync(new URL('../docs/bot-replies.md', import.meta.url), 'utf8');
  for (const [key, entry] of Object.entries(replyCatalog)) {
    assert.ok(documentation.includes('`' + key + '`'), 'Missing key documentation: ' + key);
    validateReply(key, entry.value);
    const variables = Object.fromEntries(entry.variables.map((name) => [name, '<x>']));
    assert.equal(typeof w.replies.render(key as ReplyKey, null, variables), 'string');
  }
  const original = new UserReplyError('error.answer_length', { maximum: 7 });
  assert.ok(original instanceof LifecycleError); assert.equal(original.message, 'Ответ должен содержать не более 7 символов.');
  w.replies.save(null, 'error.answer_length', 'Лимит {maximum}', null);
  assert.equal(original.message, 'Ответ должен содержать не более 7 символов.');
  const parts = vkMessages({ text: 'x', additionalActionsText: 'Ещё варианты', buttons: Array.from({ length: 11 }, () => ({ kind: 'link' as const, label: 'link', url: 'https://example.com' })) });
  assert.equal(parts[1]!.text, 'Ещё варианты');
});

test('global JSON roundtrip replaces only global overrides, is atomic and rejects stale edits', (t) => {
  const w = fixture(t);
  w.replies.save(null, 'event.none', 'Global', null); w.replies.save(w.owner.id, 'event.none', 'Local', null);
  const snapshot = w.replies.exportGlobal(); assert.deepEqual(snapshot, { formatVersion: 1, overrides: { 'event.none': 'Global' } });
  assert.throws(() => w.replies.save(null, 'event.none', 'Lost update', null), /другой вкладке/);
  const old = w.replies.fingerprint(null);
  w.replies.save(null, 'button.info', 'Info', null);
  assert.throws(() => w.replies.importGlobal(snapshot, old), /изменились/);
  const before = w.replies.exportGlobal();
  for (const raw of [{ formatVersion: 2, overrides: {} }, { formatVersion: 1, overrides: { 'event.none': 'Good', unknown: 'Bad' } }, { formatVersion: 1, overrides: { 'event.none': '{title}' } }, { formatVersion: 1, overrides: {}, recipients: [1] }]) {
    assert.throws(() => w.replies.importGlobal(raw, w.replies.fingerprint(null))); assert.deepEqual(w.replies.exportGlobal(), before);
  }
  w.replies.importGlobal(snapshot, w.replies.fingerprint(null)); assert.deepEqual(w.replies.exportGlobal(), snapshot);
  assert.equal(w.replies.render('event.none', w.owner.id), 'Local'); assert.equal(w.replies.resolve('button.info').source, 'builtin');
});

function configuration() {
  const config = JSON.parse(readFileSync(new URL('../events/2027-community-edition.json', import.meta.url), 'utf8'));
  for (const key of ['startsAt', 'endsAt', 'publicationAt']) config.event[key] = config.event[key].replace('2026-', '2099-');
  for (const stage of config.stages) { stage.opensAt = stage.opensAt.replace('2026-', '2099-'); stage.closesAt = stage.closesAt.replace('2026-', '2099-'); }
  return config;
}
test('event JSON includes only its overrides, imports atomically and old configurations preserve overrides', async (t) => {
  const w = fixture(t); const raw = configuration();
  raw.replyOverrides = { 'button.info': 'Моё событие', 'error.answer_length': 'До {maximum}' };
  const first = await importEventConfiguration(w.db, raw, w.clock);
  w.replies.save(null, 'event.none', 'Private global setting', null);
  const exported = exportEventConfiguration(w.db, first.eventId); assert.deepEqual(exported.replyOverrides, raw.replyOverrides);
  assert.doesNotMatch(JSON.stringify(exported), /Private global setting/);
  assert.deepEqual((await importEventConfiguration(w.db, exported, w.clock)).changes, []);
  const old = configuration(); await importEventConfiguration(w.db, old, w.clock);
  assert.deepEqual(w.replies.overrides(first.eventId), raw.replyOverrides);
  const invalid = structuredClone(raw); invalid.replyOverrides = { 'event.none': '{bad}' };
  await assert.rejects(importEventConfiguration(w.db, invalid, w.clock)); assert.deepEqual(w.replies.overrides(first.eventId), raw.replyOverrides);
  const rollback = structuredClone(raw); rollback.replyOverrides = { 'event.none': 'Changed' }; rollback.mailings.options = { retries: -1, retryDelayMs: 100, intervalMs: 100 };
  await assert.rejects(importEventConfiguration(w.db, rollback, w.clock)); assert.deepEqual(w.replies.overrides(first.eventId), raw.replyOverrides);
  exported.event.slug = 'copy'; const copy = await importEventConfiguration(w.db, exported, w.clock);
  assert.deepEqual(w.replies.overrides(copy.eventId), raw.replyOverrides);
  const clear = exportEventConfiguration(w.db, first.eventId); clear.replyOverrides = {};
  await importEventConfiguration(w.db, clear, w.clock); assert.deepEqual(w.replies.overrides(first.eventId), {});
});

test('bot resolves event context for greetings, buttons, errors, old actions and live updates without changing business rules', async (t) => {
  const w = fixture(t); const members = createParticipantService(w.db, w.events, w.clock); const sent: OutgoingMessage[] = [];
  const core = createBotCore(w.db, members, w.events, async (_id, message) => { sent.push(message); }, w.clock);
  w.replies.save(null, 'event.none', 'Нет события', null);
  const sender = { conversationId: '10', userId: '10' };
  const command = async (value: string, args: string[] = []) => core.receive('test', { ...sender, kind: 'command', command: value, args });
  await command('start'); assert.equal(sent.at(-1)!.text, 'Нет события');
  w.events.saveStage(w.owner.id, { title: 'Stage', task: 'Task', description: '', example: null, maxLength: 4, opensAt: base + 1000, closesAt: base + 8000, autoPublish: false });
  w.events.announce(w.owner.id);
  w.replies.save(null, 'event.invitation', 'GLOBAL {rules}', null); w.replies.save(w.owner.id, 'event.invitation', 'LOCAL {introduction}', null);
  w.replies.save(w.owner.id, 'button.info', 'Инфо события', null); w.replies.save(w.owner.id, 'command.start', 'Начало события', null);
  await command('start'); assert.match(sent.at(-1)!.text, /^LOCAL first/); assert.equal(sent.at(-1)!.buttons![0]!.label, 'Инфо события');
  assert.equal(sent.at(-1)!.commandMenu![0]!.description, 'Начало события');
  const oldInfo = sent.at(-1)!.buttons!.find((button) => button.kind === 'action' && button.actionId === 'info'); assert.ok(oldInfo?.kind === 'action');
  const person = members.register('test', '10'); members.join(person.id, w.owner.id); w.at(base + 1000); w.events.reconcile();
  w.replies.save(w.owner.id, 'error.answer_length', 'Не более {maximum}', null);
  await core.receive('test', { ...sender, kind: 'text', text: '12345' }); assert.equal(sent.at(-1)!.text, 'Не более 4');
  w.replies.save(w.owner.id, 'error.answer_length', 'Лимит = {maximum}', 'Не более {maximum}');
  await core.receive('test', { ...sender, kind: 'text', text: '12345' }); assert.equal(sent.at(-1)!.text, 'Лимит = 4');
  await command('start', ['999999']); assert.equal(sent.at(-1)!.text, 'Событие не найдено');
  w.replies.save(w.owner.id, 'closed.no_next', 'Этап закрыт: {title}', null);
  w.at(base + 8000); await core.receive('test', { ...sender, kind: 'text', text: 'ok' }); assert.equal(sent.at(-1)!.text, 'Этап закрыт: first');
  w.replies.save(w.owner.id, 'event.finalizing', 'OLD {introduction} {status}', null); w.at(base + 10000); w.events.reconcile();
  await core.receive('test', { ...sender, kind: 'action', actionId: oldInfo.actionId, params: oldInfo.params }); assert.match(sent.at(-1)!.text, /^OLD first/);
});

async function httpFixture(t: Parameters<typeof fixture>[0]) {
  const w = fixture(t); w.db.insert(administrator).values({ id: 1, username: 'admin', salt: 'replies', passwordHash: scryptSync('unused-password', 'replies', 64).toString('hex'), mustChangePassword: false }).run();
  const token = 'e'.repeat(64); const csrf = 'f'.repeat(64); const cookie = 'rb_admin=' + token;
  w.db.insert(adminSessions).values({ idHash: createHash('sha256').update(token).digest('hex'), authenticated: true, csrf, expires: Date.now() + 100000 }).run();
  const app = buildApp(readConfig({ DATA_DIR: w.dir, LOG_LEVEL: 'silent' })); t.after(async () => { await app.close(); });
  return { ...w, app, cookie, csrf };
}
test('admin supports scoped edits, sources, search, changed filter, reset and protected JSON transfer', async (t) => {
  const w = await httpFixture(t); const path = '/admin/settings/replies'; const local = '/admin/events/' + w.owner.id + '/replies';
  assert.equal((await w.app.inject(path)).headers.location, '/admin/login'); assert.equal((await w.app.inject(path + '/export')).headers.location, '/admin/login');
  const get = (url: string) => w.app.inject({ url, headers: { cookie: w.cookie } });
  const post = (url: string, payload: Record<string, unknown>) => w.app.inject({ method: 'POST', url, headers: { cookie: w.cookie }, payload });
  const edit = { key: 'event.none', action: 'save', expected: 'null', value: '<script>global</script>' };
  assert.equal((await post(path, edit)).statusCode, 403);
  assert.equal((await post(path, { ...edit, csrf: w.csrf })).statusCode, 302);
  const page = await get(local + '?q=event.none'); assert.equal(page.statusCode, 200); assert.match(page.body, /Глобальное переопределение/);
  assert.match(page.body, /&lt;script&gt;global&lt;\/script&gt;/); assert.doesNotMatch(page.body, /<script>global/);
  const changed = await get(path + '?changed=1'); assert.match(changed.body, /Найдено: 1/);
  assert.equal((await post(local, { ...edit, value: 'Local', csrf: w.csrf })).statusCode, 302);
  assert.match((await get(local + '?changed=1')).body, /Переопределение события/);
  assert.equal((await post(local, { ...edit, value: 'Stale', csrf: w.csrf })).statusCode, 400);
  assert.equal((await post(local, { ...edit, action: 'reset', expected: JSON.stringify('Local'), csrf: w.csrf })).statusCode, 302);
  assert.equal(w.replies.render('event.none', w.owner.id), '<script>global</script>');
  const downloaded = await get(path + '/export'); assert.equal(downloaded.statusCode, 200); assert.match(String(downloaded.headers['content-disposition']), /bot-replies.json/);
  const large = '界'.repeat(8000);
  for (const [value, expected] of [[large, '<script>global</script>'], ['字'.repeat(8000), large]]) {
    const response = await w.app.inject({ method: 'POST', url: path, headers: { cookie: w.cookie, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ key: 'event.none', action: 'save', expected: JSON.stringify(expected), value: value!, csrf: w.csrf }).toString() });
    assert.equal(response.statusCode, 302);
  }
  const before = w.replies.exportGlobal(); const imported = { config: '{"formatVersion":1,"overrides":{"button.info":"Imported"}}', fingerprint: w.replies.fingerprint(null), csrf: w.csrf };
  assert.equal((await post(path + '/import', { ...imported, csrf: 'wrong' })).statusCode, 403); assert.deepEqual(w.replies.exportGlobal(), before);
  assert.equal((await post(path + '/import', imported)).statusCode, 302); assert.equal(w.replies.render('button.info'), 'Imported');
  assert.equal((await post(path + '/import', imported)).statusCode, 400);
  assert.equal((await get('/admin/events/999999/replies')).statusCode, 400);
});
