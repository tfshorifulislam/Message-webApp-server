import { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import { parse } from "pg-connection-string";
import { messageBatcher } from "../modules/messages/message-batcher";
import config from "./index";

// Determine which environment variable provided the connection string.
const selectedEnvVar = process.env.DATABASE_URL_POOLED
  ? "DATABASE_URL_POOLED"
  : process.env.DATABASE_URL
    ? "DATABASE_URL"
    : "none";

// Prisma Postgres / Neon require TLS. pg only enables SSL when the
// connection string carries sslmode=... (or PGSSLMODE is set). When
// neither is present we enable TLS explicitly so the pool never silently
// falls back to plaintext against an SSL-only endpoint.
const connectionStringHasSslMode = /sslmode=/i.test(config.databaseUrl);
const sslConfig = connectionStringHasSslMode
  ? undefined
  : { rejectUnauthorized: true };

function parsePositiveIntEnv(name: string, fallback: number, max?: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  const rounded = Math.floor(parsed);
  return max !== undefined ? Math.min(rounded, max) : rounded;
}

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: parsePositiveIntEnv("PG_POOL_MAX", 15, 50),
  idleTimeoutMillis: parsePositiveIntEnv("PG_IDLE_TIMEOUT_MS", 30000),
  connectionTimeoutMillis: parsePositiveIntEnv("PG_CONNECTION_TIMEOUT_MS", 10000),
  statement_timeout: parsePositiveIntEnv("PG_STATEMENT_TIMEOUT_MS", 5000),
  ssl: sslConfig,
});

pool.on("error", (error) => {
  console.error("Unexpected PostgreSQL pool error:", error);
});

export function logDatabaseConfig(): void {
  let host = "unknown";
  let port = "unknown";
  let database = "unknown";
  let hasSslMode = false;
  try {
    const parsed = parse(config.databaseUrl);
    host = parsed.host || "unknown";
    port = parsed.port || "5432";
    database = parsed.database || "unknown";
    hasSslMode = /sslmode=/i.test(config.databaseUrl);
  } catch {
    // Ignore parse errors — config may be malformed
  }

  console.log("[DB Config] Selected env var:", selectedEnvVar);
  console.log("[DB Config] Host:", host);
  console.log("[DB Config] Port:", port);
  console.log("[DB Config] Database:", database);
  console.log("[DB Config] SSL enabled:", sslConfig !== undefined || hasSslMode);
  console.log("[DB Config] Connection string has sslmode:", hasSslMode);
  console.log("[DB Config] PGSSLMODE env set:", !!process.env.PGSSLMODE);
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<QueryResult<T>> {
  return pool.query<T>(text, params);
}

export async function withTransaction<T>(
  callback: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  let destroyOnRelease = false;
  try {
    await client.query("BEGIN");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      destroyOnRelease = true;
      console.error("[DB] Rollback failed after transaction error:", rollbackError);
    }
    throw error;
  } finally {
    client.release(destroyOnRelease);
  }
}








export function syncDbClockOffsetFromDbNow(dbNow: Date | string | null | undefined): void {
  if (!dbNow) return;
  const dbMs = dbNow instanceof Date ? dbNow.getTime() : Date.parse(String(dbNow));
  if (Number.isFinite(dbMs)) {
    messageBatcher.setDbClockOffsetMs(dbMs - Date.now());
  }
}

export async function testDatabaseConnection(): Promise<void> {
  try {
    const res = await pool.query<{ db_now: Date }>("SELECT NOW() AS db_now");
    syncDbClockOffsetFromDbNow(res.rows[0]?.db_now);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Database connection test failed:", message);
    // Log additional diagnostic fields without exposing credentials
    if (error instanceof Error) {
      const err = error as Error & {
        code?: string;
        detail?: string;
        hint?: string;
        severity?: string;
      };
      if (err.code) console.error("  Error code:", err.code);
      if (err.detail) console.error("  Detail:", err.detail);
      if (err.hint) console.error("  Hint:", err.hint);
      if (err.severity) console.error("  Severity:", err.severity);
    }
    throw error;
  }
}

export async function closeDatabasePool(): Promise<void> {
  await pool.end();
}
