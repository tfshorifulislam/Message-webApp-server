/**
 * Benchmark for Comment Write Contention (15 / 30 / 50 concurrent comments).
 * Tests both:
 *   A) Hot-post contention (all concurrent comments target the SAME post)
 *   B) Distributed posts (each concurrent comment targets a DIFFERENT post)
 *
 * Usage:
 *   npx tsx scripts/comment-contention-benchmark.ts
 */

import "dotenv/config";
import { performance } from "perf_hooks";
import { closeDatabasePool, pool } from "../src/config/database";
import { createPostComment } from "../src/modules/comments/comments.service";

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function runCommentBurst(
  label: string,
  concurrency: number,
  userIds: string[],
  postIds: string[]
) {
  const latencies: number[] = [];
  let ok = 0;
  let errors = 0;
  let peakPoolWaiting = 0;

  const sampler = setInterval(() => {
    if (pool.waitingCount > peakPoolWaiting) peakPoolWaiting = pool.waitingCount;
  }, 5);

  const t0 = performance.now();
  const results = await Promise.allSettled(
    Array.from({ length: concurrency }, async (_, i) => {
      const start = performance.now();
      await createPostComment(userIds[i % userIds.length], postIds[i % postIds.length], {
        content: `Contention comment ${i}`,
      });
      return performance.now() - start;
    })
  );
  clearInterval(sampler);

  const totalMs = Number((performance.now() - t0).toFixed(2));
  for (const r of results) {
    if (r.status === "fulfilled") {
      ok += 1;
      latencies.push(r.value);
    } else {
      errors += 1;
    }
  }
  const sorted = [...latencies].sort((a, b) => a - b);

  return {
    scenario: label,
    concurrency,
    ok,
    errors,
    totalMs,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    peakPoolWaiting,
  };
}

async function main() {
  const runId = `ccb${Date.now()}`;
  const createdUserIds: string[] = [];
  const createdPostIds: string[] = [];

  try {
    const userCount = 50;
    const uRes = await pool.query<{ id: string }>(
      `INSERT INTO users (google_id, email, name, username, is_active)
       SELECT 'g_' || $1 || '_' || g, $1 || '_u' || g || '@test.local', 'Commenter ' || g, $1 || '_u' || g, TRUE
       FROM generate_series(1, $2) AS g
       RETURNING id`,
      [runId, userCount]
    );
    for (const r of uRes.rows) createdUserIds.push(r.id);

    const pRes = await pool.query<{ id: string }>(
      `INSERT INTO user_statuses (user_id, type, text_content, visibility)
       SELECT $1::uuid, 'text', 'Contention post ' || g || ' ' || $2, 'public'
       FROM generate_series(1, 51) AS g
       RETURNING id`,
      [createdUserIds[0], runId]
    );
    for (const r of pRes.rows) createdPostIds.push(r.id);

    const hotPostId = createdPostIds[0];
    const distPostIds = createdPostIds.slice(1);

    const rows = [];
    for (const c of [15, 30, 50]) {
      rows.push(await runCommentBurst(`Hot Post (same post)`, c, createdUserIds, [hotPostId]));
    }
    for (const c of [15, 30, 50]) {
      rows.push(await runCommentBurst(`Distributed Posts`, c, createdUserIds, distPostIds));
    }

    // Verify exact comment_count on hot post (15 + 30 + 50 = 95)
    const countCheck = await pool.query<{ comment_count: number; actual: number }>(
      `SELECT s.comment_count, (SELECT COUNT(*)::int FROM post_comments pc WHERE pc.post_id = s.id AND pc.deleted_at IS NULL) AS actual
       FROM user_statuses s WHERE s.id = $1`,
      [hotPostId]
    );

    console.log("\n=== COMMENT CONTENTION BENCHMARK ===");
    console.table(rows);
    console.log("Hot post exact count check:", countCheck.rows[0]);
  } finally {
    if (createdUserIds.length > 0) {
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUserIds]).catch(() => {});
    }
    await closeDatabasePool();
  }
}

main().catch(async (err) => {
  console.error("Comment contention benchmark failed:", err);
  await closeDatabasePool().catch(() => {});
  process.exit(1);
});
