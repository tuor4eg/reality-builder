import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { scryptSync } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { openDatabase } from '../src/db/database.ts';
import { administrator, botActions, mailingDeliveries, participants, publishedStageResults, submissionDrafts } from '../src/db/schema.ts';
import { createEventService } from '../src/modules/events/service.ts';
import { createParticipantService } from '../src/modules/participants/service.ts';
import { createMailingService, type MailingGateway } from '../src/modules/mailings/service.ts';
import type { Button } from '../src/modules/bot/index.ts';
import { buildApp } from '../src/app.ts';
import { readConfig } from '../src/config.ts';

function world(t: { after: (fn: () => unknown) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'reality-mail-'));
  const connection = openDatabase(dir);
  let now = Date.UTC(2035, 0, 2);
  const events = createEventService(connection.db, () => now);
  const members = createParticipantService(connection.db, events, () => now);
  const sent: { kind: string; transport?: string; userId?: string; channelId?: number; text: string; buttons: readonly Button[] }[] = [];
  const down = new Set<string>();
  const permanent = new Set<string>();
  const temporary = new Set<string>();
  const channels = [{ id: 5, name: 'News', enabled: true }];
  const gateway: MailingGateway = {
    channels: () => channels,
    running: (transport) => !down.has(transport),
    participateUrl: (transport) => transport === 'telegram' ? 'https://t.me/test_bot' : 'https://vk.me/club1',
    async sendDirect(transport, userId, message) {
      if (permanent.has(transport + ':' + userId)) throw Object.assign(new Error('нет доступа'), { permanent: true });
      if (temporary.has(transport + ':' + userId)) { temporary.delete(transport + ':' + userId); throw new Error('временно недоступен'); }
      if (!gateway.running(transport)) throw new Error('Транспорт не запущен');
      sent.push({ kind: 'direct', transport, userId, text: message.text, buttons: message.buttons ?? [] });
    },
    async sendChannel(channelId, message) {
      sent.push({ kind: 'channel', channelId, text: message.text, buttons: message.buttons ?? [] });
    },
  };
  const mailings = createMailingService(connection.db, events, members, gateway, () => 'https://public.example', () => now);
  const unsubscribe = events.subscribe((transition) => mailings.onTransition(transition));
  t.after(() => { unsubscribe(); connection.close(); rmSync(dir, { recursive: true, force: true }); });
  return { events, members, mailings, sent, down, permanent, temporary, channels, db: connection.db, dir,
    at: (value: number) => { now = value; },
    async drain() {
      for (let step = 0; step < 30; step++) {
        const telegram = await mailings.deliverOne('telegram');
        const vk = await mailings.deliverOne('vk');
        if (telegram === 'idle' && vk === 'idle') return;
      }
      throw new Error('delivery did not settle');
    },
  };
}
const base = Date.UTC(2035, 0, 2);
function scenario(w: ReturnType<typeof world>) {
  w.at(base);
  const owner = w.events.createEvent({ title: 'Event', description: 'Description', timezone: 'UTC', startsAt: base + 1000, endsAt: base + 30000, publicationAt: base + 40000, autoPublish: false });
  const first = w.events.saveStage(owner.id, { title: 'Stage One', description: '', task: 'TASK_ONE', example: null, maxLength: 100, opensAt: base + 1000, closesAt: base + 8000, autoPublish: false });
  const second = w.events.saveStage(owner.id, { title: 'Stage Two', description: '', task: 'TASK_TWO', example: null, maxLength: 100, opensAt: base + 12000, closesAt: base + 20000, autoPublish: false });
  w.mailings.savePolicy(owner.id, {
    announcement: { telegram: true, vk: true, channels: false },
    stageOpen: { telegram: true, vk: true, channels: false },
    stageResult: { telegram: true, vk: true, channels: false },
    finalResult: { telegram: true, vk: false, channels: false },
  });
  return { owner, first, second };
}
function publish(w: ReturnType<typeof world>, stageId: number, short = 'SHORT_RESULT') {
  w.db.insert(publishedStageResults).values({ stageId, sourceHash: 'test', full: { title: 'Result', parts: [] }, short, publishedAt: base, sourceCount: 0, meaningCount: 0 }).onConflictDoUpdate({
    target: publishedStageResults.stageId, set: { short },
  }).run();
}

