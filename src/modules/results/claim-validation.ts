import { array, ensure, record, text } from './validation.ts';
import type { ClaimAssessment, EvidenceCitation, EvidenceText, GroundedClaim, TextUnit } from './types.ts';

export function parseClaimExtraction(raw: unknown, units: TextUnit[], prefix: string, maximum: number) {
  const value = record(raw);
  ensure(Array.isArray(value.claims) && Array.isArray(value.nonFactualUnitIds), 'Обновите стандартный промпт aggregation: требуется формат утверждений с unitId и quote');
  const allowed = new Map(units.map((unit) => [unit.id, unit]));
  const localIds = new Set<string>();
  const claims: GroundedClaim[] = array(value.claims, maximum).map((entry, index) => {
    const row = record(entry);
    const id = text(row.id);
    ensure(!localIds.has(id), 'Повторяющийся ID утверждения');
    localIds.add(id);
    const unitId = text(row.unitId);
    const unit = allowed.get(unitId);
    const quote = text(row.quote);
    ensure(unit && unit.text.includes(quote), 'Цитата утверждения отсутствует в исходном тексте');
    return { id: prefix + '-' + index, unitId, text: text(row.text), quote };
  });
  const nonFactualUnitIds = array(value.nonFactualUnitIds, units.length).map(text);
  ensure(new Set(nonFactualUnitIds).size === nonFactualUnitIds.length && nonFactualUnitIds.every((id) => allowed.has(id)), 'Некорректные ссылки на тексты без утверждений');
  const covered = new Set(claims.map((claim) => claim.unitId));
  ensure(nonFactualUnitIds.every((id) => !covered.has(id)), 'Текст одновременно помечен как содержащий и не содержащий утверждения');
  ensure(units.every((unit) => covered.has(unit.id) || nonFactualUnitIds.includes(unit.id)), 'Выделение утверждений пропустило исходный текст');
  return { claims, nonFactualUnitIds };
}

function citations(raw: unknown, evidence: EvidenceText[], claim: GroundedClaim, maximum: number): EvidenceCitation[] {
  const allowed = new Map(evidence.map((entry) => [entry.id, entry.text]));
  const seen = new Set<string>();
  return array(raw, maximum).map((entry) => {
    const row = record(entry);
    const evidenceId = text(row.evidenceId);
    const quote = text(row.quote);
    ensure(allowed.get(evidenceId)?.includes(quote), 'Цитата доказательства отсутствует в переданном источнике');
    ensure(!claim.allowedEvidenceIds || claim.allowedEvidenceIds.includes(evidenceId), 'Доказательство не связано с проверяемым пунктом');
    const key = JSON.stringify([evidenceId, quote]);
    ensure(!seen.has(key), 'Повторяющаяся цитата доказательства');
    seen.add(key);
    return { evidenceId, quote };
  });
}

export function parseClaimEvidence(raw: unknown, claims: GroundedClaim[], evidence: EvidenceText[], maximum: number) {
  const allowed = new Map(claims.map((claim) => [claim.id, claim]));
  const seen = new Set<string>();
  const matches = array(record(raw).matches, claims.length).map((entry) => {
    const row = record(entry);
    const claimId = text(row.claimId);
    const claim = allowed.get(claimId);
    ensure(claim && !seen.has(claimId), 'Неизвестный или повторный ID утверждения при поиске доказательств');
    seen.add(claimId);
    return { claimId, citations: citations(row.citations, evidence, claim, maximum) };
  });
  ensure(seen.size === claims.length, 'Поиск доказательств пропустил утверждение');
  return matches;
}

export function parseClaimAssessments(raw: unknown, claims: GroundedClaim[], evidence: EvidenceText[], maximum: number): ClaimAssessment[] {
  const allowed = new Map(claims.map((claim) => [claim.id, claim]));
  const seen = new Set<string>();
  const response = record(raw);
  ensure(!('accepted' in response) && !('reasons' in response), 'Свободный вердикт не заменяет оценку утверждений');
  ensure(Array.isArray(response.assessments), 'Обновите стандартный промпт result_review: требуется оценка утверждений с цитатами');
  const assessments = array(response.assessments, claims.length).map((entry): ClaimAssessment => {
    const row = record(entry);
    ensure(!('accepted' in row) && !('reasons' in row), 'Свободный вердикт не заменяет оценку утверждения');
    const claimId = text(row.claimId);
    const claim = allowed.get(claimId);
    ensure(claim && !seen.has(claimId), 'Неизвестный или повторный ID проверенного утверждения');
    seen.add(claimId);
    ensure(row.status === 'supported' || row.status === 'contradicted' || row.status === 'insufficient', 'Неизвестный статус утверждения');
    const quotes = citations(row.citations, evidence, claim, maximum);
    ensure(row.status === 'insufficient' || quotes.length > 0, 'Вердикт утверждения не подкреплён цитатой');
    return { claim, status: row.status, citations: quotes, reason: text(row.reason),
      editorialNotes: array(row.editorialNotes, maximum).map(text) };
  });
  ensure(seen.size === claims.length, 'Проверка пропустила утверждение');
  return assessments;
}

