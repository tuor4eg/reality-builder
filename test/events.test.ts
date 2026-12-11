import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sql } from 'drizzle-orm';
import { openDatabase } from '../src/db/database.ts';
import { createEventService } from '../src/modules/events/service.ts';
import type { EventInput, StageInput } from '../src/modules/events/service.ts';
import { localTime, utcTime } from '../src/modules/events/time.ts';

const base = Date.UTC(2030, 0, 1);
const eventInput: EventInput = {
  slug: 'test-event', title: 'Test event', description: 'Neutral description', timezone: 'Europe/Moscow',
  startsAt: base + 1000, endsAt: base + 10000, publicationAt: base + 12000, autoPublish: true,
};
function stageInput(position: number, opens: number, closes: number): StageInput {
  return {
    position, title: 'Secret ' + position, description: 'Future description', task: 'Future task',
    example: 'Future example', maxLength: 150, opensAt: base + opens, closesAt: base + closes, autoPublish: null,
  };
}
function fixture(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'reality-events-'));
  let connection = openDatabase(dir);
  let now = base;
  let service = createEventService(connection.db, () => now);
  t.after(() => { connection.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    get service() { return service; },
    get db() { return connection.db; },
    at(offset: number) { now = base + offset; },
    reopen() {
      connection.close();
      connection = openDatabase(dir);
      service = createEventService(connection.db, () => now);
    },
  };
}

test('schedule transitions are atomic, idempotent and respect adjacent boundaries', (t) => {
  const f = fixture(t);
  const event = f.service.createEvent(eventInput);
  const first = f.service.saveStage(event.id, stageInput(1, 1000, 4000));
  const second = f.service.saveStage(event.id, stageInput(2, 4000, 7000));
  const transitions: string[] = [];
  f.service.subscribe((change) => { transitions.push(change.to); });
  f.service.announce(event.id);
  f.at(1000);
  f.service.reconcile();
  assert.equal(f.service.event(event.id).state, 'active');
  assert.equal(f.service.stage(first.id).state, 'open');
  assert.deepEqual(f.service.reconcile(), []);
  f.at(4000);
  f.service.reconcile();
  assert.equal(f.service.stage(first.id).state, 'closed');
  assert.equal(f.service.stage(second.id).state, 'open');
  assert.equal(f.service.stage(second.id).openedAt, base + 4000);
  f.at(10000);
  f.service.reconcile();
  assert.equal(f.service.event(event.id).state, 'finalizing');
  assert.equal(f.service.stage(second.id).state, 'closed');
  assert.deepEqual(f.service.reconcile(), []);
  assert.deepEqual(transitions, ['announced', 'active', 'open', 'closed', 'open', 'closed', 'finalizing']);
});

test('restart closes missed stages without recording fictional opening times', (t) => {
  const f = fixture(t);
  const event = f.service.createEvent(eventInput);
  const first = f.service.saveStage(event.id, stageInput(1, 1000, 3000));
  const second = f.service.saveStage(event.id, stageInput(2, 4000, 7000));
  f.service.announce(event.id);
  f.at(5000);
  f.reopen();
  f.service.reconcile();
  assert.equal(f.service.stage(first.id).state, 'closed');
  assert.equal(f.service.stage(first.id).openedAt, null);
  assert.equal(f.service.stage(first.id).closedAt, base + 5000);
  assert.equal(f.service.stage(second.id).state, 'open');
  f.at(15000);
  f.reopen();
  f.service.reconcile();
  assert.equal(f.service.event(event.id).state, 'finalizing');
  assert.equal(f.service.stage(second.id).closedAt, base + 15000);
});

test('pause blocks participation while keeping the original schedule', (t) => {
  const f = fixture(t);
  const event = f.service.createEvent(eventInput);
  const first = f.service.saveStage(event.id, stageInput(1, 1000, 3000));
  const second = f.service.saveStage(event.id, stageInput(2, 4000, 7000));
  f.service.announce(event.id);
  f.at(1500);
  f.service.setPaused(event.id, true);
  assert.equal(f.service.stage(first.id).state, 'open');
  assert.equal(f.service.publicState(event.id).acceptingAnswers, false);
  f.service.setPaused(event.id, false);
  assert.equal(f.service.publicState(event.id).acceptingAnswers, true);
  f.service.setPaused(event.id, true);
  f.at(5000);
  f.service.reconcile();
  assert.equal(f.service.stage(first.id).state, 'closed');
  assert.equal(f.service.stage(second.id).state, 'open');
  assert.equal(f.service.publicState(event.id).acceptingAnswers, false);
  f.service.setPaused(event.id, false);
  assert.equal(f.service.publicState(event.id).acceptingAnswers, true);
  assert.equal(f.service.event(event.id).endsAt, eventInput.endsAt);
});

