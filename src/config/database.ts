import { Pool, PoolClient, QueryResult, QueryResultRow } from "pg";
import config from "./index";

// Prisma Postgres / Neon require TLS. pg only enables SSL when the
// connection string carries sslmode=... (or PGSSLMODE is set). When
// neither is present we enable TLS explicitly so the pool never silently
// falls back to plaintext against an SSL-only endpoint.
const connectionStringHasSslMode = /sslmode=/i.test(config.databaseUrl);
const sslConfig = connectionStringHasSslMode
  ? undefined
  : { rejectUnauthorized: true };

export const pool = new Pool({
  connectionString: config.databaseUrl,
  max: 15,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  statement_timeout: 5000,
  ssl: sslConfig,
});

pool.on("error", (error) => {
  console.error("Unexpected PostgreSQL pool error:", error);
});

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
  try {
    await client.query("BEGIN");
    const result = await callback(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function testDatabaseConnection(): Promise<void> {
  try {
    await pool.query("SELECT 1");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("Database connection test failed:", message);
    throw error;
  }
}

export async function closeDatabasePool(): Promise<void> {
  await pool.end();
}
