import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { events as eventTable } from '../src/db/schema.ts';
import { openDatabase } from '../src/db/database.ts';
import { createEventService } from '../src/modules/events/service.ts';
import { createParticipantService } from '../src/modules/participants/service.ts';
import { createBot } from '../src/modules/bot/index.ts';
import type { Button } from '../src/modules/bot/index.ts';
import { createBotCore } from '../src/modules/bot/core.ts';
import { createTestTransport } from '../src/modules/bot/test-transport.ts';

const base = Date.UTC(2030, 0, 1);
function fixture(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'reality-participants-'));
  const database = openDatabase(dir);
  let now = base;
  const events = createEventService(database.db, () => now);
  const participants = createParticipantService(database.db, events, () => now);
  const first = createTestTransport('first');
  const second = createTestTransport('second');
  const errors: string[] = [];
  const core = createBotCore(database.db, participants, events, async (id, message, conversationId) => {
    const participant = participants.participant(id);
    return bot.send(participant.transport, {
      userId: participant.externalUserId, ...(conversationId === undefined ? {} : { conversationId }),
    }, message);
  }, () => now);
  const bot = createBot([first.transport, second.transport], core.receive, (_error, id) => { errors.push(id); });
  t.after(async () => { await bot.stop(); database.close(); rmSync(dir, { recursive: true, force: true }); });
  const createEvent = (slug = 'neutral') => events.createEvent({
    slug, title: 'Neutral event', description: 'Event description',
    welcomeMessage: 'Welcome text', participationRules: 'Participation rules',
    informationUrl: 'https://example.com/event', timezone: 'UTC',
    startsAt: base + 1000, endsAt: base + 10000, publicationAt: base + 11000, autoPublish: true,
  });
  const createStage = (eventId: number, position: number, start: number, end: number) => events.saveStage(eventId, {
    position, title: 'Stage ' + position, description: 'Stage description', task: 'Secret task ' + position,
    example: 'Secret example ' + position, maxLength: 150, opensAt: base + start, closesAt: base + end, autoPublish: null,
  });
  function last(userId = 'user', transport = first) {
    const messages = transport.messages.filter((entry) => entry.recipient.userId === userId);
    return messages[messages.length - 1]!.message;
  }
  async function command(command: string, userId = 'user', args?: string[], transport = first) {
    await transport.receive({ kind: 'command', conversationId: 'room-' + userId, userId, command,
      ...(args === undefined ? {} : { args }) });
    return last(userId, transport);
  }
  async function click(button: Button, userId = 'user', transport = first) {
    assert.equal(button.kind, 'action');
    if (button.kind !== 'action') throw new Error('Expected action');
    await transport.receive({
      kind: 'action', conversationId: 'room-' + userId, userId, actionId: button.actionId, params: button.params,
    });
    return last(userId, transport);
  }
  return {
    dataDir: dir, database, events, participants, first, second, bot, core, errors, createEvent, createStage, last, command, click,
    at(offset: number) { now = base + offset; },
  };
}
function action(buttons: readonly Button[] | undefined, id: string) {
  const result = buttons?.find((button) => button.kind === 'action' && button.actionId === id);
  assert.ok(result, 'Missing button ' + id);
  return result;
}

test('registration is unique per transport and refreshes activity and only provided names', (t) => {
  const f = fixture(t);
  const first = f.participants.register('first', '123', 'Name');
  assert.equal(first.announcements, false);
  assert.equal(first.blocked, false);
  assert.equal(f.participants.memberships(first.id).length, 0);
  f.at(500);
  const same = f.participants.register('first', '123');
  assert.equal(same.id, first.id);
  assert.equal(same.displayName, 'Name');
  assert.equal(same.lastActiveAt, base + 500);
  assert.equal(same.registeredAt, base);
  assert.equal(f.participants.register('first', '123', 'Updated').displayName, 'Updated');
  assert.notEqual(f.participants.register('second', '123').id, first.id);
  assert.throws(() => f.database.db.run(sql`INSERT INTO participants
    (transport, external_user_id, registered_at, last_active_at) VALUES ('first', '123', 0, 0)`));
});