test('announcement reaches only explicit subscribers and the first stage sends the task', async (t) => {
  const w = world(t);
  const { owner, first } = scenario(w);
  const subscriber = w.members.register('telegram', '10');
  w.members.setAnnouncements(subscriber.id, true);
  const member = w.members.register('vk', '11');
  w.events.announce(owner.id);
  w.members.join(member.id, owner.id);
  await w.drain();
  assert.deepEqual(w.sent.map((item) => item.userId), ['10']);
  assert.match(w.sent[0]!.text, /Event/);
  assert.equal(w.sent[0]!.buttons.some((button) => button.kind === 'action'), false);
  w.sent.length = 0;
  w.at(base + 1000);
  w.events.reconcile();
  await w.drain();
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0]!.userId, '11');
  assert.match(w.sent[0]!.text, /TASK_ONE/);
  assert.doesNotMatch(w.sent[0]!.text, /SHORT_RESULT/);
  const button = w.sent[0]!.buttons.at(-1);
  assert.equal(button?.kind === 'link' ? button.url : '', 'https://vk.me/club1');
  assert.equal(w.db.select().from(botActions).all().length, 0);
  const active = w.members.participant(member.id).lastActiveAt;
  w.db.insert(submissionDrafts).values({ participantId: member.id, stageId: first.id, text: 'draft stays', revision: 1, validationKey: null, createdAt: base, updatedAt: base }).run();
  await w.drain();
  assert.equal(w.db.select().from(submissionDrafts).all()[0]!.text, 'draft stays');
  assert.equal(w.members.participant(member.id).lastActiveAt, active);
});

test('a published result waits for the next stage and is not sent again', async (t) => {
  const w = world(t);
  const { owner, first, second } = scenario(w);
  const member = w.members.register('telegram', '11');
  w.events.announce(owner.id);
  w.members.join(member.id, owner.id);
  w.at(base + 1000);
  w.events.reconcile();
  await w.drain();
  w.at(base + 9000);
  w.events.reconcile();
  publish(w, first.id);
  w.mailings.reconcile();
  await w.drain();
  assert.equal(w.sent.filter((item) => item.text.includes('SHORT_RESULT')).length, 0);
  w.at(base + 12000);
  w.events.reconcile();
  await w.drain();
  const digest = w.sent.filter((item) => item.text.includes('TASK_TWO'));
  assert.equal(digest.length, 1);
  assert.match(digest[0]!.text, /SHORT_RESULT/);
  assert.match(digest[0]!.text, /public\.example\/events\//);
  publish(w, first.id, 'EDITED_RESULT');
  w.mailings.reconcile();
  await w.drain();
  assert.equal(w.sent.filter((item) => item.text.includes('EDITED_RESULT')).length, 0);
  assert.equal(w.mailings.list().filter((item) => item.stageId === second.id).length, 1);
  publish(w, second.id, 'LAST_RESULT');
  w.mailings.reconcile();
  await w.drain();
  assert.equal(w.sent.filter((item) => item.text.includes('LAST_RESULT')).length, 1);
});

test('a late result is delivered once and does not repeat the task', async (t) => {
  const w = world(t);
  const { owner, first } = scenario(w);
  const member = w.members.register('telegram', '11');
  w.events.announce(owner.id);
  w.members.join(member.id, owner.id);
  w.at(base + 12000);
  w.events.reconcile();
  await w.drain();
  assert.equal(w.sent.filter((item) => item.text.includes('TASK_TWO')).length, 1);
  assert.equal(w.sent.filter((item) => item.text.includes('SHORT_RESULT')).length, 0);
  publish(w, first.id);
  w.mailings.reconcile();
  await w.drain();
  const results = w.sent.filter((item) => item.text.includes('SHORT_RESULT'));
  assert.equal(results.length, 1);
  assert.doesNotMatch(results[0]!.text, /TASK_TWO/);
  w.mailings.reconcile();
  await w.drain();
  assert.equal(w.sent.filter((item) => item.text.includes('SHORT_RESULT')).length, 1);
});

test('a paused event still opens on its own schedule and the notice keeps the draft', async (t) => {
  const w = world(t);
  const { owner, first } = scenario(w);
  const member = w.members.register('telegram', '11');
  w.events.announce(owner.id);
  w.members.join(member.id, owner.id);
  w.events.setPaused(owner.id, true);
  w.db.insert(submissionDrafts).values({ participantId: member.id, stageId: first.id, text: 'kept', revision: 2, validationKey: 'key', createdAt: base, updatedAt: base }).run();
  w.at(base + 1000);
  w.events.reconcile();
  await w.drain();
  assert.match(w.sent[0]!.text, /TASK_ONE/);
  assert.equal(w.db.select().from(submissionDrafts).all()[0]!.text, 'kept');
  assert.equal(w.db.select().from(submissionDrafts).all()[0]!.revision, 2);
});

test('unsubscribing after enqueue skips delivery without sending', async (t) => {
  const w = world(t);
  const { owner } = scenario(w);
  const member = w.members.register('telegram', '11');
  w.events.announce(owner.id);
  w.members.join(member.id, owner.id);
  w.at(base + 1000);
  w.events.reconcile();
  w.members.setNotifications(member.id, owner.id, false);
  await w.drain();
  assert.equal(w.sent.length, 0);
  assert.equal(w.db.select().from(mailingDeliveries).all()[0]!.status, 'skipped');
});

test('manual mailing previews, sends, and cancellation drops pending messages', async (t) => {
  const w = world(t);
  const person = w.members.register('telegram', '11');
  w.members.setAnnouncements(person.id, true);
  const preview = w.mailings.previewManual({ text: 'Hello friends', audience: 'announcements', eventId: null, telegram: true, vk: true, channelIds: [] });
  assert.equal(preview.personal, 1);
  assert.equal(w.db.select().from(mailingDeliveries).all().length, 0);
  const mailing = w.mailings.queueManual({ text: 'Hello friends', audience: 'announcements', eventId: null, telegram: true, vk: false, channelIds: [], confirm: true });
  w.mailings.cancel(mailing.id);
  await w.drain();
  assert.equal(w.sent.length, 0);
  assert.equal(w.mailings.counts(mailing.id).cancelled, 1);
  const second = w.mailings.queueManual({ text: 'Second', audience: 'announcements', eventId: null, telegram: true, vk: false, channelIds: [] , confirm: true });
  await w.drain();
  assert.equal(w.sent[0]!.text, 'Second');
  assert.equal(w.mailings.counts(second.id).delivered, 1);
});

test('global pause holds the queue and resume continues it', async (t) => {
  const w = world(t);
  const person = w.members.register('vk', '11');
  w.members.setAnnouncements(person.id, true);
  w.mailings.queueManual({ text: 'Later', audience: 'announcements', eventId: null, telegram: false, vk: true, channelIds: [], confirm: true });
  w.mailings.saveOptions(true, w.mailings.settings().options);
  await w.drain();
  assert.equal(w.sent.length, 0);
  w.mailings.saveOptions(false, w.mailings.settings().options);
  await w.drain();
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0]!.transport, 'vk');
});

