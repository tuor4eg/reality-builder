import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { scryptSync } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { openDatabase } from '../src/db/database.ts';
import { createVkService, vkFailure } from '../src/modules/vk/service.ts';
import { callbackPayload, incoming, longPollReady, messages, readCommunity, type VkMessage, type VkUpdate } from '../src/modules/vk/format.ts';
import { createBot } from '../src/modules/bot/index.ts';
import { createBotCore } from '../src/modules/bot/core.ts';
import { createEventService } from '../src/modules/events/service.ts';
import { createParticipantService } from '../src/modules/participants/service.ts';
import { createSubmissionService } from '../src/modules/submissions/service.ts';
import type { ContentChecker } from '../src/modules/submissions/service.ts';
import { vkInbox, vkSettings, participants, administrator, publishedStageResults } from '../src/db/schema.ts';
import { buildApp } from '../src/app.ts';
import { readConfig } from '../src/config.ts';
import { createTelegramService } from '../src/modules/telegram/service.ts';

const token = 'vk1.a.test_token_not_real_value';
const group = 100;
const base = Date.UTC(2035, 0, 1);
function message(eventId: string, user: number, text: string, extra: Partial<VkMessage> = {}, eventGroup = group): VkUpdate {
  return { type: 'message_new', event_id: eventId, group_id: eventGroup, object: { message: { id: 1, date: 1, peer_id: user, from_id: user, text, out: 0, conversation_message_id: 1, ...extra } } };
}
function callback(eventId: string, user: number, payload: string, cmid = 50): VkUpdate {
  return { type: 'message_event', event_id: eventId, group_id: group, object: { user_id: user, peer_id: user, event_id: 'cb-' + eventId, payload: { v: payload }, conversation_message_id: cmid } };
}
async function until(condition: () => boolean) { for (let i = 0; i < 200; i++) { if (condition()) return; await new Promise((resolve) => setTimeout(resolve, 10)); } assert.ok(condition(), 'Timed out waiting for operation'); }
function mockApi() {
  const calls: { method: string; body: Record<string, string> }[] = [];
  const batches: VkUpdate[][] = [];
  let waiter: ((updates: VkUpdate[]) => void) | undefined;
  let denied = false;
  let editError = false;
  let pollError = 0;
  let sendRateLimit = 0;
  let nextPoll: { failed: number; ts?: string } | undefined;
  const fetcher: typeof fetch = async (input, options) => {
    const url = String(input);
    if (url.includes(token)) throw new Error('token leaked into request URL');
    if (url.startsWith('https://api.vk.com/method/')) {
      const method = url.split('/').at(-1)!;
      const body = Object.fromEntries(new URLSearchParams(String(options?.body ?? '')));
      calls.push({ method, body });
      const failure = (code: number) => Response.json({ error: { error_code: code, error_msg: token + ' secret', request_params: [{ key: 'access_token', value: token }] } });
      if (body.v !== '5.199') return failure(100);
      if (method === 'groups.getById') {
        if (denied) return failure(5);
        const id = Number(body.group_id);
        return Response.json({ response: { groups: [{ id, name: 'Reality', screen_name: 'reality_builder' }], profiles: [] } });
      }
      if (method === 'groups.getLongPollServer') {
        if (denied) return failure(5);
        return Response.json({ response: { key: 'session-key', server: 'https://lp.vk.com/wh1', ts: '1' } });
      }
      if (method === 'groups.getLongPollSettings') return Response.json({ response: { is_enabled: 1, events: { message_new: 1, message_event: 1 } } });
      if (method === 'users.get') return Response.json({ response: [{ id: Number(body.user_ids), first_name: 'User', last_name: 'Test' }] });
      if (method === 'messages.edit' && editError) return failure(100);
      if (method === 'messages.send' && sendRateLimit-- > 0) return failure(6);
      return Response.json({ response: 1 });
    }
    const params = Object.fromEntries(new URL(url).searchParams);
    calls.push({ method: 'longpoll', body: params });
    if (pollError) return new Response('unavailable', { status: pollError });
    if (nextPoll) { const value = nextPoll; nextPoll = undefined; return Response.json(value); }
    let batch = batches.shift();
    if (!batch) batch = await new Promise<VkUpdate[]>((resolve, reject) => {
      waiter = resolve;
      options?.signal?.addEventListener('abort', () => { waiter = undefined; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true });
    });
    return Response.json({ ts: String(Number(params.ts || '0') + 1), updates: batch });
  };
  return {
    calls, fetcher,
    push(updates: VkUpdate[]) { if (waiter) { const resolve = waiter; waiter = undefined; resolve(updates); } else batches.push(updates); },
    deny() { denied = true; }, editFails() { editError = true; }, pollFails(code: number) { pollError = code; }, rateLimit() { sendRateLimit = 1; },
    failNext(failed: number, ts?: string) { nextPoll = ts === undefined ? { failed } : { failed, ts }; },
  };
}
function buttons(call: { body: Record<string, string> }) {
  return JSON.parse(call.body.keyboard ?? '{"buttons":[]}').buttons.flat() as { action: { type: string; label: string; payload?: string; link?: string }; color?: string }[];
}
function payloadOf(call: { body: Record<string, string> }, label: string) {
  const button = buttons(call).find((item) => item.action.label === label);
  assert.ok(button?.action.payload);
  return JSON.parse(button.action.payload).v as string;
}
function fixture(t: { after: (fn: () => unknown) => void }, checker?: ContentChecker) {
  const dir = mkdtempSync(join(tmpdir(), 'reality-vk-'));
  const connection = openDatabase(dir);
  let now = base;
  const events = createEventService(connection.db, () => now);
  const members = createParticipantService(connection.db, events, () => now);
  const answers = createSubmissionService(connection.db, members, events, () => now, checker);
  const owner = events.createEvent({ title: 'Event', description: '', timezone: 'UTC', startsAt: base + 1000, endsAt: base + 10000, publicationAt: base + 12000, autoPublish: false });
  const stage = events.saveStage(owner.id, { title: 'Stage', description: '', task: 'Task', example: null, maxLength: 10000, opensAt: base + 1000, closesAt: base + 9000, autoPublish: false });
  events.announce(owner.id); now += 2000; events.reconcile();
  const api = mockApi();
  const service = createVkService(connection.db, token, api.fetcher);
  const core = createBotCore(connection.db, members, events, async (id, outgoing, conversationId) => {
    const person = members.participant(id);
    await service.transport.send({ userId: person.externalUserId, ...(conversationId ? { conversationId } : {}) }, outgoing);
  }, () => now, answers, (slug) => 'https://public.example/events/' + slug);
  const bot = createBot([service.transport], core.receive);
  t.after(async () => { await service.close(); await bot.stop(); connection.close(); rmSync(dir, { recursive: true, force: true }); });
  return { ...api, service, bot, members, answers, owner, stage, db: connection.db, dir,
    async start() { await bot.start(); await service.configure(true, group, { ...service.get().options, retryDelayMs: 100 }); },
    sent: () => api.calls.filter((call) => call.method === 'messages.send'),
    edited: () => api.calls.filter((call) => call.method === 'messages.edit'),
  };
}

