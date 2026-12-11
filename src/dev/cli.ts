import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { cleanFixtures, createFixtures, fixtureRoot } from './fixtures.ts';
import { sizes } from './dataset.ts';
import type { Size } from './dataset.ts';

try {
  if (process.env.NODE_ENV === 'production') throw new Error('Инструмент недоступен в production');
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { size: { type: 'string', default: 'small' }, seed: { type: 'string', default: 'reality-1' }, mode: { type: 'string', default: 'closed' }, run: { type: 'string' } },
  });
  const action = positionals[0];
  if (positionals.length !== 1) throw new Error('Команды: create или clean');
  const root = resolve(fixtureRoot);
  if (action === 'create') {
    if (!Object.hasOwn(sizes, values.size!) || !['closed', 'quick'].includes(values.mode!)) throw new Error('Размер: small|medium|large; режим: closed|quick');
    const result = await createFixtures(root, { size: values.size as Size, seed: values.seed!, mode: values.mode as 'closed' | 'quick' });
    console.log(`Создан набор ${result.run}\nDATA_DIR=${result.directory}\nОтчёт: ${result.directory}/report.json\nLLM и транспорты не запускались. Обработка включается администратором отдельно.`);
  } else if (action === 'clean' && values.run) {
    cleanFixtures(root, values.run);
    console.log('Тестовый набор удалён.');
  } else throw new Error('Используйте create или clean --run UUID');
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Ошибка генератора');
  process.exitCode = 1;
}