test('one recipient failure does not stop another transport and retries stay bounded', async (t) => {
  const w = world(t);
  const { owner } = scenario(w);
  const telegram = w.members.register('telegram', '11');
  const vk = w.members.register('vk', '12');
  w.events.announce(owner.id);
  w.members.join(telegram.id, owner.id);
  w.members.join(vk.id, owner.id);
  w.permanent.add('telegram:11');
  w.temporary.add('vk:12');
  w.mailings.saveOptions(false, { ...w.mailings.settings().options, retries: 1, retryDelayMs: 500 });
  w.at(base + 1000);
  w.events.reconcile();
  await w.drain();
  assert.equal(w.sent.length, 0);
  assert.equal(w.db.select().from(mailingDeliveries).where(eq(mailingDeliveries.participantId, telegram.id)).all()[0]!.status, 'failed');
  w.at(base + 2000);
  await w.drain();
  assert.deepEqual(w.sent.map((item) => item.userId), ['12']);
  assert.equal(w.db.select().from(mailingDeliveries).where(eq(mailingDeliveries.participantId, vk.id)).all()[0]!.status, 'delivered');
});

test('a restarted sender continues a claimed delivery once', async (t) => {
  const w = world(t);
  const person = w.members.register('telegram', '11');
  w.members.setAnnouncements(person.id, true);
  w.mailings.queueManual({ text: 'Resume', audience: 'announcements', eventId: null, telegram: true, vk: false, channelIds: [], confirm: true });
  const delivery = w.db.select().from(mailingDeliveries).all()[0]!;
  w.db.update(mailingDeliveries).set({ status: 'sending' }).where(eq(mailingDeliveries.id, delivery.id)).run();
  w.mailings.recover();
  await w.drain();
  await w.drain();
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0]!.text, 'Resume');
});

