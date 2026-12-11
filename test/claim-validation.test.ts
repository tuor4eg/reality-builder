import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseClaimAssessments, parseClaimEvidence, parseClaimExtraction, parseCoverageReview, parseExtractionReview, parseStandardReview } from '../src/modules/results/claim-validation.ts';
import { assertPublicText, validateFull } from '../src/modules/results/validation.ts';
import type { EvidenceText, GroundedClaim, Meaning, FullResult } from '../src/modules/results/types.ts';

const saved = JSON.parse(readFileSync(new URL('./fixtures/frame-verdict-run.json', import.meta.url), 'utf8')) as {
  meanings: Meaning[]; full: FullResult; oldVerdict: unknown;
};
const evidence: EvidenceText[] = saved.meanings.map((meaning) => ({ id: 'meaning:' + meaning.id, text: meaning.text }));
const quote = 'время только вперёд или назад';
const claim: GroundedClaim = { id: 'c0', unitId: 'conclusion', text: 'Есть противоположные пожелания: время идёт только вперёд либо его можно повернуть назад.', quote };
const forward = evidence.find((entry) => entry.id === 'meaning:m0-0-0-2')!;
const backward = evidence.find((entry) => entry.id === 'meaning:m0-0-0-7')!;
const supported = { claimId: claim.id, status: 'supported', reason: 'Основное утверждение сохранено вместе с мотивом; противоположное пожелание также явно есть.',
  citations: [{ evidenceId: forward.id, quote: forward.text }, { evidenceId: backward.id, quote: backward.text }], editorialNotes: ['Можно сократить заключение.'] };

test('captured false frame rejection is replaced by a per-claim audit with exact evidence', () => {
  const conclusion = saved.full.parts[0]!.conclusion!;
  assert.ok(conclusion.includes(quote));
  assert.match(forward.text, /Время должно идти только вперёд/);
  assert.match(forward.text, /ошибки учат/);
  const extracted = parseClaimExtraction({ claims: [{ ...claim }], nonFactualUnitIds: [] }, [{ id: 'conclusion', text: conclusion }], 'c', 100);
  assert.equal(extracted.claims.length, 1);
  const rows = parseClaimAssessments({ assessments: [supported] }, [claim], evidence, 100);
  assert.equal(rows[0]!.status, 'supported');
  assert.equal(rows[0]!.citations.length, 2);
  assert.equal(rows[0]!.editorialNotes.length, 1);
  assert.throws(() => parseCoverageReview(saved.oldVerdict, 100), /Свободный вердикт/);
  assert.throws(() => parseClaimAssessments(saved.oldVerdict, [claim], evidence, 100), /Свободный вердикт/);
});

test('extraction requires literal anchors and an explicit accounting for every input unit', () => {
  const units = [{ id: 'u', text: 'A и B.' }, { id: 'title', text: 'Какие есть пожелания?' }];
  const raw = { claims: [{ id: 'one', unitId: 'u', text: 'A', quote: 'A' }, { id: 'two', unitId: 'u', text: 'B', quote: 'B' }], nonFactualUnitIds: ['title'] };
  assert.equal(parseClaimExtraction(raw, units, 'c', 100).claims.length, 2);
  assert.throws(() => parseClaimExtraction({ ...raw, nonFactualUnitIds: [] }, units, 'c', 100), /пропустило/);
  assert.throws(() => parseClaimExtraction({ ...raw, nonFactualUnitIds: ['u', 'title'] }, units, 'c', 100), /одновременно/);
  assert.throws(() => parseClaimExtraction({ ...raw, claims: [{ ...raw.claims[0], quote: 'C' }] }, units, 'c', 100), /Цитата/);
  assert.throws(() => parseClaimExtraction({ ...raw, claims: [raw.claims[0], raw.claims[0]] }, units, 'c', 100), /Повторяющийся/);
});

test('assessment rejects fabricated, unlinked, missing, duplicate and ungrounded verdicts', () => {
  const parse = (row: unknown, claims = [claim]) => parseClaimAssessments({ assessments: [row] }, claims, evidence, 100);
  assert.throws(() => parse({ ...supported, citations: [{ evidenceId: forward.id, quote: 'Время не должно идти вперёд.' }] }), /Цитата/);
  assert.throws(() => parse({ ...supported, citations: [{ evidenceId: 'invented', quote: forward.text }] }), /Цитата/);
  assert.throws(() => parse({ ...supported, citations: [] }), /не подкреплён/);
  assert.throws(() => parse({ ...supported, status: 'contradicted', citations: [] }), /не подкреплён/);
  assert.throws(() => parse({ ...supported, status: 'probably' }), /статус/);
  assert.throws(() => parse({ ...supported, accepted: false }), /Свободный вердикт/);
  assert.throws(() => parse(supported, [{ ...claim, allowedEvidenceIds: [backward.id] }]), /не связано/);
  assert.throws(() => parseClaimAssessments({ assessments: [] }, [claim], evidence, 100), /пропустила/);
  assert.throws(() => parseClaimAssessments({ assessments: [supported, supported] }, [claim], evidence, 100));
  assert.throws(() => parse({ ...supported, claimId: 'other' }), /Неизвестный/);
  const rows = parse({ ...supported, status: 'insufficient', citations: [], editorialNotes: ['Стиль можно улучшить.'] });
  assert.equal(rows[0]!.status, 'insufficient');
});

