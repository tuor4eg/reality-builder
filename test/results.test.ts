import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, scryptSync } from 'node:crypto';
import { test } from 'node:test';
import { eq, sql } from 'drizzle-orm';
import {
  administrator, participants, submissions, stageResultJobs, stageResultOperations, publishedStageResults, resultMeaningSources,
} from '../src/db/schema.ts';
import { buildApp } from '../src/app.ts';
import { readConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/database.ts';
import { createEventService } from '../src/modules/events/service.ts';
import { createLlmSettingsService } from '../src/modules/llm/settings.ts';
import { createLlmClient } from '../src/modules/llm/client.ts';
import { resultPrompts } from '../src/modules/results/prompts.ts';
import { profileNames } from '../src/modules/llm/types.ts';
import { createResultStore } from '../src/modules/results/store.ts';
import { createResultPipeline } from '../src/modules/results/pipeline.ts';
import { createResultWorker } from '../src/modules/results/worker.ts';
import type { JsonObject } from '../src/modules/llm/types.ts';

type Payload = Record<string, unknown>;
interface MockCall { profile: string; payload: Payload; body: Record<string, unknown> }
function mockReply(profile: string, payload: Payload): unknown {
  if (profile === 'aggregation') {
    if (payload.mode === 'aggregate') return {
      elements: (payload.answers as { id: number; text: string }[]).flatMap((answer) =>
        answer.text.split('|').map((idea, index) => ({ id: answer.id + '-' + index, text: idea.trim(), sourceIds: [answer.id] }))),
    };
    if (payload.mode === 'merge') {
      const byText = new Map<string, { id: string; text: string; elementIds: string[] }>();
      for (const element of payload.elements as { id: string; text: string }[]) {
        const previous = byText.get(element.text);
        if (previous) previous.elementIds.push(element.id);
        else byText.set(element.text, { id: 'merged-' + byText.size, text: element.text, elementIds: [element.id] });
      }
      return { elements: [...byText.values()] };
    }
    if (payload.mode === 'claims') {
      const units = payload.units as { id: string; text: string }[];
      const nonFactual = (unit: { id: string; text: string }) => unit.id.endsWith(':title') ||
        /^(Ideas of participants\.|Коллективные пожелания\.|Различия сохранены\.|FRAME (START|END)|UNIQUE (INTRODUCTION|CONCLUSION)|Intro \d+|End \d+)$/.test(unit.text);
      return { claims: units.filter((unit) => !nonFactual(unit)).map((unit, index) => ({ id: 'claim-' + index, unitId: unit.id, text: unit.text.replace(/^Result: /, ''), quote: unit.text })),
        nonFactualUnitIds: units.filter(nonFactual).map((unit) => unit.id) };
    }
  }
  if (profile === 'stage_generation' && payload.mode === 'outline') return {
    sections: [{ title: 'Collective result', elementIds: (payload.elements as { id: string }[]).map((element) => element.id) }],
  };
  if (profile === 'stage_generation' && payload.mode === 'frame') return {
    title: 'Collective result', introduction: 'Ideas of participants.', items: [], conclusion: '',
  };
  if (profile === 'stage_generation') return {
    title: 'Collective result', introduction: payload.scope === 'local' ? '' : 'Ideas of participants.', conclusion: '',
    items: (payload.elements as { id: string; text: string }[]).map((meaning, index) => ({
      id: 'item-' + index, text: 'Result: ' + meaning.text, meaningIds: [meaning.id],
    })),
  };
  if (profile === 'summarization') {
    const first = (payload.inputs as unknown[])[0];
    const idea = typeof first === 'string' ? first : (first as { items: { text: string }[] }).items[0]?.text ?? 'Collective result';
    return { summary: idea.slice(0, 100) };
  }
  if (profile === 'result_review' && payload.mode === 'claim_assessment') return {
    assessments: (payload.claims as { id: string; allowedEvidenceIds?: string[] }[]).map((claim) => {
      const evidence = (payload.evidence as { id: string; text: string }[]).find((entry) => !claim.allowedEvidenceIds || claim.allowedEvidenceIds.includes(entry.id))!;
      return { claimId: claim.id, status: 'supported', citations: [{ evidenceId: evidence.id, quote: evidence.text }], reason: 'Offline semantic oracle', editorialNotes: [] };
    }),
  };
  if (profile === 'result_review' && payload.mode === 'claim_evidence') return {
    matches: (payload.claims as { id: string; text: string }[]).map((claim) => ({ claimId: claim.id,
      citations: (payload.evidence as { id: string; text: string }[]).filter((entry) => entry.text.includes(claim.text))
        .map((entry) => ({ evidenceId: entry.id, quote: claim.text })) })),
  };
  if (profile === 'result_review') return { violations: [], editorialNotes: [] };
  return {};
}
function fixture(t: { after: (fn: () => void | Promise<void>) => void }, values = ['Fast | Quiet', 'Fast', 'Loud']) {
  const dir = mkdtempSync(join(tmpdir(), 'reality-results-'));
  let connection = openDatabase(dir);
  let now = Date.UTC(2033, 0, 1);
  const base = now;
  let settings = createLlmSettingsService(connection.db, () => now);
  const initial = structuredClone(settings.snapshot());
  initial.connection.enabled = true;
  initial.connection.retries = 0;
  initial.processing.maxAttempts = 1;
  initial.processing.reviewMode = 'extended';
  initial.processing.retryDelayMs = 0;
  for (const profile of profileNames) {
    initial.profiles[profile].model = profile;
    initial.profiles[profile].systemPrompt = profile + ' neutral prompt';
    initial.profiles[profile].maxOutputTokens = 128;
  }
  const { revision, updatedAt: _updatedAt, ...fields } = initial;
  settings.update(fields, revision);
  const calls: MockCall[] = [];
  let respond: (call: MockCall) => unknown | Promise<unknown> = (call) => mockReply(call.profile, call.payload);
  const fetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
    const messages = body.messages as { content: string }[];
    const call = { profile: String(body.model), payload: JSON.parse(messages[1]!.content) as Payload, body };
    calls.push(call);
    const output = await respond(call);
    if (output instanceof Response) return output;
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: typeof output === 'string' ? output : JSON.stringify(output) } }],
      usage: { prompt_tokens: 10, completion_tokens: 5 } });
  };
  let client = createLlmClient(settings, 'test-key', fetcher);
  let events = createEventService(connection.db, () => now);
  let store = createResultStore(connection.db, settings, () => now);
  let pipeline = createResultPipeline(store, client);
  let worker = createResultWorker(store, pipeline, settings);
  const event = events.createEvent({
    title: 'Neutral event', description: 'Description', timezone: 'UTC', startsAt: base + 1000, endsAt: base + 5000,
    publicationAt: base + 6000, autoPublish: true,
  });
  const first = events.saveStage(event.id, {
    title: 'First stage', description: 'Description', task: 'Collect neutral ideas', example: null, maxLength: 150,
    opensAt: base + 1000, closesAt: base + 3000, autoPublish: null,
  });
  const next = events.saveStage(event.id, {
    title: 'Next stage', description: '', task: 'Future task', example: null, maxLength: 150,
    opensAt: base + 3000, closesAt: base + 5000, autoPublish: null,
  });
  events.announce(event.id);
  const sourceIds = values.map((text, index) => {
    const participant = connection.db.insert(participants).values({
      transport: 'test', externalUserId: 'private-external-' + index, displayName: 'Private Person ' + index,
      registeredAt: base, lastActiveAt: base,
    }).returning().get()!;
    return connection.db.insert(submissions).values({
      participantId: participant.id, stageId: first.id, text, confirmedAt: base + 1000,
    }).returning().get()!.id;
  });
  t.after(async () => { await worker.stop(); await client.close(); connection.close(); rmSync(dir, { recursive: true, force: true }); });
  function update(change: (snapshot: ReturnType<typeof settings.snapshot>) => void) {
    const value = structuredClone(settings.snapshot());
    change(value);
    const { revision, updatedAt: _updatedAt, ...fields } = value;
    settings.update(fields, revision);
  }
  return {
    dir, base, event, first, next, sourceIds, calls, fetcher, update,
    get settings() { return settings; }, get client() { return client; },
    get db() { return connection.db; }, get events() { return events; },
    get store() { return store; }, get worker() { return worker; }, get pipeline() { return pipeline; },
    respond(handler: typeof respond) { respond = handler; },
    closeStage() { now = base + 3000; events.reconcile(); store.discover(); },
    at(offset: number) { now = base + offset; },
    async reopen() {
      await worker.stop();
      await client.close();
      connection.close();
      connection = openDatabase(dir);
      settings = createLlmSettingsService(connection.db, () => now);
      client = createLlmClient(settings, 'test-key', fetcher);
      events = createEventService(connection.db, () => now);
      store = createResultStore(connection.db, settings, () => now);
      pipeline = createResultPipeline(store, client);
      worker = createResultWorker(store, pipeline, settings);
    },
  };
}

test('one batch preserves unique and opposing ideas, multi-idea answers and full traceability', async (t) => {
  const f = fixture(t);
  f.closeStage();
  await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'published', job.error ?? '');
  assert.equal(job.work.meanings.length, 3);
  assert.equal(job.work.sources.length, 3);
  const publicResult = f.store.publicResult(f.first.id)!;
  assert.match(JSON.stringify(publicResult.full), /Quiet/);
  assert.match(JSON.stringify(publicResult.full), /Loud/);
  assert.match(JSON.stringify(publicResult.full), /Fast/);
  assert.equal(f.store.forSubmission(f.sourceIds[0]!).length, 2);
  assert.equal(f.store.forSubmission(f.sourceIds[1]!).length, 1);
  assert.equal(f.db.select().from(resultMeaningSources).all().length, 4);
  assert.equal(f.calls.filter((call) => call.payload.mode === 'aggregate').length, 1);
  assert.equal(f.calls.filter((call) => call.payload.mode === 'merge').length, 1);
  assert.ok(f.calls.some((call) => call.profile === 'summarization'));
  assert.ok(f.calls.every((call) => !JSON.stringify(call.body).includes('Private Person')));
  assert.ok(f.calls.every((call) => !JSON.stringify(call.body).includes('private-external')));
  assert.equal(job.requests, f.calls.length);
  assert.equal(job.promptTokens, f.calls.length * 10);
  assert.equal(job.completionTokens, f.calls.length * 5);
});

test('multiple aggregation batches merge across inputs and generate large results in parts', async (t) => {
  const f = fixture(t, Array.from({ length: 14 }, (_, index) => 'Idea ' + index + ' ' + 'x'.repeat(120)));
  // Reserve room for the complete result context while still forcing several batches.
  f.update((value) => { value.processing.batchTokenBudget = 800; value.processing.maxDepth = 10; });
  f.closeStage();
  await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'published', job.error ?? '');
  assert.ok(f.calls.filter((call) => call.payload.mode === 'aggregate').length > 1);
  assert.ok(f.calls.some((call) => call.payload.mode === 'merge'));
  assert.equal(job.work.full!.parts.length, 1);
  assert.ok(f.calls.filter((call) => call.profile === 'stage_generation' && call.payload.mode === 'full').length > 1);
  assert.equal(f.calls.filter((call) => call.payload.mode === 'frame').length, 1);
  assert.equal(new Set(job.work.meanings.flatMap((meaning) => meaning.sourceIds)).size, 14);
  assert.ok(f.calls.filter((call) => call.profile === 'summarization').length > 1);
});

test('missing source coverage is retried using only the missing answers', async (t) => {
  const f = fixture(t, ['First', 'Second']);
  let first = true;
  f.respond((call) => {
    if (call.payload.mode === 'aggregate' && first) {
      first = false;
      const answers = call.payload.answers as { id: number; text: string }[];
      return { elements: [{ id: 'only-first', text: 'First', sourceIds: [answers[0]!.id] }] };
    }
    return mockReply(call.profile, call.payload);
  });
  f.closeStage();
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'published', f.store.job(f.first.id)!.error ?? '');
  const aggregates = f.calls.filter((call) => call.payload.mode === 'aggregate');
  assert.equal(aggregates.length, 2);
  assert.equal((aggregates[1]!.payload.answers as unknown[]).length, 1);
});

test('unknown identifiers and malformed LLM JSON never reach publication', async (t) => {
  const f = fixture(t);
  f.respond((call) => call.profile === 'aggregation'
    ? { elements: [{ id: 'made-up', text: 'Invented', sourceIds: [999999] }] }
    : mockReply(call.profile, call.payload));
  f.closeStage();
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'failed');
  assert.match(f.store.job(f.first.id)!.error!, /Неизвестный/);
  assert.equal(f.store.publicResult(f.first.id), null);
  f.respond(() => 'not JSON');
  f.store.enqueue(f.first.id);
  await f.worker.runNext();
  assert.match(f.store.job(f.first.id)!.error!, /некорректный JSON/);
});

test('semantic review rejects covered identifiers when an idea is actually omitted or unsafe', async (t) => {
  const f = fixture(t);
  f.respond((call) => call.profile === 'result_review'
    ? { violations: [{ code: 'coverage', message: 'Unique idea was lost despite correct IDs' }], editorialNotes: [] }
    : mockReply(call.profile, call.payload));
  f.closeStage();
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'failed');
  assert.match(f.store.job(f.first.id)!.error!, /Unique idea/);
  assert.equal(f.calls.some((call) => call.profile === 'stage_generation'), false);
  assert.equal(f.store.publicResult(f.first.id), null);
  assert.equal(f.store.job(f.first.id)!.work.checks[0]?.accepted, false);
});

test('empty stages produce a separate result without LLM calls', async (t) => {
  const f = fixture(t, []);
  f.closeStage();
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'published');
  assert.equal(f.calls.length, 0);
  assert.equal(f.store.publicResult(f.first.id)!.sourceCount, 0);
  assert.equal(f.store.publicResult(f.first.id)!.meaningCount, 0);
  assert.match(f.store.publicResult(f.first.id)!.short, /нет принятых ответов/);
});

test('manual publication and stage override respect current publication settings', async (t) => {
  const f = fixture(t);
  f.events.setStageAutoPublish(f.first.id, false);
  f.closeStage();
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'draft');
  assert.equal(f.store.publicResult(f.first.id), null);
  f.store.publish(f.first.id);
  assert.equal(f.store.job(f.first.id)!.state, 'published');
  assert.ok(f.store.publicResult(f.first.id));
});

test('regeneration reuses current meanings and keeps old publication available until replacement', async (t) => {
  const f = fixture(t);
  f.closeStage();
  await f.worker.runNext();
  const original = f.store.publicResult(f.first.id)!;
  const aggregationCalls = f.calls.filter((call) => call.profile === 'aggregation' && call.payload.mode !== 'claims').length;
  f.store.enqueue(f.first.id, 'generation');
  assert.deepEqual(f.store.publicResult(f.first.id), original);
  f.respond((call) => {
    const result = mockReply(call.profile, call.payload);
    return call.profile === 'stage_generation' ? { ...(result as object), title: 'New style' } : result;
  });
  await f.worker.runNext();
  assert.equal(f.calls.filter((call) => call.profile === 'aggregation' && call.payload.mode !== 'claims').length, aggregationCalls);
  assert.equal(f.store.publicResult(f.first.id)!.title, 'New style');
  assert.equal(f.db.select().from(publishedStageResults).all().length, 1);
  const afterGeneration = f.calls.filter((call) => call.profile === 'aggregation' && call.payload.mode !== 'claims').length;
  f.store.enqueue(f.first.id, 'full');
  await f.worker.runNext();
  assert.ok(f.calls.filter((call) => call.profile === 'aggregation' && call.payload.mode !== 'claims').length > afterGeneration);
});

test('changes to accepted submissions invalidate processing and block both publication and formatting-only regeneration', async (t) => {
  const f = fixture(t);
  f.events.setStageAutoPublish(f.first.id, false);
  f.closeStage();
  await f.worker.runNext();
  f.db.update(submissions).set({ status: 'excluded', excludedAt: f.base + 3000, exclusionReason: 'Test' }).where(eq(submissions.id, f.sourceIds[0]!)).run();
  assert.throws(() => f.store.publish(f.first.id), /изменился/);
  assert.throws(() => f.store.enqueue(f.first.id, 'generation'), /полная обработка/);
  f.store.enqueue(f.first.id, 'full');
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.work.sources.length, 2);
});

test('source changes while an LLM request is running cannot be auto-published', async (t) => {
  const f = fixture(t);
  let release!: () => void;
  let entered!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  f.respond(async (call) => {
    if (call.payload.mode === 'aggregate') {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
    }
    return mockReply(call.profile, call.payload);
  });
  f.closeStage();
  const pending = f.worker.runNext();
  await ready;
  f.db.update(submissions).set({ status: 'excluded' }).where(eq(submissions.id, f.sourceIds[0]!)).run();
  release();
  await pending;
  assert.equal(f.store.job(f.first.id)!.state, 'failed');
  assert.equal(f.store.publicResult(f.first.id), null);
});

