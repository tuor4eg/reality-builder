import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { sql } from 'drizzle-orm';
import { createTestTransport } from '../src/modules/bot/test-transport.ts';
import { buildApp } from '../src/app.ts';
import { readConfig } from '../src/config.ts';
import { openDatabase } from '../src/db/database.ts';

const password = 'example-password-used-only-in-tests';

test('serves the public page, compiled assets, publications and health', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'reality-builder-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  await mkdir(join(dataDir, 'publications'));
  await writeFile(join(dataDir, 'publications', 'index.html'), '<h1>Публикация</h1>');

  const config = readConfig({ DATA_DIR: dataDir, LOG_LEVEL: 'silent', ADMIN_PASSWORD: password });
  const app = buildApp(config);
  t.after(() => app.close());

  const home = await app.inject('/');
  assert.equal(home.statusCode, 200);
  assert.match(home.body, /Reality Builder/);

  const css = await app.inject('/assets/main.css');
  assert.equal(css.statusCode, 200);
  assert.match(css.headers['content-type'] ?? '', /text\/css/);
  assert.match(css.body, /\.min-h-screen/);

  const publication = await app.inject('/publications/');
  assert.equal(publication.statusCode, 200);
  assert.match(publication.body, /Публикация/);
  assert.match(publication.headers['content-security-policy'] ?? '', /^sandbox/);
  assert.equal((await app.inject('/reality-builder.sqlite')).statusCode, 404);

  const health = await app.inject('/health');
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { status: 'ok' });
});

