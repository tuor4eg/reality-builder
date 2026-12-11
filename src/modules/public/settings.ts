import { asc, eq } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { publicSettings, publicTransportLinks } from '../../db/schema.ts';
import { LifecycleError } from '../events/service.ts';

export function publicUrl(value: string) {
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || value.length > 2000) throw new Error();
    return url.href;
  } catch { throw new LifecycleError('Укажите публичную HTTP(S)-ссылку без логина и пароля'); }
}
export function createPublicSettings(db: BetterSQLite3Database) {
  db.insert(publicSettings).values({ id: 1 }).onConflictDoNothing().run();
  return {
    get() { return db.select().from(publicSettings).where(eq(publicSettings.id, 1)).get()!; },
    links() { return db.select().from(publicTransportLinks).orderBy(asc(publicTransportLinks.position), asc(publicTransportLinks.id)).all(); },
    save(refreshSeconds: number, siteUrl: string) {
      if (!Number.isSafeInteger(refreshSeconds) || refreshSeconds < 5 || refreshSeconds > 86400) {
        throw new LifecycleError('Интервал обновления должен быть от 5 до 86400 секунд');
      }
      const address = siteUrl.trim() ? publicUrl(siteUrl.trim()) : '';
      if (address && (new URL(address).pathname !== '/' || new URL(address).search || new URL(address).hash)) {
        throw new LifecycleError('Укажите корневой адрес сайта без пути, параметров и якоря');
      }
      db.update(publicSettings).set({ refreshSeconds, siteUrl: address.replace(/\/$/, '') }).where(eq(publicSettings.id, 1)).run();
    },
    saveLink(input: { name: string; url: string; position: number; enabled: boolean }, id?: number) {
      const name = input.name.trim();
      if (!name || name.length > 100) throw new LifecycleError('Название транспорта должно содержать от 1 до 100 символов');
      if (!Number.isSafeInteger(input.position) || input.position < 0 || input.position > 1000000) {
        throw new LifecycleError('Порядок должен быть целым числом от 0 до 1000000');
      }
      const value = { ...input, name, url: publicUrl(input.url.trim()) };
      if (id !== undefined) {
        if (!db.update(publicTransportLinks).set(value).where(eq(publicTransportLinks.id, id)).run().changes) throw new LifecycleError('Ссылка не найдена');
      } else db.insert(publicTransportLinks).values(value).run();
    },
    removeLink(id: number) { db.delete(publicTransportLinks).where(eq(publicTransportLinks.id, id)).run(); },
  };
}
export type PublicSettingsService = ReturnType<typeof createPublicSettings>;