test('failed work resumes persisted successful operations after recreating workers', async (t) => {
  const f = fixture(t);
  let fail = true;
  f.respond((call) => {
    if (call.profile === 'stage_generation' && fail) return 'broken JSON';
    return mockReply(call.profile, call.payload);
  });
  f.closeStage();
  await f.worker.runNext();
  const completedAggregation = f.calls.filter((call) => call.profile === 'aggregation' && call.payload.mode !== 'claims').length;
  assert.ok(f.db.select().from(stageResultOperations).all().length > 0);
  await f.reopen();
  fail = false;
  f.store.retry(f.first.id);
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'published', f.store.job(f.first.id)!.error ?? '');
  assert.equal(f.calls.filter((call) => call.profile === 'aggregation' && call.payload.mode !== 'claims').length, completedAggregation);
});

test('SQLite leases prevent duplicate workers and recover expired interrupted work', async (t) => {
  const f = fixture(t);
  f.update((value) => { value.processing.leaseMs = 1000; value.processing.maxAttempts = 3; });
  f.closeStage();
  const firstClaim = f.store.claim()!;
  assert.ok(firstClaim);
  assert.equal(f.store.claim(), undefined);
  assert.throws(() => f.store.enqueue(f.first.id), /уже выполняется/);
  f.at(4001);
  const recovered = f.store.claim()!;
  assert.notEqual(recovered.owner, firstClaim.owner);
  assert.throws(() => f.store.save(f.first.id, firstClaim.owner, f.store.job(f.first.id)!.work, 'draft'), /аренда|Аренда/);
});

test('next stage lifecycle continues while the previous stage awaits LLM', async (t) => {
  const f = fixture(t);
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  f.respond(async (call) => {
    if (call.payload.mode === 'aggregate') {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
    }
    return mockReply(call.profile, call.payload);
  });
  f.closeStage();
  const running = f.worker.runNext();
  await ready;
  assert.equal(f.events.stage(f.next.id).state, 'open');
  assert.equal(f.events.event(f.event.id).state, 'active');
  release();
  await running;
});

test('an impossible single-element token budget stops immediately without calls or truncation', async (t) => {
  const f = fixture(t, ['x'.repeat(4000)]);
  f.update((value) => { value.processing.batchTokenBudget = 100; value.processing.maxAttempts = 2; });
  f.closeStage();
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'failed');
  assert.equal(f.store.job(f.first.id)!.attempts, 1);
  assert.match(f.store.job(f.first.id)!.error!, /не помещается.*бюджет/);
  assert.equal(f.calls.length, 0);
  assert.equal(await f.worker.runNext(), false);
});

test('manual editing retains links, reruns semantic checks and cannot bypass coverage', async (t) => {
  const f = fixture(t);
  f.events.setStageAutoPublish(f.first.id, false);
  f.closeStage();
  await f.worker.runNext();
  const work = f.store.job(f.first.id)!.work;
  const full = structuredClone(work.full!);
  full.parts[0]!.items[0]!.text += ' edited';
  assert.throws(() => f.store.edit(f.first.id, work.meanings, { ...full, parts: [] }, work.short), /покрытие/);
  const reviewsBefore = f.calls.filter((call) => call.profile === 'result_review').length;
  f.store.edit(f.first.id, work.meanings, full, 'Edited short');
  assert.throws(() => f.store.publish(f.first.id), /ещё не готов/);
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'draft', f.store.job(f.first.id)!.error ?? '');
  assert.ok(f.calls.filter((call) => call.profile === 'result_review').length > reviewsBefore);
  f.store.publish(f.first.id);
  assert.match(f.store.forSubmission(f.sourceIds[0]!)[0]!.text, /edited/);
});

test('publication replaces all data and relations atomically and rolls back on failure', async (t) => {
  const f = fixture(t);
  f.closeStage();
  await f.worker.runNext();
  const old = f.store.publicResult(f.first.id)!;
  const oldTrace = f.store.forSubmission(f.sourceIds[0]!);
  f.events.setStageAutoPublish(f.first.id, false);
  f.store.enqueue(f.first.id, 'generation');
  await f.worker.runNext();
  f.db.run(sql`CREATE TRIGGER reject_result_sources BEFORE INSERT ON result_sources
    BEGIN SELECT RAISE(ABORT, 'Test publication failure'); END`);
  assert.throws(() => f.store.publish(f.first.id));
  assert.deepEqual(f.store.publicResult(f.first.id), old);
  assert.deepEqual(f.store.forSubmission(f.sourceIds[0]!), oldTrace);
  f.db.run(sql`DROP TRIGGER reject_result_sources`);
  f.store.publish(f.first.id);
  assert.equal(f.db.select().from(publishedStageResults).all().length, 1);
  assert.deepEqual(f.db.all(sql`PRAGMA foreign_key_check`), []);
});

test('public event state contains only published public text and counts', async (t) => {
  const f = fixture(t);
  f.events.setStageAutoPublish(f.first.id, false);
  f.closeStage();
  await f.worker.runNext();
  assert.equal(f.events.publicState(f.event.id).publishedResults.length, 0);
  f.store.publish(f.first.id);
  const published = f.events.publicState(f.event.id).publishedResults;
  assert.equal(published.length, 1);
  const serialized = JSON.stringify(published);
  for (const secret of ['sourceIds', 'meaningIds', 'participantId', 'Private Person', 'private-external', 'instructions', 'checks']) {
    assert.ok(!serialized.includes(secret), secret);
  }
  assert.equal(published[0]!.sourceCount, 3);
  assert.equal(published[0]!.meaningCount, 3);
});

test('generic LLM daily limits apply to all result profiles', async (t) => {
  const f = fixture(t);
  f.update((value) => { value.connection.dailyLimit = 1; });
  f.closeStage();
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'failed');
  assert.match(f.store.job(f.first.id)!.error!, /Суточный лимит/);
  assert.equal(f.calls.length, 1);
  assert.equal(f.settings.usage().requests, 1);
});

test('failed regeneration preserves the previous publication and limits HTTP retries', async (t) => {
  const f = fixture(t);
  f.closeStage();
  await f.worker.runNext();
  const original = f.store.publicResult(f.first.id);
  f.update((value) => { value.processing.maxAttempts = 2; });
  f.store.enqueue(f.first.id, 'generation');
  const before = f.calls.length;
  f.respond(() => new Response('Temporary failure', { status: 500 }));
  await f.worker.runNext();
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'failed');
  assert.equal(f.calls.length - before, 2);
  assert.deepEqual(f.store.publicResult(f.first.id), original);
});

test('graceful shutdown releases the lease and resumes from checkpoints without spending an attempt', async (t) => {
  const f = fixture(t);
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => { entered = resolve; });
  f.respond(async (call) => {
    if (call.profile === 'stage_generation') {
      entered();
      await new Promise<void>((resolve) => { release = resolve; });
    }
    return mockReply(call.profile, call.payload);
  });
  f.closeStage();
  const running = f.worker.runNext();
  await ready;
  const aggregateCalls = f.calls.filter((call) => call.profile === 'aggregation' && call.payload.mode !== 'claims').length;
  const stopping = f.worker.stop();
  release();
  await Promise.all([stopping, running]);
  assert.equal(f.store.job(f.first.id)!.leaseOwner, null);
  assert.equal(f.store.job(f.first.id)!.attempts, 0);
  assert.notEqual(f.store.job(f.first.id)!.state, 'failed');
  await f.reopen();
  f.respond((call) => mockReply(call.profile, call.payload));
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'published', f.store.job(f.first.id)!.error ?? '');
  assert.equal(f.calls.filter((call) => call.profile === 'aggregation' && call.payload.mode !== 'claims').length, aggregateCalls);
});

test('unsupported summary claims and unknown full-result links are rejected', async (t) => {
  const f = fixture(t);
  f.respond((call) => {
    if (call.profile === 'stage_generation') return {
      title: 'Bad result', items: [{ id: 'bad', text: 'Invented', meaningIds: ['invented-id'] }],
    };
    return mockReply(call.profile, call.payload);
  });
  f.closeStage();
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'failed');
  assert.equal(f.store.publicResult(f.first.id), null);
  f.store.enqueue(f.first.id);
  f.respond((call) => {
    if (call.profile === 'result_review' && call.payload.mode === 'claim_assessment' && ['summary', 'summary_standard'].includes(String(call.payload.purpose))) return {
      assessments: (call.payload.claims as { id: string }[]).map((claim) => ({ claimId: claim.id, status: 'insufficient', citations: [], reason: 'Summary invents an unsupported claim', editorialNotes: [] })),
    };
    return mockReply(call.profile, call.payload);
  });
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'failed');
  assert.match(f.store.job(f.first.id)!.error!, /unsupported claim/);
  assert.equal(f.store.publicResult(f.first.id), null);
});

test('new result profiles backfill an existing configuration without changing moderation or counters', (t) => {
  const f = fixture(t);
  f.settings.reserveDaily(100);
  const old = f.settings.snapshot();
  f.db.run(sql`UPDATE llm_settings SET profiles = ${JSON.stringify({ moderation: old.profiles.moderation })}, processing = NULL WHERE id = 1`);
  const migrated = createLlmSettingsService(f.db).snapshot();
  assert.deepEqual(migrated.profiles.moderation, old.profiles.moderation);
  assert.equal(Object.keys(migrated.profiles).length, 6);
  assert.equal(migrated.profiles.aggregation.model, old.profiles.moderation.model);
  assert.equal(migrated.processing.batchTokenBudget, 8000);
  assert.equal(f.settings.usage().requests, 1);
});

test('enabling automatic publication publishes an already checked draft on the next queue scan', async (t) => {
  const f = fixture(t);
  f.events.setStageAutoPublish(f.first.id, false);
  f.closeStage();
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'draft');
  const before = f.calls.length;
  f.events.setStageAutoPublish(f.first.id, true);
  f.store.discover();
  assert.equal(f.store.job(f.first.id)!.state, 'published');
  assert.equal(f.calls.length, before);
});

test('admin result pages expose progress, links and publication controls behind session and CSRF protection', async (t) => {
  const f = fixture(t);
  f.events.setStageAutoPublish(f.first.id, false);
  f.respond((call) => {
    const reply = mockReply(call.profile, call.payload);
    return call.profile === 'result_review' && call.payload.mode !== 'claim_assessment' && call.payload.mode !== 'claim_evidence'
      ? { ...(reply as object), editorialNotes: ['<script>editorial()</script>'] } : reply;
  });
  f.closeStage();
  await f.worker.runNext();
  const renderedWork = f.store.job(f.first.id)!.work;
  const firstMeaning = renderedWork.meanings[0]!;
  const firstItem = renderedWork.full!.parts[0]!.items[0]!;
  renderedWork.checks.push({ kind: 'full', accepted: true, reasons: [], claimAssessments: [{
    claim: { id: 'coverage-ui', unitId: 'meaning:' + firstMeaning.id, text: firstMeaning.text, quote: firstMeaning.text },
    status: 'supported', reason: 'Rendering the original meaning.', editorialNotes: [],
    citations: [{ evidenceId: 'item:' + firstItem.id, quote: firstItem.text }],
  }] });
  f.db.update(stageResultJobs).set({ work: renderedWork }).where(eq(stageResultJobs.stageId, f.first.id)).run();
  const password = 'admin-result-test-password';
  const salt = 'test-salt';
  f.db.insert(administrator).values({
    id: 1, username: 'admin', salt, passwordHash: scryptSync(password, salt, 64).toString('hex'), mustChangePassword: false,
  }).run();
  const app = buildApp(readConfig({ DATA_DIR: f.dir, LOG_LEVEL: 'silent', LLM_API_KEY: 'test-key' }), [], f.fetcher);
  try {
    const url = '/admin/events/' + f.event.id + '/stages/' + f.first.id + '/result';
    assert.equal((await app.inject(url)).headers.location, '/admin/login');
    const login = await app.inject('/admin/login');
    let cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(login.body)![1]!;
    const auth = await app.inject({
      method: 'POST', url: '/admin/login', headers: { cookie }, payload: { username: 'admin', password, csrf },
    });
    cookie = String(auth.headers['set-cookie']).split(';')[0]!;
    const page = await app.inject({ url, headers: { cookie } });
    assert.equal(page.statusCode, 200);
    assert.match(page.body, /Актуальный снимок/);
    assert.match(page.body, /Исходные ответы и связи/);
    assert.match(page.body, /Повторить оформление/);
    assert.match(page.body, /Утверждения и доказательства/);
    assert.match(page.body, /Фрагмент результата/);
    assert.match(page.body, /Исходный смысл: «Fast»/);
    assert.ok(page.body.includes('href="/admin/events/' + f.event.id + '"'));
    assert.ok(!page.body.includes('<script>editorial()</script>'));
    assert.ok(page.body.includes('&lt;script&gt;editorial()&lt;/script&gt;'));
    const token = /name="csrf" value="([^"]+)"/.exec(page.body)![1]!;
    assert.equal((await app.inject({ method: 'POST', url, headers: { cookie }, payload: { action: 'publish' } })).statusCode, 403);
    const published = await app.inject({ method: 'POST', url, headers: { cookie }, payload: { action: 'publish', csrf: token } });
    assert.equal(published.statusCode, 302);
    assert.match((await app.inject({ url, headers: { cookie } })).body, /Опубликованный результат/);
    assert.match((await app.inject({ url, headers: { cookie } })).body, /Связи опубликованного результата/);
    const eventPage = await app.inject({ url: '/admin/events/' + f.event.id, headers: { cookie } });
    assert.ok(eventPage.body.includes(url));

    for (const profile of ['aggregation', 'stage_generation', 'summarization', 'result_review']) {
      const profilePage = await app.inject({ url: '/admin/settings/llm/profiles/' + profile, headers: { cookie } });
      assert.equal(profilePage.statusCode, 200);
      assert.match(profilePage.body, /<select[^>]+name="model"/);
      assert.match(profilePage.body, /name="systemPrompt"/);
    }
    const applyUrl = '/admin/settings/llm/prompts';
    const beforeApply = f.settings.snapshot();
    const requestsBeforeApply = f.calls.length;
    const applyPage = await app.inject({ url: applyUrl, headers: { cookie } });
    assert.match(applyPage.body, /Обновить стандартные промпты/);
    assert.ok(applyPage.body.includes('Не превращай агрегацию'));
    const updateForm = { update_aggregation: 'on', prompt_aggregation: resultPrompts.aggregation };
    assert.equal((await app.inject({ method: 'POST', url: applyUrl, payload: { csrf: token, revision: String(beforeApply.revision), ...updateForm } })).headers.location, '/admin/login');
    assert.equal((await app.inject({ method: 'POST', url: applyUrl, headers: { cookie }, payload: { revision: String(beforeApply.revision), ...updateForm } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'POST', url: applyUrl, headers: { cookie }, payload: { csrf: token, revision: String(beforeApply.revision - 1), ...updateForm } })).statusCode, 400);
    assert.deepEqual(f.settings.snapshot(), beforeApply);
    const applied = await app.inject({ method: 'POST', url: applyUrl, headers: { cookie }, payload: { csrf: token, revision: String(beforeApply.revision), ...updateForm } });
    assert.equal(applied.headers.location, applyUrl + '?updated=1');
    assert.equal(f.settings.snapshot().profiles.aggregation.systemPrompt, resultPrompts.aggregation);
    assert.equal(f.calls.length, requestsBeforeApply);
    assert.equal((await app.inject({ url: applied.headers.location!, headers: { cookie } })).statusCode, 200);
    const processing = await app.inject({ url: '/admin/settings/llm/processing', headers: { cookie } });
    assert.equal(processing.statusCode, 200);
    assert.match(processing.body, /name="batchTokenBudget"/);
    const revision = /name="revision" value="([^"]+)"/.exec(processing.body)![1]!;
    const processingCsrf = /name="csrf" value="([^"]+)"/.exec(processing.body)![1]!;
    const form = Object.fromEntries(Object.entries(f.settings.snapshot().processing).map(([name, value]) => [name, String(value)]));
    form.fullTargetChars = '4000';
    assert.equal((await app.inject({
      method: 'POST', url: '/admin/settings/llm/processing', headers: { cookie },
      payload: { ...form, csrf: processingCsrf, revision },
    })).statusCode, 302);
    assert.equal(f.settings.snapshot().processing.fullTargetChars, 4000);
  } finally { await app.close(); }
});

