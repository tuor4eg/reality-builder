import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scryptSync } from 'node:crypto';
import { test } from 'node:test';
import { openDatabase } from '../src/db/database.ts';
import { administrator } from '../src/db/schema.ts';
import { buildApp } from '../src/app.ts';
import { readConfig } from '../src/config.ts';
import { createLlmSettingsService } from '../src/modules/llm/settings.ts';
import { initialLlmSettings } from '../src/modules/llm/defaults.ts';
import { previousStandardPrompts } from '../src/modules/llm/prompt-history.ts';
import { promptDiff } from '../src/modules/llm/prompt-updates.ts';
import { profileNames } from '../src/modules/llm/types.ts';
import type { LlmSnapshot, ProfileName } from '../src/modules/llm/types.ts';

const resultNames = ['aggregation', 'stage_generation', 'summarization', 'result_review'] as const;
function fixture(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'reality-prompt-updates-'));
  const connection = openDatabase(dir);
  const settings = createLlmSettingsService(connection.db);
  let requests = 0;
  t.after(() => { connection.close(); rmSync(dir, { recursive: true, force: true }); });
  function update(change: (snapshot: LlmSnapshot) => void) {
    const snapshot = structuredClone(settings.snapshot());
    change(snapshot);
    const { revision, updatedAt: _updatedAt, ...value } = snapshot;
    return settings.update(value, revision);
  }
  async function web() {
    const password = 'local-prompt-test';
    connection.db.insert(administrator).values({ id: 1, username: 'admin', salt: 'prompt-test',
      passwordHash: scryptSync(password, 'prompt-test', 64).toString('hex'), mustChangePassword: false }).run();
    const app = buildApp(readConfig({ DATA_DIR: dir, LOG_LEVEL: 'silent' }), [], async () => {
      requests++;
      throw new Error('Network calls forbidden in prompt update tests');
    });
    const login = await app.inject('/admin/login');
    let cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const csrf = /name="csrf" value="([^"]+)"/.exec(login.body)![1]!;
    const auth = await app.inject({ method: 'POST', url: '/admin/login', headers: { cookie }, payload: { csrf, username: 'admin', password } });
    cookie = String(auth.headers['set-cookie']).split(';')[0]!;
    const page = await app.inject({ url: '/admin/settings/llm/prompts', headers: { cookie } });
    const token = /name="csrf" value="([^"]+)"/.exec(page.body)![1]!;
    return { app, cookie, csrf: token };
  }
  return { settings, db: connection.db, update, web, get requests() { return requests; } };
}

function outdated(settings: ReturnType<typeof fixture>) {
  settings.update((value) => {
    for (const name of resultNames) value.profiles[name].systemPrompt = previousStandardPrompts[name]![0]!;
  });
}

function profileSection(body: string, name: ProfileName) {
  return body.split(`data-prompt-profile="${name}">`)[1]!.split('</section>')[0]!;
}

test('bulk preview selects only known old standards and preserves custom edits without writing settings', (t) => {
  const f = fixture(t);
  outdated(f);
  const custom = initialLlmSettings.profiles.moderation.systemPrompt + '\nМоя дополнительная инструкция.';
  f.update((value) => { value.profiles.moderation.systemPrompt = custom; value.profiles.aggregation.model = 'my-model'; });
  const before = f.settings.snapshot();
  const preview = f.settings.standardPromptUpdates();
  assert.equal(preview.revision, before.revision);
  assert.equal(preview.profiles.length, profileNames.length);
  for (const name of resultNames) {
    const row = preview.profiles.find((row) => row.name === name)!;
    assert.equal(row.status, 'outdated');
    assert.equal(row.selected, true);
    assert.equal(row.proposed, initialLlmSettings.profiles[name].systemPrompt);
  }
  const row = preview.profiles.find((row) => row.name === 'moderation')!;
  assert.equal(row.status, 'custom');
  assert.equal(row.selected, false);
  assert.equal(row.proposed, custom);
  assert.deepEqual(f.settings.snapshot(), before);
  assert.deepEqual(createLlmSettingsService(f.db).snapshot(), before);
  assert.equal(f.requests, 0);
});

