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
let sharedTableReady: Promise<void> | null = null;

export class PostgresRateLimitStore implements Store {
  private windowMs = 60_000;

  constructor(private readonly keyPrefix: string) {}

  async init(options: Options): Promise<void> {
    this.windowMs = options.windowMs;
    await this.ensureTable();
  }

  private ensureTable(): Promise<void> {
    if (!sharedTableReady) {
      sharedTableReady = query(CREATE_TABLE_SQL).then(() => undefined);
      // Allow a later retry if table creation failed (e.g. transient DB error).
      sharedTableReady.catch(() => {
        sharedTableReady = null;
      });
    }
    return sharedTableReady;
  }

  private fullKey(key: string): string {
    return `${this.keyPrefix}${key}`;
  }

  private logStoreError(operation: string, error: unknown): void {
    console.error("[RateLimit] Store operation failed", {
      operation,
      keyPrefix: this.keyPrefix,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  async increment(
    key: string
  ): Promise<{ totalHits: number; resetTime: Date | undefined }> {
    try {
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
    } catch (error) {
      this.logStoreError("increment", error);
      throw error;
    }
  }

  async get(
    key: string
  ): Promise<{ totalHits: number; resetTime: Date | undefined } | undefined> {
    try {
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
    } catch (error) {
      this.logStoreError("get", error);
      throw error;
    }
  }

  async decrement(key: string): Promise<void> {
    try {
      await this.ensureTable();
      await query(
        `UPDATE rate_limit_counters
         SET total_hits = GREATEST(total_hits - 1, 0), updated_at = NOW()
         WHERE key = $1 AND reset_time > NOW()`,
        [this.fullKey(key)]
      );
    } catch (error) {
      this.logStoreError("decrement", error);
      throw error;
    }
  }

  async resetKey(key: string): Promise<void> {
    try {
      await this.ensureTable();
      await query(`DELETE FROM rate_limit_counters WHERE key = $1`, [
        this.fullKey(key),
      ]);
    } catch (error) {
      this.logStoreError("resetKey", error);
      throw error;
    }
  }

  async resetAll(): Promise<void> {
    try {
      await this.ensureTable();
      await query(`DELETE FROM rate_limit_counters WHERE key LIKE $1`, [
        `${this.keyPrefix}%`,
      ]);
    } catch (error) {
      this.logStoreError("resetAll", error);
      throw error;
    }
  }
}

const DEFAULT_RATE_LIMIT_CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // 1 hour

function rateLimitCleanupIntervalMs(): number {
  const raw = Number.parseInt(
    process.env.RATE_LIMIT_CLEANUP_INTERVAL_MS ?? "",
    10
  );
  if (!Number.isFinite(raw)) return DEFAULT_RATE_LIMIT_CLEANUP_INTERVAL_MS;
  return Math.max(60_000, raw);
}

let cleanupTimer: NodeJS.Timeout | null = null;
let cleanupRunning = false;

/**
 * Deletes rate-limit counter rows whose window expired more than 24 hours ago.
 * Prevents overlapping executions and logs errors without crashing the server.
 */
export async function cleanupExpiredRateLimitCountersOnce(): Promise<number> {
  if (cleanupRunning) {
    return 0;
  }
  cleanupRunning = true;
  try {
    const result = await query(
      `DELETE FROM rate_limit_counters
       WHERE reset_time < NOW() - INTERVAL '24 hours'`
    );
    const deletedCount = result.rowCount ?? 0;
    if (deletedCount > 0) {
      console.info("[RateLimit] Pruned expired rate-limit counters", {
        deletedCount,
      });
    }
    return deletedCount;
  } catch (error) {
    console.error("[RateLimit] Expired counter cleanup failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return 0;
  } finally {
    cleanupRunning = false;
  }
}

export function startRateLimitCleanupJob(): void {
  if (cleanupTimer) return;
  const intervalMs = rateLimitCleanupIntervalMs();
  cleanupTimer = setInterval(() => {
    void cleanupExpiredRateLimitCountersOnce();
  }, intervalMs);
  cleanupTimer.unref?.();

  void cleanupExpiredRateLimitCountersOnce();
  console.log(
    `Rate-limit counter cleanup scheduled every ${intervalMs}ms`
  );
}

export function stopRateLimitCleanupJob(): void {
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
}