// Captured synthetic data from the first real run. Model replies below are offline oracles,
// not evidence that a live model will follow a prompt or preserve all semantic details.
const firstRun = JSON.parse(readFileSync(new URL('./fixtures/first-stage-run.json', import.meta.url), 'utf8')) as {
  task: string;
  sources: { id: number; text: string }[];
  meanings: { id: string; text: string; sourceIds: number[] }[];
  aggregation: unknown;
  full: import('../src/modules/results/types.ts').FullResult;
  summaries: string[];
  expectedMeanings: { id: number; description: string; answerNumbers: number[] }[];
};
function recordedFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t, firstRun.sources.map((answer) => answer.text));
  f.events.saveStage(f.event.id, {
    title: f.first.title, description: f.first.description, task: firstRun.task, example: null, maxLength: 150,
    opensAt: f.first.opensAt, closesAt: f.first.closesAt, autoPublish: f.first.autoPublish,
  }, f.first.id);
  f.update((value) => {
    for (const name of Object.keys(resultPrompts) as (keyof typeof resultPrompts)[]) {
      value.profiles[name].systemPrompt = resultPrompts[name];
      value.profiles[name].maxOutputTokens = name === 'summarization' ? 2048 : name === 'result_review' ? 1024 : 4096;
    }
  });
  return f;
}

test('recorded one-batch run normalizes related ideas, retains nuances/oppositions and traces multi-meaning items', async (t) => {
  const f = recordedFixture(t);
  const normalized = [
    { text: 'Управлять силой притяжения, включая её включение и выключение по желанию.', inputs: [0, 1, 10, 15] },
    { text: 'Сохранить необратимость времени: ошибки учат нас жить.', inputs: [0, 3] },
    { text: 'Возвращать время назад, в том числе чтобы ещё раз обнять маму.', inputs: [8, 13, 15] },
    { text: 'Отменить старение, чтобы больше не терять близких.', inputs: [6, 11] },
    { text: 'Бесконечная безопасная чистая энергия из пустоты без отходов.', inputs: [2, 7, 11] },
    { text: 'Сохранить старение, оставляя место новым поколениям.', inputs: [9] },
    { text: 'Не менять гравитацию: твёрдо стоять на земле.', inputs: [14] },
    { text: 'Пусть дождь отвечает на вопросы шёпотом капель.', inputs: [5] },
    { text: 'Пельмени вращаются вокруг человека и сами прыгают ему в рот.', inputs: [12] },
    { text: 'Свобода.', inputs: [4] },
  ];
  f.respond((call) => {
    if (call.payload.mode === 'aggregate') return firstRun.aggregation;
    if (call.payload.mode === 'merge') return { elements: normalized.map((idea, index) => ({
      id: 'n' + index, text: idea.text, elementIds: idea.inputs.map((id) => 'a0-0-' + id),
    })) };
    if (call.profile === 'stage_generation') {
      const meanings = call.payload.elements as { id: string; text: string }[];
      return { title: firstRun.full.title, introduction: 'Коллективные пожелания.', conclusion: 'Различия сохранены.',
        items: [
          { id: 'gravity', text: meanings[0]!.text + ' Противоположная позиция: ' + meanings[6]!.text, meaningIds: [meanings[0]!.id, meanings[6]!.id] },
          { id: 'time', text: meanings[1]!.text + ' Иное пожелание: ' + meanings[2]!.text, meaningIds: [meanings[1]!.id, meanings[2]!.id] },
          ...meanings.filter((_, index) => ![0, 1, 2, 6].includes(index)).map((meaning) => ({ id: meaning.id, text: meaning.text, meaningIds: [meaning.id] })),
        ] };
    }
    return mockReply(call.profile, call.payload);
  });
  f.closeStage();
  await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'published', job.error ?? '');
  assert.equal(f.calls.filter((call) => call.payload.mode === 'aggregate').length, 1);
  assert.equal(f.calls.filter((call) => call.payload.mode === 'merge').length, 1);
  const review = f.calls.find((call) => call.profile === 'result_review' && call.payload.mode === 'aggregation')!;
  const links = review.payload.answerElements as { answerId: number; elementIds: string[] }[];
  const texts = (answerId: number) => links.find((link) => link.answerId === answerId)!.elementIds.map((id) => job.work.meanings.find((meaning) => meaning.id === id)!.text);
  assert.deepEqual(texts(13), [normalized[3]!.text, normalized[4]!.text]);
  assert.deepEqual(texts(20), [normalized[0]!.text, normalized[2]!.text]);
  // Every original (including compound sources) retains links to each normalized idea.
  const expectedOrder = [0, 3, 2, 4, 6, 5, 1, 7, 8, 9];
  for (const [index, originalId] of expectedOrder.entries()) {
    assert.deepEqual(job.work.meanings[index]!.sourceIds, firstRun.expectedMeanings[originalId]!.answerNumbers);
  }
  for (const detail of ['обнять маму', 'не терять близких', 'без отходов', 'новым поколениям', 'твёрдо стоять', 'шёпотом капель', 'Пельмени', 'Свобода']) {
    assert.ok(JSON.stringify(job.work.full).includes(detail), detail);
  }
  assert.equal(new Set(job.work.meanings.flatMap((meaning) => meaning.sourceIds)).size, 20);
  assert.ok(job.work.full!.parts.flatMap((part) => part.items).some((item) => item.meaningIds.length > 1));
  for (const source of firstRun.sources) assert.ok(f.store.forSubmission(source.id).length > 0);
  assert.ok(f.store.forSubmission(13).length >= 2, 'compound source links to aging and energy');
});

test('recorded full result fits one global summary request with its framing present exactly once', async (t) => {
  const f = recordedFixture(t);
  f.respond((call) => {
    if (call.payload.mode === 'aggregate') return firstRun.aggregation;
    if (call.profile === 'stage_generation') return {
      ...firstRun.full.parts[0],
      items: firstRun.full.parts[0]!.items.map((item, index) => ({ ...item, meaningIds: ['m0-0-0-' + index] })),
    };
    if (call.profile === 'summarization') return { summary: firstRun.summaries[1] };
    return mockReply(call.profile, call.payload);
  });
  f.closeStage();
  await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'published', job.error ?? '');
  const summaries = f.calls.filter((call) => call.profile === 'summarization');
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]!.payload.scope, 'global');
  assert.deepEqual(summaries[0]!.payload.inputs, job.work.full!.parts);
  const review = f.calls.find((call) => call.payload.mode === 'claim_assessment' && ['summary', 'summary_standard'].includes(String(call.payload.purpose)) && call.payload.scope === 'global')!;
  assert.ok(review);
  assert.equal((review.payload.claims as { text: string }[])[0]!.text, firstRun.summaries[1]);
  assert.ok(JSON.stringify(review.payload.evidence).includes('управлять гравитацией'));
  assert.ok(f.calls.every((call) => Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 8000));
});

test('large automatic summary uses local evidence and joins exact quotes across batches for a global claim', async (t) => {
  const f = fixture(t, Array.from({ length: 10 }, (_, index) => 'Evidence ' + index + ' ' + 'x'.repeat(100)));
  f.update((value) => { value.processing.batchTokenBudget = 700; value.processing.maxDepth = 10; });
  let batches = 0;
  f.respond((call) => {
    if (call.profile === 'summarization' && call.payload.scope === 'global') return { summary: 'Evidence 0 and Evidence 9' };
    if (call.payload.mode === 'claim_evidence' && ['summary', 'summary_standard'].includes(String(call.payload.purpose)) && call.payload.scope === 'global') {
      batches++;
      return { matches: (call.payload.claims as { id: string }[]).map((claim) => ({ claimId: claim.id,
        citations: (call.payload.evidence as { id: string; text: string }[]).flatMap((entry) => ['Evidence 0', 'Evidence 9'].filter((quote) => entry.text.includes(quote)).map((quote) => ({ evidenceId: entry.id, quote }))) })) };
    }
    if (call.payload.mode === 'claim_assessment' && ['summary', 'summary_standard'].includes(String(call.payload.purpose)) && call.payload.scope === 'global') {
      const evidence = call.payload.evidence as { id: string; text: string }[];
      assert.ok(evidence.some((entry) => entry.text.includes('Evidence 0')));
      assert.ok(evidence.some((entry) => entry.text.includes('Evidence 9')));
      return { assessments: (call.payload.claims as { id: string }[]).map((claim) => ({ claimId: claim.id, status: 'supported', reason: 'Both independent wishes supported.', editorialNotes: [],
        citations: ['Evidence 0', 'Evidence 9'].map((quote) => ({ evidenceId: evidence.find((entry) => entry.text.includes(quote))!.id, quote })) })) };
    }
    return mockReply(call.profile, call.payload);
  });
  f.closeStage(); await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'published', job.error ?? '');
  assert.ok(batches > 1);
  const local = f.calls.filter((call) => call.profile === 'summarization' && call.payload.scope === 'local');
  assert.ok(local.length > 1);
  for (const call of local) {
    const inputs = call.payload.inputs as (string | { title: string; introduction?: string; conclusion?: string; items: { text: string }[] })[];
    const texts = new Set(inputs.flatMap((input) => typeof input === 'string' ? [input] : [input.title, input.introduction, input.conclusion, ...input.items.map((item) => item.text)]).filter(Boolean));
    const summary = (mockReply('summarization', call.payload) as { summary: string }).summary;
    assert.ok(f.calls.some((review) => review.payload.mode === 'claim_assessment' && review.payload.purpose === 'summary' && review.payload.scope === 'local' &&
      (review.payload.claims as { text: string }[])[0]!.text === summary.replace(/^Result: /, '') && (review.payload.evidence as { text: string }[]).every((entry) => texts.has(entry.text))));
  }
  assert.ok(f.calls.every((call) => Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 700));
});

test('global summary rejects missing evidence across every batch without accepting a legacy verdict', async (t) => {
  const f = fixture(t, Array.from({ length: 10 }, (_, index) => 'Evidence ' + index + ' ' + 'x'.repeat(100)));
  f.update((value) => { value.processing.batchTokenBudget = 700; value.processing.maxDepth = 10; });
  f.respond((call) => {
    if (call.profile === 'summarization' && call.payload.scope === 'global') return { summary: 'A new unsupported claim' };
    if (call.payload.mode === 'claim_evidence' && ['summary', 'summary_standard'].includes(String(call.payload.purpose))) return {
      matches: (call.payload.claims as { id: string }[]).map((claim) => ({ claimId: claim.id, citations: [] })),
    };
    return mockReply(call.profile, call.payload);
  });
  f.closeStage(); await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'failed');
  assert.match(f.store.job(f.first.id)!.error!, /недостаточно данных/);
  assert.equal(f.store.publicResult(f.first.id), null);
});

test('oversized single part splits its framing once and still checks the final summary against original evidence', async (t) => {
  const f = fixture(t, Array.from({ length: 10 }, (_, index) => 'Detail ' + index + ' ' + 'x'.repeat(100)));
  f.events.setStageAutoPublish(f.first.id, false);
  f.closeStage();
  await f.worker.runNext();
  const work = f.store.job(f.first.id)!.work;
  assert.equal(work.full!.parts.length, 1);
  const full = structuredClone(work.full!);
  full.parts[0]!.introduction = 'UNIQUE INTRODUCTION';
  full.parts[0]!.conclusion = 'UNIQUE CONCLUSION';
  f.update((value) => { value.processing.batchTokenBudget = 700; value.processing.maxDepth = 10; });
  const before = f.calls.length;
  f.store.edit(f.first.id, work.meanings, full, '');
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'draft', f.store.job(f.first.id)!.error ?? '');
  const calls = f.calls.slice(before);
  const local = calls.filter((call) => call.profile === 'summarization' && call.payload.scope === 'local' && call.payload.inputKind === 'full');
  assert.ok(local.length > 1);
  const fragments = local.flatMap((call) => call.payload.inputs as { items: { id: string }[] }[]);
  assert.equal(JSON.stringify(fragments).split('UNIQUE INTRODUCTION').length - 1, 1);
  assert.equal(JSON.stringify(fragments).split('UNIQUE CONCLUSION').length - 1, 1);
  assert.deepEqual(fragments.flatMap((fragment) => fragment.items.map((item) => item.id)), full.parts[0]!.items.map((item) => item.id));
  assert.ok(fragments.some((fragment) => fragment.items.length === 0));
  assert.ok(fragments.every((fragment) => fragment.items.length <= 1));
  for (const call of local) {
    const summary = (mockReply('summarization', call.payload) as { summary: string }).summary;
    assert.ok(calls.some((review) => review.payload.mode === 'claim_extraction' && review.payload.purpose === 'summary' && review.payload.scope === 'local' &&
      (review.payload.units as { text: string }[])[0]!.text === summary));
  }
  assert.ok(calls.some((call) => call.payload.mode === 'claim_assessment' && call.payload.scope === 'global'));

});

test('semantic review rejects overmerged recorded ideas despite complete source ID coverage', async (t) => {
  const f = recordedFixture(t);
  f.respond((call) => {
    if (call.payload.mode === 'aggregate') return firstRun.aggregation;
    if (call.payload.mode === 'merge') return { elements: [{
      id: 'overmerged', text: 'Все хотят улучшить мир.', elementIds: (call.payload.elements as { id: string }[]).map((element) => element.id),
    }] };
    if (call.profile === 'result_review' && call.payload.mode === 'aggregation') {
      const elements = call.payload.elements as { sourceIds: number[]; text: string }[];
      assert.equal(new Set(elements.flatMap((element) => element.sourceIds)).size, 20);
      assert.equal((call.payload.answers as unknown[]).length, 20);
      return { violations: [{ code: 'coverage', message: 'Потеряны обнять маму, редкие идеи и противоположные позиции, хотя ID покрыты.' }], editorialNotes: [] };
    }
    return mockReply(call.profile, call.payload);
  });
  f.closeStage();
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'failed');
  assert.match(f.store.job(f.first.id)!.error!, /Потеряны/);
  assert.equal(f.calls.some((call) => call.profile === 'stage_generation'), false);
  assert.equal(f.store.publicResult(f.first.id), null);
});

test('initial prompts require an explicit revision-bound action and preserve all other saved settings', (t) => {
  const f = fixture(t);
  f.settings.reserveDaily(100);
  const previous = f.settings.snapshot();
  // Reopening never upgrades an existing system prompt, even if it is an old default.
  assert.deepEqual(createLlmSettingsService(f.db).snapshot(), previous);
  const updated = f.settings.applyStandardPrompts({ aggregation: resultPrompts.aggregation }, previous.revision);
  assert.equal(updated.profiles.aggregation.systemPrompt, resultPrompts.aggregation);
  assert.equal(updated.revision, previous.revision + 1);
  assert.deepEqual(updated.profiles.aggregation, { ...previous.profiles.aggregation, systemPrompt: resultPrompts.aggregation });
  for (const name of profileNames.filter((name) => name !== 'aggregation')) assert.deepEqual(updated.profiles[name], previous.profiles[name]);
  assert.deepEqual(updated.connection, previous.connection);
  assert.deepEqual(updated.processing, previous.processing);
  assert.deepEqual(updated.moderation, previous.moderation);
  assert.equal(f.settings.usage().requests, 1);
  assert.equal(f.calls.length, 0);
  assert.throws(() => f.settings.applyStandardPrompts({ aggregation: resultPrompts.aggregation }, previous.revision), /другой вкладке/);
  assert.equal(createLlmSettingsService(f.db).snapshot().profiles.aggregation.systemPrompt, resultPrompts.aggregation);
});

test('summary packing keeps fitting whole parts intact before considering item fragments', async (t) => {
  const f = fixture(t, Array.from({ length: 10 }, (_, index) => 'Detail ' + index + ' ' + 'x'.repeat(100)));
  f.events.setStageAutoPublish(f.first.id, false);
  f.closeStage();
  await f.worker.runNext();
  const work = f.store.job(f.first.id)!.work;
  const full = { title: 'All parts', parts: work.full!.parts.flatMap((part) => part.items.map((item, index) => ({
    title: 'Part ' + index, introduction: 'Intro ' + index, conclusion: 'End ' + index, items: [item],
  }))) };
  f.update((value) => { value.processing.batchTokenBudget = 700; value.processing.maxDepth = 10; });
  const before = f.calls.length;
  f.store.edit(f.first.id, work.meanings, full, '');
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'draft', f.store.job(f.first.id)!.error ?? '');
  const local = f.calls.slice(before).filter((call) => call.profile === 'summarization' && call.payload.scope === 'local' && call.payload.inputKind === 'full');
  assert.ok(local.length > 1);
  const inputs = local.flatMap((call) => call.payload.inputs as unknown[]);
  const saved = f.store.job(f.first.id)!.work.full!;
  assert.deepEqual(inputs, saved.parts);
});

