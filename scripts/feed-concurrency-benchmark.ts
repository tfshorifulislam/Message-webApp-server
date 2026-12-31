/**
 * Reproducible Feed Concurrency & Resource Benchmark (20 / 50 / 100 concurrent requests).
 *
 * Seeds 100 distinct test users (so 20/50/100 concurrency at 2x volume stays
 * well under the 60 req/min/user rate limit) and measures:
 *   - SQL queries per GET /api/feed request (initial & paginated)
 *   - DB query execution time vs total HTTP latency (p50, p95, p99)
 *   - pg.Pool peak totalCount & peak waitingCount
 *   - Peak RSS, peak heapUsed, and Node.js CPU usage
 *   - Successes, 429s, errors, and timeouts
 *
 * Usage:
 *   npx tsx scripts/feed-concurrency-benchmark.ts
 */

import "dotenv/config";
import express from "express";
import http from "http";
import { performance } from "perf_hooks";
import { closeDatabasePool, pool } from "../src/config/database";
import { errorHandler } from "../src/middleware/error.middleware";
import feedRoutes from "../src/modules/feed/feed.routes";
import { signAuthToken } from "../src/utils/jwt";

const REQUEST_TIMEOUT_MS = 20_000;
const USER_COUNT = 100;

interface SeedUser {
  id: string;
  email: string;
  username: string;
  token: string;
}

interface BenchResult {
  concurrency: number;
  requests: number;
  ok: number;
  rateLimited429: number;
  errors: number;
  timeouts: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  avgDbExecMs: number;
  peakPoolTotal: number;
  peakPoolWaiting: number;
  peakHeapMb: number;
  peakRssMb: number;
  cpuMs: number;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)
  );
  return Number(sorted[idx].toFixed(2));
}

async function timedHttp(
  baseUrl: string,
  path: string,
  token: string
): Promise<{ status: number; durationMs: number; timedOut: boolean; body: unknown }> {
  const start = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/api${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    const body = await res.json().catch(() => null);
    return { status: res.status, durationMs: performance.now() - start, timedOut: false, body };
  } catch {
    return { status: 0, durationMs: performance.now() - start, timedOut: true, body: null };
  } finally {
    clearTimeout(timer);
  }
}

async function runFeedBatch(
  baseUrl: string,
  users: SeedUser[],
  concurrency: number,
  totalRequests: number
): Promise<BenchResult> {
  const latencies: number[] = [];
  let ok = 0;
  let rateLimited429 = 0;
  let errors = 0;
  let timeouts = 0;
  let peakPoolTotal = pool.totalCount;
  let peakPoolWaiting = pool.waitingCount;
  let peakHeapBytes = process.memoryUsage().heapUsed;
  let peakRssBytes = process.memoryUsage().rss;

  const origQuery = pool.query.bind(pool);
  let totalDbExecMs = 0;
  (pool as unknown as { query: typeof pool.query }).query = ((...args: Parameters<typeof pool.query>) => {
    const t0 = performance.now();
    const res = origQuery(...args) as Promise<unknown>;
    if (res && typeof res.then === "function") {
      return res.then(
        (val) => {
          totalDbExecMs += performance.now() - t0;
          return val;
        },
        (err) => {
          totalDbExecMs += performance.now() - t0;
          throw err;
        }
      );
    }
    return res;
  }) as typeof pool.query;

  const sampler = setInterval(() => {
    if (pool.totalCount > peakPoolTotal) peakPoolTotal = pool.totalCount;
    if (pool.waitingCount > peakPoolWaiting) peakPoolWaiting = pool.waitingCount;
    const mem = process.memoryUsage();
    if (mem.heapUsed > peakHeapBytes) peakHeapBytes = mem.heapUsed;
    if (mem.rss > peakRssBytes) peakRssBytes = mem.rss;
  }, 10);

  const cpuBefore = process.cpuUsage();

  let cursor = 0;
  try {
    const workers = Array.from({ length: concurrency }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= totalRequests) break;
        const u = users[idx % users.length];
        const r = await timedHttp(baseUrl, "/feed?limit=10", u.token);
        latencies.push(r.durationMs);
        if (r.timedOut) timeouts += 1;
        else if (r.status === 429) rateLimited429 += 1;
        else if (r.status >= 200 && r.status < 300) ok += 1;
        else errors += 1;
      }
    });

    await Promise.all(workers);
  } finally {
    clearInterval(sampler);
    (pool as unknown as { query: typeof pool.query }).query = origQuery;
  }

  const cpuDiff = process.cpuUsage(cpuBefore);
  const sorted = [...latencies].sort((a, b) => a - b);

  return {
    concurrency,
    requests: totalRequests,
    ok,
    rateLimited429,
    errors,
    timeouts,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    avgDbExecMs: Number((totalDbExecMs / Math.max(1, totalRequests)).toFixed(2)),
    peakPoolTotal,
    peakPoolWaiting,
    peakHeapMb: Number((peakHeapBytes / (1024 * 1024)).toFixed(2)),
    peakRssMb: Number((peakRssBytes / (1024 * 1024)).toFixed(2)),
    cpuMs: Number(((cpuDiff.user + cpuDiff.system) / 1000).toFixed(2)),
  };
}

