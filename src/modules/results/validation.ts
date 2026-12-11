import { createHash } from 'node:crypto';
import { LifecycleError } from '../events/service.ts';
import type { FullResult, Meaning, ResultPart, SourceAnswer } from './types.ts';

export function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new LifecycleError(message);
}
export function record(value: unknown): Record<string, unknown> {
  ensure(value !== null && typeof value === 'object' && !Array.isArray(value), 'LLM должен вернуть JSON-объект');
  return value as Record<string, unknown>;
}
export function text(value: unknown): string {
  ensure(typeof value === 'string' && value.trim().length > 0, 'Пустой текст результата');
  return value.trim();
}
export function array(value: unknown, maximum: number): unknown[] {
  ensure(Array.isArray(value) && value.length <= maximum, 'Некорректный или слишком большой массив результата');
  return value;
}
function identifiers(value: unknown, allowed: ReadonlySet<string | number>, maximum: number): (string | number)[] {
  const values = array(value, maximum);
  ensure(values.length > 0 && values.every((id) => (typeof id === 'string' || typeof id === 'number') && allowed.has(id)), 'Неизвестный или пустой идентификатор связи');
  ensure(new Set(values).size === values.length, 'Повторяющиеся идентификаторы связи');
  return values as (string | number)[];
}
export const currentReviewVersion = 2;
export function isPublicTextError(error: unknown) {
  return error instanceof LifecycleError && 'publicTextViolation' in error && error.publicTextViolation === true;
}
export function isTokenBudgetError(error: unknown) {
  return error instanceof LifecycleError && 'tokenBudgetFailure' in error && error.tokenBudgetFailure === true;
}
export function requireTokenBudget(condition: unknown, message: string): asserts condition {
  if (!condition) throw Object.assign(new LifecycleError(message), { tokenBudgetFailure: true });
}
export function assertPublicText(value: string, internalIds: readonly string[]) {
  const ids = new Set(internalIds);
  const tokens = value.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  const containsId = tokens.some((token) => ids.has(token) || /^[amp]\d+(?:-\d+){2,}$/.test(token) ||
    /^(?:item|meaning|source|answer|claim|element)[_-]\d+(?:[_-]\d+)*$/i.test(token));
  if (containsId) {
    throw Object.assign(new LifecycleError('Публичный текст содержит служебный ID. Исправьте текст; связи должны находиться только в полях JSON'), { publicTextViolation: true });
  }
}
export function fullTextUnits(full: FullResult) {
  return [
    { id: 'full:title', text: full.title },
    ...full.parts.flatMap((part, index) => [
      { id: `part:${index}:title`, text: part.title },
      { id: `part:${index}:introduction`, text: part.introduction ?? '' },
      ...part.items.map((item) => ({ id: 'item:' + item.id, text: item.text })),
      { id: `part:${index}:conclusion`, text: part.conclusion ?? '' },
    ]),
  ].filter((unit) => unit.text.trim());
}
export function sourceHash(sources: SourceAnswer[]) {
  return createHash('sha256').update(JSON.stringify(sources)).digest('hex');
}
export function parseAggregation(value: unknown, sources: SourceAnswer[], prefix: string, maximum: number): Meaning[] {
  const allowed = new Set(sources.map((source) => source.id));
  const localIds = new Set<string>();
  const elements = array(record(value).elements, maximum);
  ensure(elements.length > 0, 'Агрегация вернула пустой набор смыслов');
  return elements.map((raw, index) => {
    const item = record(raw);
    const id = text(item.id);
    ensure(!localIds.has(id), 'Повторяющийся идентификатор смысла');
    localIds.add(id);
    return { id: prefix + '-' + index, text: text(item.text), sourceIds: identifiers(item.sourceIds, allowed, sources.length) as number[] };
  });
}
export function parseMerge(value: unknown, inputs: Meaning[], prefix: string, maximum: number) {
  const allowed = new Set(inputs.map((item) => item.id));
  const used = new Set<string>();
  const localIds = new Set<string>();
  const elements = array(record(value).elements, maximum);
  ensure(elements.length > 0, 'Объединение вернуло пустой набор смыслов');
  const meanings = elements.map((raw, index) => {
    const item = record(raw);
    const id = text(item.id);
    ensure(!localIds.has(id), 'Повторяющийся идентификатор смысла');
    localIds.add(id);
    const ids = identifiers(item.elementIds, allowed, inputs.length) as string[];
    ids.forEach((value) => used.add(value));
    const sourceIds = [...new Set(ids.flatMap((id) => inputs.find((input) => input.id === id)!.sourceIds))].sort((a, b) => a - b);
    return { id: prefix + '-' + index, text: text(item.text), sourceIds };
  });
  return { meanings, missing: inputs.filter((item) => !used.has(item.id)) };
}
export function validateMeanings(value: unknown, sources: SourceAnswer[], maximum: number): Meaning[] {
  const allowed = new Set(sources.map((source) => source.id));
  const ids = new Set<string>();
  const items = array(value, maximum).map((raw) => {
    const item = record(raw);
    const id = text(item.id);
    ensure(!ids.has(id), 'Повторяющийся идентификатор смысла');
    ids.add(id);
    return { id, text: text(item.text), sourceIds: identifiers(item.sourceIds, allowed, sources.length) as number[] };
  });
  const covered = new Set(items.flatMap((item) => item.sourceIds));
  ensure(sources.every((source) => covered.has(source.id)), 'Неполное покрытие исходных ответов');
  ensure(sources.length > 0 || items.length === 0, 'У пустого результата не должно быть смысловых элементов');
  return items;
}
export function parsePart(value: unknown, meanings: Meaning[], maximum: number): ResultPart {
  const item = record(value);
  const allowed = new Set(meanings.map((meaning) => meaning.id));
  const ids = new Set<string>();
  const rawItems = array(item.items, maximum);
  ensure(meanings.length === 0 || rawItems.length > 0, 'Генерация вернула пустые пункты');
  const part: ResultPart = {
    title: text(item.title),
    introduction: item.introduction === undefined || item.introduction === '' ? '' : text(item.introduction),
    conclusion: item.conclusion === undefined || item.conclusion === '' ? '' : text(item.conclusion),
    items: rawItems.map((raw) => {
      const row = record(raw);
      const id = text(row.id);
      ensure(!ids.has(id), 'Повторяющийся идентификатор пункта');
      ids.add(id);
      return { id, text: text(row.text), meaningIds: identifiers(row.meaningIds, allowed, meanings.length) as string[] };
    }),
  };
  return part;
}
export function parseFull(value: unknown, meanings: Meaning[], maximum: number): FullResult {
  const root = record(value);
  const parts = array(root.parts, maximum).map((part) => parsePart(part, meanings, maximum));
  const items = parts.flatMap((part) => part.items);
  ensure(items.length <= maximum, 'Превышено количество пунктов результата');
  ensure(new Set(items.map((item) => item.id)).size === items.length, 'Повторяющиеся идентификаторы пунктов результата');
  const covered = new Set(items.flatMap((item) => item.meaningIds));
  ensure(meanings.every((meaning) => covered.has(meaning.id)), 'Неполное покрытие смысловых элементов');
  ensure(meanings.length > 0 || items.length === 0, 'Пустой результат содержит выдуманные пункты');
  return { title: text(root.title), parts };
}
export function validateFull(value: unknown, meanings: Meaning[], maximum: number): FullResult {
  const full = parseFull(value, meanings, maximum);
  const internalIds = [...meanings.map((meaning) => meaning.id), ...full.parts.flatMap((part) => part.items.map((item) => item.id))];
  for (const unit of fullTextUnits(full)) assertPublicText(unit.text, internalIds);
  return full;
}
export function publicFull(full: FullResult) {
  return {
    title: full.title,
    parts: full.parts.map((part) => ({
      title: part.title, introduction: part.introduction ?? '', conclusion: part.conclusion ?? '',
      items: part.items.map((item) => ({ text: item.text })),
    })),
  };
}