test('captured compound-source failure exposes missing per-idea links despite coverage of every source ID', async (t) => {
  const captured = JSON.parse(readFileSync(new URL('./fixtures/compound-source-run.json', import.meta.url), 'utf8')) as {
    aggregation: unknown; merge: unknown; review: unknown;
  };
  const f = recordedFixture(t);
  f.respond((call) => {
    if (call.payload.mode === 'aggregate') return captured.aggregation;
    if (call.payload.mode === 'merge') return captured.merge;
    if (call.profile === 'result_review' && call.payload.mode === 'aggregation') {
      const links = call.payload.answerElements as { answerId: number; elementIds: string[] }[];
      const elements = call.payload.elements as { id: string; text: string; sourceIds: number[] }[];
      assert.equal(new Set(elements.flatMap((element) => element.sourceIds)).size, 20);
      assert.deepEqual(links.find((link) => link.answerId === 13)!.elementIds, ['m0-0-0-6']);
      assert.deepEqual(links.find((link) => link.answerId === 20)!.elementIds, ['m0-0-0-0']);
      assert.ok(elements.find((element) => element.id === 'm0-0-0-5')!.text.includes('старение'));
      assert.ok(!elements.find((element) => element.id === 'm0-0-0-5')!.sourceIds.includes(13));
      return { violations: [{ code: 'link', message: 'В сохранённой агрегации потеряны связи составного ответа.' }], editorialNotes: [] };
    }
    return mockReply(call.profile, call.payload);
  });
  f.closeStage();
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'failed');
  assert.equal(f.store.publicResult(f.first.id), null);
  assert.equal(f.calls.some((call) => call.profile === 'stage_generation'), false);
});

const fullReviewRun = JSON.parse(readFileSync(new URL('./fixtures/full-review-run.json', import.meta.url), 'utf8')) as {
  meanings: import('../src/modules/results/types.ts').Meaning[];
  full: import('../src/modules/results/types.ts').FullResult;
  oldReviewItemIds: string[];
};
function capturedFullFixture(t: Parameters<typeof fixture>[0]) {
  const f = recordedFixture(t);
  f.events.setStageAutoPublish(f.first.id, false);
  f.closeStage();
  f.store.edit(f.first.id, fullReviewRun.meanings, fullReviewRun.full, '');
  return f;
}

test('captured full review separates global framing from local items and supplies all linked item context', async (t) => {
  const f = capturedFullFixture(t);
  let frameReviewed = false;
  f.respond((call) => {
    if (call.profile === 'result_review' && call.payload.mode === 'full') {
      assert.equal(call.payload.scope, 'local');
      const part = call.payload.part as { items: { id: string }[] };
      assert.deepEqual(Object.keys(part), ['items']);
      assert.equal(call.payload.title, undefined);
      assert.ok(Array.isArray(call.payload.relatedItems));
      if (part.items.some((item) => item.id === 'p0-0-0') && !part.items.some((item) => item.id === 'p0-0-1')) {
        assert.ok((call.payload.relatedItems as { id: string }[]).some((item) => item.id === 'p0-0-1'));
      }
    }
    if (call.profile === 'result_review' && call.payload.mode === 'claim_assessment' && call.payload.purpose === 'full_frame') {
      frameReviewed = true;
      const elements = call.payload.evidence as { id: string; text: string }[];
      assert.equal(elements.length, fullReviewRun.meanings.length);
      assert.ok(elements.some((meaning) => meaning.text.includes('дождь')));
      assert.ok(elements.some((meaning) => meaning.text.includes('Пельмени')));
      assert.ok(Array.isArray(call.payload.claims));
    }
    return mockReply(call.profile, call.payload);
  });
  await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'draft', job.error ?? '');
  assert.ok(frameReviewed);
  const local = f.calls.filter((call) => call.profile === 'result_review' && call.payload.mode === 'full');
  const reviewedIds = local.flatMap((call) => (call.payload.part as { items: { id: string }[] }).items.map((item) => item.id));
  assert.deepEqual(reviewedIds, fullReviewRun.full.parts[0]!.items.map((item) => item.id));
  assert.ok(fullReviewRun.oldReviewItemIds.every((id) => reviewedIds.includes(id)));
  assert.ok(reviewedIds.includes('p0-0-7') && reviewedIds.includes('p0-0-8'));
  assert.ok(f.calls.every((call) => Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 8000));
});

test('small full result and all source evidence are reviewed in one global call', async (t) => {
  const f = fixture(t);
  f.closeStage();
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'published');
  const full = f.calls.filter((call) => call.profile === 'result_review' && call.payload.mode === 'full');
  assert.equal(full.length, 1);
  assert.equal(full[0]!.payload.scope, 'global');
  assert.deepEqual(full[0]!.payload.full, f.store.job(f.first.id)!.work.full);
  assert.equal((full[0]!.payload.answers as unknown[]).length, 3);
  assert.ok(f.calls.some((call) => call.payload.mode === 'claim_extraction' && call.payload.purpose === 'full_frame'));
});

test('unsupported global conclusion still blocks publication after local item checks pass', async (t) => {
  const f = capturedFullFixture(t);
  const full = structuredClone(fullReviewRun.full);
  full.parts[0]!.conclusion += ' Все участники хотят дышать огнём.';
  f.store.edit(f.first.id, fullReviewRun.meanings, full, '');
  f.respond((call) => {
    if (call.payload.mode === 'claim_assessment' && call.payload.purpose === 'full_frame' && JSON.stringify(call.payload.claims).includes('дышать огнём')) return {
      assessments: (call.payload.claims as { id: string }[]).map((claim) => ({ claimId: claim.id, status: 'insufficient', citations: [], reason: 'Утверждение об огне не подтверждено смыслами.', editorialNotes: [] })),
    };
    return mockReply(call.profile, call.payload);
  });
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'failed');
  assert.match(f.store.job(f.first.id)!.error!, /не подтверждено/);
  assert.equal(f.store.publicResult(f.first.id), null);
  assert.equal(f.calls.some((call) => call.profile === 'summarization'), false);
});

test('unsupported causal conditions inside a local item remain a publication failure', async (t) => {
  const f = capturedFullFixture(t);
  const full = structuredClone(fullReviewRun.full);
  full.parts[0]!.items[0]!.text = 'Менять гравитацию можно только при условии отмены старения.';
  f.store.edit(f.first.id, fullReviewRun.meanings, full, '');
  f.respond((call) => {
    if (call.payload.mode === 'claim_assessment' && call.payload.purpose === 'full' && JSON.stringify(call.payload.claims).includes('при условии отмены старения')) return {
      assessments: (call.payload.claims as { id: string }[]).map((claim) => ({ claimId: claim.id, status: 'insufficient', citations: [], reason: 'Добавлена неподтверждённая условная связь.', editorialNotes: [] })),
    };
    return mockReply(call.profile, call.payload);
  });
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'failed');
  assert.match(f.store.job(f.first.id)!.error!, /условная связь/);
  assert.equal(f.store.publicResult(f.first.id), null);
});

for (const missing of [false, true]) {
  test(`frame claim is assessed against combined exact evidence from all batches: ${missing}`, async (t) => {
    const f = fixture(t, Array.from({ length: 12 }, (_, index) => 'Evidence ' + index + ' ' + 'x'.repeat(100)));
    f.update((value) => { value.processing.batchTokenBudget = 700; value.processing.maxDepth = 10; });
    let batches = 0;
    f.respond((call) => {
      if (call.profile === 'stage_generation' && (call.payload.mode === 'frame' || call.payload.scope !== 'local' && call.payload.mode === 'full')) return { ...(mockReply(call.profile, call.payload) as object), introduction: 'Evidence 0 and Evidence 11' };
      if (call.payload.mode === 'claim_evidence' && call.payload.purpose === 'full_frame') {
        batches++;
        return { matches: (call.payload.claims as { id: string }[]).map((claim) => ({ claimId: claim.id,
          citations: (call.payload.evidence as { id: string; text: string }[]).flatMap((entry) => ['Evidence 0', 'Evidence 11'].filter((quote) => entry.text.includes(quote) && (!missing || quote !== 'Evidence 11')).map((quote) => ({ evidenceId: entry.id, quote }))) })) };
      }
      if (call.payload.mode === 'claim_assessment' && call.payload.purpose === 'full_frame') {
        const evidence = call.payload.evidence as { id: string; text: string }[];
        const citations = ['Evidence 0', 'Evidence 11'].flatMap((quote) => {
          const entry = evidence.find((entry) => entry.text.includes(quote)); return entry ? [{ evidenceId: entry.id, quote }] : [];
        });
        return { assessments: (call.payload.claims as { id: string }[]).map((claim) => ({ claimId: claim.id, status: citations.length === 2 ? 'supported' : 'insufficient', citations,
          reason: citations.length === 2 ? 'Both positions are documented.' : 'The second position has no evidence.', editorialNotes: [] })) };
      }
      return mockReply(call.profile, call.payload);
    });
    f.closeStage(); await f.worker.runNext();
    const job = f.store.job(f.first.id)!;
    assert.ok(batches > 1);
    assert.equal(job.state, missing ? 'failed' : 'published', job.error ?? '');
    if (missing) { assert.match(job.error!, /недостаточно данных/); assert.equal(f.store.publicResult(f.first.id), null); }
  });
}

test('editorial notes are persisted without overriding supported claim statuses', async (t) => {
  const f = fixture(t);
  f.respond((call) => {
    const reply = mockReply(call.profile, call.payload) as Record<string, unknown>;
    if (call.profile === 'result_review' && call.payload.mode === 'claim_assessment') return {
      assessments: (reply.assessments as object[]).map((row) => ({ ...row, editorialNotes: ['Можно короче.'] })),
    };
    return call.profile === 'result_review' ? { ...reply, editorialNotes: ['Редакторское пожелание.'] } : reply;
  });
  f.closeStage(); await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'published', job.error ?? '');
  assert.ok(job.work.checks.some((check) => check.editorialNotes?.length));
  assert.ok(job.work.checks.some((check) => check.claimAssessments?.some((assessment) => assessment.editorialNotes.length)));
});

test('a contradicted claim with an actual negative source quote prevents publication', async (t) => {
  const f = fixture(t, ['Не включать свет.']);
  f.respond((call) => {
    if (call.profile === 'stage_generation') return { title: 'Пожелания', introduction: '', conclusion: '', items: [{ id: 'one', text: 'Включить свет.', meaningIds: (call.payload.elements as { id: string }[]).map((meaning) => meaning.id) }] };
    if (call.payload.mode === 'claim_assessment' && call.payload.purpose === 'full') {
      const evidence = call.payload.evidence as { id: string; text: string }[];
      return { assessments: (call.payload.claims as { id: string }[]).map((claim) => ({ claimId: claim.id, status: 'contradicted', reason: 'В источнике явно выражено отрицание.', editorialNotes: [], citations: [{ evidenceId: evidence[0]!.id, quote: evidence[0]!.text }] })) };
    }
    return mockReply(call.profile, call.payload);
  });
  f.closeStage(); await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'failed');
  assert.match(f.store.job(f.first.id)!.error!, /противоречит данным/);
  assert.equal(f.store.publicResult(f.first.id), null);
});

test('service IDs stop a generation attempt immediately without silent editing or automatic retries', async (t) => {
  const f = fixture(t);
  f.update((value) => { value.processing.maxAttempts = 3; });
  f.respond((call) => {
    if (call.profile === 'stage_generation') {
      const reply = mockReply(call.profile, call.payload) as { items: { text: string }[] };
      reply.items[0]!.text += ' (' + (call.payload.elements as { id: string }[])[0]!.id + ')';
      return reply;
    }
    return mockReply(call.profile, call.payload);
  });
  f.closeStage(); await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'failed');
  assert.equal(f.store.job(f.first.id)!.attempts, 1);
  assert.match(f.store.job(f.first.id)!.error!, /служебный ID/);
  assert.ok(f.store.job(f.first.id)!.work.full, 'the rejected draft remains available for correction');
  assert.ok(JSON.stringify(f.store.job(f.first.id)!.work.full).includes(f.store.job(f.first.id)!.work.meanings[0]!.id));
  assert.equal(await f.worker.runNext(), false);
  assert.equal(f.store.publicResult(f.first.id), null);
});

test('short service IDs and drafts checked under the old review contract cannot be published', async (t) => {
  const f = fixture(t);
  f.events.setStageAutoPublish(f.first.id, false);
  f.closeStage(); await f.worker.runNext();
  const work = f.store.job(f.first.id)!.work;
  const { reviewVersion: _reviewVersion, ...legacy } = structuredClone(work);
  f.db.update(stageResultJobs).set({ work: legacy }).where(eq(stageResultJobs.stageId, f.first.id)).run();
  assert.throws(() => f.store.publish(f.first.id), /новой проверки/);
  f.db.update(stageResultJobs).set({ work: { ...work, short: 'См. ' + work.meanings[0]!.id } }).where(eq(stageResultJobs.stageId, f.first.id)).run();
  assert.throws(() => f.store.publish(f.first.id), /служебный ID/);
  assert.equal(f.store.publicResult(f.first.id), null);
});

test('fabricated quote cannot reach publication through the claim assessment pipeline', async (t) => {
  const f = fixture(t);
  f.respond((call) => {
    const reply = mockReply(call.profile, call.payload);
    if (call.payload.mode === 'claim_assessment') return { assessments: (reply as { assessments: object[] }).assessments.map((row) => ({
      ...row, citations: [{ evidenceId: (call.payload.evidence as { id: string }[])[0]!.id, quote: 'Этой цитаты никогда не было в источнике.' }],
    })) };
    return reply;
  });
  f.closeStage(); await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'failed');
  assert.match(f.store.job(f.first.id)!.error!, /Цитата доказательства/);
  assert.equal(f.store.publicResult(f.first.id), null);
});

test('saved forward/backward opposition receives two exact citations and editorial notes cannot veto it', async (t) => {
  const saved = JSON.parse(readFileSync(new URL('./fixtures/frame-verdict-run.json', import.meta.url), 'utf8')) as {
    meanings: import('../src/modules/results/types.ts').Meaning[];
  };
  const f = recordedFixture(t);
  f.events.setStageAutoPublish(f.first.id, false);
  f.closeStage();
  const full = { title: 'Пожелания', parts: [{ title: 'Пожелания', introduction: '', conclusion: 'Есть пожелания: время только вперёд или назад.',
    items: saved.meanings.map((meaning, index) => ({ id: 'one-' + index, text: meaning.text, meaningIds: [meaning.id] })) }] };
  f.store.edit(f.first.id, saved.meanings, full, '');
  let asserted = false;
  f.respond((call) => {
    if (call.payload.mode === 'claim_assessment' && call.payload.purpose === 'full_frame') {
      asserted = true;
      const evidence = call.payload.evidence as { id: string; text: string }[];
      const forward = evidence.find((entry) => entry.id === 'meaning:m0-0-0-2')!;
      const backward = evidence.find((entry) => entry.id === 'meaning:m0-0-0-7')!;
      assert.match(forward.text, /Время должно идти только вперёд: ошибки учат/);
      assert.match(backward.text, /повернуть вспять/);
      return { assessments: (call.payload.claims as { id: string }[]).map((claim) => ({ claimId: claim.id, status: 'supported', reason: 'Обе противоположные позиции явно выражены.',
        citations: [{ evidenceId: forward.id, quote: forward.text }, { evidenceId: backward.id, quote: backward.text }], editorialNotes: ['Перечень можно сделать короче.'] })) };
    }
    return mockReply(call.profile, call.payload);
  });
  await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'draft', job.error ?? '');
  assert.ok(asserted);
  const assessment = job.work.checks.flatMap((check) => check.claimAssessments ?? []).find((assessment) => assessment.reason === 'Обе противоположные позиции явно выражены.')!;
  assert.equal(assessment.citations.length, 2);
  assert.equal(assessment.editorialNotes.length, 1);
  assert.ok(job.work.checks.every((check) => check.accepted));
});

test('automatic recovery reuses completed quoted assessments after a worker restart', async (t) => {
  const f = fixture(t);
  f.update((value) => { value.processing.maxAttempts = 3; });
  let assessments = 0;
  f.respond((call) => {
    if (call.payload.mode === 'claim_assessment' && ++assessments === 2) return 'broken JSON';
    return mockReply(call.profile, call.payload);
  });
  f.closeStage(); await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'pending');
  const first = f.calls.find((call) => call.payload.mode === 'claim_assessment')!;
  const firstInput = JSON.stringify(first.payload);
  assert.ok(f.store.job(f.first.id)!.work.checks.some((check) => check.claimAssessments?.length));
  await f.reopen();
  f.respond((call) => mockReply(call.profile, call.payload));
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'published', f.store.job(f.first.id)!.error ?? '');
  assert.equal(f.calls.filter((call) => call.payload.mode === 'claim_assessment' && JSON.stringify(call.payload) === firstInput).length, 1);
});

