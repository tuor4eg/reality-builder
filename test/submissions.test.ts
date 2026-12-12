import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { botActions, submissions, submissionDrafts } from '../src/db/schema.ts';
import { openDatabase } from '../src/db/database.ts';
import { createEventService } from '../src/modules/events/service.ts';
import { createParticipantService } from '../src/modules/participants/service.ts';
import { characterCount, createSubmissionService } from '../src/modules/submissions/service.ts';
import type { ContentChecker } from '../src/modules/submissions/service.ts';
import { createBot } from '../src/modules/bot/index.ts';
import type { Button } from '../src/modules/bot/index.ts';
import { createBotCore } from '../src/modules/bot/core.ts';
import { createTestTransport } from '../src/modules/bot/test-transport.ts';

const base = Date.UTC(2031, 0, 1);
function fixture(t: { after: (fn: () => void | Promise<void>) => void }, checker?: ContentChecker, maxLength = 150) {
  const dir = mkdtempSync(join(tmpdir(), 'reality-submissions-'));
  let connection = openDatabase(dir);
  let now = base;
  let events = createEventService(connection.db, () => now);
  let participants = createParticipantService(connection.db, events, () => now);
  let answers = createSubmissionService(connection.db, participants, events, () => now, checker);
  const transport = createTestTransport('test');
  const errors: unknown[] = [];
  function runtime() {
    const core = createBotCore(connection.db, participants, events, async (id, message, conversationId) => {
      const participant = participants.participant(id);
      return bot.send('test', { userId: participant.externalUserId, ...(conversationId ? { conversationId } : {}) }, message);
    }, () => now, answers);
    return { core, bot: createBot([transport.transport], core.receive, (error) => { errors.push(error); }) };
  }
  let { core, bot } = runtime();
  t.after(async () => { await bot.stop(); connection.close(); rmSync(dir, { recursive: true, force: true }); });
  const event = events.createEvent({
    title: 'Neutral event', description: 'Description', timezone: 'UTC', startsAt: base + 1000,
    endsAt: base + 10000, publicationAt: base + 12000, autoPublish: true,
  });
  const stage = events.saveStage(event.id, {
    position: 1, title: 'First task', description: 'Description', task: 'Task text', example: 'Neutral example',
    maxLength, opensAt: base + 1000, closesAt: base + 5000, autoPublish: null,
  });
  const next = events.saveStage(event.id, {
    position: 2, title: 'Next task', description: 'Next description', task: 'Future task', example: null,
    maxLength, opensAt: base + 5000, closesAt: base + 10000, autoPublish: null,
  });
  events.announce(event.id);
  function last(userId = 'user') {
    return transport.messages.filter((entry) => entry.recipient.userId === userId).at(-1)!.message;
  }
  async function command(command: string, userId = 'user') {
    await transport.receive({ kind: 'command', command, userId, conversationId: 'room-' + userId });
    return last(userId);
  }
  async function text(text: string, userId = 'user') {
    await transport.receive({ kind: 'text', text, userId, conversationId: 'room-' + userId });
    return last(userId);
  }
  async function click(button: Button, userId = 'user', messageId?: string) {
    if (button.kind !== 'action') throw new Error('Expected action');
    await transport.receive({ kind: 'action', actionId: button.actionId, params: button.params, userId, conversationId: 'room-' + userId, ...(messageId ? { messageId } : {}) });
    return last(userId);
  }
  async function joinUser(userId = 'user') {
    const info = await command('start', userId);
    await click(action(info.buttons, 'join'), userId);
    return participants.list({ search: userId }).find((item) => item.externalUserId === userId)!;
  }
  return {
    event, stage, next, transport, errors, last, command, text, click, joinUser,
    get bot() { return bot; }, get core() { return core; }, get db() { return connection.db; },
    get events() { return events; }, get participants() { return participants; }, get answers() { return answers; },
    at(offset: number) { now = base + offset; },
    async restart() {
      await bot.stop();
      connection.close();
      connection = openDatabase(dir);
      events = createEventService(connection.db, () => now);
      participants = createParticipantService(connection.db, events, () => now);
      answers = createSubmissionService(connection.db, participants, events, () => now, checker);
      ({ core, bot } = runtime());
      answers.cleanup();
      await bot.start();
    },
  };
}
function action(buttons: readonly Button[] | undefined, id: string) {
  const button = buttons?.find((value) => value.kind === 'action' && value.actionId === id);
  assert.ok(button, 'Missing button ' + id);
  return button;
}