test('membership and independent subscriptions persist without duplicate joins resetting preferences', (t) => {
  const f = fixture(t);
  const event = f.createEvent();
  const participant = f.participants.register('first', '123');
  assert.throws(() => f.participants.join(participant.id, event.id));
  f.events.announce(event.id);
  const joined = f.participants.join(participant.id, event.id);
  assert.equal(joined.notifications, true);
  assert.equal(f.participants.participant(participant.id).announcements, false);
  f.participants.setNotifications(participant.id, event.id, false);
  f.participants.setAnnouncements(participant.id, true);
  assert.equal(f.participants.join(participant.id, event.id).notifications, false);
  assert.equal(f.participants.join(participant.id, event.id).joinedAt, joined.joinedAt);
  f.participants.setAnnouncements(participant.id, false);
  assert.equal(f.participants.membership(participant.id, event.id)?.notifications, false);
  f.at(10000);
  f.events.reconcile();
  assert.equal(f.participants.join(participant.id, event.id).notifications, false);
  assert.equal(f.participants.memberships(participant.id).length, 1);
  assert.throws(() => f.participants.join(f.participants.register('first', 'other').id, event.id));
});

test('first contact registers a user without membership and hides drafts', async (t) => {
  const f = fixture(t);
  f.createEvent();
  await f.bot.start();
  await f.first.receive({ conversationId: 'room', userId: 'user', displayName: 'Test', text: 'Hello' });
  assert.match(f.last().text, /нет доступного события/);
  const participant = f.participants.list()[0]!;
  assert.equal(participant.displayName, 'Test');
  assert.equal(f.participants.memberships(participant.id).length, 0);
});

test('joining requires the user-owned confirmation button after reading event information', async (t) => {
  const f = fixture(t);
  const event = f.createEvent();
  f.createStage(event.id, 1, 1000, 5000);
  f.createStage(event.id, 2, 5000, 10000);
  f.events.announce(event.id);
  await f.bot.start();
  const introduction = await f.command('start');
  assert.match(introduction.text, /Welcome text/);
  assert.match(introduction.text, /Participation rules/);
  assert.match(introduction.text, /включатся уведомления/);
  assert.ok(!JSON.stringify(introduction).includes('Secret'));
  assert.ok(introduction.buttons?.some((button) => button.kind === 'link'));
  const participant = f.participants.list()[0]!;
  assert.equal(f.participants.memberships(participant.id).length, 0);
  assert.match((await f.command('join')).text, /Доступные команды/);
  const confirmation = action(introduction.buttons, 'join');
  const wrongUser = await f.click(confirmation, 'another');
  assert.match(wrongUser.text, /другому участнику/);
  assert.equal(f.participants.memberships(f.participants.list()[1]!.id).length, 0);
  const joined = await f.click(confirmation);
  assert.match(joined.text, /Вы участвуете/);
  assert.equal(f.participants.membership(participant.id, event.id)?.notifications, true);
  assert.match((await f.click(confirmation)).text, /устарела/);
  f.at(1000);
  const task = await f.command('task');
  assert.match(task.text, /Secret task 1/);
  assert.ok(!JSON.stringify(task).includes('Secret task 2'));
  assert.match((await f.command('status')).text, /Завершено этапов: 0 из 2/);
  assert.match((await f.command('rules')).text, /Participation rules/);
});