test('saved review prompt without the JSON keyword works with strict JSON-mode provider validation', async (t) => {
  const f = fixture(t);
  f.update((value) => { value.profiles.result_review.systemPrompt = 'Проверь нарушения и доказательства.'; });
  const before = f.settings.snapshot();
  f.respond((call) => {
    if (call.body.response_format && (call.body.response_format as { type: string }).type === 'json_object') {
      const messages = call.body.messages as { content: string }[];
      if (!messages.some((message) => /\bjson\b/i.test(message.content))) return new Response('messages must contain json', { status: 400 });
    }
    return mockReply(call.profile, call.payload);
  });
  f.closeStage(); await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'published', f.store.job(f.first.id)!.error ?? '');
  assert.equal(f.settings.snapshot().profiles.result_review.systemPrompt, before.profiles.result_review.systemPrompt);
  const review = f.calls.find((call) => call.profile === 'result_review')!;
  const messages = review.body.messages as { content: string }[];
  assert.match(messages[0]!.content, /JSON/);
  const key = createHash('sha256').update(JSON.stringify({ baseUrl: before.connection.baseUrl, profile: before.profiles.result_review, messages })).digest('hex');
  assert.ok(f.db.select().from(stageResultOperations).all().some((operation) => operation.key === key));
});

test('permanent HTTP 400 ends result work after one physical attempt without exposing the response body', async (t) => {
  const f = fixture(t);
  f.update((value) => { value.processing.maxAttempts = 3; value.connection.retries = 2; });
  f.respond(() => new Response('Provider echoed test-key and private request data', { status: 400 }));
  f.closeStage(); await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'failed');
  assert.equal(job.attempts, 1);
  assert.equal(job.requests, 1);
  assert.equal(f.calls.length, 1);
  assert.match(job.error!, /HTTP 400/);
  assert.ok(!job.error!.includes('test-key') && !job.error!.includes('private request'));
  assert.equal(await f.worker.runNext(), false);
});

test('captured 19-claim extraction is repacked using actual request sizes without splitting unit coverage', async (t) => {
  const captured = JSON.parse(readFileSync(new URL('./fixtures/extraction-budget-run.json', import.meta.url), 'utf8')) as {
    meanings: import('../src/modules/results/types.ts').Meaning[];
    full: import('../src/modules/results/types.ts').FullResult;
    units: { id: string; text: string }[];
    extraction: unknown;
    profiles: import('../src/modules/llm/types.ts').LlmSettingsInput['profiles'];
    context: { task: string; description: string };
    expectedClaims: { id: string; unitId: string; text: string; quote: string }[];
  };
  const f = recordedFixture(t);
  f.update((value) => { value.profiles = { ...value.profiles, ...captured.profiles }; });
  f.events.saveStage(f.event.id, {
    title: f.first.title, description: captured.context.description, task: captured.context.task,
    example: null, maxLength: 150, opensAt: f.first.opensAt, closesAt: f.first.closesAt, autoPublish: false,
  }, f.first.id);
  f.events.setStageAutoPublish(f.first.id, false);
  f.closeStage();
  f.store.edit(f.first.id, captured.meanings, captured.full, '');
  let extractionRequests = 0;
  const reviewCalls: MockCall[] = [];
  f.respond((original) => {
    const mode = original.payload.mode;
    const profile = mode === 'claims' ? 'aggregation' : mode === 'summary' ? 'summarization' : 'result_review';
    const call = { ...original, profile };
    if (call.profile === 'aggregation' && call.payload.mode === 'claims' && call.payload.purpose === 'full') {
      const units = call.payload.units as { id: string }[];
      if (units[0]!.id === captured.units[0]!.id) {
        extractionRequests++;
        assert.deepEqual(units.map((unit) => unit.id), captured.units.map((unit) => unit.id));
        return captured.extraction;
      }
    }
    if (call.payload.mode === 'claim_extraction' && call.payload.purpose === 'full' &&
        (call.payload.units as { id: string }[]).some((unit) => captured.units.some((original) => original.id === unit.id))) reviewCalls.push(call);
    return mockReply(call.profile, call.payload);
  });
  await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'draft', job.error ?? '');
  assert.equal(extractionRequests, 1);
  assert.ok(reviewCalls.length >= 2);
  const seen = reviewCalls.flatMap((call) => call.payload.claims as { id: string; unitId: string; text: string; quote: string }[]);
  assert.deepEqual(seen, captured.expectedClaims);
  assert.equal(new Set(seen.map((claim) => claim.id)).size, 19);
  const originalBody = structuredClone(reviewCalls[0]!.body);
  const messages = originalBody.messages as { role: string; content: string }[];
  const originalPayload = JSON.parse(messages[1]!.content);
  messages[1]!.content = JSON.stringify({ task: captured.context.task, description: captured.context.description, ...originalPayload, units: captured.units, claims: seen, nonFactualUnitIds: [] });
  assert.equal(Math.ceil(Buffer.byteLength(JSON.stringify(originalBody)) / 2) + Number(originalBody.max_tokens), 8265);

  for (const call of reviewCalls) {
    const inputs = call.payload.units as { id: string; text: string }[];
    const claims = call.payload.claims as { unitId: string }[];
    for (const unit of inputs) {
      assert.deepEqual(unit, captured.units.find((original) => original.id === unit.id));
      assert.equal(claims.filter((claim) => claim.unitId === unit.id).length, captured.expectedClaims.filter((claim) => claim.unitId === unit.id).length);
    }
    assert.ok(claims.every((claim) => inputs.some((unit) => unit.id === claim.unitId)));
  }
  assert.equal(f.settings.snapshot().processing.batchTokenBudget, 8000);
  assert.ok(f.calls.every((call) => Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 8000));
  assert.equal(job.work.checks.flatMap((check) => check.claimAssessments ?? []).filter((row) => row.claim.unitId === 'item:p0-0-0').length, 4);
  f.store.retry(f.first.id);
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'draft');
  assert.equal(extractionRequests, 1, 'completed extraction is reused when checks are restarted');

});

const creativeRun = JSON.parse(readFileSync(new URL('./fixtures/creative-full-run.json', import.meta.url), 'utf8')) as {
  generationInstructions: string;
  meanings: import('../src/modules/results/types.ts').Meaning[];
  full: import('../src/modules/results/types.ts').FullResult;
};
for (const includeTimeObjection of [false, true]) {
  test(`saved creative coverage verdict is independently checked with exact quotes; time objection: ${includeTimeObjection}`, async (t) => {
    const f = recordedFixture(t);
    f.events.setStageAutoPublish(f.first.id, false);
    f.closeStage();
    f.store.edit(f.first.id, creativeRun.meanings, creativeRun.full, '');
    const rechecks: MockCall[] = [];
    f.respond((call) => {
      if (call.payload.mode === 'full') {
        const items = call.payload.scope === 'global' ? (call.payload.full as typeof creativeRun.full).parts.flatMap((part) => part.items) :
          (call.payload.part as { items: { id: string; text: string; meaningIds: string[] }[] }).items;
        const violations = items.flatMap((item) => {
          const id = item.id === 'p0-0-0' ? 'm0-0-0-9' : includeTimeObjection && item.id === 'p0-0-1' ? 'm0-0-0-11' : null;
          if (!id) return [];
          return [{ code: 'coverage', message: id === 'm0-0-0-9' ? 'Индивидуальная настройка отсутствует.' : 'Добавлено ограничение возврата времени.',
            meaningId: id, inputQuote: creativeRun.meanings.find((meaning) => meaning.id === id)!.text,
            itemId: item.id, resultQuote: id === 'm0-0-0-9' ? 'выставлять индивидуальную силу притяжения' : 'запланирован ограниченный режим перемотки назад' }];
        });
        return { violations, editorialNotes: [] };
      }
      if (call.payload.purpose === 'coverage_recheck' && call.payload.mode === 'claim_assessment') {
        rechecks.push(call);
        const claim = (call.payload.claims as { id: string; text: string }[])[0]!;
        const evidence = call.payload.evidence as { id: string; text: string }[];
        assert.ok(!JSON.stringify(call.payload).includes('Индивидуальная настройка отсутствует.'));
        const gravity = claim.text.includes('силу притяжения');
        const item = evidence.find((entry) => entry.text.includes(gravity ? 'выставлять индивидуальную' : 'ограниченный режим'))!;
        assert.ok(item);
        return { assessments: [{ claimId: claim.id, status: gravity ? 'supported' : 'contradicted',
          citations: [{ evidenceId: item.id, quote: gravity ? 'выставлять индивидуальную силу притяжения' : 'запланирован ограниченный режим перемотки назад' }],
          reason: gravity ? 'Настройка явно сохранена.' : 'В исходном пожелании нет ограничения.', editorialNotes: [] }] };
      }
      return mockReply(call.profile, call.payload);
    });
    await f.worker.runNext();
    const job = f.store.job(f.first.id)!;
    assert.equal(job.state, includeTimeObjection ? 'failed' : 'draft', job.error ?? '');
    assert.equal(rechecks.length, includeTimeObjection ? 2 : 1);
    const checks = job.work.checks.filter((check) => check.kind === 'full');
    assert.ok(checks.some((check) => check.editorialNotes?.some((note) => note.includes('Снято после проверки'))));
    assert.ok(!checks.flatMap((check) => check.reasons).some((reason) => reason.includes('Индивидуальная настройка отсутствует')));
    if (includeTimeObjection) assert.match(job.error!, /Добавлено ограничение/);
    assert.ok(f.calls.every((call) => Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 8000));
  });
}

test('creative multipart generation uses thematic routing, preserves all links and writes one global frame', async (t) => {
  const f = recordedFixture(t);
  f.update((value) => { value.profiles.stage_generation.systemPrompt = frameBudgetRun.profiles.stage_generation.systemPrompt; });
  f.events.updateEvent(f.event.id, { ...f.events.event(f.event.id), generationInstructions: creativeRun.generationInstructions });
  f.events.setStageAutoPublish(f.first.id, false);
  f.closeStage();
  f.store.edit(f.first.id, creativeRun.meanings, null, '');
  f.respond((call) => {
    if (call.payload.mode === 'outline') {
      const entries = call.payload.elements as { id: string; text: string }[];
      const groups = new Map<string, string[]>();
      for (const entry of entries) {
        const theme = /гравитац|притяжен|врем/i.test(entry.text) ? 'Гравитация и время' : /старени/i.test(entry.text) ? 'Альтернативы старения' : /энерги/i.test(entry.text) ? 'Энергия' : 'Необычные возможности';
        groups.set(theme, [...(groups.get(theme) ?? []), entry.id]);
      }
      return { sections: [...groups].map(([title, elementIds]) => ({ title, elementIds })) };
    }
    if (call.payload.mode === 'full' && call.profile === 'stage_generation') {
      assert.equal(call.payload.scope, 'local');
      const elements = call.payload.elements as { id: string; text: string }[];
      assert.ok(elements.every((element) => !('sourceIds' in element)));
      return { title: call.payload.section, introduction: '', conclusion: '',
        items: [{ id: 'group', text: elements.map((element) => element.text).join(' '), meaningIds: elements.map((element) => element.id) }] };
    }
    return mockReply(call.profile, call.payload);
  });
  await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'draft', job.error ?? '');
  assert.ok(f.calls.some((call) => call.payload.mode === 'outline'));
  assert.equal(f.calls.filter((call) => call.payload.mode === 'frame').length, 1);
  assert.equal(job.work.full!.parts.length, 1);
  assert.deepEqual(new Set(job.work.full!.parts.flatMap((part) => part.items.flatMap((item) => item.meaningIds))), new Set(creativeRun.meanings.map((meaning) => meaning.id)));
  assert.deepEqual(job.work.meanings, creativeRun.meanings);
  assert.ok(!f.calls.some((call) => call.payload.mode === 'aggregate' || call.payload.mode === 'merge'));
  assert.ok(f.calls.every((call) => Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 8000));
});

test('ungrounded full coverage rejection stops once and cannot spend retries on an invalid verdict', async (t) => {
  const f = fixture(t);
  f.update((value) => { value.processing.maxAttempts = 3; });
  f.respond((call) => call.payload.mode === 'full' && call.profile === 'result_review'
    ? { violations: [{ code: 'coverage', message: 'Not grounded in a source.' }], editorialNotes: [] }
    : mockReply(call.profile, call.payload));
  f.closeStage();
  await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'failed');
  assert.equal(job.attempts, 1);
  assert.match(job.error!, /meaningId|Пустой текст/);
  assert.equal(await f.worker.runNext(), false);
  assert.ok(!f.calls.some((call) => call.payload.purpose === 'coverage_recheck'));
  assert.equal(f.store.publicResult(f.first.id), null);
});

test('a nonconvergent thematic plan stops without dropping meanings or producing independent documents', async (t) => {
  const f = fixture(t, Array.from({ length: 14 }, (_, index) => 'Idea ' + index + ' ' + 'x'.repeat(120)));
  f.update((value) => { value.processing.batchTokenBudget = 700; });
  f.respond((call) => call.payload.mode === 'outline'
    ? { sections: (call.payload.elements as { id: string; text: string }[]).map((element) => ({ title: element.text, elementIds: [element.id] })) }
    : mockReply(call.profile, call.payload));
  f.closeStage();
  await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'failed');
  assert.match(job.error!, /общий тематический план/);
  assert.equal(new Set(job.work.meanings.flatMap((meaning) => meaning.sourceIds)).size, 14);
  assert.ok(!f.calls.some((call) => call.profile === 'stage_generation' && call.payload.mode === 'full'));
  assert.equal(f.store.publicResult(f.first.id), null);
});

const frameBudgetRun = JSON.parse(readFileSync(new URL('./fixtures/frame-budget-run.json', import.meta.url), 'utf8')) as {
  meanings: import('../src/modules/results/types.ts').Meaning[];
  profiles: import('../src/modules/llm/types.ts').LlmSettingsInput['profiles'];
  context: import('../src/modules/results/types.ts').ResultWork['context'];
  operations: { key: string; kind: string; output: { title?: string; items?: unknown[]; sections?: { title: string }[] } }[];
};
function frameBudgetFixture(t: Parameters<typeof fixture>[0]) {
  const f = recordedFixture(t);
  f.update((value) => { value.profiles = { ...value.profiles, ...frameBudgetRun.profiles }; });
  f.events.updateEvent(f.event.id, { ...f.events.event(f.event.id),
    aggregationInstructions: frameBudgetRun.context.aggregationInstructions, generationInstructions: frameBudgetRun.context.generationInstructions,
    summarizationInstructions: frameBudgetRun.context.summarizationInstructions, reviewInstructions: frameBudgetRun.context.reviewInstructions });
  f.events.saveStage(f.event.id, {
    title: f.first.title, description: frameBudgetRun.context.description, task: frameBudgetRun.context.task,
    example: null, maxLength: 150, opensAt: f.first.opensAt, closesAt: f.first.closesAt, autoPublish: false,
  }, f.first.id);
  f.closeStage();
  f.store.edit(f.first.id, frameBudgetRun.meanings, null, '');
  return f;
}
function replyByMode(call: MockCall) {
  const mode = call.payload.mode;
  if (mode === 'outline' || mode === 'frame' || mode === 'full' && !('part' in call.payload) && !('full' in call.payload)) return mockReply('stage_generation', call.payload);
  if (mode === 'claims') return mockReply('aggregation', call.payload);
  if (mode === 'summary') return mockReply('summarization', call.payload);
  return mockReply('result_review', call.payload);
}
test('captured frame overflow keeps planned headings while budget-packed writing uses its own checkpoints', async (t) => {
  const f = frameBudgetFixture(t);
  for (const operation of frameBudgetRun.operations) f.db.insert(stageResultOperations).values({ ...operation, stageId: f.first.id }).run();
  f.respond(replyByMode);
  await f.worker.runNext();
  assert.ok(f.calls.some((call) => call.payload.mode === 'outline'), 'system instruction change invalidates old outline cache');
  assert.ok(f.calls.some((call) => call.payload.mode === 'full' && !call.payload.part && call.payload.scope !== 'global'), 'new packing must not reuse differently scoped writing');
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'draft', job.error ?? '');
  const frames = f.calls.filter((call) => call.payload.mode === 'frame');
  assert.equal(frames.length, 1);
  const call = frames[0]!;
  const planned = frameBudgetRun.operations.find((operation) => operation.output.sections)!.output.sections!.map((section) => section.title);
  assert.ok(Array.isArray(call.payload.sections));
  assert.ok(Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 8000);
  const old = structuredClone(call.body);
  const messages = old.messages as { content: string }[];
  messages[1]!.content = JSON.stringify({ ...JSON.parse(messages[1]!.content), sections: frameBudgetRun.operations.filter((operation) => operation.output.items).map((operation) => operation.output.title) });
  assert.equal(old.max_tokens, 4096);
  assert.equal(job.work.meanings.length, 16);
  assert.deepEqual(new Set(job.work.full!.parts.flatMap((part) => part.items.flatMap((item) => item.meaningIds))), new Set(frameBudgetRun.meanings.map((meaning) => meaning.id)));
  const writes = f.calls.filter((call) => call.payload.mode === 'full' && !call.payload.part && call.payload.scope !== 'global').length;
  f.store.retry(f.first.id);
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'draft');
  assert.equal(f.calls.filter((call) => call.payload.mode === 'full' && !call.payload.part && call.payload.scope !== 'global').length, writes, 'current writing checkpoints are reused');
  assert.ok(f.calls.every((request) => Math.ceil(Buffer.byteLength(JSON.stringify(request.body)) / 2) + Number(request.body.max_tokens) <= 8000));
});
test('optional framing cannot block complete thematic items when planned headings exceed the full request budget', async (t) => {
  const f = frameBudgetFixture(t);
  f.respond((call) => {
    if (call.payload.mode === 'outline') return { sections: (call.payload.elements as { id: string }[]).map((element, index) => ({
      title: 'Тема ' + index + ' ' + 'я'.repeat(20), elementIds: [element.id],
    })) };
    if (call.payload.mode === 'full' && !call.payload.part && call.payload.scope !== 'global') {
      const elements = call.payload.elements as { id: string; text: string }[];
      return { title: call.payload.section, introduction: '', conclusion: '', items: elements.map((element, index) => ({ id: 'item-' + index, text: element.text, meaningIds: [element.id] })) };
    }
    return replyByMode(call);
  });
  await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'draft', job.error ?? '');
  assert.equal(f.calls.filter((call) => call.payload.mode === 'frame').length, 0);
  assert.equal(job.work.full!.title, f.first.title);
  assert.equal(job.work.full!.parts[0]!.introduction, '');
  assert.equal(job.work.full!.parts[0]!.conclusion, '');
  assert.equal(job.work.full!.parts[0]!.items.length, 16);
  assert.ok(job.work.checks.some((check) => check.kind === 'frame' && check.editorialNotes?.length));
  assert.deepEqual(new Set(job.work.full!.parts[0]!.items.flatMap((item) => item.meaningIds)), new Set(frameBudgetRun.meanings.map((meaning) => meaning.id)));
  assert.equal(f.settings.snapshot().profiles.stage_generation.maxOutputTokens, 4096);
  assert.equal(f.settings.snapshot().processing.batchTokenBudget, 8000);
  assert.ok(f.calls.every((call) => Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 8000));
});