test('free text is trimmed, previewed, confirmed once and shown on subsequent task views', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  const participant = await f.joinUser();
  f.at(1000);
  const task = await f.command('task');
  assert.match(task.text, /Neutral example/);
  assert.match(task.text, /Лимит ответа: 150/);
  assert.match(task.text, /Задание открыто до/);
  const preview = await f.text('  A neutral answer\nwith a second line  ');
  assert.match(preview.text, /A neutral answer\nwith a second line/);
  assert.match(preview.text, /После подтверждения изменить/);
  const confirm = action(preview.buttons, 'submission-confirm');
  const token = f.db.select().from(botActions).where(eq(botActions.action, 'submission-confirm')).get()!;
  assert.equal(token.expiresAt, f.stage.closesAt);
  assert.equal(token.eventId, f.event.id);
  assert.equal(token.stageId, f.stage.id);
  assert.equal(token.draftRevision, 1);
  assert.equal(f.answers.ownSubmission(participant.id, f.stage.id), undefined);
  assert.match((await f.click(confirm)).text, /Ответ принят/);
  const saved = f.answers.ownSubmission(participant.id, f.stage.id)!;
  assert.equal(saved.text, 'A neutral answer\nwith a second line');
  assert.equal(saved.status, 'accepted');
  assert.equal(f.answers.draft(participant.id, f.stage.id), undefined);
  assert.match((await f.command('task')).text, /Ваш подтверждённый ответ/);
  assert.match((await f.text('A second answer')).text, /Лимит этого этапа исчерпан/);
  await f.click(confirm);
  assert.equal(f.answers.counts(f.stage.id).total, 1);
  assert.deepEqual(f.errors, []);
});

test('Unicode limits count grapheme clusters, including compound emoji and combining marks', async (t) => {
  assert.equal(characterCount('👩‍👩‍👧‍👦🇷🇺e\u0301'), 3);
  const f = fixture(t, undefined, 3);
  await f.bot.start();
  const participant = await f.joinUser();
  f.at(1000);
  assert.match((await f.text('a😀🇷🇺b')).text, /не более 3 символов/);
  assert.equal(f.answers.draft(participant.id, f.stage.id), undefined);
  const preview = await f.text(' \n👩‍👩‍👧‍👦🇷🇺e\u0301\t');
  await f.click(action(preview.buttons, 'submission-confirm'));
  assert.equal(f.answers.ownSubmission(participant.id, f.stage.id)?.text, '👩‍👩‍👧‍👦🇷🇺e\u0301');
});

test('empty and non-text answers are rejected without consuming quota', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  const participant = await f.joinUser();
  f.at(1000);
  assert.match((await f.text('  \n\t ')).text, /не должен быть пустым/);
  await assert.rejects(f.answers.prepare(participant.id, f.stage.id, { photo: 'image' }), /текстовым/);
  assert.equal(f.answers.counts(f.stage.id).total, 0);
  assert.equal(f.answers.draft(participant.id, f.stage.id), undefined);
});

test('a new text revision invalidates all older confirm and rewrite actions', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  const participant = await f.joinUser();
  f.at(1000);
  const old = await f.text('Old text');
  const current = await f.text('Current text');
  assert.equal(f.answers.draft(participant.id, f.stage.id)?.revision, 2);
  assert.match((await f.click(action(old.buttons, 'submission-confirm'))).text, /Черновик изменился/);
  assert.match((await f.click(action(old.buttons, 'submission-rewrite'))).text, /Черновик изменился/);
  await f.click(action(current.buttons, 'submission-confirm'));
  assert.equal(f.answers.ownSubmission(participant.id, f.stage.id)?.text, 'Current text');
});

test('rewrite clears the current preview and waits for a new revision', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  const participant = await f.joinUser();
  f.at(1000);
  const first = await f.text('Original');
  await f.click(action(first.buttons, 'submission-rewrite'));
  assert.equal(f.answers.draft(participant.id, f.stage.id)?.text, '');
  assert.equal(f.answers.draft(participant.id, f.stage.id)?.revision, 2);
  assert.match((await f.click(action(first.buttons, 'submission-confirm'))).text, /Черновик изменился/);
  const task = await f.command('task');
  assert.ok(!task.buttons?.some((button) => button.kind === 'action' && button.actionId === 'submission-confirm'));
  assert.match(task.text, /Отправьте новый текст/);
  const next = await f.text('Replacement');
  assert.equal(f.answers.draft(participant.id, f.stage.id)?.revision, 3);
  await f.click(action(next.buttons, 'submission-confirm'));
  assert.equal(f.answers.ownSubmission(participant.id, f.stage.id)?.text, 'Replacement');
});