test('all historical standard texts are recognized exactly; near matches remain custom', (t) => {
  const f = fixture(t);
  for (const name of profileNames) {
    for (const historical of previousStandardPrompts[name] ?? []) {
      f.update((value) => { value.profiles[name].systemPrompt = historical; });
      assert.equal(f.settings.standardPromptUpdates().profiles.find((row) => row.name === name)!.status, 'outdated');
    }
    f.update((value) => { value.profiles[name].systemPrompt = initialLlmSettings.profiles[name].systemPrompt; });
    assert.equal(f.settings.standardPromptUpdates().profiles.find((row) => row.name === name)!.status, 'current');
    f.update((value) => { value.profiles[name].systemPrompt += '\n'; });
    assert.equal(f.settings.standardPromptUpdates().profiles.find((row) => row.name === name)!.status, 'custom');
  }
});

test('one atomic update applies selected proposals and retains custom prompts, model options and usage', (t) => {
  const f = fixture(t);
  outdated(f);
  f.update((value) => {
    value.profiles.moderation.systemPrompt = 'Личные правила';
    value.profiles.aggregation.model = 'my-model';
    value.profiles.aggregation.extraParameters = { custom: true };
    value.connection.dailyLimit = 200;
  });
  f.settings.reserveDaily(200);
  const before = f.settings.snapshot();
  const proposals = Object.fromEntries(f.settings.standardPromptUpdates().profiles.filter((row) => row.selected).map((row) => [row.name, row.proposed]));
  let changes = 0;
  const unsubscribe = f.settings.subscribe(() => { changes++; });
  const result = f.settings.applyStandardPrompts(proposals, before.revision);
  unsubscribe();
  assert.equal(changes, 1);
  assert.equal(result.revision, before.revision + 1);
  for (const name of resultNames) assert.deepEqual(result.profiles[name], {
    ...before.profiles[name], systemPrompt: initialLlmSettings.profiles[name].systemPrompt,
  });
  assert.deepEqual(result.profiles.moderation, before.profiles.moderation);
  assert.deepEqual(result.connection, before.connection);
  assert.deepEqual(result.processing, before.processing);
  assert.deepEqual(result.moderation, before.moderation);
  assert.equal(f.settings.usage().requests, 1);
  assert.ok(f.settings.standardPromptUpdates().profiles.every((row) => !row.selected));
  const merged = result.profiles.aggregation.systemPrompt + '\nСохранять моё дополнительное правило.';
  f.settings.applyStandardPrompts({ aggregation: merged }, result.revision);
  assert.equal(f.settings.snapshot().profiles.aggregation.systemPrompt, merged);
  assert.equal(f.settings.standardPromptUpdates().profiles.find((row) => row.name === 'aggregation')!.status, 'custom');
});

test('invalid proposals and stale revisions cannot partially update a selection', (t) => {
  const f = fixture(t);
  const before = f.settings.snapshot();
  assert.throws(() => f.settings.applyStandardPrompts({ aggregation: 'valid', result_review: '' }, before.revision));
  assert.deepEqual(f.settings.snapshot(), before);
  assert.throws(() => f.settings.applyStandardPrompts({ aggregation: 'valid', result_review: 'x'.repeat(32001) }, before.revision));
  assert.deepEqual(f.settings.snapshot(), before);
  assert.throws(() => f.settings.applyStandardPrompts({ unknown: 'text' } as Partial<Record<ProfileName, string>>, before.revision));
  assert.throws(() => f.settings.applyStandardPrompts({}, before.revision));
  assert.throws(() => f.settings.applyStandardPrompts({ aggregation: 'valid' }, before.revision - 1));
  assert.deepEqual(f.settings.snapshot(), before);
});

test('preview highlights a bounded changed span without losing Unicode or unchanged text', () => {
  for (const [before, after] of [['', 'new'], ['old', ''], ['same', 'same'], ['😀 старое правило 🐱', '😀 новое правило 🐱'], ['a'.repeat(32000), 'b'.repeat(32000)]]) {
    const diff = promptDiff(before!, after!);
    assert.equal(diff.before.map((segment) => segment.text).join(''), before);
    assert.equal(diff.after.map((segment) => segment.text).join(''), after);
    assert.ok(diff.before.length <= 3 && diff.after.length <= 3);
  }
  const diff = promptDiff('😀 before 🐱', '😀 after 🐱');
  assert.equal(diff.before[0]!.text, '😀 ');
  assert.equal(diff.before[2]!.text, ' 🐱');
});

