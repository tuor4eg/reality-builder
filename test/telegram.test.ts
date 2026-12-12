import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { scryptSync } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { Update } from 'grammy/types';
import { openDatabase } from '../src/db/database.ts';
import { createTelegramService } from '../src/modules/telegram/service.ts';
import { incoming, messages, callbackData } from '../src/modules/telegram/format.ts';
import { createBot } from '../src/modules/bot/index.ts';
import { createBotCore } from '../src/modules/bot/core.ts';
import { createEventService } from '../src/modules/events/service.ts';
import { createParticipantService } from '../src/modules/participants/service.ts';
import { createSubmissionService } from '../src/modules/submissions/service.ts';
import type { ContentChecker } from '../src/modules/submissions/service.ts';
import { telegramInbox, telegramSettings, participants, administrator, publishedStageResults } from '../src/db/schema.ts';
import { buildApp } from '../src/app.ts';
import { readConfig } from '../src/config.ts';

const token = '123456:test_token_not_real';
const base = Date.UTC(2035, 0, 1);
function message(id: number, user: number, text: string, type = 'private'): Update {
  return { update_id: id, message: { message_id: id, date: 1, chat: { id: user, type }, from: { id: user, is_bot: false, first_name: 'User' }, text } } as Update;
}
function callback(id: number, user: number, data: string, messageId = 50): Update {
  return { update_id: id, callback_query: { id: 'query-' + id, from: { id: user, is_bot: false, first_name: 'User' }, chat_instance: 'test', data, message: { message_id: messageId, date: 1, chat: { id: user, type: 'private', first_name: 'User' }, text: 'preview' } } };
}
async function until(condition: () => boolean) { for (let i = 0; i < 100; i++) { if (condition()) return; await new Promise(resolve => setTimeout(resolve, 5)); } assert.ok(condition(), 'Timed out waiting for operation'); }
function mockApi() {
  const calls: { method: string; body: { text: string; chat_id: string | number; offset: number; reply_markup: { inline_keyboard: { callback_data: string }[][] } } }[] = [];
  const batches: Update[][] = [];
  let waiter: ((updates: Update[]) => void) | undefined;
  let denied = false;
  let editError = false;
  let pollError = 0;
  let sendRateLimit = 0;
  let postRights = true;
  const fetcher: typeof fetch = async (input, options) => {
    const method = String(input).split('/').at(-1)!;
    const body = JSON.parse(String(options?.body ?? '{}'));
    calls.push({ method, body });
    const failure = (code: number) => Response.json({ ok: false, error_code: code, description: token + ' private provider details', parameters: { retry_after: 0 } });
    if (method === 'getMe') { if (denied) return failure(401); return Response.json({ ok: true, result: { id: 123456, is_bot: true, first_name: 'Test Bot', username: 'test_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } }); }
    if (method === 'getUpdates') {
      if (pollError) return failure(pollError);
      let batch = batches.shift();
      if (!batch) batch = await new Promise<Update[]>((resolve, reject) => {
        waiter = resolve;
        options?.signal?.addEventListener('abort', () => { waiter = undefined; reject(new Error('aborted')); }, { once: true });
      });
      return Response.json({ ok: true, result: batch });
    }
    if (method === 'getChat') return Response.json({ ok: true, result: { id: -100123, type: 'channel', title: 'Test channel' } });
    if (method === 'getChatMember') return Response.json({ ok: true, result: { status: 'administrator', can_post_messages: postRights } });
    if (method === 'editMessageText' && editError) return failure(400);
    if (method === 'sendMessage' && sendRateLimit-- > 0) return failure(429);
    return Response.json({ ok: true, result: method === 'sendMessage' || method === 'editMessageText' ? { message_id: calls.length, text: body.text, chat: { id: body.chat_id, type: 'private' }, date: 1 } : true });
  };
  return { calls, fetcher, push(updates: Update[]) { if (waiter) { const resolve = waiter; waiter = undefined; resolve(updates); } else batches.push(updates); },
    deny() { denied = true; }, editFails() { editError = true; }, pollFails(code: number) { pollError = code; }, rateLimit() { sendRateLimit = 1; }, noRights() { postRights = false; } };
}
function fixture(t: { after: (fn: () => unknown) => void }, checker?: ContentChecker) {
  const dir = mkdtempSync(join(tmpdir(), 'reality-telegram-'));
  const connection = openDatabase(dir);
  let now = base;
  const events = createEventService(connection.db, () => now);
  const members = createParticipantService(connection.db, events, () => now);
  const answers = createSubmissionService(connection.db, members, events, () => now, checker);
  const owner = events.createEvent({ title: 'Event', description: '', timezone: 'UTC', startsAt: base + 1000, endsAt: base + 10000, publicationAt: base + 12000, autoPublish: false });
  const stage = events.saveStage(owner.id, { title: 'Stage', description: '', task: 'Task', example: null, maxLength: 10000, opensAt: base + 1000, closesAt: base + 9000, autoPublish: false });
  events.announce(owner.id); now += 2000; events.reconcile();
  const api = mockApi();
  const service = createTelegramService(connection.db, token, api.fetcher);
  const core = createBotCore(connection.db, members, events, async (id, outgoing, conversationId) => {
    const person = members.participant(id);
    await service.transport.send({ userId: person.externalUserId, ...(conversationId ? { conversationId } : {}) }, outgoing);
  }, () => now, answers, slug => 'https://public.example/events/' + slug);
  const bot = createBot([service.transport], core.receive);
  t.after(async () => { await service.close(); await bot.stop(); connection.close(); rmSync(dir, { recursive: true, force: true }); });
  return { ...api, service, bot, core, members, answers, owner, stage, db: connection.db, dir,
    at(value: number) { now = value; },
    async start() { await bot.start(); await service.configure(true, { ...service.get().options, retryDelayMs: 100 }); },
    sent: () => api.calls.filter(call => call.method === 'sendMessage'),
  };
}

test('Telegram normalizes private text, commands and callback tokens, ignoring groups and channel posts', () => {
  assert.equal(incoming(message(1, 2, 'hello'))?.kind, 'text');
  assert.deepEqual(incoming(message(2, 2, '/task@test_bot 42'), 'test_bot')?.kind, 'command');
  assert.equal(incoming(message(3, 2, '/task@other_bot'), 'test_bot'), null);
  for (const type of ['group', 'supergroup', 'channel']) assert.equal(incoming(message(1, 2, 'private', type)), null);
  assert.equal(incoming({ update_id: 1, channel_post: { message_id: 1, date: 1, chat: { id: -1001, type: 'channel', title: 'Channel' }, text: 'post' } }), null);
  const data = callbackData('submission-confirm', { token: 'a'.repeat(48) });
  assert.ok(Buffer.byteLength(data) <= 64);
  const action = incoming(callback(5, 2, data));
  assert.equal(action?.kind, 'action');
  assert.equal(action?.kind === 'action' && action.messageId, '50');
  assert.equal(incoming(callback(6, 2, 'forged')), null);
  assert.throws(() => callbackData('unknown', { token: 'a'.repeat(48) }));
  assert.throws(() => callbackData('info', { token: 'a'.repeat(100) }));
});

test('Telegram escapes HTML and splits text losslessly with buttons only on the last chunk', () => {
  assert.equal(messages({ text: 'Title\n<script>' })[0]!.text, '<b>Title</b>\n&lt;script&gt;');
  const text = '<&>' + '😀'.repeat(5000);
  const output = messages({ text, buttons: [{ kind: 'link', label: 'Site', url: 'https://example.com' }] });
  assert.equal(output.length, 3);
  assert.equal(output.map(part => part.text).join(''), text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
  assert.ok(output[0]!.text.startsWith('&lt;&amp;&gt;'));
  assert.equal(output[0]!.buttons.length, 0);
  assert.equal(output.at(-1)!.buttons.length, 1);
  assert.throws(() => messages({ text: 'Test', buttons: [{ kind: 'link', label: 'bad', url: 'javascript:alert(1)' }] }));
  assert.throws(() => messages({ text: 'Test', buttons: [{ kind: 'action', label: 'Act', actionId: 'info', params: { token: 'a'.repeat(48) } }] }, true));
});

test('Telegram can be enabled and disabled without restarting and ignores non-private participants', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  assert.equal(f.calls.length, 0);
  await f.start();
  assert.equal(f.service.status().state, 'running');
  assert.equal(f.service.status().username, 'test_bot');
  assert.ok(f.calls.some(call => call.method === 'setMyCommands'));
  f.push([message(1, 2, 'group', 'group'), message(2, 3, '/start')]);
  await until(() => f.sent().length === 1);
  assert.equal(f.db.select().from(participants).all().length, 1);
  await f.service.configure(false, f.service.get().options);
  assert.equal(f.service.status().state, 'stopped');
  assert.equal(f.db.select().from(telegramInbox).all().length, 0);
});

for (const editFails of [false, true]) test('successful confirmation edits the preview or falls back without undoing acceptance: ' + editFails, async (t) => {
  const f = fixture(t); await f.start();
  const person = f.members.register('telegram', '7'); f.members.join(person.id, f.owner.id);
  f.push([message(1, 7, '<b>My answer</b>')]);
  await until(() => f.sent().length === 1);
  const preview = f.sent()[0]!;
  const data = preview.body.reply_markup.inline_keyboard[0]![0]!.callback_data;
  if (editFails) f.editFails();
  f.push([callback(2, 7, data, 50)]);
  await until(() => Boolean(f.answers.ownSubmission(person.id, f.stage.id)) && f.calls.some(call => call.method === 'editMessageText'));
  await until(() => f.db.select().from(telegramInbox).all().length === 0);
  assert.equal(f.answers.ownSubmission(person.id, f.stage.id)!.text, '<b>My answer</b>');
  const edited = f.calls.find(call => call.method === 'editMessageText')!;
  assert.match(edited.body.text, /&lt;b&gt;My answer&lt;\/b&gt;/);
  assert.deepEqual(edited.body.reply_markup.inline_keyboard, []);
  if (editFails) assert.ok(f.sent().length >= 2);
  f.push([callback(3, 7, data, 50)]);
  await until(() => f.calls.filter(call => call.method === 'answerCallbackQuery').length === 2);
  await until(() => f.db.select().from(telegramInbox).all().length === 0);
  assert.equal(f.calls.filter(call => call.method === 'editMessageText').length, 1);
});

test('a closed-stage Telegram button is acknowledged and the stale keyboard is replaced', async (t) => {
  const f = fixture(t);
  await f.start();
  const person = f.members.register('telegram', '7');
  f.members.join(person.id, f.owner.id);
  f.push([message(1, 7, 'My answer')]);
  await until(() => f.sent().length === 1);
  const data = f.sent()[0]!.body.reply_markup.inline_keyboard[0]![0]!.callback_data;
  f.at(base + 9000);
  const answered = f.calls.filter((call) => call.method === 'answerCallbackQuery').length;
  f.push([callback(2, 7, data, 50)]);
  await until(() => f.calls.some((call) => call.method === 'answerCallbackQuery' && f.calls.filter((item) => item.method === 'answerCallbackQuery').length > answered));
  await until(() => f.calls.some((call) => (call.method === 'editMessageText' || call.method === 'sendMessage') && String(call.body.text).includes('заверш')));
  assert.equal(f.answers.ownSubmission(person.id, f.stage.id), undefined);
  f.push([callback(3, 7, data, 50)]);
  await until(() => f.calls.filter((call) => call.method === 'answerCallbackQuery').length >= answered + 2);
  await until(() => f.db.select().from(telegramInbox).all().length === 0);
});

test('a slow checker does not block another Telegram participant and revisions remain protected', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = fixture(t, { async check(input) { if (input.text === 'slow') await gate; return { accepted: true }; } });
  t.after(() => release());
  for (const user of ['1', '2']) { const p = f.members.register('telegram', user); f.members.join(p.id, f.owner.id); }
  await f.start();
  f.push([message(1, 1, 'slow'), message(2, 2, 'fast')]);
  await until(() => f.sent().some(call => String(call.body.chat_id) === '2'));
  assert.ok(!f.sent().some(call => String(call.body.chat_id) === '1'));
  release();
  await until(() => f.sent().some(call => String(call.body.chat_id) === '1'));
});

test('channel publication checks permissions, supports private IDs and usernames, and never creates participants', async (t) => {
  const f = fixture(t);
  f.service.saveChannel('Private', '-100123', true);
  f.service.saveChannel('Public', '@test_channel', false);
  await f.service.publish(f.service.channels()[0]!.id, { text: '<test>', buttons: [{ kind: 'link', label: 'Site', url: 'https://example.com' }] });
  assert.equal(f.sent()[0]!.body.chat_id, '-100123');
  assert.equal(f.sent()[0]!.body.text, '&lt;test&gt;');
  assert.equal(f.db.select().from(participants).all().length, 0);
  await assert.rejects(() => f.service.publish(f.service.channels()[1]!.id, { text: 'test' }), /выключен/);
  f.noRights();
  await assert.rejects(() => f.service.publish(f.service.channels()[0]!.id, { text: 'test' }), /право публикации/);
  assert.equal(f.sent().length, 1);
});

test('bounded Telegram retries honor rate limits and connection errors expose neither token nor provider details', async (t) => {
  const f = fixture(t);
  await f.start(); f.rateLimit();
  await f.service.transport.send({ userId: '1' }, { text: 'test' });
  assert.equal(f.sent().length, 2);
  await f.service.configure(false, f.service.get().options);
  f.deny();
  await f.service.configure(true, f.service.get().options);
  assert.equal(f.service.status().state, 'failed');
  assert.ok(!f.service.status().lastError.includes(token));
  assert.ok(!f.service.status().lastError.includes('private provider details'));
});

test('pending Telegram inbox resumes after startup and persisted offset survives service recreation', async (t) => {
  const f = fixture(t);
  f.db.insert(telegramInbox).values({ id: 10, update: message(10, 4, '/start') }).run();
  f.db.update(telegramSettings).set({ offset: 11 }).where(eq(telegramSettings.id, 1)).run();
  await f.start();
  await until(() => f.sent().length === 1);
  assert.equal(f.service.get().offset, 11);
  assert.equal(f.calls.find(call => call.method === 'getUpdates')!.body.offset, 11);
});

test('missing Telegram token leaves HTTP and other application components available', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'reality-telegram-app-'));
  const db = openDatabase(dir);
  const service = createTelegramService(db.db, undefined);
  await service.configure(true, service.get().options); db.close();
  const app = buildApp(readConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'test-only-bootstrap-password-1234567', LOG_LEVEL: 'silent' }));
  try { assert.equal((await app.inject('/health')).statusCode, 200); assert.equal((await app.inject('/')).statusCode, 200); }
  finally { await app.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('temporary polling failures stop after bounded retries and applying settings restores polling', async (t) => {
  const f = fixture(t); await f.start();
  f.pollFails(503); f.push([]);
  await until(() => f.service.status().state === 'failed');
  assert.ok(f.calls.filter(call => call.method === 'getUpdates').length <= 4);
  f.pollFails(0);
  await f.service.configure(true, f.service.get().options);
  f.push([message(1, 5, '/start')]);
  await until(() => f.sent().length === 1);
  assert.equal(f.service.status().state, 'running');
});

test('new user commands are transport-independent and results link to the public event', async (t) => {
  const f = fixture(t); await f.start();
  const person = f.members.register('telegram', '7'); f.members.join(person.id, f.owner.id);
  f.db.insert(publishedStageResults).values({ stageId: f.stage.id, sourceHash: 'test', full: { title: 'Published result', parts: [] }, short: 'Collective summary', publishedAt: base, sourceCount: 0, meaningCount: 0 }).run();
  for (const command of ['task', 'progress', 'settings', 'help', 'results']) await f.core.receive('telegram', { kind: 'command', command, conversationId: '7', userId: '7' });
  const texts = f.sent().map(call => call.body.text).join('\n');
  assert.match(texts, /Task/);
  assert.match(texts, /Завершено этапов/);
  assert.match(texts, /Анонсы будущих событий/);
  assert.match(texts, /Правила участия/);
  assert.match(texts, /Collective summary/);
  assert.match(JSON.stringify(f.sent().at(-1)!.body), /public.example\/events/);
});

test('Telegram admin protects credentials and channel actions with sessions and CSRF', async (t) => {
  const f = fixture(t);
  const password = 'telegram-admin-test';
  f.db.insert(administrator).values({ id: 1, username: 'admin', salt: 'test', passwordHash: scryptSync(password, 'test', 64).toString('hex'), mustChangePassword: false }).run();
  const app = buildApp(readConfig({ DATA_DIR: f.dir, LOG_LEVEL: 'silent', TELEGRAM_BOT_TOKEN: token }), [], undefined, f.fetcher);
  try {
    const url = '/admin/settings/telegram';
    assert.equal((await app.inject(url)).headers.location, '/admin/login');
    const login = await app.inject('/admin/login');
    let cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(login.body)![1]!;
    const auth = await app.inject({ method: 'POST', url: '/admin/login', headers: { cookie }, payload: { username: 'admin', password, csrf } });
    cookie = String(auth.headers['set-cookie']).split(';')[0]!;
    const page = await app.inject({ url, headers: { cookie } });
    assert.equal(page.statusCode, 200);
    assert.ok(!page.body.includes(token));
    const value = /name="csrf" value="([^"]+)"/.exec(page.body)![1]!;
    const post = (payload: Record<string, string>) => app.inject({ method: 'POST', url, headers: { cookie }, payload: { ...payload, csrf: value } });
    assert.equal((await app.inject({ method: 'POST', url, headers: { cookie }, payload: { action: 'probe' } })).statusCode, 403);
    assert.equal((await post({ action: 'probe' })).statusCode, 200);
    assert.equal((await post({ action: 'add', name: 'Channel', destination: '@test_channel', enabled: 'on' })).statusCode, 200);
    const id = String(f.service.channels()[0]!.id);
    assert.equal((await post({ action: 'check', id })).statusCode, 200);
    assert.equal((await post({ action: 'test', id, text: '<test>' })).statusCode, 200);
    const options = Object.fromEntries(Object.entries(f.service.get().options).map(([key, setting]) => [key, String(setting)]));
    assert.equal((await post({ action: 'configure', enabled: 'on', ...options })).statusCode, 200);
    assert.equal((await app.inject('/health')).statusCode, 200);
    assert.equal((await post({ action: 'configure', ...options })).statusCode, 200);
    assert.equal(f.service.get().enabled, false);
    assert.equal((await post({ action: 'delete', id })).statusCode, 200);
    assert.equal(f.service.channels().length, 0);
  } finally { await app.close(); }
});

test('shutdown cancels an outgoing rate-limit wait without another API attempt', async (t) => {
  const f = fixture(t); await f.start(); f.rateLimit();
  const sending = f.service.transport.send({ userId: '1' }, { text: 'test' }).then(() => null, (error: unknown) => error);
  await until(() => f.sent().length === 1);
  await f.service.close();
  assert.ok(await sending instanceof Error);
  assert.equal(f.sent().length, 1);
});