test('manual stage operations respect state, pause and the single open stage rule', (t) => {
  const f = fixture(t);
  const event = f.service.createEvent(eventInput);
  const first = f.service.saveStage(event.id, stageInput(1, 2000, 4000));
  const second = f.service.saveStage(event.id, stageInput(2, 5000, 7000));
  assert.throws(() => f.service.controlStage(first.id, 'open'));
  f.service.announce(event.id);
  f.at(1000);
  f.service.setPaused(event.id, true);
  assert.throws(() => f.service.controlStage(first.id, 'open'));
  f.service.setPaused(event.id, false);
  f.service.controlStage(first.id, 'open');
  assert.equal(f.service.publicState(event.id).acceptingAnswers, true);
  assert.throws(() => f.service.controlStage(second.id, 'open'));
  f.service.controlStage(first.id, 'close');
  assert.throws(() => f.service.controlStage(first.id, 'open'));
  f.service.controlStage(second.id, 'open');
  assert.equal(f.service.stage(second.id).openedAt, base + 1000);
});

test('validates interval, position and immutable content restrictions', (t) => {
  const f = fixture(t);
  const event = f.service.createEvent(eventInput);
  const first = f.service.saveStage(event.id, stageInput(1, 1000, 4000));
  assert.throws(() => f.service.saveStage(event.id, stageInput(2, 3000, 5000)), /пересекаются/);
  assert.throws(() => f.service.saveStage(event.id, stageInput(1, 5000, 7000)), /номер/);
  assert.throws(() => f.service.saveStage(event.id, stageInput(2, 9000, 11000)), /периоде/);
  assert.throws(() => f.service.createEvent(eventInput), /Slug/);
  assert.throws(() => f.service.updateEvent(event.id, { ...eventInput, startsAt: base + 2000 }), /этапы/);
  f.service.announce(event.id);
  f.service.updateEvent(event.id, { ...eventInput, endsAt: base + 11000 });
  f.at(1000);
  f.service.reconcile();
  assert.throws(() => f.service.saveStage(event.id, { ...stageInput(1, 2000, 4000), task: 'Changed' }, first.id));
  assert.throws(() => f.service.deleteStage(first.id));
  f.service.controlStage(first.id, 'close');
  assert.throws(() => f.service.saveStage(event.id, stageInput(1, 2000, 4000), first.id));
  assert.throws(() => f.service.deleteStage(first.id));
});

test('only one event can occupy the running lifecycle, including finalization', (t) => {
  const f = fixture(t);
  const first = f.service.createEvent(eventInput);
  const second = f.service.createEvent({ ...eventInput, slug: 'another' });
  f.service.announce(first.id);
  assert.throws(() => f.service.announce(second.id), /текущее/);
  f.at(15000);
  f.service.reconcile();
  assert.equal(f.service.event(first.id).state, 'finalizing');
  assert.throws(() => f.service.announce(second.id));
});

test('public state hides every future stage field and skipped content', (t) => {
  const f = fixture(t);
  const event = f.service.createEvent(eventInput);
  f.service.saveStage(event.id, stageInput(1, 1000, 3000));
  const future = f.service.saveStage(event.id, stageInput(2, 5000, 7000));
  assert.throws(() => f.service.publicState(event.id));
  f.service.announce(event.id);
  let state = f.service.publicState(event.id);
  assert.equal(state.currentStage, null);
  assert.equal(state.nextOpensAt, base + 1000);
  assert.ok(!JSON.stringify(state).includes('Future'));
  f.at(4000);
  state = f.service.publicState(event.id);
  assert.equal(state.pastStages.length, 1);
  assert.equal(state.progress.closed, 1);
  assert.equal(state.nextOpensAt, future.opensAt);
  assert.ok(!JSON.stringify(state).includes('Secret'));
  f.at(5000);
  assert.equal(f.service.publicState(event.id).currentStage?.task, future.task);
});

test('future stages can be edited and removed with no orphan records', (t) => {
  const f = fixture(t);
  const event = f.service.createEvent(eventInput);
  const item = f.service.saveStage(event.id, stageInput(1, 1000, 3000));
  f.service.saveStage(event.id, { ...stageInput(2, 2000, 4000), autoPublish: false }, item.id);
  assert.equal(f.service.stage(item.id).position, 2);
  assert.equal(f.service.stage(item.id).autoPublish, false);
  f.service.deleteStage(item.id);
  assert.equal(f.service.listStages(event.id).length, 0);
});

test('timezone conversion validates daylight saving transitions', () => {
  const instant = utcTime('2030-01-01T03:00', 'Europe/Moscow');
  assert.equal(instant, base);
  assert.equal(localTime(instant, 'Europe/Moscow'), '2030-01-01T03:00');
  assert.throws(() => utcTime('2030-03-10T02:30', 'America/New_York'));
  assert.throws(() => utcTime('2030-11-03T01:30', 'America/New_York'));
  assert.throws(() => utcTime('2030-02-31T12:00', 'UTC'));
});