async function main() {
  const benchApp = express();
  benchApp.use(express.json());
  benchApp.use("/api/feed", feedRoutes);
  benchApp.use(errorHandler);
  const server = http.createServer(benchApp);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const runId = `fcb${Date.now()}`;
  const createdUserIds: string[] = [];
  const createdSpaceIds: string[] = [];

  try {
    // Bulk-insert 100 distinct users in 1 query
    const googleIds = Array.from({ length: USER_COUNT }, (_, i) => `g_${runId}_${i}`);
    const emails = Array.from({ length: USER_COUNT }, (_, i) => `${runId}_u${i}@test.local`);
    const names = Array.from({ length: USER_COUNT }, (_, i) => `Bench User ${i}`);
    const usernames = Array.from({ length: USER_COUNT }, (_, i) => `${runId}_u${i}`);

    const userRes = await pool.query<{ id: string; email: string; username: string }>(
      `INSERT INTO users (google_id, email, name, username, is_active)
       SELECT g, e, n, u, TRUE
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS t(g, e, n, u)
       RETURNING id, email, username`,
      [googleIds, emails, names, usernames]
    );

    const users: SeedUser[] = userRes.rows.map((row) => {
      createdUserIds.push(row.id);
      return {
        id: row.id,
        email: row.email,
        username: row.username,
        token: signAuthToken({ sub: row.id, email: row.email }),
      };
    });

    const spRes = await pool.query<{ id: string }>(
      `INSERT INTO spaces (name, normalized_name, creator_id) VALUES ($1, $2, $3) RETURNING id`,
      [`Bench Space ${runId}`, `bench space ${runId}`, users[0].id]
    );
    createdSpaceIds.push(spRes.rows[0].id);

    await pool.query(
      `INSERT INTO user_follows (follower_id, following_id)
       SELECT id, $1::uuid FROM unnest($2::uuid[]) AS t(id)
       ON CONFLICT DO NOTHING`,
      [users[0].id, createdUserIds.slice(1)]
    );
    await pool.query(
      `INSERT INTO space_memberships (space_id, user_id)
       SELECT $1::uuid, id FROM unnest($2::uuid[]) AS t(id)
       ON CONFLICT DO NOTHING`,
      [spRes.rows[0].id, createdUserIds.slice(1)]
    );
    await pool.query(
      `INSERT INTO user_statuses (user_id, space_id, type, text_content, visibility)
       SELECT $1::uuid, CASE WHEN g % 2 = 0 THEN $2::uuid ELSE NULL END, 'text', 'Bench post ' || g || ' ' || $3, 'public'
       FROM generate_series(1, 20) AS g`,
      [users[0].id, spRes.rows[0].id, runId]
    );

    // Single-request SQL count & DB time probe
    const origQuery = pool.query.bind(pool);
    let sqlCount = 0;
    let dbExecMs = 0;
    (pool as unknown as { query: typeof pool.query }).query = ((...args: Parameters<typeof pool.query>) => {
      sqlCount += 1;
      const t0 = performance.now();
      const res = origQuery(...args) as Promise<unknown>;
      if (res && typeof res.then === "function") {
        return res.then((val) => {
          dbExecMs += performance.now() - t0;
          return val;
        });
      }
      return res;
    }) as typeof pool.query;

    const initialProbe = await timedHttp(baseUrl, "/feed?limit=10", users[1].token);
    const initSql = sqlCount;
    const initDbMs = Number(dbExecMs.toFixed(2));
    const nextCursor = (initialProbe.body as { data?: { nextCursor?: string } })?.data?.nextCursor;

    sqlCount = 0;
    dbExecMs = 0;
    let pageSql = 0;
    let pageDbMs = 0;
    let pageTotalMs = 0;
    if (nextCursor) {
      const pProbe = await timedHttp(baseUrl, `/feed?limit=10&cursor=${encodeURIComponent(nextCursor)}`, users[1].token);
      pageSql = sqlCount;
      pageDbMs = Number(dbExecMs.toFixed(2));
      pageTotalMs = Number(pProbe.durationMs.toFixed(2));
    }
    (pool as unknown as { query: typeof pool.query }).query = origQuery;

    console.log("\n=== SINGLE-REQUEST PROBE ===");
    console.table([
      { phase: "Initial GET /api/feed", sqlCount: initSql, dbExecMs: initDbMs, totalMs: Number(initialProbe.durationMs.toFixed(2)) },
      { phase: "Paginated GET /api/feed", sqlCount: pageSql, dbExecMs: pageDbMs, totalMs: pageTotalMs },
    ]);

    const results: BenchResult[] = [];
    for (const c of [20, 50, 100]) {
      results.push(await runFeedBatch(baseUrl, users, c, c * 2));
    }
    console.log(
      `\n=== FEED CONCURRENCY BENCHMARK (100 distinct users, poolMax=${pool.options.max ?? 15}, feedSlots=${process.env.FEED_MAX_CONCURRENT_REQUESTS ?? "default"}) ===`
    );
    console.table(results);
  } finally {
    if (createdSpaceIds.length > 0) {
      await pool.query("DELETE FROM spaces WHERE id = ANY($1::uuid[])", [createdSpaceIds]).catch(() => {});
    }
    if (createdUserIds.length > 0) {
      await pool.query("DELETE FROM rate_limit_counters WHERE key LIKE ANY($1::text[])", [createdUserIds.map((id) => `%${id}%`)]).catch(() => {});
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUserIds]).catch(() => {});
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDatabasePool();
  }
}

main().catch(async (err) => {
  console.error("Benchmark failed:", err);
  await closeDatabasePool().catch(() => {});
  process.exit(1);
});