test('drafts and their confirmation buttons survive restart and other bot scenarios', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  const participant = await f.joinUser();
  f.at(1000);
  const preview = await f.text('Persistent draft');
  const before = f.answers.draft(participant.id, f.stage.id)!;
  await f.command('rules');
  await f.command('status');
  await f.command('subscriptions');
  await f.core.sendToParticipant(participant.id, { text: 'Independent outgoing message' });
  assert.deepEqual(f.answers.draft(participant.id, f.stage.id), before);
  await f.restart();
  assert.match((await f.command('task')).text, /Persistent draft/);
  await f.click(action(preview.buttons, 'submission-confirm'));
  assert.equal(f.answers.ownSubmission(participant.id, f.stage.id)?.text, 'Persistent draft');
});

test('double confirmation from separate valid buttons accepts only one answer', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  await f.joinUser();
  f.at(1000);
  const first = await f.text('Only once');
  const second = await f.command('task');
  await Promise.all([
    f.click(action(first.buttons, 'submission-confirm')),
    f.click(action(second.buttons, 'submission-confirm')),
  ]);
  assert.equal(f.answers.counts(f.stage.id).total, 1);
  assert.equal(f.transport.messages.filter((entry) => entry.message.text.startsWith('Ответ принят.')).length, 1);
  assert.deepEqual(f.errors, []);
});

test('confirmation of another participant, event, stage, draft or revision is forbidden', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  const participant = await f.joinUser();
  await f.joinUser('other');
  f.at(1000);
  const preview = await f.text('Owned answer');
  const confirm = action(preview.buttons, 'submission-confirm');
  await f.click(confirm, 'other');
  assert.equal(f.answers.counts(f.stage.id).total, 0);
  const token = f.db.select().from(botActions).where(eq(botActions.action, 'submission-confirm')).get()!;
  f.db.update(botActions).set({ stageId: f.next.id }).where(eq(botActions.tokenHash, token.tokenHash)).run();
  assert.throws(() => f.answers.confirm(participant.id, token.tokenHash));
  f.db.update(botActions).set({ stageId: f.stage.id, draftRevision: 999 }).where(eq(botActions.tokenHash, token.tokenHash)).run();
  assert.throws(() => f.answers.confirm(participant.id, token.tokenHash), /Черновик изменился/);
  f.db.update(botActions).set({ draftRevision: 1, eventId: null }).where(eq(botActions.tokenHash, token.tokenHash)).run();
  assert.throws(() => f.answers.confirm(participant.id, token.tokenHash), /Черновик изменился/);
  assert.equal(f.answers.counts(f.stage.id).total, 0);
});

test('pausing, blocking and losing membership prevent confirmation while keeping the draft', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  const participant = await f.joinUser();
  f.at(1000);
  const preview = await f.text('Waiting answer');
  const confirm = action(preview.buttons, 'submission-confirm');
  f.events.setPaused(f.event.id, true);
  assert.match((await f.click(confirm)).text, /недоступен/);
  assert.match((await f.text('Paused text')).text, /недоступен/);
  f.events.setPaused(f.event.id, false);
  f.participants.setBlocked(participant.id, true);
  assert.match((await f.click(confirm)).text, /недоступно/);
  f.participants.setBlocked(participant.id, false);
  f.db.run(sql`DELETE FROM event_participants WHERE participant_id = ${participant.id}`);
  assert.match((await f.click(confirm)).text, /Сначала вступите/);
  f.participants.join(participant.id, f.event.id);
  await f.click(confirm);
  assert.equal(f.answers.counts(f.stage.id).total, 1);
});

test('text before joining and outside an active stage does not create a draft', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  f.at(1000);
  assert.match((await f.text('Before joining')).text, /Сначала вступите/);
  assert.equal(f.db.select().from(submissionDrafts).all().length, 0);
  await f.joinUser();
  f.events.controlStage(f.stage.id, 'close');
  const between = await f.text('Between stages');
  assert.match(between.text, /Приём ответов на этот этап завершён/);
  assert.match(between.text, /Следующий этап откроется/);
  assert.equal(between.buttons?.some((button) => button.kind === 'action' && button.actionId === 'submission-confirm'), false);
  assert.equal(f.db.select().from(submissionDrafts).all().length, 0);
});