test('VK normalizes private text, slash commands, the start button and callback payloads', () => {
  assert.equal(incoming(message('1', 2, 'hello'))?.kind, 'text');
  assert.equal(incoming(message('2', 2, '/task@club 42'))?.kind, 'command');
  assert.equal(incoming(message('3', 2, 'Начать', { payload: '{"command":"start"}' }))?.kind, 'command');
  assert.equal(incoming({ type: 'message_new', event_id: 'legacy', object: { from_id: 2, peer_id: 2, text: 'plain', out: 0 } })?.kind, 'text');
  assert.equal(incoming(message('4', 2, '/start', { peer_id: 2_000_000_001 })), null);
  assert.equal(incoming(message('5', 2, 'echo', { out: 1, from_id: -group })), null);
  assert.equal(incoming({ type: 'wall_post_new', event_id: 'wall', group_id: group, object: { text: 'post' } }), null);
  const data = callbackPayload('submission-confirm', { token: 'a'.repeat(48) });
  assert.ok(data.length <= 255);
  const action = incoming(callback('6', 2, JSON.parse(data).v as string));
  assert.equal(action?.kind, 'action');
  assert.equal(action?.kind === 'action' && action.messageId, '50');
  assert.equal(incoming(callback('7', 2, 'forged')), null);
  assert.equal(readCommunity([{ id: group, name: 'Legacy', screen_name: 'club100' }], group)?.name, 'Legacy');
  assert.equal(readCommunity({ groups: [{ id: group, name: 'Reality', screen_name: 'reality_builder' }] }, group)?.screenName, 'reality_builder');
  assert.equal(longPollReady({ is_enabled: 1, events: { message_new: 1, message_event: 0 } }), false);
  assert.throws(() => callbackPayload('unknown', { token: 'a'.repeat(48) }));
  assert.equal(vkFailure({ error_code: 5, error_msg: token + ' secret' }), 'Неверный токен ВКонтакте. Проверьте окружение.');
  assert.ok(!vkFailure({ error_code: 6, error_msg: token }).includes(token));
});

