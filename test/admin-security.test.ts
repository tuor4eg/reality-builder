import BetterSqlite3 from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scryptSync, createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { openDatabase } from '../src/db/database.ts';
import { administrator, adminSessions, adminSecuritySettings } from '../src/db/schema.ts';
import { createAdminSecurity, AdminSecurityError } from '../src/modules/admin/security.ts';
import { buildApp } from '../src/app.ts';
import { readConfig } from '../src/config.ts';

const password = 'legacy-password-kept-by-security-update';
function fixture(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'admin-security-')); const f = openDatabase(dir);
  f.db.insert(administrator).values({ id: 1, username: 'admin', salt: 'legacy-salt', passwordHash: scryptSync(password, 'legacy-salt', 64).toString('hex'), mustChangePassword: false }).run();
  t.after(() => { f.close(); rmSync(dir, { recursive: true, force: true }); });
  return { ...f, dir };
}
function smallLimits(db: ReturnType<typeof openDatabase>['db']) {
  const security = createAdminSecurity(db);
  const options = { ...security.options(), loginAttemptsPerIp: 2, loginAttemptsGlobal: 3, loginWindowMs: 10000, pageRequestsPerIp: 3, pageRequestsGlobal: 5, pageWindowMs: 1000 };
  db.update(adminSecuritySettings).set({ options }).run(); return options;
}
test('persistent IP and global windows survive new factories and reject without extending the lock', (t) => {
  const f = fixture(t); let now = 100000; const expected = smallLimits(f.db);
  const security = createAdminSecurity(f.db, () => now);
  assert.deepEqual(security.options(), expected);
  security.consume('login', '192.0.2.1'); security.consume('login', '192.0.2.1');
  assert.throws(() => security.consume('login', '192.0.2.1'), (error: AdminSecurityError) => error.statusCode === 429 && error.retryAfter === 10);
  now += 1000;
  const restarted = createAdminSecurity(f.db, () => now);
  assert.throws(() => restarted.consume('login', '192.0.2.1'), (error: AdminSecurityError) => error.retryAfter === 9);
  restarted.consume('login', '192.0.2.2');
  assert.throws(() => restarted.consume('login', '192.0.2.3'), /Слишком много/);
  assert.equal(f.db.get<{ n: number }>(sql`SELECT count(*) n FROM admin_rate_limits`)!.n, 3);
  now = 110000; restarted.consume('login', '192.0.2.1');
  assert.deepEqual(createAdminSecurity(f.db).options(), expected);
});
test('KDF has two slots, no waiting queue, releases slots after errors, and yields to the event loop', async (t) => {
  const f = fixture(t); const pending: { resolve: (value: Buffer) => void; reject: (error: Error) => void }[] = [];
  const security = createAdminSecurity(f.db, Date.now, () => new Promise<Buffer>((resolve, reject) => pending.push({ resolve, reject })));
  const first = security.hashPassword('a', 's'); const second = security.hashPassword('b', 's');
  await assert.rejects(security.hashPassword('c', 's'), (error: AdminSecurityError) => error.statusCode === 503);
  pending[0]!.reject(new Error('simulated')); await assert.rejects(first, /simulated/);
  const third = security.hashPassword('c', 's'); pending[1]!.resolve(Buffer.alloc(64)); pending[2]!.resolve(Buffer.alloc(64)); await Promise.all([second, third]);
  const real = createAdminSecurity(f.db); let yielded = false;
  const derived = real.hashPassword(password, 'legacy-salt');
  await new Promise<void>((resolve) => setImmediate(() => { yielded = true; resolve(); }));
  assert.ok(yielded); assert.deepEqual(await derived, scryptSync(password, 'legacy-salt', 64));
});
async function httpFixture(t: Parameters<typeof fixture>[0], env: NodeJS.ProcessEnv = {}) {
  const f = fixture(t); let app = buildApp(readConfig({ DATA_DIR: f.dir, LOG_LEVEL: 'silent', ...env }));
  t.after(async () => { await app.close(); });
  return { ...f, get app() { return app; }, async restart() { await app.close(); app = buildApp(readConfig({ DATA_DIR: f.dir, LOG_LEVEL: 'silent', ...env })); } };
}
async function loginForm(app: ReturnType<typeof buildApp>, ip = '192.0.2.1') {
  const response = await app.inject({ url: '/admin/login', remoteAddress: ip }); assert.equal(response.statusCode, 200);
  return { cookie: String(response.headers['set-cookie']).split(';')[0]!, csrf: /name="csrf" value="([^"]+)"/.exec(response.body)![1]!, response };
}
let forwardedSequence = 0;
function postLogin(app: ReturnType<typeof buildApp>, form: { cookie: string; csrf: string }, value = 'incorrect', ip = '192.0.2.1') {
  return app.inject({ method: 'POST', url: '/admin/login', remoteAddress: ip, headers: { cookie: form.cookie, 'x-forwarded-for': '198.51.100.' + (++forwardedSequence % 200) + 1 }, payload: { username: 'admin', password: value, csrf: form.csrf } });
}
test('HTTP login limits IP/cookie spoofing, persist through restart and cap rotating IPs globally', async (t) => {
  const f = await httpFixture(t); smallLimits(f.db); const form = await loginForm(f.app);
  assert.equal((await postLogin(f.app, form)).statusCode, 401); assert.equal((await postLogin(f.app, form)).statusCode, 401);
  const blocked = await postLogin(f.app, form, password); assert.equal(blocked.statusCode, 429); assert.ok(Number(blocked.headers['retry-after']) > 0);
  const otherCookie = await loginForm(f.app); assert.equal((await postLogin(f.app, otherCookie)).statusCode, 429);
  await f.restart(); assert.equal((await postLogin(f.app, form)).statusCode, 429);
  const second = await loginForm(f.app, '192.0.2.2'); assert.equal((await postLogin(f.app, second, 'incorrect', '192.0.2.2')).statusCode, 401);
  const third = await loginForm(f.app, '192.0.2.3'); assert.equal((await postLogin(f.app, third, password, '192.0.2.3')).statusCode, 429);
  f.db.run(sql`UPDATE admin_rate_limits SET expires_at = 0`);
  assert.equal((await postLogin(f.app, form, password)).statusCode, 302);
});
test('login pages reuse anonymous sessions, HEAD is limited, expired sessions are reclaimed and total allocation is capped', async (t) => {
  const f = await httpFixture(t); await f.app.ready(); const security = createAdminSecurity(f.db);
  f.db.update(adminSecuritySettings).set({ options: { ...security.options(), pageRequestsPerIp: 5, maximumAnonymousSessions: 2 } }).run();
  const form = await loginForm(f.app);
  const repeat = await f.app.inject({ url: '/admin/login', remoteAddress: '192.0.2.1', headers: { cookie: form.cookie } }); assert.equal(repeat.headers['set-cookie'], undefined);
  await loginForm(f.app, '192.0.2.2');
  assert.equal((await f.app.inject({ url: '/admin/login', remoteAddress: '192.0.2.3' })).statusCode, 429);
  assert.equal(f.db.select().from(adminSessions).all().length, 2);
  f.db.run(sql`UPDATE admin_sessions SET expires = 0`);
  const renewed = await loginForm(f.app, '192.0.2.3'); assert.match(String(renewed.response.headers['set-cookie']), /Max-Age=600/);
  for (let i = 0; i < 5; i++) await f.app.inject({ method: 'HEAD', url: '/admin/login', remoteAddress: '192.0.2.4', headers: { cookie: renewed.cookie } });
  assert.equal((await f.app.inject({ method: 'HEAD', url: '/admin/login', remoteAddress: '192.0.2.4', headers: { cookie: renewed.cookie } })).statusCode, 429);
});
test('secure production cookies, explicit local HTTP, trusted proxies and untrusted forwarded headers', async (t) => {
  const production = await httpFixture(t, { NODE_ENV: 'production' });
  assert.match(String((await loginForm(production.app)).response.headers['set-cookie']), /; Secure/);
  const local = await httpFixture(t, { NODE_ENV: 'production', ADMIN_COOKIE_SECURE: 'false' });
  const direct = await local.app.inject({ url: '/admin/login', remoteAddress: '192.0.2.1', headers: { 'x-forwarded-proto': 'https' } });
  assert.doesNotMatch(String(direct.headers['set-cookie']), /; Secure/);
  const proxied = await httpFixture(t, { TRUSTED_PROXIES: '192.0.2.10' });
  const trusted = await proxied.app.inject({ url: '/admin/login', remoteAddress: '192.0.2.10', headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '198.51.100.1' } });
  assert.match(String(trusted.headers['set-cookie']), /; Secure/);
  const untrusted = await proxied.app.inject({ url: '/admin/login', remoteAddress: '192.0.2.11', headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '198.51.100.1' } });
  assert.doesNotMatch(String(untrusted.headers['set-cookie']), /; Secure/);
  for (const TRUSTED_PROXIES of ['true', '0.0.0.0/0', '::/0', '127.0.0.1/99', 'localhost']) assert.throws(() => readConfig({ TRUSTED_PROXIES }));
  assert.throws(() => readConfig({ ADMIN_COOKIE_SECURE: 'yes' }));
});
test('legacy hashes and eight-character passwords keep working; login rotates sessions and password changes revoke them', async (t) => {
  const f = await httpFixture(t); const form = await loginForm(f.app);
  assert.equal((await f.app.inject({ method: 'POST', url: '/admin/login', remoteAddress: '192.0.2.1', headers: { cookie: form.cookie }, payload: { username: 'admin', password } })).statusCode, 403);
  const auth = await postLogin(f.app, form, password); assert.equal(auth.statusCode, 302);
  const cookie = String(auth.headers['set-cookie']).split(';')[0]!; assert.notEqual(cookie, form.cookie);
  const page = await f.app.inject({ url: '/admin/password', headers: { cookie } });
  const csrf = /name="csrf" value="([^"]+)"/.exec(page.body)![1]!;
  const changed = await f.app.inject({ method: 'POST', url: '/admin/password', headers: { cookie }, payload: { csrf, password: 'aaaaaaaa', confirmation: 'aaaaaaaa' } }); assert.equal(changed.statusCode, 302);
  assert.equal((await f.app.inject({ url: '/admin', headers: { cookie } })).headers.location, '/admin/login');
  const replacement = String(changed.headers['set-cookie']).split(';')[0]!;
  assert.equal((await f.app.inject({ url: '/admin/login', headers: { cookie: replacement } })).headers.location, '/admin');
  await f.restart(); const next = await loginForm(f.app, '192.0.2.2'); assert.equal((await postLogin(f.app, next, 'aaaaaaaa', '192.0.2.2')).statusCode, 302);
});
test('concurrent valid uses of one anonymous token cannot create multiple authenticated sessions', async (t) => {
  const f = await httpFixture(t); const form = await loginForm(f.app);
  const responses = await Promise.all([postLogin(f.app, form, password), postLogin(f.app, form, password)]);
  assert.equal(responses.filter((response) => response.statusCode === 302).length, 1);
  assert.equal(responses.filter((response) => response.statusCode === 401).length, 1);
  assert.equal(f.db.select().from(adminSessions).all().filter((session) => session.authenticated).length, 1);
});


