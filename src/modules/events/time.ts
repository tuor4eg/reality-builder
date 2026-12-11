import { LifecycleError } from './service.ts';

export function localTime(instant: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(instant));
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)!.value;
  return value('year') + '-' + value('month') + '-' + value('day') + 'T' + value('hour') + ':' + value('minute');
}

export function utcTime(value: string, timezone: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) throw new LifecycleError('Укажите дату и время');
  const approximate = Date.parse(value + ':00Z');
  if (!Number.isFinite(approximate)) throw new LifecycleError('Некорректная дата');
  const offsets = new Set<number>();
  for (const shift of [-86400000, 0, 86400000]) {
    const probe = approximate + shift;
    offsets.add(Date.parse(localTime(probe, timezone) + ':00Z') - probe);
  }
  const matches = [...offsets].map((offset) => approximate - offset)
    .filter((instant) => localTime(instant, timezone) === value);
  if (matches.length !== 1) throw new LifecycleError('Время не существует или неоднозначно из-за перевода часов');
  return matches[0]!;
}

export function timezoneLabel(timezone: string, instant = Date.now()): string {
  const offset = new Intl.DateTimeFormat('en', {
    timeZone: timezone, timeZoneName: 'shortOffset',
  }).formatToParts(new Date(instant)).find((part) => part.type === 'timeZoneName')!.value;
  return timezone + ' (' + offset.replace('GMT', 'UTC') + ')';
}