test('VK keeps text literal, splits it losslessly and places buttons only on the last chunk', () => {
  assert.equal(messages({ text: 'Title\n<script>' })[0]!.text, 'Title\n<script>');
  const text = '<&>' + '😀'.repeat(5000);
  const output = messages({ text, buttons: [{ kind: 'link', label: 'Site', url: 'https://example.com' }] });
  assert.equal(output.length, 3);
  assert.equal(output.map((part) => part.text).join(''), text);
  assert.equal(output[0]!.keyboard, undefined);
  assert.equal(JSON.parse(output.at(-1)!.keyboard!).buttons[0][0].action.link, 'https://example.com/');
  const many = messages({ text: 'Menu', buttons: Array.from({ length: 11 }, (_, index) => ({ kind: 'link' as const, label: 'L' + index, url: 'https://example.com/' + index })) });
  assert.equal(many[1]!.text, 'Дополнительные действия');
  assert.equal(many.flatMap((part) => JSON.parse(part.keyboard!).buttons.flat()).length, 11);
  const label = JSON.parse(messages({ text: 'T', buttons: [{ kind: 'link', label: 'Я'.repeat(50), url: 'https://example.com' }] })[0]!.keyboard!).buttons[0][0].action.label as string;
  assert.equal([...label].length, 40);
  assert.ok(label.endsWith('…'));
  assert.throws(() => messages({ text: 'Test', buttons: [{ kind: 'link', label: 'bad', url: 'javascript:alert(1)' }] }));
  assert.throws(() => messages({ text: 'Test', buttons: [{ kind: 'link', label: 'bad', url: 'https://user:pass@example.com' }] }));
});

test('VK can be enabled without a restart and ignores chats, echoes and other communities', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  assert.equal(f.calls.length, 0);
  assert.equal(f.service.get().enabled, false);
  await f.start();
  assert.equal(f.service.status().state, 'running');
  assert.equal(f.service.status().name, 'Reality');
  assert.equal(f.service.status().url, 'https://vk.me/reality_builder');
  f.push([
    message('chat', 5, '/start', { peer_id: 2_000_000_001 }),
    message('echo', 5, 'bot', { out: 1, from_id: -group }),
    message('other', 9, '/start', {}, 999),
    { type: 'wall_post_new', event_id: 'wall', group_id: group, object: { text: 'post' } },
    message('ok', 3, '/start'),
  ]);
  await until(() => f.sent().length === 1);
  assert.equal(f.db.select().from(participants).all().length, 1);
  assert.equal(f.db.select().from(participants).all()[0]!.transport, 'vk');
  await f.service.configure(false, group, f.service.get().options);
  assert.equal(f.service.status().state, 'stopped');
  assert.equal(f.db.select().from(vkInbox).all().length, 0);
});

