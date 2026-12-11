import type { ResultItem } from './types.ts';
import { array, ensure, record, text } from './validation.ts';

export interface OutlineNode { id: string; text: string; meaningIds: string[] }
export function parseOutline(raw: unknown, inputs: OutlineNode[], prefix: string, maximum: number): OutlineNode[] {
  const allowed = new Map(inputs.map((node) => [node.id, node]));
  const used = new Set<string>();
  const sections = array(record(raw).sections, maximum).map((entry, index) => {
    const row = record(entry);
    const ids = array(row.elementIds, inputs.length).map(text);
    ensure(ids.length > 0 && ids.every((id) => allowed.has(id) && !used.has(id)) && new Set(ids).size === ids.length,
      'План содержит неизвестные или повторные элементы');
    ids.forEach((id) => used.add(id));
    return { id: prefix + '-' + index, text: text(row.title), meaningIds: ids.flatMap((id) => allowed.get(id)!.meaningIds) };
  });
  ensure(used.size === inputs.length, 'Тематический план потерял элементы');
  return sections;
}

export function mergeIdenticalItems(items: ResultItem[]) {
  const merged = new Map<string, ResultItem>();
  for (const item of items) {
    const previous = merged.get(item.text);
    merged.set(item.text, previous ? { ...previous, meaningIds: [...new Set([...previous.meaningIds, ...item.meaningIds])] } : { ...item, meaningIds: [...item.meaningIds] });
  }
  return [...merged.values()];
}
