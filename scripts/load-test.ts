/**
 * Lightweight, reproducible load & scalability test for QMeet Backend.
 *
 * Measures against an ephemeral local HTTP server + configured PostgreSQL pool:
 *   - Per-request SQL statement counts (via sequential isolated probes)
 *   - Concurrent read & write latency (p50, p95, p99)
 *   - HTTP error rate & timeout rate
 *   - pg.Pool connection counts (totalCount, idleCount, waitingCount)
 *   - GlobalMessageBatcher queue counts & RAM bytes + Node heap/RSS delta
 *
 * Usage:
 *   npx tsx scripts/load-test.ts
 *   CONCURRENCY=25 ITERATIONS=50 npx tsx scripts/load-test.ts
 *
 * Safety:
 *   - Creates ephemeral `lt_<timestamp>_*` rows and deletes them in `finally`.
 *   - Intended ONLY for staging / local databases, never production.
 */

import "dotenv/config";
import http from "http";
import { performance } from "perf_hooks";
import app from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import {
  flushMessageBatchOnShutdown,
  messageBatcher,
} from "../src/modules/messages/message-batcher";
import { signAuthToken } from "../src/utils/jwt";

const CONCURRENCY = Math.max(
  1,
  Math.min(50, Number(process.env.CONCURRENCY ?? 20))
);
const ITERATIONS = Math.max(
  CONCURRENCY,
  Math.min(200, Number(process.env.ITERATIONS ?? 40))
);
const REQUEST_TIMEOUT_MS = 10_000;

interface SeedUser {
  id: string;
  email: string;
  username: string;
  token: string;
}