const extractionReviewRun = JSON.parse(readFileSync(new URL('./fixtures/extraction-review-run.json', import.meta.url), 'utf8')) as {
  meanings: import('../src/modules/results/types.ts').Meaning[];
  full: import('../src/modules/results/types.ts').FullResult;
  context: import('../src/modules/results/types.ts').ResultWork['context'];
  profiles: import('../src/modules/llm/types.ts').LlmSettingsInput['profiles'];
  extractionOperation: { key: string; kind: string; output: unknown };
  review: unknown;
  units: { id: string; text: string }[];
  claims: { id: string; unitId: string; text: string; quote: string }[];
};
for (const unsupportedWorldDetail of [false, true]) {
  test(`saved false extraction omission is audited bidirectionally and original-source grounding still runs: ${unsupportedWorldDetail}`, async (t) => {
    const f = recordedFixture(t);
    f.update((value) => { value.profiles = { ...value.profiles, ...extractionReviewRun.profiles }; });
    f.events.updateEvent(f.event.id, { ...f.events.event(f.event.id),
      aggregationInstructions: extractionReviewRun.context.aggregationInstructions, generationInstructions: extractionReviewRun.context.generationInstructions,
      summarizationInstructions: extractionReviewRun.context.summarizationInstructions, reviewInstructions: extractionReviewRun.context.reviewInstructions });
    f.events.saveStage(f.event.id, {
      title: f.first.title, description: extractionReviewRun.context.description, task: extractionReviewRun.context.task,
      example: null, maxLength: 150, opensAt: f.first.opensAt, closesAt: f.first.closesAt, autoPublish: false,
    }, f.first.id);
    f.closeStage();
    f.store.edit(f.first.id, extractionReviewRun.meanings, extractionReviewRun.full, '');
    f.db.insert(stageResultOperations).values({ ...extractionReviewRun.extractionOperation, stageId: f.first.id }).run();
    const audits: MockCall[] = [];
    f.respond((call) => {
      if (call.payload.mode === 'claim_extraction' && (call.payload.units as { id: string }[]).some((unit) => unit.id === extractionReviewRun.units[0]!.id)) return extractionReviewRun.review;
      if (call.payload.mode === 'claim_assessment' && String(call.payload.purpose).startsWith('extraction_')) audits.push(call);
      if (unsupportedWorldDetail && call.payload.mode === 'claim_assessment' && call.payload.purpose === 'full' &&
          (call.payload.claims as { text: string }[]).some((claim) => claim.text.includes('независимый модуль хронологии'))) {
        return { assessments: (call.payload.claims as { id: string }[]).map((claim) => ({ claimId: claim.id, status: 'insufficient', citations: [],
          reason: 'Исходные ответы не подтверждают технический модуль.', editorialNotes: [] })) };
      }
      return replyByMode(call);
    });
    await f.worker.runNext();
    const job = f.store.job(f.first.id)!;
    assert.equal(job.state, unsupportedWorldDetail ? 'failed' : 'draft', job.error ?? '');
    const extractionCheck = job.work.checks.find((check) => check.kind === 'claim_extraction' && check.claimAssessments?.length)!;
    assert.equal(extractionCheck.accepted, true);
    assert.match(extractionCheck.editorialNotes!.join(' '), /Снято после двусторонней проверки/);
    assert.ok(audits.some((call) => call.payload.purpose === 'extraction_fidelity'));
    const coverage = audits.filter((call) => call.payload.purpose === 'extraction_coverage');
    assert.ok(coverage.length > 0);
    for (const call of coverage) {
      const claim = (call.payload.claims as { text: string }[])[0]!;
      const unit = extractionReviewRun.units.find((input) => input.text === claim.text)!;
      assert.ok(unit);
      assert.ok((call.payload.evidence as {text:string}[]).every(entry => unit.text.includes(entry.text) || extractionReviewRun.claims.some(saved => saved.unitId === unit.id && saved.text === entry.text)));
      assert.ok(!JSON.stringify(call.payload).includes('Пропущена мысль о том, что гравитацию'));
    }

    assert.deepEqual(job.work.full, extractionReviewRun.full);
    assert.deepEqual(job.work.meanings, extractionReviewRun.meanings);
    if (unsupportedWorldDetail) assert.match(job.error!, /не подтверждают технический модуль/);
    assert.ok(f.calls.every((call) => Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 8000));
  });
}

for (const failure of ['omission', 'invented', 'misattributed', 'nonfactual', 'privacy', 'fabricated_quote'] as const) {
  test(`extraction recheck cannot forgive ${failure}`, async (t) => {
    const f = fixture(t, ['Forward | Backward']);
    f.events.setStageAutoPublish(f.first.id, false);
    f.update((value) => { value.processing.maxAttempts = 3; });
    f.closeStage();
    const meanings = [{ id: 'm1', text: 'Forward. Backward.', sourceIds: f.sourceIds }];
    const full = { title: 'Modes', parts: [{ title: 'Directions', introduction: '', conclusion: '', items: [
      { id: 'first', text: 'Forward. Backward.', meaningIds: ['m1'] }, { id: 'second', text: 'Other.', meaningIds: ['m1'] },
    ] }] };
    f.store.edit(f.first.id, meanings, full, '');
    const audits: MockCall[] = [];
    f.respond((call) => {
      if (call.payload.mode === 'claims' && (call.payload.units as { id: string }[]).some((unit) => unit.id === 'item:first')) return {
        claims: failure === 'nonfactual' ? [{ id: 'other', unitId: 'item:second', text: 'Other.', quote: 'Other.' }] : [
          { id: 'one', unitId: 'item:first', text: failure === 'invented' ? 'Forward. Teleportation.' : failure === 'misattributed' ? 'Other.' : 'Forward.', quote: 'Forward.' },
          { id: 'other', unitId: 'item:second', text: 'Other.', quote: 'Other.' },
        ], nonFactualUnitIds: failure === 'nonfactual' ? ['item:first'] : [],
      };
      if (call.payload.mode === 'claim_extraction' && (call.payload.units as { id: string }[]).some((unit) => unit.id === 'item:first')) return {
        violations: [{ code: failure === 'privacy' ? 'privacy' : 'coverage', message: 'A real extraction error.', unitId: 'item:first', inputQuote: 'Backward.', claimIds: [] }], editorialNotes: [],
      };
      if (String(call.payload.purpose).startsWith('extraction_') && call.payload.mode === 'claim_assessment') {
        audits.push(call);
        const reject = failure === 'omission' ? call.payload.purpose === 'extraction_coverage' :
          failure === 'nonfactual' ? call.payload.purpose === 'extraction_nonfactual' : call.payload.purpose === 'extraction_fidelity';
        if (reject) return { assessments: (call.payload.claims as { id: string }[]).map((claim) => ({ claimId: claim.id,
          status: failure === 'fabricated_quote' ? 'supported' : 'insufficient',
          citations: failure === 'fabricated_quote' ? [{ evidenceId: 'item:first', quote: 'Quote absent from input.' }] : [],
          reason: 'Real semantic loss or unsupported assertion.', editorialNotes: [] })) };
      }
      return mockReply(call.profile, call.payload);
    });
    await f.worker.runNext();
    const job = f.store.job(f.first.id)!;
    assert.equal(job.state, 'failed');
    assert.equal(f.store.publicResult(f.first.id), null);
    const check = job.work.checks.find((entry) => entry.kind === 'claim_extraction')!;
    assert.equal(check.accepted, false);
    if (failure !== 'privacy') {
      assert.ok(!check.reasons.some((reason) => reason.includes('A real extraction error.')));
      assert.ok(check.editorialNotes?.some((note) => note.includes('Первичное замечание извлечения:')));
    }
    if (failure === 'privacy') assert.equal(audits.length, 0);
    else if (failure === 'fabricated_quote') assert.match(job.error!, /Цитата доказательства/);
    else assert.match(job.error!, /Real semantic loss/);
    assert.ok(!f.calls.some((call) => call.payload.purpose === 'full' && call.payload.mode === 'claim_assessment'));
    assert.equal(job.attempts, 1);
    assert.equal(await f.worker.runNext(), false);
  });
}

test('anchored objection audits only its unit and can confirm a genuinely nonfactual heading', async (t) => {
  const f = fixture(t);
  f.events.setStageAutoPublish(f.first.id, false);
  const audited: MockCall[] = [];
  f.respond((call) => {
    if (call.payload.mode === 'claim_extraction' && (call.payload.units as { id: string }[]).some((unit) => unit.id === 'full:title')) return {
      violations: [{ code: 'coverage', message: 'A heading was incorrectly alleged to contain facts.', unitId: 'full:title', inputQuote: 'Collective result', claimIds: [] }], editorialNotes: [],
    };
    if (call.payload.purpose === 'extraction_nonfactual') audited.push(call);
    return mockReply(call.profile, call.payload);
  });
  f.closeStage();
  await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'draft', job.error ?? '');
  assert.equal(audited.length, 1);
  assert.deepEqual(audited[0]!.payload.evidence, [{ id: 'full:title', text: 'Collective result' }]);
  assert.ok(job.work.checks.some((check) => check.kind === 'claim_extraction' && check.accepted && check.claimAssessments?.length === 1));
});

test('extraction requests isolate stage context while preserving writing context and review policies', async (t) => {
  const f = fixture(t);
  f.events.updateEvent(f.event.id, { ...f.events.event(f.event.id), aggregationInstructions: 'AGGREGATION_POLICY', reviewInstructions: 'REVIEW_POLICY' });
  f.events.saveStage(f.event.id, { ...f.first, task: 'STAGE_TASK_QUESTION', description: 'STAGE_DESCRIPTION' }, f.first.id);
  f.respond((call) => {
    if (call.payload.mode === 'claim_extraction' && (call.payload.units as { id: string }[]).some((unit) => unit.id.startsWith('item:'))) return {
      violations: [{ code: 'coverage', message: 'Old unanchored false omission.' }], editorialNotes: [],
    };
    return mockReply(call.profile, call.payload);
  });
  f.closeStage(); await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'published', f.store.job(f.first.id)!.error ?? '');
  const isolated = f.calls.filter((call) => call.payload.mode === 'claims' || call.payload.mode === 'claim_extraction' || String(call.payload.purpose).startsWith('extraction_'));
  assert.ok(isolated.some((call) => call.payload.purpose === 'extraction_fidelity'));
  assert.ok(isolated.some((call) => call.payload.purpose === 'extraction_coverage'));
  for (const call of isolated) {
    assert.ok(!('task' in call.payload));
    assert.ok(!('description' in call.payload));
    assert.ok(!JSON.stringify(call.body).includes('STAGE_TASK_QUESTION'));
    assert.ok(!JSON.stringify(call.body).includes('STAGE_DESCRIPTION'));
    assert.equal(call.payload.instructions, undefined);
    if (call.profile !== 'aggregation') assert.ok((call.body.messages as { content: string }[])[0]!.content.includes('REVIEW_POLICY'));
  }
  const generation = f.calls.find((call) => call.profile === 'stage_generation')!;
  assert.equal(generation.payload.task, 'STAGE_TASK_QUESTION');
  assert.equal(generation.payload.description, 'STAGE_DESCRIPTION');
  assert.ok(JSON.stringify(f.calls.find((call) => call.payload.mode === 'aggregate')!.body.messages).includes('AGGREGATION_POLICY'));
});

const semanticRun = JSON.parse(readFileSync(new URL('./fixtures/semantic-entailment-run.json', import.meta.url), 'utf8')) as {
  source: string; task: string; paraphrase: string; unsupported: string; oldRejection: { status: string };
};
for (const variant of ['paraphrase', 'mechanism', 'universal'] as const) {
  test(`saved scenario-preserving paraphrase and creative boundaries: ${variant}`, async (t) => {
    const f = fixture(t, [semanticRun.source]);
    f.events.setStageAutoPublish(f.first.id, false);
    f.events.updateEvent(f.event.id, { ...f.events.event(f.event.id), generationInstructions: creativeRun.generationInstructions });
    f.events.saveStage(f.event.id, { ...f.first, task: semanticRun.task, autoPublish: false }, f.first.id);
    f.update((value) => {
      value.profiles.stage_generation.systemPrompt = resultPrompts.stage_generation;
      value.profiles.stage_generation.maxOutputTokens = 4096;
      value.profiles.result_review.systemPrompt = resultPrompts.result_review;
      value.profiles.result_review.maxOutputTokens = 1024;
    });
    const addition = variant === 'mechanism' ? semanticRun.unsupported : 'Необратимость времени сохраняется при любых изменениях любых законов природы.';
    let semanticAssessment = false;
    f.respond((call) => {
      if (call.profile === 'stage_generation') {
        const system = (call.body.messages as { content: string }[])[0]!.content;
        assert.ok(system.includes('Стиль и метафоры не добавляют механизмы'));
        assert.ok(system.includes('Не добавляй идеи и свойства'));
        const meaningIds = (call.payload.elements as { id: string }[]).map((element) => element.id);
        return { title: 'Патчноут', introduction: '', conclusion: '', items: [
          { id: 'control', text: 'Гравитация становится управляемой.', meaningIds },
          { id: 'time', text: semanticRun.paraphrase, meaningIds },
          ...(variant === 'paraphrase' ? [] : [{ id: 'addition', text: addition, meaningIds }]),
        ] };
      }
      if (call.payload.mode === 'claim_assessment' && call.payload.purpose === 'full') {
        const claim = (call.payload.claims as { id: string; text: string }[])[0]!;
        if (claim.text === semanticRun.paraphrase || claim.text === addition) {
          semanticAssessment = true;
          const system = (call.body.messages as { content: string }[])[0]!.content;
          assert.ok(system.includes('Сохранить B при изменении A'));
          assert.ok(system.includes('отсутствие противоречия не доказывает поддержку'));
          const evidence = call.payload.evidence as { id: string; text: string }[];
          const original = evidence.find((entry) => entry.text === semanticRun.source)!;
          assert.ok(original);
          const supported = claim.text === semanticRun.paraphrase;
          return { assessments: [{ claimId: claim.id, status: supported ? 'supported' : 'insufficient',
            citations: supported ? [{ evidenceId: original.id, quote: original.text }] : [],
            reason: supported ? 'Сохранение времени в сценарии управления гравитацией задано исходным пожеланием.' : 'Добавлен механизм или расширена область действия исходного пожелания.', editorialNotes: [] }] };
        }
      }
      return mockReply(call.profile, call.payload);
    });
    f.closeStage(); await f.worker.runNext();
    const job = f.store.job(f.first.id)!;
    assert.equal(semanticRun.oldRejection.status, 'insufficient');
    assert.ok(semanticAssessment);
    assert.equal(job.state, variant === 'paraphrase' ? 'draft' : 'failed', job.error ?? '');
    assert.ok(job.work.checks.some((check) => check.claimAssessments?.some((assessment) => assessment.claim.text === semanticRun.paraphrase && assessment.status === 'supported')));
    if (variant !== 'paraphrase') assert.match(job.error!, /Добавлен механизм или расширена область/);
    assert.equal(f.store.publicResult(f.first.id), null);
    assert.ok(f.calls.every((call) => Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 8000));
  });
}