test('requires valid admin credentials for the dashboard and settings', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'reality-builder-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const config = readConfig({ DATA_DIR: dataDir, LOG_LEVEL: 'silent', ADMIN_PASSWORD: password, LLM_API_KEY: 'llm-admin-test-secret' });
  const testTransport = createTestTransport('admin-test');
  const mockLlmFetch: typeof fetch = async (url) => String(url).endsWith('/models')
    ? Response.json({ data: [{ id: 'mock-model' }] })
    : Response.json({ choices: [{ message: { content: '{"accepted":true,"reason":""}' } }] });
  let app = buildApp(config, [testTransport.transport], mockLlmFetch);
  t.after(() => app.close());

  const denied = await app.inject('/admin');
  assert.equal(denied.headers.location, '/admin/login');
  assert.equal(denied.headers['www-authenticate'], undefined);
  const login = await app.inject('/admin/login');
  assert.equal(login.statusCode, 200);
  let cookie = String(login.headers['set-cookie']).split(';')[0]!;
  let csrf = /name="csrf" value="([^"]+)"/.exec(login.body)![1]!;
  const signedIn = await app.inject({
    method: 'POST', url: '/admin/login', headers: { cookie },
    payload: { username: 'admin', password, csrf },
  });
  assert.equal(signedIn.headers.location, '/admin/password');
  cookie = String(signedIn.headers['set-cookie']).split(';')[0]!;
  assert.equal((await app.inject({ url: '/admin/settings', headers: { cookie } })).headers.location, '/admin/password');
  const form = await app.inject({ url: '/admin/password', headers: { cookie } });
  csrf = /name="csrf" value="([^"]+)"/.exec(form.body)![1]!;
  assert.equal((await app.inject({
    method: 'POST', url: '/admin/password', headers: { cookie }, payload: { password: 'anything' },
  })).statusCode, 403);
  const changed = await app.inject({
    method: 'POST', url: '/admin/password',
    headers: { cookie, origin: 'https://admin.example.com', host: 'internal:3000' },
    payload: { password: 'newpass8', confirmation: 'newpass8', csrf },
  });
  assert.equal(changed.headers.location, '/admin');
  assert.equal((await app.inject({ url: '/admin', headers: { cookie } })).headers.location, '/admin/login');
  cookie = String(changed.headers['set-cookie']).split(';')[0]!;
  for (const url of ['/admin', '/admin/settings']) {
    assert.equal((await app.inject({ url, headers: { cookie } })).statusCode, 200);
  }
  await app.close();
  app = buildApp(readConfig({ DATA_DIR: dataDir, LOG_LEVEL: 'silent', LLM_API_KEY: 'llm-admin-test-secret' }), [testTransport.transport], mockLlmFetch);
  assert.equal((await app.inject({ url: '/admin', headers: { cookie } })).statusCode, 200);
  await testTransport.receive({ kind: 'text', conversationId: 'room', userId: 'external-test', displayName: 'Participant Test', text: 'Hello' });
  const participantList = await app.inject({ url: '/admin/participants?search=Participant', headers: { cookie } });
  assert.equal(participantList.statusCode, 200);
  assert.match(participantList.body, /external-test/);
  assert.match(participantList.body, /Анонсы выключены/);
  const blockAction = /action="(\/admin\/participants\/\d+\/block)"/.exec(participantList.body)![1]!;
  const blockCsrf = /name="csrf" value="([^"]+)"/.exec(participantList.body)![1]!;
  const blocked = await app.inject({
    method: 'POST', url: blockAction, headers: { cookie }, payload: { csrf: blockCsrf, action: 'block' },
  });
  assert.equal(blocked.statusCode, 302);
  assert.match((await app.inject({ url: '/admin/participants?blocked=yes&transport=admin-test', headers: { cookie } })).body, /Заблокирован/);
  assert.equal((await app.inject({
    method: 'POST', url: blockAction, headers: { cookie }, payload: { csrf: blockCsrf, action: 'subscribe' },
  })).statusCode, 400);
  await app.inject({ method: 'POST', url: blockAction, headers: { cookie }, payload: { csrf: blockCsrf, action: 'unblock' } });
  const llmPage = await app.inject({ url: '/admin/settings/llm', headers: { cookie } });
  assert.equal(llmPage.statusCode, 200);
  assert.match(llmPage.body, /Профиль moderation/);
  assert.match(llmPage.body, /<select[^>]+name="model"/);
  assert.ok(!/<input[^>]+name="model"/.test(llmPage.body));

  assert.ok(!llmPage.body.includes('llm-admin-test-secret'));
  const llmCsrf = /name="csrf" value="([^"]+)"/.exec(llmPage.body)![1]!;
  const modelList = await app.inject({
    method: 'POST', url: '/admin/settings/llm/models', headers: { cookie, accept: 'application/json' },
    payload: { csrf: llmCsrf },
  });
  assert.equal(modelList.statusCode, 200);
  assert.deepEqual(modelList.json().models, ['mock-model']);
  assert.equal((await app.inject({
    method: 'POST', url: '/admin/settings/llm/models', headers: { cookie }, payload: {},
  })).statusCode, 403);
  assert.equal((await app.inject('/assets/llm-models.js')).statusCode, 200);
  const llmForm = {
    csrf: llmCsrf, revision: '1', enabled: 'on', baseUrl: 'https://mock.invalid/v1',
    timeoutMs: '12000', retries: '0', maxConcurrent: '2', maxQueue: '50', dailyLimit: '10',
    model: 'mock-moderation', systemPrompt: 'Проверяй текст. '.repeat(500), temperature: '', topP: '',
    maxOutputTokens: '128', responseFormat: '{"type":"json_object"}',
    extraParameters: '{"thinking":{"type":"disabled"}}', moderationEnabled: 'on',
    checksPerParticipantStage: '5', rejectionsPerParticipantStage: '3', rejectedRetentionDays: '30',
  };
  assert.equal((await app.inject({
    method: 'POST', url: '/admin/settings/llm', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(llmForm).toString(),
  })).statusCode, 200);
  assert.match((await app.inject({ url: '/admin/settings/llm', headers: { cookie } })).body, /mock-moderation/);
  const unsafe = await app.inject({
    method: 'POST', url: '/admin/settings/llm', headers: { cookie },
    payload: { ...llmForm, revision: '2', extraParameters: '{"model":"override"}' },
  });
  assert.equal(unsafe.statusCode, 400);
  assert.match(unsafe.body, /защищённое поле/);
  assert.ok(!unsafe.body.includes('llm-admin-test-secret'));
  assert.equal((await app.inject({
    method: 'POST', url: '/admin/settings/llm/test-connection', headers: { cookie }, payload: {},
  })).statusCode, 403);
  const connectionProbe = await app.inject({
    method: 'POST', url: '/admin/settings/llm/test-connection', headers: { cookie }, payload: { csrf: llmCsrf },
  });
  assert.equal(connectionProbe.statusCode, 200);
  assert.match(connectionProbe.body, /Подключение работает/);
  const profileProbe = await app.inject({
    method: 'POST', url: '/admin/settings/llm/test-profile', headers: { cookie },
    payload: { csrf: llmCsrf, sampleText: 'Neutral answer' },
  });
  assert.equal(profileProbe.statusCode, 200);
  assert.match(profileProbe.body, /Профиль работает/);
  const eventList = await app.inject({ url: '/admin/events', headers: { cookie } });
  assert.equal(eventList.statusCode, 200);
  assert.match(eventList.body, /<table/);
  const eventForm = await app.inject({ url: '/admin/events/new', headers: { cookie } });
  assert.equal(eventForm.statusCode, 200);
  assert.match(eventForm.body, /<select[^>]+name="timezone"/);
  assert.ok(!eventForm.body.includes('name="slug"'));
  csrf = /name="csrf" value="([^"]+)"/.exec(eventForm.body)![1]!;
  const eventPayload = {
    title: 'HTTP test', description: 'Test',
    timezone: 'Europe/Moscow', startsAt: '2090-01-01T10:00',
    endsAt: '2090-01-01T12:00', publicationAt: '2090-01-01T13:00', autoPublish: 'on', csrf,
  };
  const created = await app.inject({
    method: 'POST', url: '/admin/events', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams(eventPayload).toString(),
  });
  assert.equal(created.statusCode, 302);
  const eventUrl = String(created.headers.location);
  assert.match(eventUrl, /^\/admin\/events\/\d+$/);
  assert.equal((await app.inject({ url: eventUrl, headers: { cookie } })).statusCode, 200);
  const editForm = await app.inject({ url: eventUrl + '/edit', headers: { cookie } });
  assert.equal(editForm.statusCode, 200);
  assert.match(editForm.body, /value="Europe\/Moscow" selected/);
  assert.ok(!editForm.body.includes('name="slug"'));
  const edited = await app.inject({
    method: 'POST', url: eventUrl, headers: { cookie }, payload: { ...eventPayload, title: 'Updated event' },
  });
  assert.equal(edited.statusCode, 302);
  const newStageForm = await app.inject({ url: eventUrl + '/stages/new', headers: { cookie } });
  assert.equal(newStageForm.statusCode, 200);
  assert.ok(!newStageForm.body.includes('name="position"'));
  assert.match(newStageForm.body, /name="task"/);
  const addedStage = await app.inject({
    method: 'POST', url: eventUrl + '/stages', headers: { cookie },
    payload: {
      csrf, title: 'Stage', description: '', task: 'Task', example: '',
      maxLength: '150', opensAt: '2090-01-01T10:00', closesAt: '2090-01-01T11:00', autoPublish: 'inherit',
    },
  });
  assert.equal(addedStage.statusCode, 302);
  const stagePage = await app.inject({ url: eventUrl, headers: { cookie } });
  const submissionsUrl = /href="([^"]+\/stages\/(\d+)\/submissions)"/.exec(stagePage.body)!;
  assert.match(stagePage.body, /<table/);
  assert.match(stagePage.body, /stages\/new/);
  const stageEditUrl = eventUrl + '/stages/' + submissionsUrl[2] + '/edit';
  const editStageForm = await app.inject({ url: stageEditUrl, headers: { cookie } });
  assert.equal(editStageForm.statusCode, 200);
  assert.match(editStageForm.body, /Task/);
  assert.match(editStageForm.body, /name="stageId"/);
  const updatedStage = await app.inject({
    method: 'POST', url: eventUrl + '/stages', headers: { cookie },
    payload: {
      csrf, stageId: submissionsUrl[2], title: 'Updated stage', description: '',
      task: 'Updated task', example: 'Example', maxLength: '150',
      opensAt: '2090-01-01T10:00', closesAt: '2090-01-01T11:00', autoPublish: 'inherit',
    },
  });
  assert.equal(updatedStage.statusCode, 302);
  assert.match((await app.inject({ url: stageEditUrl, headers: { cookie } })).body, /Updated task/);
  const participantId = Number(/participants\/(\d+)/.exec(blockAction)![1]);
  const stageId = Number(submissionsUrl[2]);
  const submissionConnection = openDatabase(dataDir);
  let submissionId: number;
  try {
    submissionId = submissionConnection.db.get<{ id: number }>(sql`INSERT INTO submissions
      (participant_id, stage_id, text, confirmed_at) VALUES
      (${participantId}, ${stageId}, '<b>Private answer</b>', ${Date.now()}) RETURNING id`)!.id;
  } finally { submissionConnection.close(); }
  const answerPage = await app.inject({ url: submissionsUrl[1]!, headers: { cookie } });
  assert.equal(answerPage.statusCode, 200);
  assert.match(answerPage.body, /&lt;b&gt;Private answer&lt;\/b&gt;/);
  assert.ok(!answerPage.body.includes('<b>Private answer</b>'));
  const answerCsrf = /name="csrf" value="([^"]+)"/.exec(answerPage.body)![1]!;
  const moderationUrl = submissionsUrl[1] + '/' + submissionId;
  assert.equal((await app.inject({
    method: 'POST', url: moderationUrl, headers: { cookie }, payload: { action: 'exclude', reason: 'Reason' },
  })).statusCode, 403);
  assert.equal((await app.inject({
    method: 'POST', url: moderationUrl, headers: { cookie }, payload: { csrf: answerCsrf, action: 'exclude', reason: '' },
  })).statusCode, 400);
  assert.equal((await app.inject({
    method: 'POST', url: moderationUrl, headers: { cookie }, payload: { csrf: answerCsrf, action: 'exclude', reason: 'Test exclusion' },
  })).statusCode, 302);
  assert.match((await app.inject({
    url: submissionsUrl[1] + '?status=excluded&transport=admin-test&search=Private', headers: { cookie },
  })).body, /Test exclusion/);
  assert.match((await app.inject({
    url: submissionsUrl[1] + '?status=accepted', headers: { cookie },
  })).body, /Ответы не найдены/);
  assert.equal((await app.inject({
    method: 'POST', url: moderationUrl, headers: { cookie },
    payload: { csrf: answerCsrf, action: 'restore', text: 'Attempt to modify text' },
  })).statusCode, 302);
  const restoredPage = await app.inject({ url: submissionsUrl[1] + '?status=accepted', headers: { cookie } });
  assert.match(restoredPage.body, /Private answer/);
  assert.ok(!restoredPage.body.includes('Attempt to modify text'));
  assert.match((await app.inject({ url: eventUrl, headers: { cookie } })).body, /Подтверждённых ответов 1 · Принятых 1/);
  const invalidStage = await app.inject({
    method: 'POST', url: eventUrl + '/stages', headers: { cookie },
    payload: {
      csrf, title: 'Overlap', description: '', task: 'Task', example: '',
      maxLength: '150', opensAt: '2090-01-01T10:30', closesAt: '2090-01-01T11:30', autoPublish: 'inherit',
    },
  });
  assert.equal(invalidStage.statusCode, 400);
  assert.match(invalidStage.body, /пересекаются/);
  assert.equal((await app.inject({
    method: 'POST', url: eventUrl + '/stages', headers: { cookie },
    payload: { csrf, title: 'Second stage', description: '', task: 'Second task', example: '', maxLength: '150',
      opensAt: '2090-01-01T11:00', closesAt: '2090-01-01T12:00', autoPublish: 'inherit' },
  })).statusCode, 302);
  const orderedPage = await app.inject({ url: eventUrl, headers: { cookie } });
  const stageIds = [...orderedPage.body.matchAll(/data-stage-id="(\d+)"/g)].map((match) => Number(match[1]));
  assert.equal(stageIds.length, 2);
  assert.match(orderedPage.body, /data-stage-handle/);
  const reversed = [...stageIds].reverse();
  assert.equal((await app.inject({
    method: 'POST', url: eventUrl + '/stages/order', headers: { cookie },
    payload: { ids: reversed, previousIds: stageIds },
  })).statusCode, 403);
  const reorder = await app.inject({
    method: 'POST', url: eventUrl + '/stages/order', headers: { cookie, accept: 'application/json' },
    payload: { csrf, ids: reversed, previousIds: stageIds },
  });
  assert.equal(reorder.statusCode, 200);
  assert.deepEqual(reorder.json().ids, reversed);
  const reorderedPage = await app.inject({ url: eventUrl, headers: { cookie } });
  assert.deepEqual([...reorderedPage.body.matchAll(/data-stage-id="(\d+)"/g)].map((match) => Number(match[1])), reversed);
  assert.equal((await app.inject('/assets/stage-order.js')).statusCode, 200);
  assert.match(String(reorderedPage.headers['content-security-policy']), /script-src 'self'/);

  assert.equal((await app.inject({
    method: 'POST', url: eventUrl + '/action', headers: { cookie }, payload: { csrf, action: 'announce' },
  })).statusCode, 302);
  const logout = await app.inject({ url: '/admin/logout', headers: { cookie } });
  csrf = /name="csrf" value="([^"]+)"/.exec(logout.body)![1]!;
  await app.inject({ method: 'POST', url: '/admin/logout', headers: { cookie }, payload: { csrf } });
  await app.close();
  app = buildApp(readConfig({ DATA_DIR: dataDir, LOG_LEVEL: 'silent', LLM_API_KEY: 'llm-admin-test-secret' }), [testTransport.transport], mockLlmFetch);
  assert.equal((await app.inject({ url: '/admin', headers: { cookie } })).headers.location, '/admin/login');

});

