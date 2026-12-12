import { createHash, scrypt } from 'node:crypto';
import { eq, lte } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { adminRateLimits, adminSecuritySettings } from '../../db/schema.ts';

export interface AdminSecurityOptions {
  loginAttemptsPerIp: number;
  loginAttemptsGlobal: number;
  loginWindowMs: number;
  pageRequestsPerIp: number;
  pageRequestsGlobal: number;
  pageWindowMs: number;
  anonymousSessionTtlMs: number;
  maximumAnonymousSessions: number;
}
const initialOptions: AdminSecurityOptions = {
  loginAttemptsPerIp: 5, loginAttemptsGlobal: 30, loginWindowMs: 15 * 60 * 1000,
  pageRequestsPerIp: 20, pageRequestsGlobal: 120, pageWindowMs: 60 * 1000,
  anonymousSessionTtlMs: 10 * 60 * 1000, maximumAnonymousSessions: 1000,
};
export class AdminSecurityError extends Error {
  readonly statusCode: number;
  readonly retryAfter: number;
  constructor(statusCode: number, retryAfter: number) {
    super(statusCode === 429 ? 'Слишком много попыток. Повторите позже.' : 'Вход временно занят. Повторите позже.');
    this.statusCode = statusCode;
    this.retryAfter = retryAfter;
  }
}
export function derivePassword(password: string, salt: string): Promise<Buffer> {
  // Preserve the parameters used by existing password hashes.
  return new Promise((resolve, reject) => scrypt(password, salt, 64, (error, key) => error ? reject(error) : resolve(key)));
}
export function createAdminSecurity(db: BetterSQLite3Database, clock = Date.now, derive = derivePassword) {
  db.insert(adminSecuritySettings).values({ id: 1, options: initialOptions }).onConflictDoNothing().run();
  let activeHashes = 0;
  function options(): AdminSecurityOptions {
    const value = db.select().from(adminSecuritySettings).where(eq(adminSecuritySettings.id, 1)).get()!.options;
    for (const key of Object.keys(initialOptions) as (keyof AdminSecurityOptions)[]) {
      if (!Number.isSafeInteger(value[key]) || value[key] < 1 || value[key] > (key.endsWith('Ms') ? 86400000 : 10000)) throw new Error('Invalid admin security settings');
    }
    return value;
  }
  options();
  return {
    options,
    now: clock,
    async hashPassword(password: string, salt: string): Promise<Buffer> {
      // Reject excess work instead of filling the libuv queue with password checks.
      if (activeHashes >= 2) throw new AdminSecurityError(503, 1);
      activeHashes++;
      try { return await derive(password, salt); }
      finally { activeHashes--; }
    },
    consume(kind: 'page' | 'login' | 'password', ip: string) {
      const config = options();
      const windowMs = kind === 'page' ? config.pageWindowMs : config.loginWindowMs;
      const maximumIp = kind === 'page' ? config.pageRequestsPerIp : config.loginAttemptsPerIp;
      const maximumGlobal = kind === 'page' ? config.pageRequestsGlobal : config.loginAttemptsGlobal;
      const address = createHash('sha256').update(ip).digest('hex');
      const limits = [{ key: kind + ':global', maximum: maximumGlobal }, { key: kind + ':ip:' + address, maximum: maximumIp }];
      // Shared persistent counters also cap distributed attempts and cannot be reset with a cookie/restart.
      db.transaction(() => {
        const now = clock();
        db.delete(adminRateLimits).where(lte(adminRateLimits.expiresAt, now)).run();
        const rows = limits.map((limit) => ({ ...limit, row: db.select().from(adminRateLimits).where(eq(adminRateLimits.key, limit.key)).get() }));
        const blockedUntil = Math.max(0, ...rows.filter(({ maximum, row }) => row && row.attempts >= maximum).map(({ row }) => row!.expiresAt));
        if (blockedUntil) throw new AdminSecurityError(429, Math.max(1, Math.ceil((blockedUntil - now) / 1000)));
        for (const { key, row } of rows) db.insert(adminRateLimits).values({ key, attempts: (row?.attempts ?? 0) + 1, expiresAt: row?.expiresAt ?? now + windowMs })
          .onConflictDoUpdate({ target: adminRateLimits.key, set: { attempts: (row?.attempts ?? 0) + 1 } }).run();
      }, { behavior: 'immediate' });
    },
  };
}
