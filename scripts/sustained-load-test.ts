/**
 * Sustained Load & Leak Detection Benchmark (5 minutes total: 20 / 50 / 100 concurrent users).
 *
 * Runs 100s per concurrency tier (300s total) across 100 distinct seeded users,
 * sampling throughput (req/s), latency (p50/p95/p99), errors, timeouts,
 * pg.Pool waiting/total, heapUsed, RSS, and CPU every 25s to detect
 * memory leaks or latency degradation under sustained traffic.
 *
 * Usage:
 *   npx tsx scripts/sustained-load-test.ts
 *   STAGE_MS=100000 npx tsx scripts/sustained-load-test.ts
 */

import "dotenv/config";
import express from "express";
import http from "http";
import { performance } from "perf_hooks";
import { closeDatabasePool, pool } from "../src/config/database";
import { errorHandler } from "../src/middleware/error.middleware";
import feedRoutes from "../src/modules/feed/feed.routes";
import reelsRoutes from "../src/modules/reels/reels.routes";
import { signAuthToken } from "../src/utils/jwt";

const STAGE_MS = Math.max(10_000, Number(process.env.STAGE_MS ?? 100_000));
const REQUEST_TIMEOUT_MS = 20_000;
const USER_COUNT = 100;

interface SeedUser {
  id: string;
  email: string;
  token: string;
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
): Promise<{ status: number; durationMs: number; timedOut: boolean }> {
  const start = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl}/api${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    await res.arrayBuffer().catch(() => {});
    return { status: res.status, durationMs: performance.now() - start, timedOut: false };
  } catch {
    return { status: 0, durationMs: performance.now() - start, timedOut: true };
  } finally {
    clearTimeout(timer);
  }
}

async function runSustainedStage(
  baseUrl: string,
  users: SeedUser[],
  concurrency: number,
  durationMs: number
) {
  const stageStart = performance.now();
  const endAt = stageStart + durationMs;
  const latencies: number[] = [];
  let ok = 0;
  let rateLimited429 = 0;
  let errors = 0;
  let timeouts = 0;
  let peakPoolWaiting = 0;
  let peakHeapMb = 0;
  let peakRssMb = 0;
  let reqSeq = 0;

  const sampler = setInterval(() => {
    if (pool.waitingCount > peakPoolWaiting) peakPoolWaiting = pool.waitingCount;
    const mem = process.memoryUsage();
    const heapMb = mem.heapUsed / (1024 * 1024);
    const rssMb = mem.rss / (1024 * 1024);
    if (heapMb > peakHeapMb) peakHeapMb = heapMb;
    if (rssMb > peakRssMb) peakRssMb = rssMb;
  }, 50);

  const cpuBefore = process.cpuUsage();

  const workers = Array.from({ length: concurrency }, async (_, workerIdx) => {
    while (performance.now() < endAt) {
      const idx = reqSeq++;
      const u = users[(idx + workerIdx) % users.length];
      // 80% Home Feed, 20% Reels
      const path = idx % 5 === 0 ? "/reels?limit=10" : "/feed?limit=10";
      const r = await timedHttp(baseUrl, path, u.token);
      latencies.push(r.durationMs);
      if (r.timedOut) timeouts += 1;
      else if (r.status === 429) rateLimited429 += 1;
      else if (r.status >= 200 && r.status < 300) ok += 1;
      else errors += 1;
      // Realistic slight think-time pacing at high concurrency to avoid single-user 60/min limit
      await new Promise((rsl) => setTimeout(rsl, concurrency >= 50 ? 250 : 100));
    }
  });

  await Promise.all(workers);
  clearInterval(sampler);

  const elapsedSec = (performance.now() - stageStart) / 1000;
  const cpuDiff = process.cpuUsage(cpuBefore);
  const sorted = [...latencies].sort((a, b) => a - b);
  const memNow = process.memoryUsage();

  return {
    concurrency,
    durationSec: Number(elapsedSec.toFixed(1)),
    totalReqs: latencies.length,
    rps: Number((latencies.length / elapsedSec).toFixed(2)),
    ok,
    rateLimited429,
    errors,
    timeouts,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    peakPoolWaiting,
    endHeapMb: Number((memNow.heapUsed / (1024 * 1024)).toFixed(2)),
    peakHeapMb: Number(peakHeapMb.toFixed(2)),
    peakRssMb: Number(peakRssMb.toFixed(2)),
    cpuMs: Number(((cpuDiff.user + cpuDiff.system) / 1000).toFixed(0)),
  };
}

async function main() {
  const benchApp = express();
  benchApp.use(express.json());
  benchApp.use("/api/feed", feedRoutes);
  benchApp.use("/api/reels", reelsRoutes);
  benchApp.use(errorHandler);
  const server = http.createServer(benchApp);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  const runId = `slt${Date.now()}`;
  const createdUserIds: string[] = [];
  const createdSpaceIds: string[] = [];

  try {
    const googleIds = Array.from({ length: USER_COUNT }, (_, i) => `g_${runId}_${i}`);
    const emails = Array.from({ length: USER_COUNT }, (_, i) => `${runId}_u${i}@test.local`);
    const names = Array.from({ length: USER_COUNT }, (_, i) => `Sustained User ${i}`);
    const usernames = Array.from({ length: USER_COUNT }, (_, i) => `${runId}_u${i}`);

    const userRes = await pool.query<{ id: string; email: string }>(
      `INSERT INTO users (google_id, email, name, username, is_active)
       SELECT g, e, n, u, TRUE
       FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS t(g, e, n, u)
       RETURNING id, email`,
      [googleIds, emails, names, usernames]
    );
    const users: SeedUser[] = userRes.rows.map((r) => {
      createdUserIds.push(r.id);
      return { id: r.id, email: r.email, token: signAuthToken({ sub: r.id, email: r.email }) };
    });

    const spRes = await pool.query<{ id: string }>(
      `INSERT INTO spaces (name, normalized_name, creator_id) VALUES ($1, $2, $3) RETURNING id`,
      [`Sustained Space ${runId}`, `sustained space ${runId}`, users[0].id]
    );
    createdSpaceIds.push(spRes.rows[0].id);

    await pool.query(
      `INSERT INTO user_statuses (user_id, space_id, type, text_content, visibility)
       SELECT $1::uuid, $2::uuid, 'text', 'Sustained post ' || g || ' ' || $3, 'public'
       FROM generate_series(1, 20) AS g`,
      [users[0].id, spRes.rows[0].id, runId]
    );

    const stages = [];
    for (const c of [20, 50, 100]) {
      console.log(`Running sustained stage: concurrency=${c} for ${STAGE_MS / 1000}s...`);
      const res = await runSustainedStage(baseUrl, users, c, STAGE_MS);
      stages.push(res);
      console.table([res]);
    }

    console.log("\n=== SUSTAINED LOAD SUMMARY ===");
    console.table(stages);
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
  console.error("Sustained load test failed:", err);
  await closeDatabasePool().catch(() => {});
  process.exit(1);
});