test('reopens the database, reapplies migrations and preserves stored data', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'reality-builder-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const first = openDatabase(dataDir);
  try {
    assert.equal(first.db.all(sql`SELECT id FROM __drizzle_migrations`).length, 17);
    first.db.run(sql`CREATE TABLE persistence_probe (value TEXT NOT NULL)`);
    first.db.run(sql`INSERT INTO persistence_probe VALUES ('saved')`);
    first.db.run(sql`INSERT INTO vk_settings (id, enabled, group_id, ts, options) VALUES (1, 0, 42, '7', '{"retries":2,"retryDelayMs":1000,"timeoutSeconds":35,"concurrency":16,"maxPending":1000}')`);
    first.db.run(sql`INSERT INTO mailing_settings (id, paused, options) VALUES (1, 1, '{"retries":2,"retryDelayMs":1000,"intervalMs":50}')`);
  } finally {
    first.close();
  }

  const second = openDatabase(dataDir);
  try {
    assert.deepEqual(second.db.get(sql`SELECT value FROM persistence_probe`), { value: 'saved' });
    assert.deepEqual(second.db.get(sql`SELECT group_id, ts, enabled FROM vk_settings`), { group_id: 42, ts: '7', enabled: 0 });
    assert.deepEqual(second.db.get(sql`SELECT paused FROM mailing_settings`), { paused: 1 });
  } finally {
    second.close();
  }
});

