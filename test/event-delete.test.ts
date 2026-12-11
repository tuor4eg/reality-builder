import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { scryptSync } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { openDatabase } from '../src/db/database.ts';
import { administrator, events, stages, participants, eventParticipants, submissions, eventResults, eventMailingPolicies, mailings } from '../src/db/schema.ts';
import { createEventService } from '../src/modules/events/service.ts';
import { emptyPolicy } from '../src/modules/mailings/templates.ts';
import { buildApp } from '../src/app.ts';
import { readConfig } from '../src/config.ts';

function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'event-delete-')); const connection = openDatabase(dir);
  let now = Date.UTC(2099, 0, 1);
  const service = createEventService(connection.db, () => now);
  const input = { title: '<script>deleteAttack()</script>', description: '', timezone: 'UTC', startsAt: now + 1000, endsAt: now + 5000, publicationAt: now + 6000, autoPublish: false };
  const event = service.createEvent(input);
  const stage = service.saveStage(event.id, { title: 'Stage', task: 'Task', description: '', example: null, maxLength: 150, opensAt: now + 1000, closesAt: now + 5000, autoPublish: false });
  t.after(() => { connection.close(); rmSync(dir, { recursive: true, force: true }); });
  return { ...connection, dir, service, input, event, stage, advance() { now += 1; },
    participant() { return connection.db.insert(participants).values({ transport: 'test', externalUserId: 'private-test', registeredAt: now, lastActiveAt: now }).returning().get()!; } };
}

test('deletes an empty event with stages and configuration atomically, preserving other events', (t) => {
  const f = fixture(t);
  f.db.insert(eventResults).values({ eventId: f.event.id, instructions: 'Configuration only' }).run();
  f.db.insert(eventMailingPolicies).values({ eventId: f.event.id, policy: emptyPolicy() }).run();
  const other = f.service.createEvent({ ...f.input, slug: 'other', title: 'Other' });
  assert.equal(f.service.deletionReason(f.event.id), '');
  f.service.deleteEvent(f.event.id, f.event.updatedAt);
  assert.throws(() => f.service.event(f.event.id), /не найдено/);
  assert.equal(f.db.select().from(stages).all().length, 0);
  assert.equal(f.db.select().from(eventResults).all().length, 0);
  assert.equal(f.db.select().from(eventMailingPolicies).all().length, 0);
  assert.equal(f.service.event(other.id).title, 'Other');
});

test('an empty active event can be deleted and no longer blocks another announcement', (t) => {
  const f = fixture(t); f.service.announce(f.event.id);
  f.db.update(events).set({ state: 'active' }).where(eq(events.id, f.event.id)).run();
  f.service.deleteEvent(f.event.id, f.event.updatedAt);
  const next = f.service.createEvent({ ...f.input, slug: 'next', title: 'Next' }); f.service.announce(next.id);
  assert.equal(f.service.event(next.id).state, 'announced');
});

test('registration arriving after confirmation was opened blocks deletion and preserves records', (t) => {
  const f = fixture(t); assert.equal(f.service.deletionReason(f.event.id), '');
  const person = f.participant(); f.db.insert(eventParticipants).values({ eventId: f.event.id, participantId: person.id, joinedAt: f.event.createdAt }).run();
  assert.throws(() => f.service.deleteEvent(f.event.id, f.event.updatedAt), /есть участники/);
  assert.equal(f.service.listStages(f.event.id).length, 1); assert.equal(f.db.select().from(eventParticipants).all().length, 1);
});

for (const status of ['accepted', 'excluded'] as const) test('preserves ' + status + ' answers even without a membership record', (t) => {
  const f = fixture(t); const person = f.participant();
  f.db.insert(submissions).values({ participantId: person.id, stageId: f.stage.id, text: 'Preserve me', status, confirmedAt: f.event.createdAt }).run();
  assert.throws(() => f.service.deleteEvent(f.event.id, f.event.updatedAt), /Удаление недоступно/);
  assert.equal(f.db.select().from(submissions).get()!.text, 'Preserve me'); assert.equal(f.service.listStages(f.event.id).length, 1);
});