test('a private VK dialog joins, previews, confirms, and reads progress, results and subscriptions', async (t) => {
  const f = fixture(t);
  await f.start();
  f.db.insert(publishedStageResults).values({ stageId: f.stage.id, sourceHash: 'test', full: { title: 'Published result', parts: [] }, short: 'Collective summary', publishedAt: base, sourceCount: 0, meaningCount: 0 }).run();
  const step = async (update: VkUpdate, includes: string) => {
    const mark = f.sent().length;
    f.push([update]);
    await until(() => f.sent().slice(mark).some((call) => (call.body.message ?? '').includes(includes)));
    return f.sent().slice(mark).find((call) => (call.body.message ?? '').includes(includes))!;
  };
  const started = await step(message('e1', 7, 'Начать', { payload: '{"command":"start"}' }), 'Правила участия');
  const person = f.db.select().from(participants).all()[0]!;
  assert.equal(person.transport, 'vk');
  assert.equal(person.externalUserId, '7');
  assert.equal(person.displayName, 'User Test');
  assert.equal(f.members.membership(person.id, f.owner.id), undefined);
  await step(callback('e2', 7, payloadOf(started, 'Подтверждаю участие')), 'Task');
  assert.ok(f.members.membership(person.id, f.owner.id));
  await step(message('e3', 7, '/task'), 'Task');
  const preview = await step(message('e4', 7, '<b>My answer</b>'), '<b>My answer</b>');
  assert.equal(buttons(preview).find((item) => item.action.label === 'Подтвердить')?.color, 'positive');
  f.push([callback('e5', 7, payloadOf(preview, 'Подтвердить'), 50)]);
  await until(() => Boolean(f.answers.ownSubmission(person.id, f.stage.id)) && f.edited().length === 1);
  assert.equal(f.answers.ownSubmission(person.id, f.stage.id)!.text, '<b>My answer</b>');
  assert.match(f.edited()[0]!.body.message ?? '', /<b>My answer<\/b>/);
  assert.equal(f.edited()[0]!.body.cmid, '50');
  assert.deepEqual(JSON.parse(f.edited()[0]!.body.keyboard!).buttons, []);
  const answered = f.calls.filter((call) => call.method === 'messages.sendMessageEventAnswer').length;
  f.push([callback('e6', 7, payloadOf(preview, 'Подтвердить'), 50)]);
  await until(() => f.calls.filter((call) => call.method === 'messages.sendMessageEventAnswer').length > answered && f.db.select().from(vkInbox).all().length === 0);
  assert.equal(f.edited().length, 1);
  await step(message('e7', 7, '/task'), 'Ваш подтверждённый ответ');
  await step(message('e8', 7, '/settings'), 'Анонсы будущих событий');
  await step(message('e9', 7, '/progress'), 'Завершено этапов');
  await step(message('e10', 7, '/help'), 'Правила участия');
  const results = await step(message('e11', 7, '/results'), 'Collective summary');
  assert.match(buttons(results)[0]!.action.link ?? '', /public\.example\/events\//);
  assert.equal(f.calls.filter((call) => call.method === 'users.get').length, 1);
  assert.ok(f.sent().every((call) => call.body.disable_mentions === '1' && !call.body.access_token?.includes('\n')));
});

for (const editFails of [false, true]) test('VK confirmation edits the preview or falls back without undoing acceptance: ' + editFails, async (t) => {
  const f = fixture(t);
  await f.start();
  const person = f.members.register('vk', '7', 'User');
  f.members.join(person.id, f.owner.id);
  if (editFails) f.editFails();
  f.push([message('e1', 7, '<b>My answer</b>')]);
  await until(() => f.sent().length === 1);
  f.push([callback('e2', 7, payloadOf(f.sent()[0]!, 'Подтвердить'), 50)]);
  await until(() => Boolean(f.answers.ownSubmission(person.id, f.stage.id)) && f.edited().length === 1);
  await until(() => f.db.select().from(vkInbox).all().length === 0);
  assert.equal(f.answers.ownSubmission(person.id, f.stage.id)!.text, '<b>My answer</b>');
  if (editFails) assert.ok(f.sent().length >= 2);
});

test('a repeated VK event is stored once and a slow check does not block another participant', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const f = fixture(t, { async check(input) { if (input.text === 'slow') await gate; return { accepted: true }; } });
  t.after(() => release());
  for (const user of ['1', '2']) { const person = f.members.register('vk', user); f.members.join(person.id, f.owner.id); }
  await f.start();
  const duplicate = message('same', 1, 'slow');
  f.push([duplicate, duplicate, message('fast', 2, 'fast')]);
  await until(() => f.sent().some((call) => call.body.peer_id === '2'));
  assert.equal(f.db.select().from(vkInbox).all().filter((row) => row.eventId === 'same').length, 1);
  assert.ok(!f.sent().some((call) => call.body.peer_id === '1'));
  release();
  await until(() => f.sent().some((call) => call.body.peer_id === '1'));
});

test('VK retries are bounded, reuse random_id, and errors expose neither token nor provider text', async (t) => {
  const f = fixture(t);
  await f.start();
  f.rateLimit();
  await f.service.transport.send({ userId: '1' }, { text: 'test' });
  assert.equal(f.sent().length, 2);
  assert.equal(f.sent()[0]!.body.random_id, f.sent()[1]!.body.random_id);
  await f.service.configure(false, group, f.service.get().options);
  f.deny();
  await f.service.configure(true, group, f.service.get().options);
  assert.equal(f.service.status().state, 'failed');
  assert.ok(!f.service.status().lastError.includes(token));
  assert.ok(!f.service.status().lastError.includes('secret'));
  assert.ok(!f.service.status().lastError.includes('session-key'));
});