test('rejects missing credentials and invalid ports', () => {
  assert.equal(readConfig({}).adminPassword, undefined);
  assert.throws(() => readConfig({ PORT: '65536', ADMIN_PASSWORD: password }), /PORT/);
});

test('starts and closes independent bot transports with the app', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'reality-builder-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const config = readConfig({ DATA_DIR: dataDir, LOG_LEVEL: 'silent', ADMIN_PASSWORD: password });
  const connected = new Set<string>();
  const app = buildApp(config, ['first', 'second'].map((id) => ({
    id,
    async send() {},
    async connect(receive) {
      await receive({ conversationId: 'room', userId: 'user', text: 'message' });
      connected.add(id);
      return async () => { connected.delete(id); };
    },
  })));

  try {
    await app.ready();
    assert.deepEqual(connected, new Set(['first', 'second']));
  } finally {
    await app.close();
  }
  assert.equal(connected.size, 0);
});

test('expired SQLite sessions are rejected and removed when issuing another session', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'reality-builder-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const app = buildApp(readConfig({ DATA_DIR: dataDir, LOG_LEVEL: 'silent', ADMIN_PASSWORD: password }));
  t.after(() => app.close());
  const login = await app.inject('/admin/login');
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  const csrf = /name="csrf" value="([^"]+)"/.exec(login.body)![1]!;
  const signedIn = await app.inject({
    method: 'POST', url: '/admin/login', headers: { cookie },
    payload: { username: 'admin', password, csrf },
  });
  const authCookie = String(signedIn.headers['set-cookie']).split(';')[0]!;
  const connection = openDatabase(dataDir);
  try {
    const stored = connection.db.get<{ id_hash: string }>(sql`SELECT id_hash FROM admin_sessions`)!;
    assert.ok(!authCookie.includes(stored.id_hash));
    connection.db.run(sql`UPDATE admin_sessions SET expires = 0`);
    assert.equal((await app.inject({ url: '/admin/password', headers: { cookie: authCookie } })).headers.location, '/admin/login');
    await app.inject('/admin/login');
    assert.equal(connection.db.get<{ total: number }>(sql`SELECT count(*) AS total FROM admin_sessions WHERE expires = 0`)!.total, 0);
  } finally {
    connection.close();
  }
});