test('bot subscription actions explicitly toggle each subscription independently', async (t) => {
  const f = fixture(t);
  const event = f.createEvent();
  f.events.announce(event.id);
  await f.bot.start();
  const start = await f.command('start');
  await f.click(action(start.buttons, 'join'));
  let menu = await f.command('subscriptions');
  assert.match(menu.text, /Анонсы будущих событий: выключены/);
  await f.click(action(menu.buttons, 'announcements-on'));
  menu = await f.command('subscriptions');
  await f.click(action(menu.buttons, 'notifications-off'));
  const participant = f.participants.list()[0]!;
  assert.equal(participant.announcements, true);
  assert.equal(f.participants.membership(participant.id, event.id)?.notifications, false);
  menu = await f.command('subscriptions');
  await f.click(action(menu.buttons, 'announcements-off'));
  assert.equal(f.participants.participant(participant.id).announcements, false);
  assert.equal(f.participants.membership(participant.id, event.id)?.notifications, false);
});

test('pause, finalization and completion are reflected without revealing future tasks', async (t) => {
  const f = fixture(t);
  const event = f.createEvent();
  f.createStage(event.id, 1, 1000, 5000);
  f.createStage(event.id, 2, 5000, 10000);
  f.events.announce(event.id);
  await f.bot.start();
  const invitation = await f.command('start');
  f.events.setPaused(event.id, true);
  assert.match((await f.click(action(invitation.buttons, 'join'))).text, /недоступно/);
  assert.match((await f.command('start')).text, /приостановлено/);
  f.events.setPaused(event.id, false);
  await f.click(action((await f.command('start')).buttons, 'join'));
  f.at(1000);
  assert.match((await f.command('task')).text, /Secret task 1/);
  f.events.setPaused(event.id, true);
  assert.ok(!JSON.stringify(await f.command('task')).includes('Secret task'));
  f.at(10000);
  assert.match((await f.command('start')).text, /Готовим результаты/);
  f.database.db.update(eventTable).set({ state: 'completed' }).where(eq(eventTable.id, event.id)).run();
  const completed = await f.command('start');
  assert.match(completed.text, /Событие завершено/);
  assert.ok(completed.buttons?.some((button) => button.kind === 'link'));
  assert.equal(f.participants.memberships(f.participants.list()[0]!.id).length, 1);
});

test('blocked participants cannot join, read tasks, subscribe or receive future mailings', async (t) => {
  const f = fixture(t);
  const event = f.createEvent();
  f.createStage(event.id, 1, 1000, 10000);
  f.events.announce(event.id);
  await f.bot.start();
  const invitation = await f.command('start');
  const participant = f.participants.list()[0]!;
  f.participants.setBlocked(participant.id, true);
  assert.match((await f.click(action(invitation.buttons, 'join'))).text, /недоступно/);
  assert.equal(f.participants.memberships(participant.id).length, 0);
  f.participants.setBlocked(participant.id, false);
  f.participants.join(participant.id, event.id);
  f.participants.setAnnouncements(participant.id, true);
  f.participants.setBlocked(participant.id, true);
  f.at(1000);
  assert.match((await f.command('task')).text, /недоступно/);
  assert.ok(!JSON.stringify(await f.command('start')).includes('Secret'));
  assert.equal(f.participants.announcementRecipients().length, 0);
  assert.equal(f.participants.eventRecipients(event.id).length, 0);
  assert.equal(f.participants.eventCounts(event.id).joined, 1);
  assert.equal(f.participants.eventCounts(event.id).subscribed, 1);
  assert.throws(() => f.participants.setAnnouncements(participant.id, true));
  f.participants.setAnnouncements(participant.id, false);
  f.participants.setNotifications(participant.id, event.id, false);
  f.participants.setBlocked(participant.id, false);
  assert.equal(f.participants.membership(participant.id, event.id)?.notifications, false);
});

