import fs from 'fs';
import path from 'path';
import { db } from '../src/db/index.js';

export async function runMigrations() {
  console.log('[Migration] Starting database schema migrations...');
  await db.initDb();

  const migrationsDir = path.resolve(process.cwd(), 'src/db/migrations');
  if (!fs.existsSync(migrationsDir)) {
    console.log('[Migration] No migrations directory found.');
    return;
  }

  const files = fs.readdirSync(migrationsDir)
    .filter(f => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    const filePath = path.join(migrationsDir, file);
    console.log(`[Migration] Running migration: ${file}...`);
    const sql = fs.readFileSync(filePath, 'utf8');

    // Split statements safely by semicolon if needed or run in transaction / blocks
    const statements = sql
      .split(/;\s*$/m)
      .map(s => s.trim())
      .filter(s => s.length > 0);

    for (const stmt of statements) {
      try {
        await db.query(stmt);
      } catch (err: any) {
        if (
          err.code === '42710' || // duplicate_object in real PG
          err.code === '42P07' || // duplicate_table in real PG
          err.message?.includes('already exists')
        ) {
          // Expected for idempotent types/tables
          continue;
        }
        throw new Error(`Migration error in ${file} on statement:\n${stmt}\nError: ${err.message}`);
      }
    }
    console.log(`[Migration] ✓ Applied ${file}`);
  }

  console.log('[Migration] All migrations completed successfully.');
}

if (process.argv[1] && (process.argv[1].endsWith('migrate.ts') || process.argv[1].endsWith('migrate.js'))) {
  runMigrations()
    .then(async () => {
      await db.close().catch(() => {});
      process.exit(0);
    })
    .catch(async (err) => {
      console.error('[Migration Error]', err);
      await db.close().catch(() => {});
      process.exit(1);
    });
}