test('pending VK inbox and ts resume, and long poll failure codes keep the transport running', async (t) => {
  const f = fixture(t);
  await f.service.configure(false, group, f.service.get().options);
  f.db.insert(vkInbox).values({ eventId: 'evt-10', update: message('evt-10', 4, '/start') }).run();
  f.db.update(vkSettings).set({ ts: '11' }).where(eq(vkSettings.id, 1)).run();
  await f.start();
  await until(() => f.sent().length === 1 && f.calls.some((call) => call.method === 'longpoll'));
  assert.equal(f.calls.find((call) => call.method === 'longpoll')!.body.ts, '11');
  const servers = () => f.calls.filter((call) => call.method === 'groups.getLongPollServer').length;
  const before = servers();
  f.failNext(1, '77');
  f.push([]);
  await until(() => f.service.get().ts === '77');
  assert.equal(f.service.status().state, 'running');
  f.failNext(2);
  f.push([]);
  await until(() => servers() > before);
  assert.equal(f.service.status().state, 'running');
  f.failNext(3);
  f.push([]);
  await until(() => f.service.get().ts === '1');
  assert.equal(f.service.status().state, 'running');
});

test('a missing VK token or failed polling leaves HTTP and Telegram available', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'reality-vk-app-'));
  const connection = openDatabase(dir);
  const service = createVkService(connection.db, undefined);
  const disconnect = await service.transport.connect(async () => {});
  await service.configure(true, group, service.get().options);
  assert.equal(service.status().state, 'failed');
  assert.equal(service.status().tokenConfigured, false);
  await disconnect();
  await service.close();
  connection.close();
  const app = buildApp(readConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'test-only-bootstrap-password-1234567', LOG_LEVEL: 'silent' }));
  try { assert.equal((await app.inject('/health')).statusCode, 200); assert.equal((await app.inject('/')).statusCode, 200); }
  finally { await app.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('temporary VK polling failures stop after bounded retries and settings restore polling', async (t) => {
  const f = fixture(t);
  await f.start();
  const mark = f.calls.length;
  f.pollFails(503);
  f.push([]);
  await until(() => f.service.status().state === 'failed');
  assert.ok(f.calls.slice(mark).filter((call) => call.method === 'longpoll').length <= 4);
  assert.ok(!f.service.status().lastError.includes(token));
  f.pollFails(0);
  await f.service.configure(true, group, f.service.get().options);
  f.push([message('again', 5, '/start')]);
  await until(() => f.sent().length === 1);
  assert.equal(f.service.status().state, 'running');
});

test('VK polling errors do not stop Telegram delivery or HTTP', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'reality-vk-both-'));
  const vk = mockApi();
  vk.pollFails(503);
  const telegramCalls: string[] = [];
  const batches: unknown[][] = [];
  let waiter: ((updates: unknown[]) => void) | undefined;
  const telegramFetch: typeof fetch = async (input, options) => {
    const method = String(input).split('/').at(-1)!;
    telegramCalls.push(method);
    if (method === 'getMe') return Response.json({ ok: true, result: { id: 1, is_bot: true, first_name: 'Tg', username: 'tg_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } });
    if (method === 'getUpdates') {
      let batch = batches.shift();
      if (!batch) batch = await new Promise<unknown[]>((resolve, reject) => {
        waiter = resolve;
        options?.signal?.addEventListener('abort', () => { waiter = undefined; reject(new Error('aborted')); }, { once: true });
      });
      return Response.json({ ok: true, result: batch });
    }
    return Response.json({ ok: true, result: method === 'sendMessage' ? { message_id: 1, date: 1, chat: { id: 1, type: 'private' }, text: 'ok' } : true });
  };
  const connection = openDatabase(dir);
  const vkService = createVkService(connection.db, token, vk.fetcher);
  await vkService.configure(false, group, { ...vkService.get().options, retryDelayMs: 100 });
  connection.db.update(vkSettings).set({ enabled: true }).where(eq(vkSettings.id, 1)).run();
  const telegram = createTelegramService(connection.db, '123456:test_token_not_real', telegramFetch);
  await telegram.configure(true, { ...telegram.get().options, retryDelayMs: 100 });
  await vkService.close();
  await telegram.close();
  connection.close();
  const app = buildApp(readConfig({ DATA_DIR: dir, ADMIN_PASSWORD: 'test-only-bootstrap-password-1234567', LOG_LEVEL: 'silent', VK_BOT_TOKEN: token, TELEGRAM_BOT_TOKEN: '123456:test_token_not_real' }), [], undefined, telegramFetch, vk.fetcher);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  try {
    await app.ready();
    assert.equal((await app.inject('/health')).statusCode, 200);
    await until(() => Boolean(waiter));
    waiter!([{ update_id: 1, message: { message_id: 1, date: 1, chat: { id: 8, type: 'private' }, from: { id: 8, is_bot: false, first_name: 'Tg' }, text: '/start' } }]);
    await until(() => telegramCalls.includes('sendMessage'));
    const stored = openDatabase(dir);
    try {
      const rows = stored.db.select().from(participants).all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0]!.transport, 'telegram');
    } finally { stored.close(); }
    assert.equal((await app.inject('/')).statusCode, 200);
  } finally { await app.close(); }
});

