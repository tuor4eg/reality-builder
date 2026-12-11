import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import BetterSqlite3 from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';

export function openConfigurationPreview(directory: string) {
  const path = join(directory, 'reality-builder.sqlite');
  let snapshot: Buffer | undefined;
  if (existsSync(path)) {
    const source = new BetterSqlite3(path, { readonly: true, fileMustExist: true });
    try { snapshot = source.serialize(); } finally { source.close(); }
    // SQLite's serialized WAL header references a journal file. The detached,
    // in-memory copy uses rollback journaling; the source bytes are never changed.
    snapshot[18] = 1;
    snapshot[19] = 1;
  }
  const memory = new BetterSqlite3(snapshot ?? ':memory:');
  try {
    memory.pragma('foreign_keys = ON');
    const db = drizzle(memory);
    migrate(db, { migrationsFolder: fileURLToPath(new URL('../../drizzle/', import.meta.url)) });
    return { db, close() { memory.close(); } };
  } catch (error) { memory.close(); throw error; }
}
