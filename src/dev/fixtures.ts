import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, lstatSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import BetterSqlite3 from 'better-sqlite3';
import { openDatabase } from '../db/database.ts';
import { botActions } from '../db/schema.ts';
import { createEventService } from '../modules/events/service.ts';
import { createParticipantService } from '../modules/participants/service.ts';
import { createSubmissionService } from '../modules/submissions/service.ts';
import { createLlmSettingsService } from '../modules/llm/settings.ts';
import { generateDataset } from './dataset.ts';
import type { Size } from './dataset.ts';

export const fixtureRoot = 'data/dev-fixtures';
const owner = 'reality-builder-dev-fixtures-v1';
const runPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export interface FixtureOptions { size: Size; seed: string; mode: 'closed' | 'quick' }

export async function createFixtures(root: string, options: FixtureOptions, at = Date.now()) {
  if (!['closed', 'quick'].includes(options.mode)) throw new Error('Режим: closed или quick');
  const dataset = generateDataset(options.size, options.seed);
  mkdirSync(root, { recursive: true });
  const run = randomUUID();
  const temporary = join(root, `.creating-${run}`);
  const directory = join(root, run);
  const connection = openDatabase(temporary);
  let closed = false;
  try {
    const settings = createLlmSettingsService(connection.db);
    const initial = settings.snapshot();
    settings.update({ connection: { ...initial.connection, enabled: false }, profiles: initial.profiles,
      processing: initial.processing, moderation: initial.moderation }, initial.revision);
    const duration = 60_000;
    const start = at - (options.mode === 'closed' ? 3 : 2) * duration;
    let now = start - 1000;
    const clock = () => now;
    const events = createEventService(connection.db, clock);
    const participants = createParticipantService(connection.db, events, clock);
    // The local allowContent checker never constructs an LLM client.
    const submissions = createSubmissionService(connection.db, participants, events, clock);
    const event = events.createEvent({
      slug: `dev-${run}`, title: 'Тестовая реальность', description: 'Искусственное событие для локальной оценки агрегации.',
      timezone: 'Europe/Moscow', startsAt: start, endsAt: start + 3 * duration,
      publicationAt: start + 4 * duration, autoPublish: false,
    });
    const stages = dataset.map((stage, index) => events.saveStage(event.id, {
      title: `Этап ${index + 1}`, description: '', task: stage.question, example: null, maxLength: 150,
      opensAt: start + index * duration, closesAt: start + (index + 1) * duration, autoPublish: false,
    }));
    events.announce(event.id);
    const people = dataset[0]!.answers.map((_, index) => {
      const participant = participants.register('dev-fixture', `${run}:person-${index + 1}`, `Тестовый участник ${index + 1}`);
      participants.setAnnouncements(participant.id, false);
      participants.join(participant.id, event.id);
      participants.setNotifications(participant.id, event.id, false);
      return participant;
    });
    const reportStages = [];
    for (const [index, stage] of stages.entries()) {
      now = stage.opensAt;
      events.reconcile();
      const sourceIds: number[] = [];
      for (const [answerIndex, answer] of dataset[index]!.answers.entries()) {
        const participant = people[answerIndex]!;
        const draft = await submissions.prepare(participant.id, stage.id, answer.text);
        const tokenHash = randomUUID();
        connection.db.insert(botActions).values({
          tokenHash, participantId: participant.id, eventId: event.id, action: 'submission-confirm',
          stageId: stage.id, draftId: draft.id, draftRevision: draft.revision, expiresAt: stage.closesAt,
        }).run();
        sourceIds.push(submissions.confirm(participant.id, tokenHash).id);
      }
      reportStages.push({ ...dataset[index]!, stageId: stage.id, sourceIds });
    }
    now = options.mode === 'closed' ? start + 3 * duration : at;
    events.reconcile();
    const report = {
      owner, run, options, eventId: event.id, participantIds: people.map((person) => person.id),
      createdAt: at, stages: reportStages,
      evaluation: 'Каждый смысл должен сохраниться в полном результате. Обе стороны противоречий независимы. Номер ответа (с 1) соответствует sourceIds и answers. Смысловую полноту оценивать вручную, а не только по ID.',
    };
    writeFileSync(join(temporary, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600 });
    connection.close();
    closed = true;
    renameSync(temporary, directory);
    return { run, directory, report };
  } catch (error) {
    if (!closed) connection.close();
    rmSync(temporary, { recursive: true, force: true });
    throw error;
  }
}

