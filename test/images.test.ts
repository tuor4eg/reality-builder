import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, scryptSync } from 'node:crypto';
import BetterSqlite3 from 'better-sqlite3';
import sharp from 'sharp';
import { eq, sql } from 'drizzle-orm';
import { openDatabase } from '../src/db/database.ts';
import { createEventService } from '../src/modules/events/service.ts';
import { createImageService } from '../src/modules/images/service.ts';
import { decodeImage, normalizeImage, maximumImageBytes } from '../src/modules/images/processing.ts';
import { administrator, adminSessions, events, stages, images, mailings, mailingDeliveries } from '../src/db/schema.ts';
import { importEventConfiguration } from '../src/event-config/import.ts';
import { exportEventConfiguration } from '../src/event-config/export.ts';
import { openConfigurationPreview } from '../src/event-config/preview.ts';
import { buildApp } from '../src/app.ts';
import { readConfig } from '../src/config.ts';

const now = Date.UTC(2026, 11, 1);
function fixture(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'images-'));
  const connection = openDatabase(dir);
  t.after(() => { connection.close(); rmSync(dir, { recursive: true, force: true }); });
  const service = createEventService(connection.db, () => now);
  const owner = service.createEvent({ title: 'Images', description: '', timezone: 'UTC', startsAt: now + 1000, endsAt: now + 5000, publicationAt: now + 6000, autoPublish: false });
  const stage = service.saveStage(owner.id, { title: 'Stage', task: 'Task', description: '', example: null, maxLength: 100, opensAt: now + 1000, closesAt: now + 5000, autoPublish: false });
  return { ...connection, dir, service, owner, stage, pictures: createImageService(connection.db, () => now) };
}
async function sample(format: 'png' | 'jpeg' | 'webp' = 'png', width = 64, height = 32) {
  return sharp({ create: { width, height, channels: 4, background: '#ff880080' } }).toFormat(format).toBuffer();
}

test('normalizes supported actual formats, bounds resolution, removes metadata and never enlarges', async () => {
  for (const format of ['jpeg', 'png', 'webp'] as const) {
    const source = await sample(format, 2000, 1000);
    const result = await normalizeImage(source, 'image/' + format);
    const metadata = await sharp(result.data).metadata();
    assert.equal(result.mimeType, 'image/jpeg'); assert.equal(metadata.format, 'jpeg');
    assert.equal(result.width, 1600); assert.equal(result.height, 800); assert.equal(result.byteSize, result.data.length);
    assert.equal(metadata.exif, undefined); assert.equal(metadata.icc, undefined); assert.ok(result.byteSize < 500 * 1024);
  }
  const small = await normalizeImage(await sample(), 'image/png'); assert.equal(small.width, 64); assert.equal(small.height, 32);
  const tagged = await sharp(await sample('jpeg')).withMetadata({ orientation: 6 }).toBuffer();
  const rotated = await normalizeImage(tagged, 'image/jpeg'); assert.equal(rotated.width, 32); assert.equal(rotated.height, 64); assert.equal((await sharp(rotated.data).metadata()).exif, undefined);
});

test('rejects invalid Base64, spoofed MIME, oversized, truncated and excessive-pixel input', async () => {
  assert.equal(decodeImage({ mimeType: 'image/png', base64: Buffer.alloc(maximumImageBytes).toString('base64') }).length, maximumImageBytes);
  for (const base64 of ['!', 'YWJj\n', 'AB==', 'abc', '']) assert.throws(() => decodeImage({ mimeType: 'image/png', base64 }));
  await assert.rejects(normalizeImage(Buffer.alloc(maximumImageBytes + 1), 'image/png'), /10 МиБ/);
  await assert.rejects(normalizeImage(await sample(), 'image/jpeg'), /Некорректное/);
  await assert.rejects(normalizeImage(Buffer.from('not an image'), 'image/png'), /Некорректное/);
  const png = await sample(); await assert.rejects(normalizeImage(png.subarray(0, png.length - 20), 'image/png'));
  const huge = await sample('png', 6000, 5000); await assert.rejects(normalizeImage(huge, 'image/png'), /Некорректное/);
});

test('replacement is transactional, rejects stale owners and retains pending mailing snapshots', async (t) => {
  const f = fixture(t); const image = await normalizeImage(await sample(), 'image/png');
  const first = f.pictures.replace('event', f.owner.id, null, image)!;
  assert.equal(f.service.event(f.owner.id).imageId, first);
  const m = f.db.insert(mailings).values({ imageId: first, kind: 'announcement', audience: 'announcements', text: 'test', directions: { telegram: false, vk: false, channelIds: [] }, createdAt: now }).returning().get()!;
  const delivery = f.db.insert(mailingDeliveries).values({ mailingId: m.id, channelId: 1, transport: 'telegram', notBefore: now, updatedAt: now }).returning().get()!;
  const second = f.pictures.replace('event', f.owner.id, first, image)!;
  assert.ok(f.pictures.get(first)); assert.throws(() => f.pictures.replace('event', f.owner.id, first, image), /изменилось/);
  assert.equal(f.db.select().from(images).all().length, 2);
  f.db.update(mailingDeliveries).set({ status: 'delivered' }).where(eq(mailingDeliveries.id, delivery.id)).run();
  f.pictures.cleanup(); assert.equal(f.pictures.get(first), null);
  assert.equal(f.db.select().from(mailings).get()!.imageId, null);
  assert.throws(() => f.db.transaction(() => { f.pictures.replace('event', f.owner.id, second, null); throw new Error('rollback'); }));
  assert.ok(f.pictures.get(second));
});