const compositionRun = JSON.parse(readFileSync(new URL('./fixtures/full-composition-run.json', import.meta.url), 'utf8')) as {
  meanings: import('../src/modules/results/types.ts').Meaning[];
  profiles: import('../src/modules/llm/types.ts').LlmSettingsInput['profiles'];
  context: import('../src/modules/results/types.ts').ResultWork['context'];
  changelogInstructions: string;
};
test('latest 20-answer/16-meaning run fits one full request with changelog instructions, configured output reserve and all trace IDs', async (t) => {
  const f = recordedFixture(t);
  f.update((value) => { value.profiles = { ...value.profiles, ...compositionRun.profiles }; value.profiles.stage_generation.systemPrompt = resultPrompts.stage_generation; });
  const instructions = compositionRun.context.generationInstructions + '\n\n' + compositionRun.changelogInstructions;
  f.events.updateEvent(f.event.id, { ...f.events.event(f.event.id), generationInstructions: instructions });
  f.events.saveStage(f.event.id, { ...f.first, task: compositionRun.context.task, description: compositionRun.context.description, autoPublish: false }, f.first.id);
  f.closeStage(); f.store.edit(f.first.id, compositionRun.meanings, null, '');
  f.respond((call) => {
    if (call.payload.mode === 'full' && !call.payload.part && call.payload.scope !== 'global') {
      const elements = call.payload.elements as { id: string; text: string }[];
      return { title: 'Коллективный changelog', introduction: '', conclusion: '', items: [
        ...elements.flatMap((_, index) => index % 4 === 0 ? [{ id: 'combined-' + index, text: elements.slice(index, index + 4).map((element) => element.text).join(' '), meaningIds: elements.slice(index, index + 4).map((element) => element.id) }] : []),
      ] };
    }
    return replyByMode(call);
  });
  await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'draft', job.error ?? '');
  const writing = f.calls.filter((call) => call.payload.mode === 'full' && !call.payload.part && call.payload.scope !== 'global');
  assert.ok(writing.length >= 1);
  assert.ok(!f.calls.some((call) => call.payload.mode === 'aggregate' || call.payload.mode === 'merge'));
  assert.ok((writing[0]!.body.messages as { content: string }[])[0]!.content.endsWith(instructions));
  assert.equal(writing[0]!.body.max_tokens, 4096);
  assert.equal(f.settings.snapshot().processing.batchTokenBudget, 8000);
  assert.deepEqual(new Set(writing.flatMap(call => (call.payload.elements as {id:string}[]).map(e=>e.id))), new Set(compositionRun.meanings.map(e=>e.id)));
  assert.ok(job.work.full!.parts[0]!.items.length < compositionRun.meanings.length);
  assert.deepEqual(job.work.full!.parts[0]!.items.flatMap((item) => item.meaningIds), compositionRun.meanings.map((meaning) => meaning.id));
  assert.deepEqual(job.work.meanings, compositionRun.meanings);
  assert.ok(job.work.checks.every((check) => check.accepted));
  assert.ok(f.calls.every((call) => Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 8000));
});
test('oversized full result packs across thematic boundaries rather than requesting every theme independently', async (t) => {
  const f = fixture(t, Array.from({ length: 14 }, (_, index) => 'Idea ' + index + ' ' + 'x'.repeat(120)));
  // Reserve room for the complete result context while still forcing several batches.
  f.update((value) => { value.processing.batchTokenBudget = 800; });
  f.respond((call) => {
    if (call.payload.mode === 'outline') {
      const elements = call.payload.elements as { id: string }[];
      return { sections: elements.every((element) => element.id.startsWith('outline-'))
        ? elements.map((element, index) => ({ title: 'Topic ' + index, elementIds: [element.id] }))
        : [{ title: 'Topic A', elementIds: [elements[0]!.id] }, ...(elements.length > 1 ? [{ title: 'Topic B', elementIds: elements.slice(1).map((element) => element.id) }] : [])] };
    }
    return mockReply(call.profile, call.payload);
  });
  f.closeStage(); await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'published', job.error ?? '');
  const writes = f.calls.filter((call) => call.profile === 'stage_generation' && call.payload.mode === 'full');
  assert.ok(writes.length > 1);
  assert.ok(writes.some((call) => String(call.payload.section).includes('; ')), 'a fitting request may contain more than one theme');
  assert.equal(new Set(job.work.full!.parts.flatMap((part) => part.items.flatMap((item) => item.meaningIds))).size, job.work.meanings.length);
  assert.ok(f.calls.every((call) => Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 800));
});

const metaphorRun = JSON.parse(readFileSync(new URL('./fixtures/metaphor-review-run.json', import.meta.url), 'utf8')) as {
  meanings: import('../src/modules/results/types.ts').Meaning[];
  full: import('../src/modules/results/types.ts').FullResult;
  metaphorClaim: { text: string; quote: string };
  oldRejection: { status: string };
};
for (const variant of ['metaphor', 'default', 'self_citation'] as const) {
  test(`saved changelog metaphor retains full interpretation context without self-grounding: ${variant}`, async (t) => {
    const f = recordedFixture(t);
    f.events.setStageAutoPublish(f.first.id, false);
    f.closeStage();
    const full = structuredClone(metaphorRun.full);
    const first = full.parts[0]!.items[0]!;
    const second = full.parts[0]!.items[1]!;
    if (variant === 'metaphor') second.text = 'Сила притяжения становится параметром с индивидуальным значением: каждый выбирает её сам.';
    f.store.edit(f.first.id, metaphorRun.meanings, full, '');
    let checked = false;
    f.respond((call) => {
      if (call.payload.mode === 'claims' && call.payload.purpose === 'full') return {
        claims: (call.payload.units as { id: string; text: string }[]).map((unit, index) => ({ id: 'claim-' + index, unitId: unit.id,
          text: unit.id === 'item:' + first.id ? metaphorRun.metaphorClaim.text : unit.id === 'item:' + second.id && variant !== 'metaphor' ? 'Твёрдая опора является значением по умолчанию настройки силы притяжения.' : unit.text,
          quote: unit.id === 'item:' + first.id ? metaphorRun.metaphorClaim.quote : unit.id === 'item:' + second.id && variant !== 'metaphor' ? 'как значение по умолчанию' : unit.text })),
        nonFactualUnitIds: [],
      };
      if (call.payload.mode === 'claim_assessment' && call.payload.purpose === 'full') {
        const claim = (call.payload.claims as { id: string; text: string }[])[0]!;
        if (claim.text === metaphorRun.metaphorClaim.text || claim.text.startsWith('Твёрдая опора является')) {
          checked = true;
          const context = call.payload.resultContext as { text: string; quote?: string };
          const metaphor = claim.text === metaphorRun.metaphorClaim.text;
          assert.deepEqual(context, { text: metaphor ? first.text : second.text, quote: metaphor ? metaphorRun.metaphorClaim.quote : 'как значение по умолчанию' });
          const evidence = call.payload.evidence as { id: string; text: string }[];
          assert.ok(!evidence.some((entry) => entry.id.startsWith('item:') || entry.text === context.text));
          assert.ok((call.body.messages as { content: string }[])[0]!.content.includes('resultContext поясняет метафоры и референсы, но не является доказательством'));
          if (!metaphor && variant === 'self_citation') return { assessments: [{ claimId: claim.id, status: 'supported',
            citations: [{ evidenceId: 'resultContext', quote: context.text }], reason: 'Untrusted generated text cannot prove itself.', editorialNotes: [] }] };
          const source = evidence.find((entry) => entry.id.startsWith('meaning:'))!;
          return { assessments: [{ claimId: claim.id, status: metaphor ? 'supported' : 'insufficient',
            citations: metaphor ? [{ evidenceId: source.id, quote: source.text }] : [],
            reason: metaphor ? 'В контексте всего пункта это контраст постоянства и управления, без нового механизма.' : 'Значение по умолчанию не задано исходными пожеланиями.', editorialNotes: [] }] };
        }
      }
      return mockReply(call.profile, call.payload);
    });
    await f.worker.runNext();
    const job = f.store.job(f.first.id)!;
    assert.ok(checked);
    assert.equal(metaphorRun.oldRejection.status, 'insufficient');
    assert.equal(job.state, variant === 'metaphor' ? 'draft' : 'failed', job.error ?? '');
    assert.ok(job.work.checks.some((check) => check.claimAssessments?.some((assessment) => assessment.claim.text === metaphorRun.metaphorClaim.text && assessment.status === 'supported')));
    if (variant === 'default') assert.match(job.error!, /Значение по умолчанию не задано/);
    if (variant === 'self_citation') assert.match(job.error!, /Цитата доказательства/);
    assert.deepEqual(job.work.full, full);
    assert.deepEqual(job.work.meanings, metaphorRun.meanings);
    assert.equal(f.store.publicResult(f.first.id), null);
    assert.ok(!f.calls.some((call) => call.profile === 'stage_generation'));
    assert.ok(f.calls.every((call) => Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 8000));
  });
}

const aggregationContextRun = JSON.parse(readFileSync(new URL('./fixtures/aggregation-context-run.json', import.meta.url), 'utf8')) as {
  sources: { id: number; text: string }[];
  meanings: import('../src/modules/results/types.ts').Meaning[];
  full: import('../src/modules/results/types.ts').FullResult;
  context: import('../src/modules/results/types.ts').ResultWork['context'];
  profiles: import('../src/modules/llm/types.ts').LlmSettingsInput['profiles'];
};
for (const corruption of ['none', 'invented_detail', 'wrong_link', 'missing_idea'] as const) {
  test(`saved cross-batch aggregation review retains original provenance and rejects real errors: ${corruption}`, async (t) => {
    const f = fixture(t, aggregationContextRun.sources.map((answer) => answer.text));
    f.update((value) => { value.profiles = { ...value.profiles, ...aggregationContextRun.profiles }; value.profiles.result_review.systemPrompt = resultPrompts.result_review; value.processing.maxAttempts = 3; });
    f.events.updateEvent(f.event.id, { ...f.events.event(f.event.id), reviewInstructions: aggregationContextRun.context.reviewInstructions });
    f.events.setStageAutoPublish(f.first.id, false);
    f.closeStage();
    const meanings = structuredClone(aggregationContextRun.meanings);
    const gravity = meanings.find((meaning) => meaning.sourceIds.includes(18))!;
    if (corruption === 'invented_detail') gravity.text += ' Добавлена телепортация.';
    if (corruption === 'wrong_link') gravity.sourceIds.push(17);
    if (corruption === 'missing_idea') gravity.text = 'Включать и выключать гравитацию по желанию.';
    f.store.edit(f.first.id, meanings, aggregationContextRun.full, '');
    const packets: MockCall[] = [];
    let simulatedFalseRefusal = false;
    f.respond((call) => {
      if (call.payload.mode === 'aggregation') {
        packets.push(call);
        const answers = call.payload.answers as { id: number; text: string }[];
        const related = call.payload.relatedAnswers as { id: number; text: string }[];
        const elements = call.payload.elements as typeof meanings;
        const originals = [...answers, ...related];
        const focused = new Set(answers.map((answer) => answer.id));
        assert.equal(new Set(originals.map((answer) => answer.id)).size, originals.length);
        for (const element of elements) {
          assert.deepEqual(element.sourceIds, meanings.find((meaning) => meaning.id === element.id)!.sourceIds);
          assert.ok(element.sourceIds.every((id) => originals.some((answer) => answer.id === id)));
        }
        assert.ok(related.every((answer) => !focused.has(answer.id)));
        if (corruption === 'none' && focused.has(18) && related.length) {
          simulatedFalseRefusal = true;
          return { violations: [
            { code: 'coverage', issue: 'missing_source', answerId: 18, message: 'Источник 18 отсутствует.' },
            { code: 'coverage', issue: 'source_coverage', answerId: related[0]!.id, message: 'У контекстного ответа потерян мотив.' },
          ], editorialNotes: [] };
        }
        let error = '';
        if (corruption === 'invented_detail' && elements.some((element) => element.text.includes('телепортация'))) error = 'Добавлена идея без источника.';
        if (corruption === 'wrong_link' && focused.has(17)) error = 'Ответ о старении не вносит вклад в гравитацию.';
        if (corruption === 'missing_idea' && focused.has(1)) error = 'Потеряно требование сохранить необратимость времени.';
        return { violations: error ? [{ code: corruption === 'wrong_link' ? 'link' : 'coverage', message: error }] : [], editorialNotes: [] };
      }
      return replyByMode(call);
    });
    await f.worker.runNext();
    const job = f.store.job(f.first.id)!;
    assert.equal(job.state, corruption === 'none' ? 'draft' : 'failed', job.error ?? '');
    if (corruption === 'none') {
      assert.ok(packets.length > 1);
      assert.ok(simulatedFalseRefusal);
      assert.ok(job.work.checks.some((check) => check.kind === 'aggregation' && check.accepted && check.editorialNotes?.length === 2));
      assert.deepEqual(new Set(packets.flatMap((call) => (call.payload.answers as { id: number }[]).map((answer) => answer.id))), new Set(aggregationContextRun.sources.map((answer) => answer.id)));
      for (const id of [17, 18]) {
        const packet = packets.find((call) => (call.payload.answers as { id: number }[]).some((answer) => answer.id === id))!;
        const all = [...packet.payload.answers as { id: number }[], ...packet.payload.relatedAnswers as { id: number }[]];
        const element = meanings.find((meaning) => meaning.sourceIds.includes(id))!;
        assert.ok(element.sourceIds.every((sourceId) => all.some((answer) => answer.id === sourceId)));
      }
    } else {
      assert.ok(job.work.checks.some((check) => check.kind === 'aggregation' && !check.accepted));
      assert.equal(job.attempts, 1);
      assert.equal(await f.worker.runNext(), false);
    }
    assert.deepEqual(job.work.meanings, meanings);
    assert.deepEqual(job.work.full, aggregationContextRun.full);
    assert.equal(f.store.publicResult(f.first.id), null);
    assert.ok(!f.calls.some((call) => call.payload.mode === 'aggregate' || call.payload.mode === 'merge' || call.payload.mode === 'frame' || call.payload.mode === 'outline'));
    assert.ok(f.calls.every((call) => Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 8000));
  });
}

for (const malformedFrame of [[], { title: 'Invalid frame', items: ['Unexpected item'] }]) {
  test(`invalid framing ${Array.isArray(malformedFrame) ? 'array' : 'nested item'} preserves content and its checks`, async (t) => {
    const f = fixture(t, Array.from({ length: 14 }, (_, index) => 'Idea ' + index + ' ' + 'x'.repeat(120)));
    f.update((value) => { value.processing.batchTokenBudget = 800; });
    f.respond((call) => call.payload.mode === 'frame' ? malformedFrame : mockReply(call.profile, call.payload));
    f.closeStage();
    await f.worker.runNext();
    const job = f.store.job(f.first.id)!;
    assert.equal(job.state, 'published', job.error ?? '');
    assert.equal(f.calls.filter((call) => call.payload.mode === 'frame').length, 1);
    assert.equal(job.work.full!.title, f.first.title);
    assert.ok(job.work.checks.some((check) => check.kind === 'frame' && check.editorialNotes?.some((note) => note.includes('JSON-объекта рамки'))));
    assert.ok(job.work.checks.some((check) => check.kind === 'full_claims' && check.accepted));
    assert.equal(new Set(job.work.full!.parts.flatMap((part) => part.items.flatMap((item) => item.meaningIds))).size, job.work.meanings.length);
  });
}

test('standard mode uses batch checks and a fresh generation on reformatting', async (t) => {
  const f = fixture(t);
  f.update(value => { value.processing.reviewMode = 'standard'; value.profiles.stage_generation.extraParameters = { thinking: { type: 'enabled' } }; });
  f.closeStage();
  await f.worker.runNext();
  assert.equal(f.store.job(f.first.id)!.state, 'published');
  assert.ok(!f.calls.some(call => call.payload.mode === 'claims'));
  assert.deepEqual(f.calls.find(call => call.profile === 'stage_generation')!.body.thinking, { type: 'enabled' });
  const count = f.calls.filter(call => call.profile === 'stage_generation').length;
  f.store.enqueue(f.first.id, 'generation');
  await f.worker.runNext();
  assert.equal(f.calls.filter(call => call.profile === 'stage_generation').length, count + 1);
});

