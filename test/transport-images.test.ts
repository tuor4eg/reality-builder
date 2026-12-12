import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDatabase } from '../src/db/database.ts';
import { createTelegramService } from '../src/modules/telegram/service.ts';
import { createVkService } from '../src/modules/vk/service.ts';
import type { OutgoingMessage } from '../src/modules/bot/index.ts';
import { createImageService } from '../src/modules/images/service.ts';
import { createEventService } from '../src/modules/events/service.ts';
import { createParticipantService } from '../src/modules/participants/service.ts';
import { createBotCore } from '../src/modules/bot/core.ts';
import { createMailingService } from '../src/modules/mailings/service.ts';
import { publishedStageResults, mailingDeliveries } from '../src/db/schema.ts';

const image = { data: Buffer.from([255, 216, 255, 217]), mimeType: 'image/jpeg', fileName: 'event.jpg' };
const buttons = [{ kind: 'link' as const, label: 'Событие', url: 'https://example.com/events/test' }];
function fixture(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'transport-images-')); const db = openDatabase(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return db;
}
async function telegramBody(init: RequestInit | undefined): Promise<Record<string, unknown>> {
  if (!String(new Headers(init?.headers).get('content-type')).startsWith('multipart/')) return JSON.parse(String(init?.body));
  // grammY emits a streaming multipart body with compact header syntax.
  const payload = Buffer.from(await new Response(init?.body).arrayBuffer());
  const boundary = /boundary=([^;]+)/.exec(new Headers(init?.headers).get('content-type')!)![1]!;
  const result: Record<string, unknown> = {};
  for (const part of payload.toString('latin1').split('--' + boundary).slice(1, -1)) {
    const offset = part.indexOf('\r\n\r\n');
    const header = part.slice(0, offset);
    const name = /name="([^"]+)"/.exec(header)![1]!;
    const data = Buffer.from(part.slice(offset + 4, -2), 'latin1');
    result[name] = header.includes('filename=') ? data : data.toString('utf8');
  }
  return result;
}

