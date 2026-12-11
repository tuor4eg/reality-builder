import { readDataDir } from '../config.ts';
import { openDatabase } from './database.ts';

const database = openDatabase(readDataDir(process.env));
database.close();
console.log('SQLite migrations applied');