test('discovery may return no match for one batch but cannot invent or omit claim IDs', () => {
  assert.deepEqual(parseClaimEvidence({ matches: [{ claimId: claim.id, citations: [] }] }, [claim], [forward], 100)[0]!.citations, []);
  assert.throws(() => parseClaimEvidence({ matches: [] }, [claim], [forward], 100), /пропустил/);
  assert.throws(() => parseClaimEvidence({ matches: [{ claimId: claim.id, citations: supported.citations }] }, [claim], [forward], 100), /Цитата/);
});

test('editorial notes alone never block a coverage check; actual violations still do', () => {
  const notes = ['Можно сгруппировать пункты иначе.', 'Фраза может создавать впечатление.'];
  assert.equal(parseCoverageReview({ violations: [], editorialNotes: notes }, 100).accepted, true);
  assert.equal(parseCoverageReview({ violations: [{ code: 'coverage', message: 'Утрачена самостоятельная идея.' }], editorialNotes: notes }, 100).accepted, false);
  assert.throws(() => parseCoverageReview({ violations: [{ code: 'style', message: 'Длинно.' }], editorialNotes: [] }, 100), /Неизвестный тип/);
  assert.throws(() => parseCoverageReview({ violations: [], editorialNotes: [], accepted: false, reasons: ['Old rejection'] }, 100), /Свободный вердикт/);
});

test('captured service IDs are rejected as text while structured trace links remain valid', () => {
  assert.throws(() => validateFull(saved.full, saved.meanings, 1000), /служебный ID/);
  assert.throws(() => assertPublicText('См. (m0-0-0-2).', []), /служебный ID/);
  assert.throws(() => assertPublicText('См. p0-0-3', []), /служебный ID/);
  assertPublicText('Связный публичный текст без технических ссылок.', saved.meanings.map((meaning) => meaning.id));
  const full: FullResult = { title: 'Пожелания', parts: [{ title: 'Все пожелания', items: saved.meanings.map((meaning, index) => ({ id: 'public-item-' + index, text: meaning.text, meaningIds: [meaning.id] })) }] };
  assert.equal(validateFull(full, saved.meanings, 1000).parts[0]!.items.length, saved.meanings.length);
});

test('extraction objections validate exact unit anchors and claim ownership; legacy prose audits every unit', () => {
  const units = [{ id: 'u1', text: 'Forward. Backward.' }, { id: 'u2', text: 'Choose gravity.' }];
  const claims = [{ id: 'c1', unitId: 'u1', text: 'Forward.', quote: 'Forward.' }, { id: 'c2', unitId: 'u2', text: 'Choose gravity.', quote: 'Choose gravity.' }];
  const finding = { code: 'coverage', message: 'Backward missing.', unitId: 'u1', inputQuote: 'Backward.', claimIds: ['c1'] };
  const parse = (entry: unknown) => parseExtractionReview({ violations: [entry], editorialNotes: [] }, units, claims, 100);
  assert.deepEqual(parse(finding).findings[0]!.unitIds, ['u1']);
  assert.deepEqual(parse({ code: 'coverage', message: 'Unanchored old review.' }).findings[0]!.unitIds, ['u1', 'u2']);
  for (const override of [{ unitId: 'unknown' }, { inputQuote: 'Invented quote' }, { claimIds: ['c2'] }, { claimIds: ['c1', 'c1'] }, { claimIds: ['unknown'] }]) assert.throws(() => parse({ ...finding, ...override }));
  assert.throws(() => parse({ code: 'coverage', message: 'Partial anchor.', unitId: 'u1' }));
  assert.equal(parse({ code: 'privacy', message: 'Private information.' }).accepted, false);
});


test('standard ignores empty optional notes and empty explanations of explicit non-violations', () => {
  for (const editorialNotes of [undefined, null, [], ['', '  ', null, ' Полезное замечание. ']]) {
    const result = parseStandardReview({ violations: [
      { code: 'coverage', violation: false, message: '' },
      { code: 'addition', severity: 'editorial', message: '  ' },
      { code: 'distortion', status: 'no_violation' },
    ], editorialNotes }, 100);
    assert.equal(result.accepted, true);
    assert.deepEqual(result.reasons, []);
    assert.deepEqual(result.editorialNotes, Array.isArray(editorialNotes) && editorialNotes.length ? ['Полезное замечание.'] : []);
  }
});

test('blank optional metadata never hides a material violation or a missing violations contract', () => {
  const result = parseStandardReview({ violations: [
    { code: 'privacy', violation: true, severity: 'material', message: 'Опубликованы личные данные.' },
    { code: 'coverage', violation: false, message: '' },
  ], editorialNotes: ['', null] }, 100);
  assert.equal(result.accepted, false);
  assert.deepEqual(result.reasons, ['Опубликованы личные данные.']);
  assert.throws(() => parseStandardReview({ violations: [{ code: 'privacy', violation: true, severity: 'material', message: '' }], editorialNotes: [] }, 100), /непустое message/);
  assert.throws(() => parseStandardReview({ editorialNotes: [] }, 100), /массив/);
});