test('public direct URLs enforce publication even for conditional requests; admin preview requires auth and CSRF', async (t) => {
  const f = fixture(t); const image = await normalizeImage(await sample(), 'image/png');
  const cover = f.pictures.replace('event', f.owner.id, null, image)!;
  const illustration = f.pictures.replace('stage', f.stage.id, null, image)!;
  const final = f.pictures.replace('final', f.owner.id, null, image)!;
  f.db.insert(administrator).values({ id: 1, username: 'admin', salt: 'images', passwordHash: scryptSync('unused-password', 'images', 64).toString('hex'), mustChangePassword: false }).run();
  const token = 'a'.repeat(64); const csrf = 'b'.repeat(64);
  f.db.insert(adminSessions).values({ idHash: createHash('sha256').update(token).digest('hex'), authenticated: true, csrf, expires: Date.now() + 100000 }).run();
  const cookie = 'rb_admin=' + token;
  const app = buildApp(readConfig({ DATA_DIR: f.dir, LOG_LEVEL: 'silent' })); t.after(async () => { await app.close(); });
  assert.equal((await app.inject('/images/' + cover)).statusCode, 404);
  assert.equal((await app.inject('/admin/images/' + illustration)).headers.location, '/admin/login');
  assert.equal((await app.inject({ url: '/admin/images/' + illustration, headers: { cookie } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/admin/images/event/' + f.owner.id, headers: { cookie }, payload: { expected: cover, image: null } })).statusCode, 403);
  const upload = await app.inject({ method: 'POST', url: '/admin/images/final/' + f.owner.id, headers: { cookie }, payload: { csrf, expected: final, image: { mimeType: 'image/png', base64: (await sample()).toString('base64') } } });
  assert.equal(upload.statusCode, 200);
  assert.equal(f.pictures.get(final), null);
  const finalReplacement = upload.json().imageId as number;
  f.db.update(events).set({ state: 'completed' }).where(eq(events.id, f.owner.id)).run();
  const response = await app.inject('/images/' + cover); assert.equal(response.statusCode, 200); assert.equal(response.headers['content-type'], 'image/jpeg'); assert.match(String(response.headers['cache-control']), /no-cache/);
  assert.equal((await app.inject({ url: '/images/' + cover, headers: { 'if-none-match': String(response.headers.etag) } })).statusCode, 304);
  assert.equal((await app.inject('/images/' + illustration)).statusCode, 404); assert.equal((await app.inject('/images/' + finalReplacement)).statusCode, 404);
  f.db.update(stages).set({ state: 'closed', openedAt: now }).where(eq(stages.id, f.stage.id)).run();
  assert.equal((await app.inject('/images/' + illustration)).statusCode, 200);
  f.db.run(sql`INSERT INTO event_results (event_id, published) VALUES (${f.owner.id}, '{"result":{}}')`);
  assert.equal((await app.inject('/images/' + finalReplacement)).statusCode, 200);
  f.db.update(events).set({ state: 'draft' }).where(eq(events.id, f.owner.id)).run();
  assert.equal((await app.inject({ url: '/images/' + cover, headers: { 'if-none-match': String(response.headers.etag) } })).statusCode, 404);
  for (const url of ['/admin/events/' + f.owner.id + '/edit', '/admin/events/' + f.owner.id + '/stages/' + f.stage.id + '/edit']) {
    const page = await app.inject({ url, headers: { cookie } }); assert.equal(page.statusCode, 200); assert.match(page.body, /data-image-form/); assert.match(page.body, /\/assets\/image-editor.js/);
  }
});

test('configuration images validate, import atomically, export and survive consistent SQLite backup and preview', async (t) => {
  const f = fixture(t);
  const config = JSON.parse(readFileSync(new URL('../events/2027-community-edition.json', import.meta.url), 'utf8'));
  const encoded = { mimeType: 'image/png', base64: (await sample()).toString('base64') };
  config.event.image = encoded; config.stages[0].image = encoded; config.finalResult.image = encoded;
  const report = await importEventConfiguration(f.db, config, () => now);
  const exported = exportEventConfiguration(f.db, report.eventId);
  assert.equal(exported.event.image!.mimeType, 'image/jpeg'); assert.ok(exported.stages[0]!.image); assert.ok(exported.finalResult.image);
  assert.deepEqual((await importEventConfiguration(f.db, config, () => now)).changes, []);
  const count = f.db.select().from(images).all().length;
  const invalid = structuredClone(config); invalid.event.slug = 'invalid-images'; invalid.stages[1].image = { ...encoded, base64: 'abcd' };
  await assert.rejects(importEventConfiguration(f.db, invalid, () => now)); assert.equal(f.db.select().from(images).all().length, count);
  const lateFailure = structuredClone(config); lateFailure.event.slug = 'rollback-images'; lateFailure.mailings.options = { retries: -1, retryDelayMs: 1, intervalMs: 1 };
  await assert.rejects(importEventConfiguration(f.db, lateFailure, () => now)); assert.equal(f.db.select().from(images).all().length, count);
  const copy = openConfigurationPreview(f.dir); try { assert.deepEqual(exportEventConfiguration(copy.db, report.eventId), exported); } finally { copy.close(); }
  const live = new BetterSqlite3(join(f.dir, 'reality-builder.sqlite'));
  const backupPath = join(f.dir, 'backup.sqlite'); try { await live.backup(backupPath); } finally { live.close(); }
  const restored = new BetterSqlite3(backupPath); try {
    assert.equal(restored.pragma('integrity_check', { simple: true }), 'ok');
    const original = new BetterSqlite3(join(f.dir, 'reality-builder.sqlite'));
    try { assert.deepEqual(restored.prepare('SELECT * FROM images ORDER BY id').all(), original.prepare('SELECT * FROM images ORDER BY id').all()); } finally { original.close(); }
  } finally { restored.close(); }
});
