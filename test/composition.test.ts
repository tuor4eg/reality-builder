import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeIdenticalItems, parseOutline } from '../src/modules/results/composition.ts';
import { parseFullCoverageReview } from '../src/modules/results/claim-validation.ts';

const nodes = [{ id: 'a', text: 'A', meaningIds: ['m1', 'm2'] }, { id: 'b', text: 'B', meaningIds: ['m3'] }];
test('outline can regroup close and opposing ideas without losing or duplicating trace IDs', () => {
  const sections = parseOutline({ sections: [{ title: 'Alternative modes', elementIds: ['b', 'a'] }] }, nodes, 'plan', 100);
  assert.deepEqual(sections[0]!.meaningIds, ['m3', 'm1', 'm2']);
  for (const ids of [['a'], ['a', 'a'], ['a', 'unknown']]) {
    assert.throws(() => parseOutline({ sections: [{ title: 'Theme', elementIds: ids }] }, nodes, 'plan', 100));
  }
  assert.throws(() => parseOutline({ sections: [{ title: 'A', elementIds: ['a'] }, { title: 'B', elementIds: ['a', 'b'] }] }, nodes, 'plan', 100));
});
test('full coverage objections require a real meaning, literal source anchor and a real result anchor', () => {
  const meanings = [{ id: 'm', text: 'Choose gravity.' }];
  const items = [{ id: 'p', text: 'Select individual gravity.' }];
  const violation = { code: 'coverage', message: 'Missing.', meaningId: 'm', inputQuote: 'Choose gravity.', itemId: 'p', resultQuote: 'individual gravity' };
  const parse = (entry: unknown) => parseFullCoverageReview({ violations: [entry], editorialNotes: [] }, meanings, items, 100);
  assert.equal(parse(violation).findings.length, 1);
  for (const override of [{ meaningId: 'invented' }, { inputQuote: 'No gravity.' }, { resultQuote: 'Not in result' }, { itemId: 'unknown' }]) assert.throws(() => parse({ ...violation, ...override }));
  assert.throws(() => parse({ code: 'coverage', message: 'A free accusation.' }));
  assert.equal(parse({ ...violation, itemId: null, resultQuote: null }).findings.length, 1);
});

test('assembly merges identical wording and unions links while keeping distinct and opposite ideas', () => {
  const items = [{ id: 'a', text: 'Forward.', meaningIds: ['m1'] }, { id: 'b', text: 'Forward.', meaningIds: ['m2', 'm1'] }, { id: 'c', text: 'Backward.', meaningIds: ['m3'] }];
  assert.deepEqual(mergeIdenticalItems(items), [{ id: 'a', text: 'Forward.', meaningIds: ['m1', 'm2'] }, items[2]]);
  assert.deepEqual(items[0]!.meaningIds, ['m1']);
});