interface ScenarioResult {
  name: string;
  concurrency: number;
  requests: number;
  ok: number;
  rateLimited429: number;
  errors: number;
  timeouts: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  peakPoolTotal: number;
  peakPoolWaiting: number;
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
  options: {
    method?: string;
    token: string;
    body?: unknown;
  }
): Promise<{ status: number; elapsedMs: number; timedOut: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const start = performance.now();
  try {
    const res = await fetch(`${baseUrl}${path}`, {
      method: options.method ?? "GET",
      headers: {
        Authorization: `Bearer ${options.token}`,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    await res.arrayBuffer();
    return {
      status: res.status,
      elapsedMs: performance.now() - start,
      timedOut: false,
    };
  } catch (err) {
    const isAbort =
      err instanceof Error &&
      (err.name === "AbortError" || err.message.includes("aborted"));
    return {
      status: 0,
      elapsedMs: performance.now() - start,
      timedOut: isAbort,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function runConcurrentScenario(
  name: string,
  totalRequests: number,
  concurrency: number,
  fn: (index: number) => Promise<{ status: number; elapsedMs: number; timedOut: boolean }>
): Promise<ScenarioResult> {
  const latencies: number[] = [];
  let ok = 0;
  let rateLimited429 = 0;
  let errors = 0;
  let timeouts = 0;
  let peakPoolTotal = pool.totalCount;
  let peakPoolWaiting = pool.waitingCount;
  let cursor = 0;

  const samplePool = () => {
    if (pool.totalCount > peakPoolTotal) peakPoolTotal = pool.totalCount;
    if (pool.waitingCount > peakPoolWaiting) peakPoolWaiting = pool.waitingCount;
  };

  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= totalRequests) break;
      samplePool();
      const res = await fn(idx);
      samplePool();
      latencies.push(res.elapsedMs);
      if (res.timedOut) {
        timeouts += 1;
      } else if (res.status >= 200 && res.status < 300) {
        ok += 1;
      } else if (res.status === 429) {
        rateLimited429 += 1;
      } else {
        errors += 1;
      }
    }
  });

  await Promise.all(workers);
  latencies.sort((a, b) => a - b);

  return {
    name,
    concurrency,
    requests: totalRequests,
    ok,
    rateLimited429,
    errors,
    timeouts,
    p50Ms: percentile(latencies, 50),
    p95Ms: percentile(latencies, 95),
    p99Ms: percentile(latencies, 99),
    peakPoolTotal,
    peakPoolWaiting,
  };
}

async function measureQueryCount(
  label: string,
  fn: () => Promise<number>
): Promise<{ label: string; sqlCount: number; status: number }> {
  let count = 0;
  const origQuery = pool.query.bind(pool);
  (pool as unknown as { query: (...args: unknown[]) => unknown }).query = (
    ...args: unknown[]
  ) => {
    count += 1;
    return (origQuery as (...a: unknown[]) => unknown)(...args);
  };
  try {
    const status = await fn();
    return { label, sqlCount: count, status };
  } finally {
    (pool as unknown as { query: unknown }).query = origQuery;
  }
}

async function main(): Promise<void> {
  const runId = Date.now().toString();
  const createdUserIds: string[] = [];
  const createdSpaceIds: string[] = [];
  const createdStatusIds: string[] = [];
  const createdConvIds: string[] = [];

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/api`;

  try {
    // 1. Seed realistic isolated test dataset
    const users: SeedUser[] = [];
    for (let i = 0; i < 6; i++) {
      const email = `lt_${runId}_${i}@example.com`;
      const username = `lt${runId}${i}`.slice(0, 50);
      const res = await pool.query<{ id: string }>(
        `INSERT INTO users (google_id, name, email, username, is_active)
         VALUES ($1, $2, $3, $4, TRUE)
         RETURNING id`,
        [`lt-google-${runId}-${i}`, `Load User ${i}`, email, username]
      );
      const id = res.rows[0].id;
      createdUserIds.push(id);
      users.push({
        id,
        email,
        username,
        token: signAuthToken({ sub: id, email }),
      });
    }

    const spaceRes = await pool.query<{ id: string }>(
      `INSERT INTO spaces (name, normalized_name, description, creator_id, member_count)
       VALUES ($1, $2, 'Load test space', $3, 1)
       RETURNING id`,
      [`LoadSpace ${runId}`, `loadspace ${runId}`, users[0].id]
    );
    const spaceId = spaceRes.rows[0].id;
    createdSpaceIds.push(spaceId);

    for (let i = 0; i < 15; i++) {
      const author = users[i % users.length];
      const stRes = await pool.query<{ id: string }>(
        `INSERT INTO user_statuses (user_id, type, text_content, visibility, space_id)
         VALUES ($1, 'text', $2, 'public', $3)
         RETURNING id`,
        [author.id, `Load test status #${i} web design`, i % 2 === 0 ? spaceId : null]
      );
      createdStatusIds.push(stRes.rows[0].id);
    }

    const convRes = await pool.query<{ id: string }>(
      `INSERT INTO conversations (type, name, created_by, request_status)
       VALUES ('private', '', $1, 'accepted')
       RETURNING id`,
      [users[0].id]
    );
    const convId = convRes.rows[0].id;
    createdConvIds.push(convId);
    await pool.query(
      `INSERT INTO conversation_participants (conversation_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
      [convId, users[0].id, users[1].id]
    );

    // 2. Single-request SQL count probes (includes 1 SELECT from `authenticate` middleware)
    const probes = [
      await measureQueryCount("GET /statuses/:id", async () => {
        const r = await timedHttp(baseUrl, `/statuses/${createdStatusIds[0]}`, {
          token: users[1].token,
        });
        return r.status;
      }),
      await measureQueryCount("GET /statuses/me", async () => {
        const r = await timedHttp(baseUrl, "/statuses/me?limit=10", {
          token: users[0].token,
        });
        return r.status;
      }),
      await measureQueryCount("GET /feed?limit=10", async () => {
        const r = await timedHttp(baseUrl, "/feed?limit=10", {
          token: users[1].token,
        });
        return r.status;
      }),
      await measureQueryCount("GET /reels?limit=10", async () => {
        const r = await timedHttp(baseUrl, "/reels?limit=10", {
          token: users[1].token,
        });
        return r.status;
      }),
      await measureQueryCount("GET /notifications", async () => {
        const r = await timedHttp(baseUrl, "/notifications?page=1&limit=10", {
          token: users[1].token,
        });
        return r.status;
      }),
      await measureQueryCount("GET /spaces/:id/posts", async () => {
        const r = await timedHttp(baseUrl, `/spaces/${spaceId}/posts?limit=10`, {
          token: users[1].token,
        });
        return r.status;
      }),
      await measureQueryCount("GET /spaces?q=load", async () => {
        const r = await timedHttp(baseUrl, "/spaces?q=load&limit=20", {
          token: users[1].token,
        });
        return r.status;
      }),
      await measureQueryCount("GET /users/:username", async () => {
        const r = await timedHttp(baseUrl, `/users/${users[0].username}`, {
          token: users[1].token,
        });
        return r.status;
      }),
      await measureQueryCount("GET /search?q=web&type=posts", async () => {
        const r = await timedHttp(baseUrl, "/search?q=web&type=posts", {
          token: users[1].token,
        });
        return r.status;
      }),
    ];

    console.log("\n=== SINGLE-REQUEST SQL COUNTS (includes 1 auth query) ===");
    console.table(probes);

    // 3. Concurrent read & write scenarios
    const memBefore = process.memoryUsage();
    const scenarios: ScenarioResult[] = [];

    scenarios.push(
      await runConcurrentScenario(
        "Concurrent Feed Reads",
        ITERATIONS,
        CONCURRENCY,
        (i) =>
          timedHttp(baseUrl, "/feed?limit=10", {
            token: users[i % users.length].token,
          })
      )
    );

    scenarios.push(
      await runConcurrentScenario(
        "Concurrent Profile Reads",
        ITERATIONS,
        CONCURRENCY,
        (i) =>
          timedHttp(baseUrl, `/users/${users[0].username}`, {
            token: users[(i % (users.length - 1)) + 1].token,
          })
      )
    );

    scenarios.push(
      await runConcurrentScenario(
        "Concurrent Space Search",
        ITERATIONS,
        CONCURRENCY,
        (i) =>
          timedHttp(baseUrl, `/spaces?q=load&limit=20`, {
            token: users[i % users.length].token,
          })
      )
    );

    scenarios.push(
      await runConcurrentScenario(
        "Concurrent Love Writes (Queued)",
        Math.min(ITERATIONS, 20),
        Math.min(CONCURRENCY, 10),
        (i) =>
          timedHttp(
            baseUrl,
            `/statuses/${createdStatusIds[i % createdStatusIds.length]}/reaction`,
            {
              method: "POST",
              token: users[i % users.length].token,
              body: { reacted: true },
            }
          )
      )
    );

    scenarios.push(
      await runConcurrentScenario(
        "Concurrent E2EE Message Writes (Batcher)",
        Math.min(ITERATIONS, 20),
        Math.min(CONCURRENCY, 10),
        (i) =>
          timedHttp(baseUrl, `/conversations/${convId}/messages`, {
            method: "POST",
            token: users[0].token,
            body: {
              content: "[Encrypted message]",
              isEncrypted: true,
              encryptionVersion: 1,
              senderDeviceId: 101,
              encryptedEnvelopes: [
                {
                  recipientUserId: users[1].id,
                  recipientDeviceId: 201,
                  type: 3,
                  body: `lt-cipher-${i}`,
                },
              ],
            },
          })
      )
    );

    const queueSnapshot = {
      queuedMessages: messageBatcher.getQueueLength(),
      queuedLoves: messageBatcher.getLoveQueueLength(),
      queueBytes: messageBatcher.getQueueBytes(),
      heapUsedMb: Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2)),
      heapDeltaMb: Number(
        (
          (process.memoryUsage().heapUsed - memBefore.heapUsed) /
          (1024 * 1024)
        ).toFixed(2)
      ),
      rssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
      poolMax: pool.options.max ?? 15,
      poolTotal: pool.totalCount,
      poolIdle: pool.idleCount,
      poolWaiting: pool.waitingCount,
    };

    console.log("\n=== CONCURRENT LOAD BENCHMARK RESULTS ===");
    console.table(scenarios);
    console.log("\n=== QUEUE MEMORY & POOL SNAPSHOT (pre-flush) ===");
    console.table([queueSnapshot]);
  } finally {
    await flushMessageBatchOnShutdown(5_000).catch(() => false);
    if (createdConvIds.length > 0) {
      await pool
        .query("DELETE FROM conversations WHERE id = ANY($1::uuid[])", [
          createdConvIds,
        ])
        .catch(() => {});
    }
    if (createdSpaceIds.length > 0) {
      await pool
        .query("DELETE FROM spaces WHERE id = ANY($1::uuid[])", [
          createdSpaceIds,
        ])
        .catch(() => {});
    }
    if (createdUserIds.length > 0) {
      await pool
        .query("DELETE FROM rate_limit_counters WHERE key LIKE $1", [
          `%${runId}%`,
        ])
        .catch(() => {});
      await pool
        .query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUserIds])
        .catch(() => {});
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeDatabasePool();
  }
}

main().catch(async (err) => {
  console.error("Load test failed:", err);
  await closeDatabasePool().catch(() => {});
  process.exit(1);
});
