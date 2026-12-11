export interface DirectionFlags {
  telegram: boolean;
  vk: boolean;
  channels: boolean;
}
export interface MailingPolicy {
  announcement: DirectionFlags;
  stageOpen: DirectionFlags;
  stageResult: DirectionFlags;
  finalResult: DirectionFlags;
}
export type TemplateKey = 'announcement' | 'stage_open' | 'stage_digest' | 'stage_result' | 'final_result';
export interface MailingTemplate {
  key: TemplateKey;
  body: string;
  actionLabel: string;
  resultLabel: string;
}

export const templateVariables: readonly { key: string; label: string }[] = [
  { key: 'eventTitle', label: 'Название события' },
  { key: 'eventDescription', label: 'Описание события' },
  { key: 'stageTitle', label: 'Название этапа, о котором сообщение' },
  { key: 'stageTask', label: 'Текст задания' },
  { key: 'stageDescription', label: 'Описание этапа' },
  { key: 'stageExample', label: 'Пример ответа' },
  { key: 'closesAt', label: 'Локальное время закрытия этапа' },
  { key: 'previousStageTitle', label: 'Название предыдущего этапа' },
  { key: 'shortResult', label: 'Краткий опубликованный результат' },
  { key: 'eventUrl', label: 'Ссылка на публичную страницу события' },
  { key: 'resultUrl', label: 'Ссылка на полный результат' },
];

const flags = (): DirectionFlags => ({ telegram: false, vk: false, channels: false });
export function emptyPolicy(): MailingPolicy {
  return { announcement: flags(), stageOpen: flags(), stageResult: flags(), finalResult: flags() };
}
export function normalizePolicy(value: unknown): MailingPolicy {
  const fallback = emptyPolicy();
  if (!value || typeof value !== 'object') return fallback;
  const source = value as Partial<Record<keyof MailingPolicy, Partial<DirectionFlags>>>;
  const group = (key: keyof MailingPolicy): DirectionFlags => ({
    telegram: source[key]?.telegram === true,
    vk: source[key]?.vk === true,
    channels: source[key]?.channels === true,
  });
  return { announcement: group('announcement'), stageOpen: group('stageOpen'), stageResult: group('stageResult'), finalResult: group('finalResult') };
}
export function policyEnabled(flags: DirectionFlags) {
  return flags.telegram || flags.vk || flags.channels;
}

export const defaultTemplates: readonly MailingTemplate[] = [
  { key: 'announcement', actionLabel: 'Участвовать', resultLabel: '', body: '{eventTitle}\n\n{eventDescription}\n\n{eventUrl}' },
  { key: 'stage_open', actionLabel: 'К заданию', resultLabel: '', body: '{eventTitle}\n\n{stageTitle}\n{stageTask}\n\nЗадание открыто до {closesAt}.\n\n{eventUrl}' },
  { key: 'stage_digest', actionLabel: 'К заданию', resultLabel: 'Полный результат', body: '{eventTitle}\n\nРезультат этапа «{previousStageTitle}»\n{shortResult}\n\nНовое задание: {stageTitle}\n{stageTask}\n\nЗадание открыто до {closesAt}.\n\n{eventUrl}' },
  { key: 'stage_result', actionLabel: '', resultLabel: 'Полный результат', body: '{eventTitle}\n\nРезультат этапа «{stageTitle}»\n{shortResult}\n\n{resultUrl}' },
  { key: 'final_result', actionLabel: '', resultLabel: 'Открыть итог', body: '{eventTitle}\n\nИтог события\n{shortResult}\n\n{eventUrl}' },
];

export function renderTemplate(body: string, values: Readonly<Record<string, string>>) {
  const text = body.replace(/\{([a-zA-Z]+)\}/g, (match, key: string) => key in values ? values[key] ?? '' : match);
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
