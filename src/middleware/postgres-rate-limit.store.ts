import type { Options, Store } from "express-rate-limit";
import { query } from "../config/database";

const CREATE_TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS rate_limit_counters (
    key TEXT PRIMARY KEY,
    total_hits INTEGER NOT NULL,
    reset_time TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_rate_limit_counters_reset_time
    ON rate_limit_counters (reset_time);
`;

/**
 * PostgreSQL-backed `express-rate-limit` store.
 *
 * Unlike the default in-memory store, counters live in the shared database,
 * so every server instance (e.g. Vercel serverless functions) enforces the
 * same fixed-window counts per key. Each instance uses a key prefix so
 * different limiters (e.g. hourly vs weekly) never share rows.
 *
 * Increments are a single atomic upsert: if the stored window has expired,
 * the counter resets to 1 with a fresh window; otherwise it increments
 * without moving the window end (fixed-window semantics, matching
 * express-rate-limit's MemoryStore).
 *
 * The table is also created by migration 019; the lazy CREATE TABLE IF NOT
 * EXISTS here keeps the store working on deployments where DB init ran
 * before that migration was applied.
 */
export class PostgresRateLimitStore implements Store {
  private windowMs = 60_000;
  private tableReady: Promise<void> | null = null;

  constructor(private readonly keyPrefix: string) {}

  async init(options: Options): Promise<void> {
    this.windowMs = options.windowMs;
    await this.ensureTable();
  }

  private ensureTable(): Promise<void> {
    if (!this.tableReady) {
      this.tableReady = query(CREATE_TABLE_SQL).then(() => undefined);
      // Allow a later retry if table creation failed (e.g. transient DB error).
      this.tableReady.catch(() => {
        this.tableReady = null;
      });
    }
    return this.tableReady;
  }

  private fullKey(key: string): string {
    return `${this.keyPrefix}${key}`;
  }

  async increment(
    key: string
  ): Promise<{ totalHits: number; resetTime: Date | undefined }> {
    await this.ensureTable();

    const resetTime = new Date(Date.now() + this.windowMs);
    const result = await query<{ total_hits: number; reset_time: Date }>(
      `INSERT INTO rate_limit_counters (key, total_hits, reset_time)
       VALUES ($1, 1, $2)
       ON CONFLICT (key) DO UPDATE SET
         total_hits = CASE
           WHEN rate_limit_counters.reset_time <= NOW()
             THEN 1
           ELSE rate_limit_counters.total_hits + 1
         END,
         reset_time = CASE
           WHEN rate_limit_counters.reset_time <= NOW()
             THEN EXCLUDED.reset_time
           ELSE rate_limit_counters.reset_time
         END,
         updated_at = NOW()
       RETURNING total_hits, reset_time`,
      [this.fullKey(key), resetTime]
    );

    const row = result.rows[0];
    return {
      totalHits: Number(row.total_hits),
      resetTime: new Date(row.reset_time),
    };
  }

  async get(
    key: string
  ): Promise<{ totalHits: number; resetTime: Date | undefined } | undefined> {
    await this.ensureTable();

    const result = await query<{ total_hits: number; reset_time: Date }>(
      `SELECT total_hits, reset_time
       FROM rate_limit_counters
       WHERE key = $1 AND reset_time > NOW()`,
      [this.fullKey(key)]
    );
    const row = result.rows[0];
    if (!row) {
      return undefined;
    }
    return {
      totalHits: Number(row.total_hits),
      resetTime: new Date(row.reset_time),
    };
  }

  async decrement(key: string): Promise<void> {
    await this.ensureTable();
    await query(
      `UPDATE rate_limit_counters
       SET total_hits = GREATEST(total_hits - 1, 0), updated_at = NOW()
       WHERE key = $1 AND reset_time > NOW()`,
      [this.fullKey(key)]
    );
  }

  async resetKey(key: string): Promise<void> {
    await this.ensureTable();
    await query(`DELETE FROM rate_limit_counters WHERE key = $1`, [
      this.fullKey(key),
    ]);
  }

  async resetAll(): Promise<void> {
    await this.ensureTable();
    await query(`DELETE FROM rate_limit_counters WHERE key LIKE $1`, [
      `${this.keyPrefix}%`,
    ]);
  }
}
