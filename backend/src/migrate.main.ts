import { Pool } from 'pg';
import { loadConfig } from './config/app-config';
import { runMigrations } from './database/migrator';

/** One-shot entrypoint: bring the schema up to date, then exit. */
async function main(): Promise<void> {
  const pool = new Pool({ connectionString: loadConfig().databaseUrl, max: 1 });
  try {
    const applied = await runMigrations(pool);
    console.log(applied.length > 0 ? `Applied migrations: ${applied.join(', ')}` : 'Schema already up to date');
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