test('untrusted action ids, parameters, ownership and expiry cannot change participation', async (t) => {
  const f = fixture(t);
  const event = f.createEvent();
  f.events.announce(event.id);
  await f.bot.start();
  const join = action((await f.command('start')).buttons, 'join');
  assert.equal(join.kind, 'action');
  if (join.kind !== 'action') return;
  for (const [actionId, params] of [
    ['join', null], ['join', { token: 'forged' }], ['unknown', join.params],
    ['join', { ...join.params, eventId: '1' }], ['notifications-on', join.params],
  ] as const) {
    await f.first.receive({ kind: 'action', conversationId: 'room', userId: 'user', actionId, params });
    assert.equal(f.participants.memberships(f.participants.list()[0]!.id).length, 0);
  }
  assert.ok(!JSON.stringify(await f.command('event', 'user', [String(f.createEvent('draft').id)])).includes('Welcome'));
  assert.match((await f.command('event', 'user', ['not-an-id'])).text, /Некорректный ID/);
  f.at(24 * 60 * 60 * 1000 + 1);
  assert.match((await f.click(join)).text, /устарела|завершён/);
});

test('actions remain bound to the original event and event participation is modeled independently', async (t) => {
  const f = fixture(t);
  const first = f.createEvent();
  f.events.announce(first.id);
  await f.bot.start();
  const oldJoin = action((await f.command('start')).buttons, 'join');
  f.at(10000);
  f.events.reconcile();
  f.database.db.update(eventTable).set({ state: 'completed' }).where(eq(eventTable.id, first.id)).run();
  const second = f.events.createEvent({
    title: 'Second', description: 'Second event', timezone: 'UTC', startsAt: base + 20000,
    endsAt: base + 30000, publicationAt: base + 40000, autoPublish: true,
  });
  f.events.announce(second.id);
  assert.match((await f.click(oldJoin)).text, /недоступно/);
  const participant = f.participants.list()[0]!;
  assert.equal(f.participants.membership(participant.id, second.id), undefined);
  await f.click(action((await f.command('start')).buttons, 'join'));
  assert.ok(f.participants.membership(participant.id, second.id));
});

test('transport failures are isolated and individual adapters can be restarted', async (t) => {
  const f = fixture(t);
  f.first.failures.connect = true;
  await f.bot.start();
  assert.equal(f.bot.statuses().first, 'failed');
  assert.equal(f.bot.statuses().second, 'running');
  await f.command('start', 'user', undefined, f.second);
  assert.match(f.last('user', f.second).text, /нет доступного/);
  f.first.failures.connect = false;
  await f.bot.startTransport('first');
  assert.equal(f.bot.statuses().first, 'running');
  f.first.failures.send = true;
  await f.first.receive({ kind: 'command', conversationId: 'room', userId: 'user', command: 'start' });
  assert.ok(f.errors.includes('first'));
  await f.command('start', 'other', undefined, f.second);
  assert.equal(f.last('other', f.second).text, 'Сейчас нет доступного события.');
  f.first.failures.stop = true;
  await f.bot.stopTransport('first');
  assert.equal(f.bot.statuses().first, 'failed');
  assert.equal(f.bot.statuses().second, 'running');
  f.first.failures.stop = false;
  await f.bot.stopTransport('first');
  await f.bot.startTransport('first');
  f.first.failures.send = false;
  await f.command('start');
  assert.equal(f.bot.statuses().first, 'running');
  assert.throws(() => createBot([f.first.transport, f.first.transport]));
});

test('direct outgoing messages use participant transport and leave all user settings unchanged', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  await f.command('start', 'same', undefined, f.first);
  await f.command('start', 'same', undefined, f.second);
  const participant = f.participants.list({ transport: 'second' })[0]!;
  const before = f.participants.participant(participant.id);
  const firstCount = f.first.messages.length;
  await f.core.sendToParticipant(participant.id, { text: 'Independent message' });
  assert.equal(f.first.messages.length, firstCount);
  assert.equal(f.last('same', f.second).text, 'Independent message');
  assert.deepEqual(f.participants.participant(participant.id), before);
  assert.equal(f.participants.memberships(participant.id).length, 0);
});

