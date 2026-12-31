/**
 * Mixed-Endpoint Benchmark across core QMeet routes:
 *   - Home Feed (GET /api/feed)
 *   - Reels (GET /api/reels)
 *   - Post creation & retrieval (POST /api/statuses, GET /api/statuses/:id)
 *   - Comments & replies (POST /api/statuses/:id/comments, GET /api/statuses/:id/comments)
 *   - Profiles (GET /api/users/:username)
 *   - Follow / Unfollow (POST /api/follows/:userId, DELETE /api/follows/:userId)
 *   - Notifications (GET /api/notifications)
 *   - Spaces (GET /api/spaces)
 *
 * Usage:
 *   npx tsx scripts/mixed-endpoint-benchmark.ts
 */

import "dotenv/config";
import express from "express";
import http from "http";
import { performance } from "perf_hooks";
import { closeDatabasePool, pool } from "../src/config/database";
import { errorHandler } from "../src/middleware/error.middleware";
import apiRouter from "../src/routes";
import { signAuthToken } from "../src/utils/jwt";

const CONCURRENCY = Math.max(5, Number(process.env.MIXED_CONCURRENCY ?? 30));
const TOTAL_REQUESTS = Math.max(CONCURRENCY, Number(process.env.MIXED_REQUESTS ?? 120));
const REQUEST_TIMEOUT_MS = 15_000;

