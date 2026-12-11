import { and, asc, count, eq, or, sql } from 'drizzle-orm';
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { eventParticipants, events, participants } from '../../db/schema.ts';
import { LifecycleError } from '../events/service.ts';
import type { EventService } from '../events/service.ts';

export type Participant = typeof participants.$inferSelect;
export interface ParticipantFilter {
  search?: string;
  transport?: string;
  blocked?: boolean;
  eventId?: number;
}
export function createParticipantService(db: BetterSQLite3Database, lifecycle: EventService, clock = Date.now) {
  function participant(id: number) {
    const value = db.select().from(participants).where(eq(participants.id, id)).get();
    if (!value) throw new LifecycleError('Участник не найден');
    return value;
  }
  function membership(participantId: number, eventId: number) {
    return db.select().from(eventParticipants).where(and(
      eq(eventParticipants.participantId, participantId), eq(eventParticipants.eventId, eventId),
    )).get();
  }
  function eligible(id: number) {
    const value = participant(id);
    if (value.blocked) throw new LifecycleError('Участие временно недоступно. Обратитесь к администратору.');
    return value;
  }
  return {
    participant, membership, eligible,
    register(transport: string, externalUserId: string, displayName?: string) {
      if (!/^[a-zA-Z0-9_-]{1,64}$/.test(transport) ||
          typeof externalUserId !== 'string' || !externalUserId.trim() || externalUserId.length > 256 ||
          (displayName !== undefined && (typeof displayName !== 'string' || displayName.length > 256))) {
        throw new LifecycleError('Некорректная идентификация отправителя');
      }
      const now = clock();
      return db.insert(participants).values({
        transport, externalUserId, displayName: displayName ?? null, registeredAt: now, lastActiveAt: now,
      }).onConflictDoUpdate({
        target: [participants.transport, participants.externalUserId],
        set: { lastActiveAt: now, ...(displayName === undefined ? {} : { displayName }) },
      }).returning().get()!;
    },
    join(participantId: number, eventId: number) {
      lifecycle.reconcile();
      return db.transaction(() => {
        eligible(participantId);
        const owner = lifecycle.event(eventId);
        const existing = membership(participantId, eventId);
        if (existing) return existing;
        if (!['announced', 'active'].includes(owner.state) || owner.paused) {
          throw new LifecycleError('Вступление в это событие сейчас недоступно');
        }
        return db.insert(eventParticipants).values({ participantId, eventId, joinedAt: clock() })
          .onConflictDoNothing().returning().get() ?? membership(participantId, eventId)!;
      }, { behavior: 'immediate' });
    },
    setAnnouncements(participantId: number, enabled: boolean) {
      if (typeof enabled !== 'boolean') throw new LifecycleError('Некорректная настройка подписки');
      return db.transaction(() => {
        participant(participantId);
        if (enabled) eligible(participantId);
        return db.update(participants).set({ announcements: enabled })
          .where(eq(participants.id, participantId)).returning().get()!;
      }, { behavior: 'immediate' });
    },
    setNotifications(participantId: number, eventId: number, enabled: boolean) {
      if (typeof enabled !== 'boolean') throw new LifecycleError('Некорректная настройка подписки');
      return db.transaction(() => {
        participant(participantId);
        if (enabled) eligible(participantId);
        if (!membership(participantId, eventId)) throw new LifecycleError('Сначала вступите в событие');
        return db.update(eventParticipants).set({ notifications: enabled }).where(and(
          eq(eventParticipants.participantId, participantId), eq(eventParticipants.eventId, eventId),
        )).returning().get()!;
      }, { behavior: 'immediate' });
    },
    setBlocked(participantId: number, blocked: boolean) {
      if (typeof blocked !== 'boolean') throw new LifecycleError('Некорректный статус блокировки');
      participant(participantId);
      db.update(participants).set({ blocked }).where(eq(participants.id, participantId)).run();
    },
    memberships(participantId: number) {
      participant(participantId);
      return db.select({
        eventId: events.id, title: events.title, state: events.state,
        joinedAt: eventParticipants.joinedAt, notifications: eventParticipants.notifications,
      }).from(eventParticipants).innerJoin(events, eq(events.id, eventParticipants.eventId))
        .where(eq(eventParticipants.participantId, participantId)).all();
    },
    list(filter: ParticipantFilter = {}) {
      const search = filter.search?.trim();
      const conditions = [
        search ? or(eq(participants.id, Number(search) || -1),
          sql`instr(lower(${participants.externalUserId}), lower(${search})) > 0`,
          sql`instr(lower(${participants.displayName}), lower(${search})) > 0`) : undefined,
        filter.transport ? eq(participants.transport, filter.transport) : undefined,
        filter.blocked === undefined ? undefined : eq(participants.blocked, filter.blocked),
        filter.eventId === undefined ? undefined : sql`EXISTS (
          SELECT 1 FROM ${eventParticipants}
          WHERE ${eventParticipants.participantId} = ${participants.id}
          AND ${eventParticipants.eventId} = ${filter.eventId})`,
      ];
      return db.select().from(participants).where(and(...conditions)).orderBy(asc(participants.id)).all();
    },
    transports() {
      return db.selectDistinct({ transport: participants.transport }).from(participants).orderBy(asc(participants.transport)).all();
    },
    eventCounts(eventId: number) {
      return {
        joined: db.select({ total: count() }).from(eventParticipants).where(eq(eventParticipants.eventId, eventId)).get()!.total,
        subscribed: db.select({ total: count() }).from(eventParticipants)
          .where(and(eq(eventParticipants.eventId, eventId), eq(eventParticipants.notifications, true))).get()!.total,
      };
    },
    announcementRecipients() {
      return db.select().from(participants).where(and(eq(participants.announcements, true), eq(participants.blocked, false))).all();
    },
    eventRecipients(eventId: number) {
      return db.select({ participant: participants }).from(participants)
        .innerJoin(eventParticipants, eq(participants.id, eventParticipants.participantId))
        .where(and(eq(eventParticipants.eventId, eventId), eq(eventParticipants.notifications, true), eq(participants.blocked, false)))
        .all().map(({ participant: value }) => value);
    },
  };
}
export type ParticipantService = ReturnType<typeof createParticipantService>;