test('participant search, filters, counts and subscriptions are available without admin opt-in mutations', (t) => {
  const f = fixture(t);
  const event = f.createEvent();
  f.events.announce(event.id);
  const first = f.participants.register('first', 'external-one', 'Example Name');
  const second = f.participants.register('second', 'external-two', 'Other');
  f.participants.join(first.id, event.id);
  f.participants.setBlocked(second.id, true);
  assert.deepEqual(f.participants.list({ search: String(first.id) }).map((p) => p.id), [first.id]);
  assert.deepEqual(f.participants.list({ search: 'external-two' }).map((p) => p.id), [second.id]);
  assert.deepEqual(f.participants.list({ search: 'Example' }).map((p) => p.id), [first.id]);
  assert.deepEqual(f.participants.list({ transport: 'second', blocked: true }).map((p) => p.id), [second.id]);
  assert.deepEqual(f.participants.list({ eventId: event.id }).map((p) => p.id), [first.id]);
  assert.deepEqual(f.participants.eventCounts(event.id), { joined: 1, subscribed: 1 });
  f.participants.setBlocked(first.id, true);
  assert.equal(f.participants.eventCounts(event.id).subscribed, 1);
  assert.equal(f.participants.participant(first.id).announcements, false);
});

test('participant records, subscriptions and issued action ownership survive recreating services', async (t) => {
  const f = fixture(t);
  const event = f.createEvent();
  f.events.announce(event.id);
  await f.bot.start();
  const invitation = await f.command('start');
  const join = action(invitation.buttons, 'join');
  const original = f.participants.list()[0]!;
  await f.bot.stop();
  const reopened = openDatabase(f.dataDir);
  try {
    const lifecycle = createEventService(reopened.db, () => base);
    const participants = createParticipantService(reopened.db, lifecycle, () => base);
    const responses: string[] = [];
    const core = createBotCore(reopened.db, participants, lifecycle, async (_id, message) => {
      responses.push(message.text);
    }, () => base);
    if (join.kind !== 'action') throw new Error('Expected action');
    await core.receive('first', { kind: 'action', userId: 'user', conversationId: 'room', actionId: join.actionId, params: join.params });
    assert.match(responses[0]!, /Вы участвуете/);
    assert.equal(participants.register('first', 'user').id, original.id);
    participants.setNotifications(original.id, event.id, false);
    participants.setAnnouncements(original.id, true);
    assert.equal(f.participants.membership(original.id, event.id)?.notifications, false);
    assert.equal(f.participants.participant(original.id).announcements, true);
    assert.deepEqual(reopened.db.all(sql`PRAGMA foreign_key_check`), []);
  } finally { reopened.close(); }
});

test('malformed incoming interactions are isolated from other transports and users', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  await f.first.receive({
    kind: 'command', userId: 'user', conversationId: 'room', command: 42,
  } as unknown as Parameters<typeof f.first.receive>[0]);
  assert.match(f.last().text, /Некорректная команда/);
  await f.first.receive({ userId: '', conversationId: 'room', text: 'Invalid sender' });
  assert.ok(f.errors.includes('first'));
  await f.command('start', 'healthy', undefined, f.second);
  assert.match(f.last('healthy', f.second).text, /нет доступного события/);
});

test('transport shutdown waits for accepted interactions and their responses', async () => {
  const transport = createTestTransport('draining');
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  const bot = createBot([transport.transport], async () => {
    entered();
    await gate;
    await bot.send('draining', { userId: 'user' }, { text: 'Finished response' });
  });
  await bot.start();
  try {
    const incoming = transport.receive({ userId: 'user', conversationId: 'room', text: 'Hello' });
    await ready;
    const stopping = bot.stopTransport('draining');
    release();
    await Promise.all([incoming, stopping]);
    assert.equal(transport.messages[0]?.message.text, 'Finished response');
    assert.equal(bot.statuses().draining, 'stopped');
  } finally { release(); await bot.stop(); }
});