test('closed-stage drafts are cleaned up and cannot be confirmed after a stage switch', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  const participant = await f.joinUser();
  f.at(1000);
  const old = await f.text('Expired answer');
  f.at(5000);
  assert.equal(f.answers.cleanup(), 1);
  await f.click(action(old.buttons, 'submission-confirm'));
  assert.equal(f.answers.counts(f.stage.id).total, 0);
  assert.equal(f.answers.draft(participant.id, f.stage.id), undefined);
  const current = await f.text('Next answer');
  await f.click(action(current.buttons, 'submission-confirm'));
  assert.equal(f.answers.ownSubmission(participant.id, f.next.id)?.text, 'Next answer');
});

test('checker rejection and errors offer no confirmation and spend no quota', async (t) => {
  const checker: ContentChecker = {
    async check({ text }) {
      if (text === 'Reject') return { accepted: false, reason: 'Rejected by test checker' };
      if (text === 'Error') throw new Error('Simulated check failure');
      return { accepted: true };
    },
  };
  const f = fixture(t, checker);
  await f.bot.start();
  const participant = await f.joinUser();
  f.at(1000);
  const original = await f.text('Original');
  const rejected = await f.text('Reject');
  assert.match(rejected.text, /Rejected by test checker/);
  assert.ok(!rejected.buttons);
  await f.click(action(original.buttons, 'submission-confirm'));
  assert.equal(f.answers.counts(f.stage.id).total, 0);
  assert.match((await f.text('Error')).text, /Не удалось проверить/);
  assert.equal(f.answers.draft(participant.id, f.stage.id)?.text, '');
  const valid = await f.text('Valid');
  await f.click(action(valid.buttons, 'submission-confirm'));
  assert.equal(f.answers.counts(f.stage.id).total, 1);
});

test('stage changes during asynchronous checking cannot send the answer to the next stage', async (t) => {
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const f = fixture(t, { async check() { entered(); await gate; return { accepted: true }; } });
  await f.bot.start();
  await f.joinUser();
  f.at(1000);
  const pending = f.text('Delayed');
  await started;
  f.at(5000);
  release();
  assert.match((await pending).text, /открыто задание/);
  assert.equal(f.answers.counts(f.stage.id).total, 0);
  assert.equal(f.answers.counts(f.next.id).total, 0);
  assert.equal(f.db.select().from(submissionDrafts).all().length, 0);
});

test('out-of-order asynchronous checks cannot overwrite the newest revision', async (t) => {
  const releases = new Map<string, () => void>();
  const entered: string[] = [];
  const f = fixture(t, { check({ text }) {
    entered.push(text);
    return new Promise((resolve) => { releases.set(text, () => resolve({ accepted: true })); });
  } });
  await f.bot.start();
  const participant = await f.joinUser();
  f.at(1000);
  const older = f.text('Older');
  while (!entered.includes('Older')) await Promise.resolve();
  const newer = f.text('Newer');
  while (!entered.includes('Newer')) await Promise.resolve();
  releases.get('Newer')!();
  const preview = await newer;
  releases.get('Older')!();
  assert.match((await older).text, /более новый текст/);
  assert.equal(f.answers.draft(participant.id, f.stage.id)?.text, 'Newer');
  await f.click(action(preview.buttons, 'submission-confirm'));
  assert.equal(f.answers.ownSubmission(participant.id, f.stage.id)?.text, 'Newer');
});

test('confirmation rolls back the answer and token consumption if draft removal fails', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  const participant = await f.joinUser();
  f.at(1000);
  await f.text('Atomic answer');
  const token = f.db.select().from(botActions).where(eq(botActions.action, 'submission-confirm')).get()!;
  f.db.run(sql`CREATE TRIGGER fail_draft_delete BEFORE DELETE ON submission_drafts
    BEGIN SELECT RAISE(ABORT, 'Simulated delete failure'); END`);
  assert.throws(() => f.answers.confirm(participant.id, token.tokenHash));
  assert.equal(f.answers.counts(f.stage.id).total, 0);
  assert.ok(f.db.select().from(botActions).where(eq(botActions.tokenHash, token.tokenHash)).get());
  assert.equal(f.answers.draft(participant.id, f.stage.id)?.text, 'Atomic answer');
  f.db.run(sql`DROP TRIGGER fail_draft_delete`);
  f.answers.confirm(participant.id, token.tokenHash);
  assert.equal(f.answers.counts(f.stage.id).total, 1);
});

