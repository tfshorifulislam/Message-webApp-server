import fs from "fs";
import path from "path";
import { closeDatabasePool, pool } from "../config/database";

// Historical duplicate numeric prefixes (022, 024, 038, 039) were already
// applied to production databases under their original filenames. Keeping their
// filenames preserves `schema_migrations.version` compatibility; all new
// migrations (>= 042) must use strictly unique sequential prefixes.
const LEGACY_DUPLICATE_PREFIXES = new Set([22, 24, 38, 39]);

export function parseMigrationPrefix(filename: string): number {
  const match = /^(\d+)_/.exec(filename);
  if (!match) {
    throw new Error(
      `Invalid migration filename "${filename}": must start with numeric prefix (e.g. 042_description.sql)`
    );
  }
  return Number(match[1]);
}

export function getOrderedMigrationFiles(migrationsDir: string): string[] {
  const files = fs
    .readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort((a, b) => {
      const numDiff = parseMigrationPrefix(a) - parseMigrationPrefix(b);
      return numDiff !== 0 ? numDiff : a.localeCompare(b);
    });

  const seenPrefixes = new Map<number, string>();
  for (const file of files) {
    const prefix = parseMigrationPrefix(file);
    const existing = seenPrefixes.get(prefix);
    if (existing && !LEGACY_DUPLICATE_PREFIXES.has(prefix)) {
      throw new Error(
        `Duplicate migration prefix ${prefix}: "${existing}" and "${file}"`
      );
    }
    if (!existing) {
      seenPrefixes.set(prefix, file);
    }
  }

  return files;
}

export async function runMigrations(): Promise<string[]> {
  const migrationsDir = path.join(process.cwd(), "database", "migrations");
  const files = getOrderedMigrationFiles(migrationsDir);
  const applied: string[] = [];

  await pool.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(255) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  for (const file of files) {
    const existing = await pool.query<{ version: string }>(
      "SELECT version FROM schema_migrations WHERE version = $1",
      [file]
    );

    if (existing.rowCount && existing.rowCount > 0) {
      continue;
    }

    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf-8");
    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query(
        "INSERT INTO schema_migrations (version) VALUES ($1)",
        [file]
      );
      await client.query("COMMIT");
      applied.push(file);
      console.log(`Applied migration: ${file}`);
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  return applied;
}

if (require.main === module) {
  runMigrations()
    .then(async () => {
      console.log("All database migrations applied successfully.");
      await closeDatabasePool();
      process.exit(0);
    })
    .catch(async (error) => {
      console.error("Database migration failed:", error);
      await closeDatabasePool();
      process.exit(1);
    });
}