test('final processing and mailing history prevent deletion; changed event requires fresh confirmation', (t) => {
  const f = fixture(t);
  f.db.insert(eventResults).values({ eventId: f.event.id }).run();
  f.db.run(sql`UPDATE event_results SET work = '{}' WHERE event_id = ${f.event.id}`);
  assert.throws(() => f.service.deleteEvent(f.event.id, f.event.updatedAt), /Удаление недоступно/);
  f.db.run(sql`UPDATE event_results SET work = NULL WHERE event_id = ${f.event.id}`);
  f.db.insert(mailings).values({ kind: 'manual', audience: 'event', eventId: f.event.id, stageId: null, sourceKey: 'test', text: 'History', eventUrl: '', resultUrl: '', directions: { telegram: false, vk: false, channelIds: [] }, createdAt: f.event.createdAt }).run();
  assert.throws(() => f.service.deleteEvent(f.event.id, f.event.updatedAt), /Удаление недоступно/);
  assert.equal(f.db.select().from(mailings).all().length, 1);
  f.advance(); f.service.updateEvent(f.event.id, { ...f.event, title: 'Updated' });
  assert.throws(() => f.service.deleteEvent(f.event.id, f.event.updatedAt), /изменилось/);
});

test('HTTP deletion needs authentication, CSRF, explicit confirmation and a current revision; GET is read only', async (t) => {
  const f = fixture(t); const password = 'deletion-test-password';
  f.db.insert(administrator).values({ id: 1, username: 'admin', salt: 'test', passwordHash: scryptSync(password, 'test', 64).toString('hex'), mustChangePassword: false }).run();
  const app = buildApp(readConfig({ DATA_DIR: f.dir, LOG_LEVEL: 'silent' }));
  try {
    const url = '/admin/events/' + f.event.id + '/delete';
    assert.equal((await app.inject(url)).headers.location, '/admin/login');
    const login = await app.inject('/admin/login'); let cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const token = /name="csrf" value="([^"]+)"/.exec(login.body)![1]!;
    const auth = await app.inject({ method: 'POST', url: '/admin/login', headers: { cookie }, payload: { username: 'admin', password, csrf: token } });
    cookie = String(auth.headers['set-cookie']).split(';')[0]!;
    const page = await app.inject({ url, headers: { cookie } }); assert.equal(page.statusCode, 200);
    assert.match(page.body, /&lt;script&gt;deleteAttack/); assert.doesNotMatch(page.body, /<script>deleteAttack/);
    assert.equal(f.service.listStages(f.event.id).length, 1);
    assert.match((await app.inject({ url: '/admin/events', headers: { cookie } })).body, new RegExp(url));
    assert.match((await app.inject({ url: '/admin/events/' + f.event.id, headers: { cookie } })).body, new RegExp(url));
    const csrf = /name="csrf" value="([^"]+)"/.exec(page.body)![1]!;
    assert.equal((await app.inject({ method: 'POST', url, headers: { cookie }, payload: { confirmation: 'delete', updatedAt: String(f.event.updatedAt) } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url, headers: { cookie }, payload: { csrf, updatedAt: String(f.event.updatedAt) } })).statusCode, 400);
    assert.equal((await app.inject({ method: 'POST', url, headers: { cookie }, payload: { csrf, confirmation: 'delete', updatedAt: '0' } })).statusCode, 400);
    const deleted = await app.inject({ method: 'POST', url, headers: { cookie }, payload: { csrf, confirmation: 'delete', updatedAt: String(f.event.updatedAt) } });
    assert.equal(deleted.headers.location, '/admin/events'); assert.equal(f.service.list().length, 0);
  } finally { await app.close(); }
});