test('admin sees all differences and applies four standards with one authenticated CSRF-protected action', async (t) => {
  const f = fixture(t);
  outdated(f);
  const custom = 'Мои правила <script>alert(1)</script>';
  f.update((value) => { value.profiles.moderation.systemPrompt = custom; });
  const { app, cookie, csrf } = await f.web();
  try {
    const url = '/admin/settings/llm/prompts';
    const before = f.settings.snapshot();
    assert.equal((await app.inject(url)).headers.location, '/admin/login');
    assert.equal((await app.inject({ method: 'POST', url, payload: { revision: before.revision } })).headers.location, '/admin/login');
    const root = await app.inject({ url: '/admin/settings/llm', headers: { cookie } });
    assert.ok(root.body.includes(`href="${url}"`));
    const page = await app.inject({ url, headers: { cookie } });
    assert.equal(page.statusCode, 200);
    assert.equal((page.body.match(/data-prompt-profile=/g) ?? []).length, 6);
    assert.ok(page.body.includes('bg-red-100') && page.body.includes('bg-green-100'));
    assert.ok(!page.body.includes('<script>alert(1)</script>'));
    assert.ok(page.body.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    for (const name of resultNames) assert.match(profileSection(page.body, name), new RegExp(`name="update_${name}" checked`));
    assert.doesNotMatch(profileSection(page.body, 'moderation'), /name="update_moderation" checked/);
    assert.deepEqual(f.settings.snapshot(), before);
    const form: Record<string, string> = { csrf, revision: String(before.revision), prompt_moderation: custom };
    for (const name of resultNames) {
      form['update_' + name] = 'on';
      form['prompt_' + name] = initialLlmSettings.profiles[name].systemPrompt;
    }
    const { csrf: _csrf, ...withoutCsrf } = form;
    assert.equal((await app.inject({ method: 'POST', url, headers: { cookie }, payload: withoutCsrf })).statusCode, 403);
    assert.deepEqual(f.settings.snapshot(), before);
    const applied = await app.inject({ method: 'POST', url, headers: { cookie }, payload: form });
    assert.equal(applied.statusCode, 302);
    assert.equal(applied.headers.location, url + '?updated=4');
    assert.equal(f.settings.snapshot().revision, before.revision + 1);
    assert.equal(f.settings.snapshot().profiles.moderation.systemPrompt, custom);
    for (const name of resultNames) assert.equal(f.settings.snapshot().profiles[name].systemPrompt, initialLlmSettings.profiles[name].systemPrompt);
    const after = await app.inject({ url: applied.headers.location!, headers: { cookie } });
    assert.equal(after.statusCode, 200);
    assert.match(after.body, /Обновлено профилей: 4/);
    assert.equal(f.requests, 0);
  } finally { await app.close(); }
});

test('failed preview submission keeps prepared custom edits and requires a fresh revision before applying', async (t) => {
  const f = fixture(t);
  const { app, cookie, csrf } = await f.web();
  try {
    const url = '/admin/settings/llm/prompts';
    const revision = f.settings.snapshot().revision;
    f.update((value) => { value.profiles.aggregation.systemPrompt = 'Изменено в другой вкладке'; value.connection.timeoutMs = 12345; });
    const concurrent = f.settings.snapshot();
    const proposed = 'Новые стандартные правила + мои правки <b>важно</b>';
    const form = { csrf, revision: String(revision), update_aggregation: 'on', prompt_aggregation: proposed };
    const failed = await app.inject({ method: 'POST', url, headers: { cookie }, payload: form });
    assert.equal(failed.statusCode, 400);
    assert.match(failed.body, /другой вкладке/);
    assert.ok(failed.body.includes('Изменено в другой вкладке'));
    assert.ok(failed.body.includes('мои правки &lt;b&gt;важно&lt;/b&gt;'));
    assert.ok(failed.body.includes(`name="revision" value="${concurrent.revision}"`));
    assert.deepEqual(f.settings.snapshot(), concurrent);
    const applied = await app.inject({ method: 'POST', url, headers: { cookie }, payload: { ...form, revision: String(concurrent.revision) } });
    assert.equal(applied.statusCode, 302);
    assert.equal(f.settings.snapshot().profiles.aggregation.systemPrompt, proposed);
    assert.equal(f.settings.snapshot().connection.timeoutMs, 12345);
    assert.equal(f.requests, 0);
  } finally { await app.close(); }
});