test('Telegram uploads bytes, preserves HTML and keyboard in caption, splits long text and supports channels', async (t) => {
  const f = fixture(t); const calls: { method: string; body: Record<string, unknown> }[] = [];
  let rateLimit = false;
  const fetcher: typeof fetch = async (input, init) => {
    const method = String(input).split('/').at(-1)!; const body = await telegramBody(init); calls.push({ method, body });
    if (method === 'sendPhoto' && rateLimit) { rateLimit = false; return Response.json({ ok: false, error_code: 429, description: 'private', parameters: { retry_after: 0 } }); }
    const result = method === 'getMe' ? { id: 1, is_bot: true, first_name: 'Bot' }
      : method === 'getChat' ? { id: -1001, type: 'channel' }
      : method === 'getChatMember' ? { status: 'administrator', can_post_messages: true }
      : { message_id: 1, date: 1, chat: { id: 10, type: 'private' } };
    return Response.json({ ok: true, result });
  };
  const service = createTelegramService(f.db, '123456:test_token', fetcher); t.after(() => service.close());
  await service.configure(false, { ...service.get().options, retryDelayMs: 100 });
  const text = '<Title>\n' + '&'.repeat(1016); assert.equal(text.length, 1024);
  await service.transport.send({ userId: '10' }, { text, image, buttons });
  let photos = calls.filter((call) => call.method === 'sendPhoto'); assert.equal(photos.length, 1);
  assert.equal(photos[0]!.body.caption, '<b>&lt;Title&gt;</b>\n' + '&amp;'.repeat(1016));
  assert.deepEqual(photos[0]!.body[String(photos[0]!.body.photo).slice(9)], image.data);
  assert.equal(JSON.parse(String(photos[0]!.body.reply_markup)).inline_keyboard[0][0].url, buttons[0]!.url);
  calls.length = 0;
  const long = 'Заголовок\n' + '😀<&'.repeat(2400);
  await service.transport.send({ userId: '10' }, { text: long, image, buttons });
  assert.equal(calls[0]!.method, 'sendPhoto'); assert.equal(calls[0]!.body.caption, undefined);
  const parts = calls.filter((call) => call.method === 'sendMessage'); assert.ok(parts.length > 1);
  const decoded = parts.map((part) => String(part.body.text).replace(/<\/?b>/g, '').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')).join('');
  assert.equal(decoded, long); assert.equal((parts.at(-1)!.body.reply_markup as { inline_keyboard: unknown[] }).inline_keyboard.length, 1);
  calls.length = 0; rateLimit = true;
  service.saveChannel('News', '-1001', true);
  await service.publish(service.channels()[0]!.id, { text: 'Channel', image, buttons });
  photos = calls.filter((call) => call.method === 'sendPhoto'); assert.equal(photos.length, 2);
  for (const photo of photos) { assert.equal(photo.body.chat_id, '-1001'); assert.deepEqual(photo.body[String(photo.body.photo).slice(9)], image.data); }
  calls.length = 0;
  await service.transport.send({ userId: '10' }, { text: 'No photo', buttons }); assert.deepEqual(calls.map((call) => call.method), ['sendMessage']);
});

test('VK uploads multipart without token, saves attachment and combines or separates full text with buttons', async (t) => {
  const f = fixture(t); const calls: { method: string; body: Record<string, string> }[] = []; let uploadAttempts = 0; let sendAttempts = 0;
  const token = 'vk1.test_private_token_value';
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input); assert.ok(!url.includes(token));
    if (url.startsWith('https://pu.vk.com/')) {
      uploadAttempts++; assert.equal(init?.redirect, 'error'); assert.ok(init?.signal); assert.ok(init?.body instanceof FormData);
      const form = init.body; assert.equal(form.get('access_token'), null);
      const photo = form.get('photo') as File; assert.equal(photo.type, image.mimeType); assert.equal(photo.name, image.fileName); assert.deepEqual(Buffer.from(await photo.arrayBuffer()), image.data);
      if (uploadAttempts === 1) return new Response('', { status: 503 });
      return Response.json({ server: 1, photo: '[{"photo":"private-upload"}]', hash: 'private-hash' });
    }
    const method = url.split('/').at(-1)!; const body = Object.fromEntries(new URLSearchParams(String(init?.body))); calls.push({ method, body });
    assert.equal(body.access_token, token);
    if (method === 'photos.getMessagesUploadServer') { assert.equal(body.peer_id, '10'); return Response.json({ response: { upload_url: 'https://pu.vk.com/upload' } }); }
    if (method === 'photos.saveMessagesPhoto') { assert.equal(body.hash, 'private-hash'); return Response.json({ response: [{ owner_id: -1, id: 2, access_key: 'access' }] }); }
    if (method === 'messages.send' && sendAttempts++ === 0) return Response.json({ error: { error_code: 6, error_msg: token } });
    return Response.json({ response: 1 });
  };
  const service = createVkService(f.db, token, fetcher); t.after(() => service.close());
  await service.configure(false, 1, { ...service.get().options, retryDelayMs: 100 });
  await service.transport.send({ userId: '10' }, { text: 'a'.repeat(9000), image, buttons });
  let sends = calls.filter((call) => call.method === 'messages.send'); assert.equal(sends.length, 2);
  assert.equal(sends[0]!.body.random_id, sends[1]!.body.random_id);
  assert.equal(sends[1]!.body.attachment, 'photo-1_2_access'); assert.equal(sends[1]!.body.message!.length, 9000);
  assert.equal(JSON.parse(sends[1]!.body.keyboard!).buttons[0][0].action.link, buttons[0]!.url);
  calls.length = 0;
  const long = '😀'.repeat(4600);
  await service.transport.send({ userId: '10' }, { text: long, image, buttons });
  sends = calls.filter((call) => call.method === 'messages.send'); assert.equal(sends.length, 4);
  assert.equal(sends[0]!.body.attachment, 'photo-1_2_access'); assert.equal(sends[0]!.body.message, undefined);
  assert.equal(sends.slice(1).map((call) => call.body.message).join(''), long); assert.ok(sends.at(-1)!.body.keyboard);
  calls.length = 0;
  await service.transport.send({ userId: '10' }, { text: 'Plain', buttons }); assert.deepEqual(calls.map((call) => call.method), ['messages.send']);
});

