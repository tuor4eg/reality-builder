import { eq, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { images, events, stages } from '../../db/schema.ts';
import { LifecycleError } from '../events/service.ts';
import type { NormalizedImage } from './processing.ts';

export type ImageSlot = 'event' | 'stage' | 'final';
export function cleanupImages(db: BetterSQLite3Database) {
  db.run(sql`DELETE FROM images WHERE NOT EXISTS (SELECT 1 FROM events WHERE image_id = images.id OR final_image_id = images.id)
    AND NOT EXISTS (SELECT 1 FROM stages WHERE image_id = images.id)
    AND NOT EXISTS (SELECT 1 FROM mailings m JOIN mailing_deliveries d ON d.mailing_id = m.id
      WHERE m.image_id = images.id AND m.status = 'active' AND d.status IN ('pending', 'sending', 'failed'))`);
}
export function createImageService(db: BetterSQLite3Database, clock = Date.now) {
  function reference(slot: ImageSlot, id: number) {
    const row = slot === 'stage' ? db.select().from(stages).where(eq(stages.id, id)).get() : db.select().from(events).where(eq(events.id, id)).get();
    if (!row) throw new LifecycleError('Объект изображения не найден');
    return slot === 'final' ? (row as typeof events.$inferSelect).finalImageId : row.imageId;
  }
  return {
    reference,
    // Internal trusted contract for adapters: missing IDs return null; no HTTP access decisions here.
    get(id: number) { return db.select().from(images).where(eq(images.id, id)).get() ?? null; },
    replace(slot: ImageSlot, id: number, expected: number | null, image: NormalizedImage | null) {
      return db.transaction(() => {
        if (reference(slot, id) !== expected) throw new LifecycleError('Изображение изменилось. Обновите страницу');
        const imageId = image ? db.insert(images).values({ ...image, createdAt: clock() }).returning({ id: images.id }).get()!.id : null;
        if (slot === 'stage') db.update(stages).set({ imageId, updatedAt: sql`max(updated_at + 1, ${clock()})` }).where(eq(stages.id, id)).run();
        else db.update(events).set({ [slot === 'final' ? 'finalImageId' : 'imageId']: imageId, updatedAt: sql`max(updated_at + 1, ${clock()})` }).where(eq(events.id, id)).run();
        cleanupImages(db);
        return imageId;
      }, { behavior: 'immediate' });
    },
    publicImage(id: number) {
      const visible = db.get(sql`SELECT 1 FROM events e WHERE e.state <> 'draft' AND (
        e.image_id = ${id} OR (e.final_image_id = ${id} AND EXISTS (SELECT 1 FROM event_results r WHERE r.event_id = e.id AND r.published IS NOT NULL))
        OR EXISTS (SELECT 1 FROM stages s WHERE s.event_id = e.id AND s.image_id = ${id} AND s.opened_at IS NOT NULL)) LIMIT 1`);
      return Boolean(visible);
    },
    cleanup() { cleanupImages(db); },
  };
}
export type ImageService = ReturnType<typeof createImageService>;