for (const missing of [false, true]) {
test(`standard summary support across batches rejects unsupported content: ${missing}`, async (t) => {
  const f = fixture(t, Array.from({ length: 14 }, (_, index) => 'Idea ' + index + ' ' + 'x'.repeat(120)));
  f.update(value => { value.processing.reviewMode = 'standard'; value.processing.batchTokenBudget = 800; });
  f.respond(call => missing && call.profile === 'summarization' && call.payload.scope === 'global' ? { summary: 'Invented unsupported property.' } : mockReply(call.profile, call.payload));
  f.closeStage();
  await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, missing ? 'failed' : 'published', job.error ?? '');
  assert.ok(f.calls.some(call => call.payload.mode === 'claim_evidence' && ['summary', 'summary_standard'].includes(String(call.payload.purpose))));
  assert.ok(!f.calls.some(call => call.payload.mode === 'claims'));
  assert.ok(f.calls.every(call => Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 800));
});
}

for (const missing of [false, true]) {
  test(`standard summary keeps all sentences and full context when combined evidence is oversized: ${missing}`, async (t) => {
    const f = fixture(t, Array.from({ length: 14 }, (_, index) => 'Idea ' + index + ' ' + 'x'.repeat(120)));
    f.update(value => { value.processing.reviewMode = 'standard'; value.processing.batchTokenBudget = 1000; });
    const summary = missing ? 'Idea 0. Invented property.' : 'Idea 0. Idea 13.';
    f.respond(call => {
      if (call.profile === 'summarization' && call.payload.scope === 'global') return { summary };
      if (call.payload.mode === 'claim_evidence' && ['summary', 'summary_standard'].includes(String(call.payload.purpose))) return {
        matches: (call.payload.claims as {id:string;text:string}[]).map(claim => ({claimId:claim.id,
          citations:(call.payload.evidence as {id:string;text:string}[]).filter(entry => entry.text.includes(claim.text.replace(/\.$/, ''))).map(entry => ({evidenceId:entry.id,quote:entry.text}))})),
      };
      return mockReply(call.profile,call.payload);
    });
    f.closeStage(); await f.worker.runNext();
    const job = f.store.job(f.first.id)!;
    assert.equal(job.state, missing ? 'failed' : 'published', job.error ?? '');
    const support = f.calls.filter(call => ['summary', 'summary_standard'].includes(String(call.payload.purpose)) && call.payload.mode === 'claim_assessment');
    assert.ok(support.length > 0);
    assert.ok(support.every(call => (call.payload.resultContext as {text:string}).text === summary));
    assert.ok(!f.calls.some(call => call.payload.mode === 'claims'));
    assert.ok(f.calls.every(call => Math.ceil(Buffer.byteLength(JSON.stringify(call.body))/2)+Number(call.body.max_tokens)<=1000));
  });
}

for (const finding of [
  { code: 'distortion', message: 'Нарушение отсутствует: пожелание оформлено как изменение.', violation: false },
  { code: 'addition', message: 'Метафора не добавляет самостоятельного пожелания.', status: 'no_violation' },
  { code: 'coverage', message: 'Можно выразить эмоциональнее.', severity: 'editorial' },
]) {
  test(`standard informational finding does not start proof, repair or regeneration: ${JSON.stringify(finding)}`, async t => {
    const f = recordedFixture(t);
    f.update(value => { value.processing.reviewMode = 'standard'; });
    f.events.setStageAutoPublish(f.first.id, false);
    f.closeStage();
    f.store.edit(f.first.id, metaphorRun.meanings, metaphorRun.full, 'Гравитация становится управляемой.');
    f.respond(call => call.profile === 'result_review' ? { violations: [finding], editorialNotes: ['Стилистическое замечание.'] } : replyByMode(call));
    await f.worker.runNext();
    const job = f.store.job(f.first.id)!;
    assert.equal(job.state, 'draft', job.error ?? '');
    assert.ok(job.work.checks.every(check => check.accepted));
    assert.ok(job.work.checks.some(check => check.editorialNotes?.includes(finding.message)));
    assert.ok(f.calls.every(call => call.profile === 'result_review' && ['aggregation', 'full', 'summary'].includes(String(call.payload.mode))));
    assert.deepEqual(job.work.full, metaphorRun.full);
    assert.deepEqual(job.work.meanings, metaphorRun.meanings);
  });
}

for (const code of ['coverage', 'link', 'privacy', 'unsafe', 'distortion', 'addition']) {
  test(`standard material ${code} blocks without further LLM checks or retries`, async t => {
    const f = fixture(t);
    f.update(value => { value.processing.reviewMode = 'standard'; value.processing.maxAttempts = 3; });
    f.respond(call => call.profile === 'result_review' ? { violations: [{code, message: 'Существенное нарушение.', violation: true, severity: 'material'}], editorialNotes: [] } : mockReply(call.profile, call.payload));
    f.closeStage(); await f.worker.runNext();
    const job = f.store.job(f.first.id)!;
    assert.equal(job.state, 'failed');
    assert.equal(job.attempts, 1);
    assert.equal(f.calls.filter(call => call.profile === 'result_review').length, 1);
    assert.equal(await f.worker.runNext(), false);
    assert.equal(f.store.publicResult(f.first.id), null);
  });
}

test('standard rejects an ambiguous legacy blocking contract without automatic retries', async t => {
  const f = fixture(t);
  f.update(value => { value.processing.reviewMode = 'standard'; value.processing.maxAttempts = 3; });
  f.respond(call => call.profile === 'result_review' ? {violations: [{code: 'coverage', message: 'Не определена существенность.'}], editorialNotes: []} : mockReply(call.profile, call.payload));
  f.closeStage(); await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, 'failed');
  assert.match(job.error!, /violation=true и severity=material/);
  assert.equal(job.attempts, 1);
  assert.equal(await f.worker.runNext(), false);
});

test('standard summary records explicit non-violation without a citation audit', async t => {
  const f = fixture(t, Array.from({length: 14}, (_, index) => 'Idea ' + index + ' ' + 'x'.repeat(120)));
  f.update(value => { value.processing.reviewMode = 'standard'; value.processing.batchTokenBudget = 1000; });
  f.respond(call => {
    if (call.profile === 'summarization' && call.payload.scope === 'global') return {summary: 'Idea 0.'};
    if (call.payload.mode === 'claim_evidence') return {matches: (call.payload.claims as {id:string}[]).map(claim => ({claimId:claim.id,
      citations: (call.payload.evidence as {id:string;text:string}[]).filter(entry => entry.text.includes('Idea 0')).map(entry => ({evidenceId:entry.id,quote:entry.text}))}))};
    if (call.payload.mode === 'claim_assessment') return {assessments: (call.payload.claims as {id:string}[]).map(claim => ({claimId:claim.id,status:'insufficient',violation:false,
      reason:'',citations:[],editorialNotes:['',null,'Редакторское пожелание.']}))};
    return mockReply(call.profile,call.payload);
  });
  f.closeStage(); await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state,'published',job.error ?? '');
  assert.equal(f.calls.filter(call => call.payload.mode === 'claim_assessment').length,1);
  assert.ok(!f.calls.some(call => call.payload.mode === 'claims' || call.payload.purpose === 'coverage_recheck'));
  assert.ok(job.work.checks.some(check => check.claimAssessments?.some(assessment => assessment.status === 'supported' && assessment.editorialNotes.length === 1)));
});

test('standard resumes a saved full result after malformed review without regenerating or blocking on empty informational text', async t => {
  const f = fixture(t);
  f.update(value => { value.processing.reviewMode = 'standard'; });
  f.respond(call => call.profile === 'result_review' && call.payload.mode === 'full'
    ? { violations: [{ code: 'privacy', violation: true, severity: 'material', message: '' }], editorialNotes: [] }
    : mockReply(call.profile, call.payload));
  f.closeStage(); await f.worker.runNext();
  const failed = f.store.job(f.first.id)!;
  assert.equal(failed.state, 'failed');
  assert.match(failed.error!, /result_review, full.*непустое message/);
  assert.ok(failed.work.full);
  const preserved = structuredClone(failed.work.full);
  const generated = f.calls.filter(call => call.profile === 'stage_generation').length;
  const diagnostic = f.db.select().from(stageResultOperations).where(eq(stageResultOperations.kind, 'invalid:result_review')).get()!;
  assert.ok(diagnostic.key.startsWith('invalid:'));
  assert.equal((diagnostic.output as { violations: { message: string }[] }).violations[0]!.message, '');
  f.respond(call => call.profile === 'result_review'
    ? { violations: [{ code: 'coverage', violation: false, message: '' }, { severity: 'editorial', message: '  ' }, { status: 'no_violation' }], editorialNotes: ['', null, '  '] }
    : mockReply(call.profile, call.payload));
  f.store.retry(f.first.id);
  await f.worker.runNext();
  const recovered = f.store.job(f.first.id)!;
  assert.equal(recovered.state, 'published', recovered.error ?? '');
  assert.deepEqual(recovered.work.full, preserved);
  assert.equal(f.calls.filter(call => call.profile === 'stage_generation').length, generated);
  assert.ok(recovered.work.checks.every(check => check.accepted));
  assert.ok(!f.calls.some(call => call.payload.mode === 'claims' || call.payload.purpose === 'coverage_recheck'));
});

for (const material of [false, true]) test(`standard budgets both selected evidence and combined assessments without dropping contexts: ${material}`, async t => {
  const texts = Array.from({ length: 20 }, (_, index) => ('Topic ' + index + ' ' + 'context '.repeat(45)).trim());
  const f = fixture(t, texts);
  f.update(value => { value.processing.reviewMode = 'standard'; value.processing.batchTokenBudget = 1800; value.processing.maxDepth = 10; });
  f.events.setStageAutoPublish(f.first.id, false);
  f.closeStage();
  const meanings = f.sourceIds.map((id, index) => ({ id: 'm-' + index, text: texts[index]!, sourceIds: [id] }));
  const full = { title: 'Collective result', parts: [{ title: 'All topics', items: meanings.map((meaning, index) => ({ id: 'i-' + index, text: texts[index]!, meaningIds: [meaning.id] })) }] };
  f.store.edit(f.first.id, meanings, full, 'Topic 0 and Topic 19 coexist.');
  const preserved = structuredClone(f.store.job(f.first.id)!.work.full);
  const seen = new Set<string>();
  let partialCalls = 0;
  let combineCalls = 0;
  f.respond(call => {
    if (call.payload.mode === 'claim_evidence') return { matches: (call.payload.claims as {id: string}[]).map(claim => ({ claimId: claim.id,
      citations: (call.payload.evidence as {id: string; text: string}[]).map(entry => ({ evidenceId: entry.id, quote: entry.text })) })) };
    if (call.payload.assessmentPhase === 'partial') {
      partialCalls++;
      const entries = call.payload.evidence as {id: string; text: string}[];
      for (const entry of entries) seen.add(entry.text);
      const citations = entries.filter(entry => entry.text.startsWith('Topic 0 ') || entry.text.startsWith('Topic 19 ')).map(entry => ({evidenceId: entry.id, quote: entry.text.split(' context')[0]!}));
      const rejected = material && entries.some(entry => entry.text.startsWith('Topic 19 '));
      return { assessments: (call.payload.claims as {id: string}[]).map(claim => ({claimId: claim.id, status: rejected ? 'contradicted' : 'insufficient',
        reason: rejected ? 'Материальное нарушение приватности.' : 'Только часть поддержки, нужен общий контекст.' + (material ? '' : ' detail'.repeat(70)), citations, editorialNotes: [] })) };
    }
    if (call.payload.assessmentPhase === 'combine') {
      combineCalls++;
      const partials = call.payload.partialAssessments as {status: string; citations: {evidenceId: string; quote: string}[]}[];
      const citations = partials.flatMap(partial => partial.citations);
      const rejected = partials.some(partial => partial.status === 'contradicted');
      const complete = call.payload.assessmentComplete === true;
      if (complete) assert.ok(['Topic 0', 'Topic 19'].every(topic => citations.some(citation => citation.quote === topic)));
      return { assessments: (call.payload.claims as {id: string}[]).map(claim => ({claimId: claim.id,
        status: rejected ? 'contradicted' : complete ? 'supported' : 'insufficient', ...(rejected && complete ? {violation: true, severity: 'material'} : {}),
        reason: rejected ? 'Материальное нарушение приватности.' : 'Поддержка по совокупности пакетов.', citations, editorialNotes: [] })) };
    }
    return mockReply(call.profile, call.payload);
  });
  await f.worker.runNext();
  const job = f.store.job(f.first.id)!;
  assert.equal(job.state, material ? 'failed' : 'draft', job.error ?? '');
  if (material) assert.match(job.error!, /приватности/);
  assert.ok(partialCalls > 1); assert.ok(combineCalls > 0);
  if (!material) assert.ok(f.calls.some(call => call.payload.assessmentPhase === 'combine' && call.payload.assessmentComplete === false));
  assert.ok(texts.every(value => seen.has(value)));
  assert.deepEqual(job.work.full, preserved);
  assert.equal(job.work.short, 'Topic 0 and Topic 19 coexist.');
  assert.ok(f.calls.every(call => Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 1800));
  assert.ok(!f.calls.some(call => call.profile === 'stage_generation' || call.profile === 'summarization' || call.payload.mode === 'claims'));
});

test('standard merges verbose real-sized assessments without repeating an 8241-byte source-review prompt', async t => {
  const texts = Array.from({ length: 12 }, (_, index) => 'Topic ' + index + ': ' + 'context '.repeat(45).trim());
  const f = fixture(t, texts);
  f.update(value => {
    value.processing.reviewMode = 'standard'; value.processing.batchTokenBudget = 8000;
    value.profiles.result_review.systemPrompt = 'p'.repeat(8241);
    value.profiles.result_review.maxOutputTokens = 1024;
  });
  const instructions = 'i'.repeat(1208);
  f.events.updateEvent(f.event.id, { ...f.events.event(f.event.id), reviewInstructions: instructions });
  f.events.setStageAutoPublish(f.first.id, false); f.closeStage();
  const meanings = f.sourceIds.map((id, index) => ({ id: 'm-' + index, text: texts[index]!, sourceIds: [id] }));
  const full = { title: 'Collective result', parts: [{ title: 'Topics', items: meanings.map(meaning => ({ id: 'item-' + meaning.id, text: meaning.text, meaningIds: [meaning.id] })) }] };
  const summary = Array.from({ length: 8 }, (_, index) => 'Тема ' + index + ' ' + 'я'.repeat(70) + '.').join(' ');
  f.store.edit(f.first.id, meanings, full, summary);
  const preserved = structuredClone(f.store.job(f.first.id)!.work.full);
  f.respond(call => {
    if (call.payload.mode === 'claim_evidence') return { matches: (call.payload.claims as {id: string}[]).map(claim => ({claimId: claim.id,
      citations: (call.payload.evidence as {id: string; text: string}[]).map(entry => ({evidenceId: entry.id, quote: entry.text}))})) };
    if (call.payload.mode === 'claim_assessment') {
      const entries = call.payload.evidence as {id: string; text: string}[];
      return {assessments: (call.payload.claims as {id: string}[]).map(claim => ({claimId: claim.id, status: 'supported',
        reason: call.payload.assessmentPhase === 'partial' ? 'р'.repeat(445) : 'Все оценки учтены.',
        citations: call.payload.assessmentPhase === 'partial' ? [{evidenceId: entries[0]!.id, quote: entries[0]!.text}] : [], editorialNotes: []}))};
    }
    return mockReply(call.profile, call.payload);
  });
  await f.worker.runNext();
  const job = f.store.job(f.first.id)!; assert.equal(job.state, 'draft', job.error ?? '');
  const merges = f.calls.filter(call => call.payload.assessmentPhase === 'combine'); assert.ok(merges.length > 0);
  for (const call of merges) {
    const system = (call.body.messages as {role: string; content: string}[]).find(message => message.role === 'system')!.content;
    assert.ok(!system.includes('p'.repeat(8241)));
    assert.ok(system.includes(instructions));
    assert.ok((call.payload.partialAssessments as {reason: string}[]).some(partial => partial.reason === 'р'.repeat(445)));
  }
  assert.ok(f.calls.every(call => Math.ceil(Buffer.byteLength(JSON.stringify(call.body)) / 2) + Number(call.body.max_tokens) <= 8000));
  assert.deepEqual(job.work.full, preserved); assert.equal(job.work.short, summary);
  assert.ok(!f.calls.some(call => call.profile === 'stage_generation' || call.profile === 'summarization'));
});