interface SeedUser {
  id: string;
  email: string;
  username: string;
  token: string;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function timedHttp(
  baseUrl: string,
  path: string,
  opts: { method?: string; token: string; body?: unknown }
): Promise<{ status: number; durationMs: number; timedOut: boolean; body: unknown }> {
  const start = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/api${path}`, {
      method: opts.method ?? "GET",
      headers: {
        Authorization: `Bearer ${opts.token}`,
        ...(opts.body ? { "Content-Type": "application/json" } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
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

async function main() {
  const benchApp = express();
  benchApp.use(express.json({ limit: "100kb" }));
  benchApp.use("/api", apiRouter);
  benchApp.use(errorHandler);
  const server = http.createServer(benchApp);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const runId = `mix${Date.now()}`;
  const createdUserIds: string[] = [];
  const createdSpaceIds: string[] = [];

  try {
    const userCount = 40;
    const googleIds = Array.from({ length: userCount }, (_, i) => `g_${runId}_${i}`);
    const emails = Array.from({ length: userCount }, (_, i) => `${runId}_u${i}@test.local`);
    const names = Array.from({ length: userCount }, (_, i) => `Mixed User ${i}`);
    const usernames = Array.from({ length: userCount }, (_, i) => `${runId}_u${i}`);

    const userRes = await pool.query<{ id: string; email: string; username: string }>(
      `INSERT INTO users (google_id, email, name, username, is_active)
       SELECT g, e, n, u, TRUE
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS t(g, e, n, u)
       RETURNING id, email, username`,
      [googleIds, emails, names, usernames]
    );
    const users: SeedUser[] = userRes.rows.map((r) => {
      createdUserIds.push(r.id);
      return {
        id: r.id,
        email: r.email,
        username: r.username,
        token: signAuthToken({ sub: r.id, email: r.email }),
      };
    });

    const spRes = await pool.query<{ id: string }>(
      `INSERT INTO spaces (name, normalized_name, creator_id) VALUES ($1, $2, $3) RETURNING id`,
      [`Mixed Space ${runId}`, `mixed space ${runId}`, users[0].id]
    );
    createdSpaceIds.push(spRes.rows[0].id);

    const stRes = await pool.query<{ id: string }>(
      `INSERT INTO user_statuses (user_id, space_id, type, text_content, visibility)
       VALUES ($1, $2, 'text', $3, 'public') RETURNING id`,
      [users[0].id, spRes.rows[0].id, `Mixed seed post ${runId}`]
    );
    const seedPostId = stRes.rows[0].id;

    // 1. Single-request SQL counts across all mixed endpoints
    const origQuery = pool.query.bind(pool);
    const probe = async (label: string, fn: () => Promise<number>) => {
      let sqlCount = 0;
      (pool as unknown as { query: typeof pool.query }).query = ((...args: Parameters<typeof pool.query>) => {
        sqlCount += 1;
        return origQuery(...args);
      }) as typeof pool.query;
      const t0 = performance.now();
      try {
        const status = await fn();
        return { endpoint: label, sqlCount, status, ms: Number((performance.now() - t0).toFixed(2)) };
      } finally {
        (pool as unknown as { query: typeof pool.query }).query = origQuery;
      }
    };

    const probes = [
      await probe("GET /api/feed?limit=10", async () => (await timedHttp(baseUrl, "/feed?limit=10", { token: users[1].token })).status),
      await probe("GET /api/reels?limit=10", async () => (await timedHttp(baseUrl, "/reels?limit=10", { token: users[1].token })).status),
      await probe("POST /api/statuses", async () => (await timedHttp(baseUrl, "/statuses", { method: "POST", token: users[1].token, body: { textContent: `Hello ${runId}` } })).status),
      await probe("GET /api/statuses/:id", async () => (await timedHttp(baseUrl, `/statuses/${seedPostId}`, { token: users[1].token })).status),
      await probe("POST /api/posts/:id/comments", async () => (await timedHttp(baseUrl, `/posts/${seedPostId}/comments`, { method: "POST", token: users[1].token, body: { content: "Nice!" } })).status),
      await probe("GET /api/posts/:id/comments", async () => (await timedHttp(baseUrl, `/posts/${seedPostId}/comments?limit=10`, { token: users[1].token })).status),
      await probe("GET /api/users/:username", async () => (await timedHttp(baseUrl, `/users/${users[0].username}`, { token: users[1].token })).status),
      await probe("POST /api/follows/:userId", async () => (await timedHttp(baseUrl, `/follows/${users[0].id}`, { method: "POST", token: users[2].token })).status),
      await probe("DELETE /api/follows/:userId", async () => (await timedHttp(baseUrl, `/follows/${users[0].id}`, { method: "DELETE", token: users[2].token })).status),
      await probe("GET /api/notifications", async () => (await timedHttp(baseUrl, "/notifications?page=1&limit=10", { token: users[0].token })).status),
      await probe("GET /api/spaces", async () => (await timedHttp(baseUrl, "/spaces?q=Mixed&limit=10", { token: users[1].token })).status),
    ];

    console.log("\n=== MIXED-ENDPOINT SQL COUNTS (includes 1 auth query) ===");
    console.table(probes);

    // 2. Concurrent mixed workload
    const perRoute = new Map<string, { latencies: number[]; ok: number; errors: number; timeouts: number; rl429: number }>();
    const record = (name: string, r: { status: number; durationMs: number; timedOut: boolean }) => {
      let bucket = perRoute.get(name);
      if (!bucket) {
        bucket = { latencies: [], ok: 0, errors: 0, timeouts: 0, rl429: 0 };
        perRoute.set(name, bucket);
      }
      bucket.latencies.push(r.durationMs);
      if (r.timedOut) bucket.timeouts += 1;
      else if (r.status === 429) bucket.rl429 += 1;
      else if (r.status >= 200 && r.status < 300) bucket.ok += 1;
      else bucket.errors += 1;
    };

    let peakPoolWaiting = 0;
    let peakHeapMb = 0;
    let peakRssMb = 0;
    const sampler = setInterval(() => {
      if (pool.waitingCount > peakPoolWaiting) peakPoolWaiting = pool.waitingCount;
      const mem = process.memoryUsage();
      peakHeapMb = Math.max(peakHeapMb, mem.heapUsed / (1024 * 1024));
      peakRssMb = Math.max(peakRssMb, mem.rss / (1024 * 1024));
    }, 10);

    let cursor = 0;
    const workers = Array.from({ length: CONCURRENCY }, async () => {
      while (true) {
        const i = cursor++;
        if (i >= TOTAL_REQUESTS) break;
        const u = users[(i % (users.length - 1)) + 1];
        const mod = i % 8;
        if (mod === 0) record("Feed", await timedHttp(baseUrl, "/feed?limit=10", { token: u.token }));
        else if (mod === 1) record("Reels", await timedHttp(baseUrl, "/reels?limit=10", { token: u.token }));
        else if (mod === 2) record("StatusRead", await timedHttp(baseUrl, `/statuses/${seedPostId}`, { token: u.token }));
        else if (mod === 3) record("StatusCreate", await timedHttp(baseUrl, "/statuses", { method: "POST", token: u.token, body: { textContent: `Mix ${runId} ${i}` } }));
        else if (mod === 4) record("CommentCreate", await timedHttp(baseUrl, `/posts/${seedPostId}/comments`, { method: "POST", token: u.token, body: { content: `Reply ${i}` } }));
        else if (mod === 5) record("Profile", await timedHttp(baseUrl, `/users/${users[0].username}`, { token: u.token }));
        else if (mod === 6) record("Notifications", await timedHttp(baseUrl, "/notifications?page=1&limit=10", { token: u.token }));
        else record("Spaces", await timedHttp(baseUrl, "/spaces?q=Mixed&limit=10", { token: u.token }));
      }
    });
    await Promise.all(workers);
    clearInterval(sampler);

    const summary = [...perRoute.entries()].map(([route, b]) => {
      const sorted = [...b.latencies].sort((a, c) => a - c);
      return {
        route,
        count: b.latencies.length,
        ok: b.ok,
        rl429: b.rl429,
        errors: b.errors,
        timeouts: b.timeouts,
        p50Ms: percentile(sorted, 50),
        p95Ms: percentile(sorted, 95),
        p99Ms: percentile(sorted, 99),
      };
    });

    console.log(`\n=== CONCURRENT MIXED WORKLOAD (concurrency=${CONCURRENCY}, requests=${TOTAL_REQUESTS}, poolMax=${pool.options.max ?? 15}) ===`);
    console.table(summary);
    console.log({
      peakPoolWaiting,
      peakHeapMb: Number(peakHeapMb.toFixed(2)),
      peakRssMb: Number(peakRssMb.toFixed(2)),
    });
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
  console.error("Mixed benchmark failed:", err);
  await closeDatabasePool().catch(() => {});
  process.exit(1);
});
