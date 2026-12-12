import { maximumConfigurationBytes } from '../modules/images/processing.ts';
import { parseArgs } from 'node:util';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { openConfigurationPreview } from './preview.ts';
import { openDatabase } from '../db/database.ts';
import { readDataDir } from '../config.ts';
import { localTime } from '../modules/events/time.ts';
import { importEventConfiguration, parseEventConfiguration } from './import.ts';

try {
  const { values, positionals } = parseArgs({ options: {
    config: { type: 'string', default: 'events/2027-community-edition.json' },
    'data-dir': { type: 'string' }, apply: { type: 'boolean', default: false }, 'dry-run': { type: 'boolean', default: false },
  } });
  if (positionals.length || values.apply && values['dry-run']) throw new Error('Используйте --dry-run (по умолчанию) или --apply');
  if (statSync(resolve(values.config!)).size > maximumConfigurationBytes) throw new Error('Конфигурация должна быть не более 40 МиБ');
  const config = parseEventConfiguration(JSON.parse(readFileSync(resolve(values.config!), 'utf8')));
  const directory = values['data-dir'] ? resolve(values['data-dir']) : readDataDir(process.env);
  const connection = values.apply ? openDatabase(directory) : openConfigurationPreview(directory);
  try {
    const report = await importEventConfiguration(connection.db, config);
    console.log(values.apply ? 'Изменения сохранены.' : 'Предпросмотр: БД не изменена.');
    console.log('DATA_DIR=' + directory);
    console.log('Событие: ' + config.event.title + ' · /admin/events/' + report.eventId);
    console.log(report.changes.length ? report.changes.map((change) => '- ' + change).join('\n') : 'Изменений нет.');
    for (const stage of report.stages) console.log(`${stage.position}. ${stage.title}: ${localTime(stage.opensAt, config.event.timezone)} → ${localTime(stage.closesAt, config.event.timezone)} (${config.event.timezone}); UTC ${new Date(stage.opensAt).toISOString()} → ${new Date(stage.closesAt).toISOString()}; лимит ${stage.maxLength}`);
    console.log('Финальная публикация: ' + config.event.publicationAt + ' (' + config.event.timezone + ')');
    for (const warning of report.warnings) console.log(warning);
  } finally { connection.close(); }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Ошибка импорта конфигурации');
  process.exitCode = 1;
}