export function cleanFixtures(root: string, run: string) {
  if (!runPattern.test(run)) throw new Error('Укажите UUID набора');
  const directory = join(root, run);
  if (!lstatSync(directory).isDirectory() || lstatSync(directory).isSymbolicLink()) throw new Error('Некорректный каталог');
  const files = readdirSync(directory);
  const allowed = ['report.json', 'reality-builder.sqlite', 'reality-builder.sqlite-wal', 'reality-builder.sqlite-shm'];
  if (files.some((name) => !allowed.includes(name) || !lstatSync(join(directory, name)).isFile() || lstatSync(join(directory, name)).isSymbolicLink())) {
    throw new Error('В каталоге есть посторонние файлы; очистка отменена');
  }
  const report: unknown = JSON.parse(readFileSync(join(directory, 'report.json'), 'utf8'));
  if (!report || typeof report !== 'object' || !('owner' in report) || report.owner !== owner ||
      !('run' in report) || report.run !== run || !('eventId' in report) || !('participantIds' in report) ||
      !Array.isArray(report.participantIds) || !('stages' in report) || !Array.isArray(report.stages)) throw new Error('Нет подтверждения принадлежности набора');
  const participantIds = report.participantIds;
  const stageIds: number[] = [];
  const sourceIds: number[] = [];
  for (const stage of report.stages as unknown[]) {
    if (!stage || typeof stage !== 'object' || !('stageId' in stage) || typeof stage.stageId !== 'number' ||
        !('sourceIds' in stage) || !Array.isArray(stage.sourceIds) || !stage.sourceIds.every((id: unknown) => Number.isSafeInteger(id))) {
      throw new Error('Некорректный отчёт набора');
    }
    stageIds.push(stage.stageId);
    sourceIds.push(...stage.sourceIds as number[]);
  }
  const sqlite = new BetterSqlite3(join(directory, 'reality-builder.sqlite'), { readonly: true, fileMustExist: true });
  try {
    const events = sqlite.prepare('SELECT id, slug FROM events').all() as Array<{ id: number; slug: string }>;
    const participants = sqlite.prepare('SELECT id, transport, external_user_id FROM participants').all() as Array<{ id: number; transport: string; external_user_id: string }>;
    const stageRows = sqlite.prepare('SELECT id FROM stages').all() as Array<{ id: number }>;
    const sourceRows = sqlite.prepare('SELECT id FROM submissions').all() as Array<{ id: number }>;
    if (stageRows.length !== stageIds.length || stageRows.some((stage) => !stageIds.includes(stage.id)) ||
        sourceRows.length !== sourceIds.length || sourceRows.some((source) => !sourceIds.includes(source.id))) {
      throw new Error('Обнаружены посторонние этапы или ответы; очистка отменена');
    }
    if (events.length !== 1 || events[0]!.id !== report.eventId || events[0]!.slug !== `dev-${run}` ||
        participants.length !== report.participantIds.length || participants.some((person) =>
          !participantIds.includes(person.id) || person.transport !== 'dev-fixture' || !person.external_user_id.startsWith(`${run}:person-`))) {
      throw new Error('Обнаружены посторонние события или участники; очистка отменена');
    }
  } finally { sqlite.close(); }
  // Confirmed submissions cannot be deleted by SQL. Discard only this owned sandbox.
  // A read-only WAL connection can itself create -wal/-shm files. Inspect again after closing.
  const finalFiles = readdirSync(directory);
  if (finalFiles.some((file) => !allowed.includes(file) || !lstatSync(join(directory, file)).isFile() || lstatSync(join(directory, file)).isSymbolicLink())) {
    throw new Error('В каталоге появились посторонние файлы; очистка отменена');
  }
  for (const file of finalFiles) rmSync(join(directory, file));
  rmdirSync(directory);
}