test('channel publications stay independent of personal transports and contain no personal tokens', async (t) => {
  const w = world(t);
  const { owner } = scenario(w);
  w.mailings.savePolicy(owner.id, {
    announcement: { telegram: false, vk: false, channels: false },
    stageOpen: { telegram: false, vk: false, channels: true },
    stageResult: { telegram: false, vk: false, channels: false },
    finalResult: { telegram: false, vk: false, channels: false },
  });
  const member = w.members.register('telegram', '11', 'Hidden Name');
  w.events.announce(owner.id);
  w.members.join(member.id, owner.id);
  w.at(base + 1000);
  w.events.reconcile();
  await w.drain();
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0]!.kind, 'channel');
  assert.equal(w.sent[0]!.channelId, 5);
  assert.equal(w.sent[0]!.text.includes('11'), false);
  assert.equal(w.sent[0]!.text.includes('Hidden Name'), false);
  assert.ok(w.sent[0]!.buttons.every((button) => button.kind === 'link'));
  assert.equal(w.db.select().from(participants).all()[0]!.displayName, 'Hidden Name');
});

test('final result notification is idempotent and waits until its direction is enabled', async (t) => {
  const w = world(t);
  const { owner } = scenario(w);
  const member = w.members.register('telegram', '11');
  w.events.announce(owner.id);
  w.members.join(member.id, owner.id);
  w.mailings.savePolicy(owner.id, {
    announcement: { telegram: false, vk: false, channels: false },
    stageOpen: { telegram: false, vk: false, channels: false },
    stageResult: { telegram: false, vk: false, channels: false },
    finalResult: { telegram: false, vk: false, channels: false },
  });
  assert.equal(w.mailings.scheduleFinalResult(owner.id, 'FINAL_SUMMARY'), undefined);
  w.mailings.savePolicy(owner.id, {
    announcement: { telegram: false, vk: false, channels: false },
    stageOpen: { telegram: false, vk: false, channels: false },
    stageResult: { telegram: false, vk: false, channels: false },
    finalResult: { telegram: true, vk: false, channels: false },
  });
  w.mailings.scheduleFinalResult(owner.id, 'FINAL_SUMMARY');
  w.mailings.scheduleFinalResult(owner.id, 'FINAL_SUMMARY_AGAIN');
  await w.drain();
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0]!.text, /FINAL_SUMMARY/);
  assert.doesNotMatch(w.sent[0]!.text, /AGAIN/);
});

test('mailing admin requires a session and does not send on preview', async (t) => {
  const w = world(t);
  const person = w.members.register('telegram', '11');
  w.members.setAnnouncements(person.id, true);
  const password = 'mailing-admin-test';
  w.db.insert(administrator).values({ id: 1, username: 'admin', salt: 'test', passwordHash: scryptSync(password, 'test', 64).toString('hex'), mustChangePassword: false }).run();
  const app = buildApp(readConfig({ DATA_DIR: w.dir, LOG_LEVEL: 'silent' }));
  try {
    assert.equal((await app.inject('/admin/mailings')).headers.location, '/admin/login');
    const login = await app.inject('/admin/login');
    let cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(login.body)![1]!;
    const auth = await app.inject({ method: 'POST', url: '/admin/login', headers: { cookie }, payload: { username: 'admin', password, csrf } });
    cookie = String(auth.headers['set-cookie']).split(';')[0]!;
    const page = await app.inject({ url: '/admin/mailings/new', headers: { cookie } });
    const value = /name="csrf" value="([^"]+)"/.exec(page.body)![1]!;
    const preview = await app.inject({ method: 'POST', url: '/admin/mailings/new', headers: { cookie }, payload: { csrf: value, action: 'preview', text: 'Preview text', audience: 'announcements', telegram: 'on' } });
    assert.equal(preview.statusCode, 200);
    assert.match(preview.body, /личных сообщений: 1/);
    assert.equal(w.db.select().from(mailingDeliveries).all().length, 0);
    assert.equal((await app.inject({ method: 'POST', url: '/admin/mailings/pause', headers: { cookie }, payload: { paused: 'on' } })).statusCode, 403);
  } finally { await app.close(); }
});