test('VK rejects unsafe upload addresses and malformed saved photos without leaking provider details', async (t) => {
  const f = fixture(t);
  for (const address of ['http://pu.vk.com/upload', 'https://vk.com.evil.example/upload', 'https://user:pass@pu.vk.com/upload', 'https://127.0.0.1/upload', 'https://pu.vk.com:444/upload']) {
    let requests = 0;
    const service = createVkService(f.db, 'vk1.test_private_token_value', async () => { requests++; return Response.json({ response: { upload_url: address } }); });
    await assert.rejects(service.transport.send({ userId: '10' }, { text: 'x', image }), /небезопасный/); assert.equal(requests, 1); await service.close();
  }
  const service = createVkService(f.db, 'vk1.test_private_token_value', async (input) => {
    if (String(input).endsWith('photos.getMessagesUploadServer')) return Response.json({ response: { upload_url: 'https://pu.vk.com/upload' } });
    if (String(input).includes('pu.vk.com')) return Response.json({ server: 1, photo: 'photo', hash: 'hash' });
    return Response.json({ response: [{ owner_id: -1, id: 'secret-provider-details' }] });
  });
  await assert.rejects(service.transport.send({ userId: '10' }, { text: 'x', image }), (error: Error) => !error.message.includes('secret') && /не сохранил/.test(error.message)); await service.close();
});

const base = Date.UTC(2035, 0, 1);
function world(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t); let now = base;
  const events = createEventService(f.db, () => now); const members = createParticipantService(f.db, events, () => now); const pictures = createImageService(f.db, () => now);
  const owner = events.createEvent({ title: 'Event', description: 'Description', timezone: 'UTC', startsAt: base + 1000, endsAt: base + 30000, publicationAt: base + 31000, autoPublish: false });
  const first = events.saveStage(owner.id, { title: 'First', description: '', task: 'Task', example: null, maxLength: 100, opensAt: base + 1000, closesAt: base + 8000, autoPublish: false });
  const second = events.saveStage(owner.id, { title: 'Second', description: '', task: 'Task2', example: null, maxLength: 100, opensAt: base + 10000, closesAt: base + 20000, autoPublish: false });
  const put = (slot: 'event' | 'stage' | 'final', id: number, expected: number | null, marker: number) => pictures.replace(slot, id, expected, { ...image, data: Buffer.from([marker]), byteSize: 1, width: 1, height: 1 })!;
  return { ...f, events, members, pictures, owner, first, second, put, at: (value: number) => { now = value; }, clock: () => now };
}