test('SQLite enforces uniqueness and rolls back a failed lifecycle reconciliation', (t) => {
  const f = fixture(t);
  const event = f.service.createEvent(eventInput);
  const item = f.service.saveStage(event.id, stageInput(1, 1000, 4000));
  const other = f.service.createEvent({ ...eventInput, slug: 'other-event' });
  f.service.announce(event.id);
  assert.throws(() => f.db.run(sql`UPDATE events SET state = 'announced' WHERE id = ${other.id}`));
  f.db.run(sql`CREATE TRIGGER fail_open BEFORE UPDATE OF state ON stages
    WHEN NEW.state = 'open' BEGIN SELECT RAISE(ABORT, 'test failure'); END`);
  f.at(1000);
  assert.throws(() => f.service.reconcile());
  assert.equal(f.service.event(event.id).state, 'announced');
  assert.equal(f.service.stage(item.id).state, 'pending');
  f.db.run(sql`DROP TRIGGER fail_open`);
  f.service.reconcile();
  assert.equal(f.service.event(event.id).state, 'active');
});

test('completed events remain readable and publication settings are independent of stage content', (t) => {
  const f = fixture(t);
  const event = f.service.createEvent(eventInput);
  const item = f.service.saveStage(event.id, stageInput(1, 1000, 4000));
  f.service.announce(event.id);
  f.at(1000);
  f.service.reconcile();
  f.service.setStageAutoPublish(item.id, false);
  assert.equal(f.service.stage(item.id).autoPublish, false);
  assert.equal(f.service.stage(item.id).task, item.task);
  f.at(10000);
  f.service.reconcile();
  f.db.run(sql`UPDATE events SET state = 'completed' WHERE id = ${event.id}`);
  assert.equal(f.service.publicState(event.id).state, 'completed');
  assert.throws(() => f.service.updateEvent(event.id, eventInput));
  assert.throws(() => f.service.deleteStage(item.id));
  assert.throws(() => f.service.setStageAutoPublish(item.id, true));
});

test('automatically generates unique stable slugs for events with the same title', (t) => {
  const f = fixture(t);
  const { slug: _slug, ...input } = eventInput;
  const first = f.service.createEvent(input);
  const second = f.service.createEvent(input);
  assert.match(first.slug, /^test-event-/);
  assert.notEqual(first.slug, second.slug);
  const updated = f.service.updateEvent(first.id, { ...input, title: 'Renamed' });
  assert.equal(updated.slug, first.slug);
});

test('reordering stages swaps unique positions atomically and preserves content and schedule', (t) => {
  const f = fixture(t);
  const event = f.service.createEvent(eventInput);
  const first = f.service.saveStage(event.id, stageInput(1, 1000, 4000));
  const second = f.service.saveStage(event.id, stageInput(2, 4000, 7000));
  const order = [second.id, first.id];
  f.service.reorderStages(event.id, order, [first.id, second.id]);
  assert.deepEqual(f.service.listStages(event.id).map((stage) => stage.id), order);
  assert.equal(f.service.stage(first.id).position, 2);
  assert.equal(f.service.stage(second.id).position, 1);
  assert.equal(f.service.stage(first.id).task, first.task);
  assert.equal(f.service.stage(first.id).opensAt, first.opensAt);
  assert.deepEqual(f.service.reorderStages(event.id, order, [first.id, second.id]).map((stage) => stage.id), order);
  assert.throws(() => f.service.reorderStages(event.id, [first.id, second.id], [first.id, second.id]), /изменился/);
  const { position: _position, ...input } = stageInput(3, 7000, 9000);
  const third = f.service.saveStage(event.id, input);
  assert.equal(third.position, 3);
  const { position: _firstPosition, ...firstInput } = stageInput(1, 1000, 4000);
  f.service.saveStage(event.id, { ...firstInput, title: 'Edited' }, first.id);
  assert.equal(f.service.stage(first.id).position, 2);
  f.service.announce(event.id);
  f.at(1000);
  f.service.reconcile();
  f.service.reorderStages(event.id, [first.id, second.id, third.id], [second.id, first.id, third.id]);
  assert.equal(f.service.stage(first.id).state, 'open');
  assert.equal(f.service.stage(first.id).task, 'Future task');
  f.at(10000);
  assert.throws(() => f.service.reorderStages(event.id, order, [first.id, second.id, third.id]));
});

test('invalid reordering and failures leave all original positions intact', (t) => {
  const f = fixture(t);
  const event = f.service.createEvent(eventInput);
  const first = f.service.saveStage(event.id, stageInput(1, 1000, 4000));
  const second = f.service.saveStage(event.id, stageInput(2, 4000, 7000));
  const order = [first.id, second.id];
  assert.throws(() => f.service.reorderStages(event.id, [first.id, first.id], order));
  assert.throws(() => f.service.reorderStages(event.id, [first.id, 999999], order));
  assert.throws(() => f.service.reorderStages(event.id, [first.id], order));
  f.db.run(sql`CREATE TRIGGER reject_reorder BEFORE UPDATE OF position ON stages
    WHEN NEW.id = ${sql.raw(String(second.id))} BEGIN SELECT RAISE(ABORT, 'Test reorder failure'); END`);
  assert.throws(() => f.service.reorderStages(event.id, [second.id, first.id], order));
  assert.deepEqual(f.service.listStages(event.id).map((stage) => [stage.id, stage.position]), [[first.id, 1], [second.id, 2]]);
});