export function parseCoverageReview(raw: unknown, maximum: number) {
  const value = record(raw);
  ensure(!('accepted' in value) && !('reasons' in value), 'Свободный вердикт не заменяет проверку нарушений');
  ensure(Array.isArray(value.violations) && Array.isArray(value.editorialNotes), 'Обновите стандартный промпт result_review: требуется раздельный список нарушений и редакторских замечаний');
  // A legacy free-form accepted/reasons verdict is not a substitute for this contract.
  const violations = array(value.violations, maximum).map((entry) => {
    const row = record(entry);
    ensure(['coverage', 'link', 'privacy', 'unsafe'].includes(String(row.code)), 'Неизвестный тип блокирующего нарушения');
    return { code: String(row.code), message: text(row.message) };
  });
  return { accepted: violations.length === 0, reasons: violations.map((violation) => violation.message),
    editorialNotes: array(value.editorialNotes, maximum).map(text), raw: value };
}

export function parseFullCoverageReview(raw: unknown, meanings: { id: string; text: string }[], items: { id: string; text: string }[], maximum: number) {
  const parsed = parseCoverageReview(raw, maximum);
  const findings = array(parsed.raw.violations, maximum).map((entry) => {
    const row = record(entry);
    if (row.code !== 'coverage' && row.code !== 'link') return { code: String(row.code), message: text(row.message) };
    ensure(typeof row.meaningId === 'string' && typeof row.inputQuote === 'string', 'Замечание о покрытии требует meaningId и точную inputQuote. Обновите стандартный промпт result_review');
    const meaningId = text(row.meaningId);
    const inputQuote = text(row.inputQuote);
    ensure(meanings.find((meaning) => meaning.id === meaningId)?.text.includes(inputQuote),
      'Замечание о покрытии требует meaningId и точную inputQuote. Обновите стандартный промпт result_review');
    ensure(row.itemId === null || typeof row.itemId === 'string', 'Замечание требует itemId или null');
    ensure(row.resultQuote === null || typeof row.resultQuote === 'string', 'Замечание требует resultQuote или null');
    if (row.itemId === null) ensure(row.resultQuote === null, 'Цитата результата без пункта');
    else {
      const item = items.find((item) => item.id === row.itemId);
      ensure(item, 'Пункт замечания отсутствует в результате');
      if (row.resultQuote !== null) ensure(item.text.includes(text(row.resultQuote)), 'Цитата замечания отсутствует в результате');
    }
    return { code: String(row.code), message: text(row.message), meaningId, inputQuote };
  });
  return { ...parsed, findings };
}

export function parseExtractionReview(raw: unknown, units: TextUnit[], claims: GroundedClaim[], maximum: number) {
  const parsed = parseCoverageReview(raw, maximum);
  const findings = array(parsed.raw.violations, maximum).map((entry) => {
    const row = record(entry);
    const base = { code: String(row.code), message: text(row.message) };
    if (row.code !== 'coverage' && row.code !== 'link') return { ...base, unitIds: [] as string[] };
    // Saved reviews predate anchors. Never trust their prose to select a subset:
    // independently audit every unit in that exact request instead.
    if (row.unitId === undefined && row.inputQuote === undefined && row.claimIds === undefined) {
      return { ...base, unitIds: units.map((unit) => unit.id) };
    }
    const unitId = text(row.unitId);
    const unit = units.find((input) => input.id === unitId);
    ensure(unit?.text.includes(text(row.inputQuote)), 'Цитата замечания отсутствует в проверяемом тексте');
    const ids = array(row.claimIds, claims.length).map(text);
    ensure(new Set(ids).size === ids.length && ids.every((id) => claims.some((claim) => claim.id === id && claim.unitId === unitId)),
      'Замечание ссылается на неизвестное или чужое утверждение');
    return { ...base, unitIds: [unitId] };
  });
  return { ...parsed, findings };
}

export function parseEditorialNotes(raw: unknown, maximum: number): string[] {
  if (raw === undefined || raw === null) return [];
  return array(raw, maximum).flatMap((note) => {
    if (note === null) return [];
    ensure(typeof note === 'string', 'Редакторские замечания должны быть строками');
    const value = note.trim();
    return value ? [value] : [];
  });
}

export function parseStandardReview(raw: unknown, maximum: number) {
  const value = record(raw);
  const notes = parseEditorialNotes(value.editorialNotes, maximum);
  const violations = array(value.violations, maximum).filter(entry => {
    const row = record(entry);
    if (row.violation === false || row.severity === 'editorial' || row.status === 'no_violation') {
      // An explicit non-violation does not require an explanatory message.
      if (typeof row.message === 'string' && row.message.trim()) notes.push(row.message.trim());
      return false;
    }
    ensure(row.violation === true && row.severity === 'material', 'Блокирующее замечание требует violation=true и severity=material');
    ensure(['coverage', 'link', 'privacy', 'unsafe', 'distortion', 'addition'].includes(String(row.code)), 'Неизвестный тип нарушения');
    ensure(typeof row.message === 'string' && row.message.trim().length > 0, 'Существенное нарушение должно содержать непустое message');
    return true;
  });
  return { accepted: violations.length === 0, reasons: violations.map(entry => text(record(entry).message)), editorialNotes: notes, raw: value };
}