test('only start greetings receive covers; menu, task, subscription and confirmation remain text-only', async (t) => {
  const w = world(t); w.put('event', w.owner.id, null, 1); w.put('stage', w.first.id, null, 2); w.events.announce(w.owner.id);
  const sent: OutgoingMessage[] = [];
  const core = createBotCore(w.db, w.members, w.events, async (_id, message) => { sent.push(message); }, w.clock);
  const sender = { conversationId: '10', userId: '10' };
  await core.receive('test', { ...sender, kind: 'command', command: 'start' }); assert.equal(sent.at(-1)!.image?.data[0], 1);
  const infoButton = sent.at(-1)!.buttons!.find((button) => button.kind === 'action' && button.actionId === 'info'); assert.ok(infoButton?.kind === 'action');
  await core.receive('test', { ...sender, kind: 'action', actionId: infoButton.actionId, params: infoButton.params }); assert.equal(sent.at(-1)!.image, undefined);
  const person = w.members.register('test', '10'); w.members.join(person.id, w.owner.id); w.at(base + 1000); w.events.reconcile();
  for (const command of ['event', 'task', 'progress', 'settings', 'help']) { await core.receive('test', { ...sender, kind: 'command', command }); assert.equal(sent.at(-1)!.image, undefined); }
  await core.receive('test', { ...sender, kind: 'text', text: 'Idea' }); assert.equal(sent.at(-1)!.image, undefined);
  const confirm = sent.at(-1)!.buttons!.find((button) => button.kind === 'action' && button.actionId === 'submission-confirm'); assert.ok(confirm?.kind === 'action');
  await core.receive('test', { ...sender, kind: 'action', actionId: confirm.actionId, params: confirm.params }); assert.equal(sent.at(-1)!.image, undefined);
});

test('persistent mailings resolve pinned images at delivery, including daily digest and final, after restart', async (t) => {
  const w = world(t); const cover = w.put('event', w.owner.id, null, 1); w.put('stage', w.first.id, null, 2); w.put('stage', w.second.id, null, 3); w.put('final', w.owner.id, null, 4);
  const sent: OutgoingMessage[] = [];
  const gateway = { channels: () => [{ id: 1, name: 'News', enabled: true }], running: () => true, participateUrl: () => 'https://example.com',
    async sendDirect(_transport: string, _user: string, message: OutgoingMessage) { sent.push(message); }, async sendChannel(_id: number, message: OutgoingMessage) { sent.push(message); } };
  const create = () => createMailingService(w.db, w.events, w.members, gateway, () => 'https://example.com', w.clock);
  let mailings = create(); mailings.savePolicy(w.owner.id, { announcement: { telegram: true, vk: true, channels: true }, stageOpen: { telegram: true, vk: true, channels: true }, stageResult: { telegram: true, vk: true, channels: true }, finalResult: { telegram: true, vk: true, channels: true } });
  const user = w.members.register('telegram', '10'); w.members.setAnnouncements(user.id, true);
  const vk = w.members.register('vk', '11'); w.members.setAnnouncements(vk.id, true);
  w.events.announce(w.owner.id); mailings.onTransition({ entity: 'event', id: w.owner.id, from: 'draft', to: 'announced', at: base });
  assert.equal(mailings.list()[0]!.imageId, cover); assert.equal(w.db.select().from(mailingDeliveries).all().length, 3);
  w.put('event', w.owner.id, cover, 9); assert.ok(w.pictures.get(cover));
  mailings = create(); // New factory instance recovers queued deliveries, with no captured image bytes.
  async function drain(marker: number) {
    sent.length = 0;
    for (let i = 0; i < 10; i++) { const tg = await mailings.deliverOne('telegram'); const vk = await mailings.deliverOne('vk'); if (tg === 'idle' && vk === 'idle') break; }
    assert.equal(sent.length, 3); for (const message of sent) assert.equal(message.image?.data[0], marker);
  }
  await drain(1); w.members.join(user.id, w.owner.id); w.members.join(vk.id, w.owner.id);
  w.at(base + 1000); w.events.reconcile(); mailings.reconcile(); await drain(2);
  w.at(base + 8000); w.events.reconcile();
  w.db.insert(publishedStageResults).values({ stageId: w.first.id, sourceHash: 'test', full: { title: 'Result', parts: [] }, short: 'Digest', publishedAt: base + 8000, sourceCount: 0, meaningCount: 0 }).run();
  w.at(base + 10000); w.events.reconcile(); mailings.reconcile(); assert.equal(mailings.list()[0]!.kind, 'stage_digest'); await drain(3);
  mailings.scheduleFinalResult(w.owner.id, 'Final'); await drain(4);
  assert.doesNotMatch(JSON.stringify(mailings.list()), /base64|mimeType|"data"/);
});