test('changing the VK community clears the previous inbox and ts', async (t) => {
  const f = fixture(t);
  await f.start();
  f.db.insert(vkInbox).values({ eventId: 'keep', update: message('keep', 3, '/start') }).run();
  await f.service.configure(true, group + 1, f.service.get().options);
  assert.equal(f.db.select().from(vkInbox).all().length, 0);
  assert.equal(f.service.get().groupId, group + 1);
  assert.equal(f.service.status().state, 'running');
});

test('VK admin protects the token and applies the community id with a session and CSRF', async (t) => {
  const f = fixture(t);
  const password = 'vk-admin-test';
  f.db.insert(administrator).values({ id: 1, username: 'admin', salt: 'test', passwordHash: scryptSync(password, 'test', 64).toString('hex'), mustChangePassword: false }).run();
  const app = buildApp(readConfig({ DATA_DIR: f.dir, LOG_LEVEL: 'silent', VK_BOT_TOKEN: token }), [], undefined, undefined, f.fetcher);
  try {
    const url = '/admin/settings/vk';
    assert.equal((await app.inject(url)).headers.location, '/admin/login');
    const login = await app.inject('/admin/login');
    let cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(login.body)![1]!;
    const auth = await app.inject({ method: 'POST', url: '/admin/login', headers: { cookie }, payload: { username: 'admin', password, csrf } });
    cookie = String(auth.headers['set-cookie']).split(';')[0]!;
    const page = await app.inject({ url, headers: { cookie } });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /ВКонтакте/);
    assert.ok(!page.body.includes(token));
    assert.ok(!page.body.includes('session-key'));
    const value = /name="csrf" value="([^"]+)"/.exec(page.body)![1]!;
    const post = (payload: Record<string, string>) => app.inject({ method: 'POST', url, headers: { cookie }, payload: { ...payload, csrf: value } });
    assert.equal((await app.inject({ method: 'POST', url, headers: { cookie }, payload: { action: 'probe' } })).statusCode, 403);
    const options = Object.fromEntries(Object.entries(f.service.get().options).map(([key, setting]) => [key, String(setting)]));
    assert.equal((await post({ action: 'configure', enabled: 'on', groupId: String(group), ...options })).statusCode, 200);
    const enabled = await app.inject({ url, headers: { cookie } });
    assert.match(enabled.body, /https:\/\/vk\.me\/reality_builder/);
    assert.ok(!enabled.body.includes(token));
    assert.equal((await post({ action: 'probe' })).statusCode, 200);
    assert.equal((await post({ action: 'configure', enabled: 'on', groupId: '0', ...options })).statusCode, 400);
    assert.equal((await post({ action: 'configure', ...options, groupId: String(group) })).statusCode, 200);
    assert.equal(f.service.get().enabled, false);
    assert.equal((await app.inject('/health')).statusCode, 200);
  } finally { await app.close(); }
});

test('shutdown cancels an outgoing VK retry without another API attempt', async (t) => {
  const f = fixture(t);
  await f.start();
  f.rateLimit();
  const sending = f.service.transport.send({ userId: '1' }, { text: 'test' }).then(() => null, (error: unknown) => error);
  await until(() => f.sent().length === 1);
  await f.service.close();
  assert.ok(await sending instanceof Error);
  assert.equal(f.sent().length, 1);
});