test('exclusion preserves immutable text and used quota, while restore returns it to accepted results', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  const participant = await f.joinUser();
  f.at(1000);
  await f.click(action((await f.text('PRIVATE-ANSWER')).buttons, 'submission-confirm'));
  const submission = f.answers.ownSubmission(participant.id, f.stage.id)!;
  assert.throws(() => f.answers.exclude(submission.id, '  '));
  f.answers.exclude(submission.id, 'Test reason');
  assert.equal(f.answers.accepted(f.stage.id).length, 0);
  assert.deepEqual(f.answers.counts(f.stage.id), { total: 1, accepted: 0, excluded: 1 });
  assert.match((await f.text('Replacement')).text, /Лимит этого этапа исчерпан/);
  assert.match((await f.command('task')).text, /PRIVATE-ANSWER/);
  assert.match((await f.command('task')).text, /исключён администратором/);
  assert.ok(!JSON.stringify(f.events.publicState(f.event.id)).includes('PRIVATE-ANSWER'));
  assert.throws(() => f.db.update(submissions).set({ text: 'Changed' }).where(eq(submissions.id, submission.id)).run());
  assert.throws(() => f.db.delete(submissions).where(eq(submissions.id, submission.id)).run());
  f.answers.restore(submission.id);
  assert.equal(f.answers.accepted(f.stage.id)[0]?.text, 'PRIVATE-ANSWER');
  assert.equal(f.answers.accepted(f.stage.id)[0]?.confirmedAt, submission.confirmedAt);
  assert.equal(f.answers.accepted(f.stage.id)[0]?.exclusionReason, null);
  assert.deepEqual(f.answers.eventCounts(f.event.id), { total: 1, accepted: 1 });
  assert.equal(f.answers.list(f.stage.id, { search: 'PRIVATE', status: 'accepted', transport: 'test' }).length, 1);
  assert.equal(f.answers.list(f.stage.id, { status: 'excluded' }).length, 0);
});

test('a closed stage answers every stale button and text without accepting the answer', async (t) => {
  const f = fixture(t);
  await f.bot.start();
  const participant = await f.joinUser();
  const fresh = await f.joinUser('next-user');
  f.at(1000);
  const preview = await f.text('Late answer');
  const waiting = await f.text('Before the boundary', 'next-user');
  const confirm = action(preview.buttons, 'submission-confirm');
  const rewrite = action(preview.buttons, 'submission-rewrite');
  f.events.controlStage(f.stage.id, 'close');
  const closed = await f.click(confirm, 'user', '77');
  assert.match(closed.text, /Приём ответов на этот этап завершён/);
  assert.match(closed.text, /Следующий этап откроется/);
  assert.equal(closed.replaceMessageId, '77');
  assert.equal(closed.buttons?.some((button) => button.kind === 'action' && button.actionId === 'submission-confirm'), false);
  assert.equal(f.answers.counts(f.stage.id).total, 0);
  assert.equal(f.answers.draft(participant.id, f.stage.id), undefined);
  assert.match((await f.click(rewrite, 'user', '78')).text, /Следующий этап откроется/);
  const again = await f.click(confirm, 'user', '77');
  assert.match(again.text, /завершён/);
  assert.equal(again.replaceMessageId, '77');
  assert.match((await f.text('Still late')).text, /Следующий этап откроется/);
  assert.equal(f.db.select().from(submissionDrafts).all().length, 0);
  f.at(5000);
  const moved = await f.click(action(waiting.buttons, 'submission-confirm'), 'next-user', '90');
  assert.match(moved.text, /Сейчас открыто задание «Next task»/);
  assert.ok(moved.buttons?.some((button) => button.kind === 'action' && button.actionId === 'task'));
  assert.equal(moved.replaceMessageId, '90');
  assert.equal(f.answers.ownSubmission(fresh.id, f.stage.id), undefined);
  assert.equal(f.answers.counts(f.next.id).total, 0);
  f.at(10000);
  assert.match((await f.text('After the event')).text, /Приём ответов завершён/);
  f.db.run(sql`UPDATE events SET state = 'completed' WHERE id = ${f.event.id}`);
  assert.match((await f.text('Completed')).text, /Событие завершено/);
  assert.equal(f.errors.length, 0);
});