test('simultaneous password changes cannot overwrite the winning credential or restore a revoked session', async (t) => {
  const f = await httpFixture(t); const form = await loginForm(f.app);
  const auth = await postLogin(f.app, form, password); const cookie = String(auth.headers['set-cookie']).split(';')[0]!;
  const page = await f.app.inject({ url: '/admin/password', headers: { cookie } }); const csrf = /name="csrf" value="([^"]+)"/.exec(page.body)![1]!;
  const responses = await Promise.all(['bbbbbbbb', 'cccccccc'].map((value) => f.app.inject({ method: 'POST', url: '/admin/password', headers: { cookie }, payload: { csrf, password: value, confirmation: value } })));
  assert.equal(responses.filter((response) => response.statusCode === 302).length, 1);
  assert.equal(responses.filter((response) => response.statusCode === 403).length, 1);
  const record = f.db.select().from(administrator).get()!;
  const winner = responses[0]!.statusCode === 302 ? 'bbbbbbbb' : 'cccccccc';
  assert.equal(scryptSync(winner, record.salt, 64).toString('hex'), record.passwordHash);
  assert.equal(f.db.select().from(adminSessions).all().filter((session) => session.authenticated).length, 1);
});


test('migration preserves password and authenticated sessions; production upgrades cookie flags without renewing expiry', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'admin-upgrade-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const migrations = join(dir, 'legacy-migrations'); cpSync(new URL('../drizzle/', import.meta.url), migrations, { recursive: true });
  const journalPath = join(migrations, 'meta/_journal.json'); const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
  journal.entries = journal.entries.filter((entry: { idx: number }) => entry.idx < 16); writeFileSync(journalPath, JSON.stringify(journal));
  const legacy = new BetterSqlite3(join(dir, 'reality-builder.sqlite')); const db = drizzle(legacy); migrate(db, { migrationsFolder: migrations });
  const passwordHash = scryptSync(password, 'old-salt', 64).toString('hex');
  db.insert(administrator).values({ id: 1, username: 'admin', salt: 'old-salt', passwordHash, mustChangePassword: false }).run();
  const token = 'a'.repeat(64); const expires = Date.now() + 600000;
  db.insert(adminSessions).values({ idHash: createHash('sha256').update(token).digest('hex'), authenticated: true, csrf: 'old-csrf', expires }).run();
  db.insert(adminSessions).values({ idHash: 'old-guest', authenticated: false, csrf: 'guest-csrf', expires }).run(); legacy.close();
  const upgraded = openDatabase(dir);
  assert.equal(upgraded.db.select().from(administrator).get()!.passwordHash, passwordHash);
  assert.equal(upgraded.db.select().from(adminSessions).all().length, 1);
  upgraded.close();
  const app = buildApp(readConfig({ DATA_DIR: dir, LOG_LEVEL: 'silent', NODE_ENV: 'production' })); t.after(() => app.close());
  const page = await app.inject({ url: '/admin', headers: { cookie: 'rb_admin=' + token } }); assert.equal(page.statusCode, 200);
  assert.match(String(page.headers['set-cookie']), /; Secure/);
  assert.match(String(page.headers['set-cookie']), new RegExp('rb_admin=' + token));
  const stored = openDatabase(dir); try { assert.equal(stored.db.select().from(adminSessions).get()!.expires, expires); } finally { stored.close(); }
});
