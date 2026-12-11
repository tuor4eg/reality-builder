import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sql } from 'drizzle-orm';
import { generateDataset, sizes } from '../src/dev/dataset.ts';
import { createFixtures, cleanFixtures } from '../src/dev/fixtures.ts';
import { openDatabase } from '../src/db/database.ts';
import { createEventService } from '../src/modules/events/service.ts';
import { createParticipantService } from '../src/modules/participants/service.ts';
import { createLlmSettingsService } from '../src/modules/llm/settings.ts';
import { characterCount } from '../src/modules/submissions/service.ts';

const at = Date.UTC(2032, 5, 1);
function temporary(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), 'reality-fixtures-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('all sizes reproducibly preserve meanings, contradictions, duplicates and rare singletons', () => {
  for (const size of Object.keys(sizes) as Array<keyof typeof sizes>) {
    const dataset = generateDataset(size, 'repeat');
    assert.deepEqual(dataset, generateDataset(size, 'repeat'));
    assert.notDeepEqual(dataset, generateDataset(size, 'different'));
    for (const stage of dataset) {
      assert.equal(stage.answers.length, sizes[size]);
      assert.ok(stage.answers.every((answer) => characterCount(answer.text) <= 150 && answer.text.trim()));
      assert.ok(new Set(stage.answers.map((answer) => answer.text)).size < sizes[size]);
      assert.ok(stage.expectedMeanings.every((meaning) => meaning.answerNumbers.length));
      assert.equal(stage.expectedMeanings[7]!.answerNumbers.length, 1);
      assert.equal(stage.expectedMeanings[8]!.answerNumbers.length, 1);
      assert.ok(stage.answers.some((answer) => answer.meanings.length > 1));
      assert.ok(stage.answers.some((answer) => !answer.text.includes(' ')));
      for (const pair of stage.contradictions) for (const id of pair) assert.ok(stage.expectedMeanings[id]!.answerNumbers.length);
    }
  }
});

for (const size of Object.keys(sizes) as Array<keyof typeof sizes>) {
  test(`${size}: service confirmations, closed stages, disabled LLM, restart and cleanup`, async (t) => {
    const root = temporary(t);
    const result = await createFixtures(root, { size, seed: 'repeat', mode: 'closed' }, at);
    const connection = openDatabase(result.directory);
    try {
      const events = createEventService(connection.db, () => at);
      assert.equal(events.event(result.report.eventId).state, 'finalizing');
      assert.ok(events.listStages(result.report.eventId).every((stage) => stage.state === 'closed' && stage.openedAt !== null));
      assert.equal(connection.db.get<{ n: number }>(sql`SELECT count(*) n FROM submissions WHERE status = 'accepted'`)!.n, sizes[size] * 3);
      assert.equal(connection.db.get<{ n: number }>(sql`SELECT count(*) n FROM stage_result_jobs`)!.n, 0);
      const people = createParticipantService(connection.db, events);
      assert.equal(people.announcementRecipients().length, 0);
      assert.equal(people.eventRecipients(result.report.eventId).length, 0);
      assert.ok(people.list().every((person) => person.transport === 'dev-fixture' && !/^\d+$/.test(person.externalUserId)));
      assert.equal(createLlmSettingsService(connection.db).snapshot().connection.enabled, false);
      assert.throws(() => connection.db.run(sql`DELETE FROM submissions`), (error: unknown) =>
        error instanceof Error && error.cause instanceof Error && /cannot be deleted/.test(error.cause.message));
      const rows = connection.db.all<{ id: number; text: string }>(sql`SELECT id, text FROM submissions ORDER BY id`);
      const expected = result.report.stages.flatMap((stage) => stage.answers.map((answer, index) => ({ id: stage.sourceIds[index], text: answer.text })));
      assert.deepEqual(rows, expected);
      assert.deepEqual(connection.db.all(sql`PRAGMA foreign_key_check`), []);
    } finally { connection.close(); }
    cleanFixtures(root, result.run);
    assert.equal(existsSync(result.directory), false);
  });
}

test('quick mode has two closed stages and one open stage, all answers already confirmed', async (t) => {
  const result = await createFixtures(temporary(t), { size: 'small', seed: 'quick', mode: 'quick' }, at);
  const connection = openDatabase(result.directory);
  try {
    const events = createEventService(connection.db, () => at);
    assert.deepEqual(events.listStages(result.report.eventId).map((stage) => stage.state), ['closed', 'closed', 'open']);
    assert.equal(events.listStages(result.report.eventId)[2]!.closesAt, at + 60_000);
    assert.equal(connection.db.get<{ n: number }>(sql`SELECT count(*) n FROM submissions`)!.n, 60);
    const later = createEventService(connection.db, () => at + 60_000);
    later.reconcile();
    assert.ok(later.listStages(result.report.eventId).every((stage) => stage.state === 'closed'));
  } finally { connection.close(); }
});

test('cleanup refuses foreign data, unknown files, path traversal and unowned databases', async (t) => {
  const root = temporary(t);
  assert.throws(() => cleanFixtures(root, '../data'), /UUID/);
  const result = await createFixtures(root, { size: 'small', seed: 'safe', mode: 'closed' }, at);
  writeFileSync(join(result.directory, 'keep.txt'), 'foreign');
  assert.throws(() => cleanFixtures(root, result.run), /посторонние файлы/);
  rmSync(join(result.directory, 'keep.txt'));
  const connection = openDatabase(result.directory);
  try {
    const events = createEventService(connection.db);
    createParticipantService(connection.db, events).register('test', 'foreign');
  } finally { connection.close(); }
  assert.throws(() => cleanFixtures(root, result.run), /посторонние события или участники/);
  assert.equal(existsSync(join(result.directory, 'reality-builder.sqlite')), true);
});
