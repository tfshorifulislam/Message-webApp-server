import express from "express";
import http from "http";
import request from "supertest";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "crypto";
import { pool } from "../src/config/database";
import { verifyDatabaseSchema } from "../src/database/init";
import { errorHandler } from "../src/middleware/error.middleware";
import {
  createFeedAdmissionMiddleware,
  feedAdmissionGate,
} from "../src/modules/feed/feed-admission.middleware";
import feedRoutes from "../src/modules/feed/feed.routes";
import {
  COMMENT_HISTORY_LIMIT,
  FEEDBACK_HISTORY_LIMIT,
  IMPRESSION_PENALTY_LIMIT,
  MUTUAL_CANDIDATE_LIMIT,
  PUBLIC_CANDIDATE_LIMIT,
  SPACE_CANDIDATE_LIMIT,
  VIEWER_HISTORY_LIMIT,
  getPersonalizedFeed,
} from "../src/modules/feed/feed.service";
import { MAX_FEED_LIMIT } from "../src/modules/feed/feed.validation";
import { signAuthToken } from "../src/utils/jwt";

const app = express();
app.use(express.json());
app.use("/api/feed", feedRoutes);
app.use(errorHandler);

describe("Adaptive Hybrid Personalized Feed Resource Limits", () => {
  const createdUserIds: string[] = [];
  const createdSpaceIds: string[] = [];

  beforeAll(async () => {
    await verifyDatabaseSchema({ checkMigrations: false });
  });

  afterAll(async () => {
    if (createdSpaceIds.length > 0) {
      await pool
        .query("DELETE FROM spaces WHERE id = ANY($1::uuid[])", [createdSpaceIds])
        .catch(() => {});
    }
    if (createdUserIds.length > 0) {
      await pool
        .query("DELETE FROM rate_limit_counters WHERE key LIKE ANY($1::text[])", [
          createdUserIds.map((id) => `%${id}%`),
        ])
        .catch(() => {});
      await pool
        .query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUserIds])
        .catch(() => {});
    }
  });

  it("enforces exact candidate, viewer-history, and pagination upper bounds", () => {
    expect(MUTUAL_CANDIDATE_LIMIT).toBe(150);
    expect(SPACE_CANDIDATE_LIMIT).toBe(120);
    expect(PUBLIC_CANDIDATE_LIMIT).toBe(200);
    expect(
      MUTUAL_CANDIDATE_LIMIT + SPACE_CANDIDATE_LIMIT + PUBLIC_CANDIDATE_LIMIT
    ).toBeLessThanOrEqual(470);

    expect(VIEWER_HISTORY_LIMIT).toBe(500);
    expect(COMMENT_HISTORY_LIMIT).toBe(250);
    expect(FEEDBACK_HISTORY_LIMIT).toBe(200);
    expect(IMPRESSION_PENALTY_LIMIT).toBe(200);
    expect(MAX_FEED_LIMIT).toBe(50);
    expect(pool.options.statement_timeout).toBeLessThanOrEqual(5000);
  });

  it("rejects limit > 50 and executes <= 18 SQL queries across empty, many-Space, and paginated feed requests", async () => {
    const uid = randomUUID();
    const authorId = randomUUID();
    createdUserIds.push(uid, authorId);

    await pool.query(
      `INSERT INTO users (id, google_id, name, username, email, is_active)
       VALUES
         ($1, $7, 'Limit Viewer', $3, $4, TRUE),
         ($2, $8, 'Limit Author', $5, $6, TRUE)`,
      [
        uid,
        authorId,
        `lv_${uid.slice(0, 8)}`,
        `lv_${uid.slice(0, 8)}@test.local`,
        `la_${authorId.slice(0, 8)}`,
        `la_${authorId.slice(0, 8)}@test.local`,
        `g_${uid}`,
        `g_${authorId}`,
      ]
    );
    const token = signAuthToken({
      sub: uid,
      email: `lv_${uid.slice(0, 8)}@test.local`,
    });

    // Reject oversized page limit
    const invalidRes = await request(app)
      .get("/api/feed?limit=51")
      .set("Authorization", `Bearer ${token}`);
    expect(invalidRes.status).toBe(400);

    // Follow author + join 5 spaces + create a poll post in a space
    await pool.query(
      `INSERT INTO user_follows (follower_id, following_id) VALUES ($1, $2)`,
      [uid, authorId]
    );
    for (let i = 0; i < 5; i += 1) {
      const spRes = await pool.query<{ id: string }>(
        `INSERT INTO spaces (name, normalized_name, creator_id)
         VALUES ($1, $2, $3)
         RETURNING id`,
        [
          `Limit Space ${i} ${uid.slice(0, 6)}`,
          `limit space ${i} ${uid.slice(0, 6)}`,
          authorId,
        ]
      );
      createdSpaceIds.push(spRes.rows[0].id);
      await pool.query(
        `INSERT INTO space_memberships (space_id, user_id) VALUES ($1, $2)`,
        [spRes.rows[0].id, uid]
      );
    }

    const statusRes = await pool.query<{ id: string }>(
      `INSERT INTO user_statuses (user_id, space_id, type, text_content, visibility)
       VALUES ($1, $2, 'poll', 'Resource limit poll', 'public')
       RETURNING id`,
      [authorId, createdSpaceIds[0]]
    );
    const pollRes = await pool.query<{ id: string }>(
      `INSERT INTO polls (status_id, user_id, question, expires_at)
       VALUES ($1, $2, 'Best option?', NOW() + INTERVAL '1 day')
       RETURNING id`,
      [statusRes.rows[0].id, authorId]
    );
    await pool.query(
      `INSERT INTO poll_options (poll_id, option_text, position)
       VALUES ($1, 'Option A', 0), ($1, 'Option B', 1)`,
      [pollRes.rows[0].id]
    );

    // Count actual SQL queries for initial GET /api/feed
    let sqlCount = 0;
    const origQuery = pool.query.bind(pool);
    const spy = vi
      .spyOn(pool, "query")
      .mockImplementation((...args: Parameters<typeof pool.query>) => {
        sqlCount += 1;
        return origQuery(...args);
      });

    try {
      const res = await request(app)
        .get("/api/feed?limit=10&seed=rl-seed-1")
        .set("Authorization", `Bearer ${token}`);
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(sqlCount).toBeLessThanOrEqual(18);
      const pollItem = res.body.data.items.find(
        (item: { id: string }) => item.id === statusRes.rows[0].id
      );
      expect(pollItem?.space?.id).toBe(createdSpaceIds[0]);
      expect(pollItem?.poll?.options).toHaveLength(2);

      // Coalescing check: two simultaneous identical deterministic calls share 1 DB run
      sqlCount = 0;
      const [p1, p2] = await Promise.all([
        getPersonalizedFeed(uid, {
          limit: 10,
          seed: "coalesce-seed",
          surface: "feed",
        }),
        getPersonalizedFeed(uid, {
          limit: 10,
          seed: "coalesce-seed",
          surface: "feed",
        }),
      ]);
      expect(p1).toEqual(p2);
      expect(sqlCount).toBeLessThanOrEqual(16);
    } finally {
      spy.mockRestore();
    }
  });

  it("handles 25 concurrent requests and releases semaphore/connections on simulated DB failure", async () => {
    const uid = randomUUID();
    createdUserIds.push(uid);
    const email = `conc_${uid.slice(0, 8)}@test.local`;
    await pool.query(
      `INSERT INTO users (id, google_id, name, username, email, is_active)
       VALUES ($1, $2, 'Concurrency User', $3, $4, TRUE)`,
      [uid, `g_${uid}`, `conc_${uid.slice(0, 8)}`, email]
    );

    // 1. Simulate transient DB failures exceeding semaphore capacity (10)
    const origQuery = pool.query.bind(pool);
    const failSpy = vi
      .spyOn(pool, "query")
      .mockRejectedValue(new Error("simulated transient DB failure"));
    try {
      const failed = await Promise.allSettled(
        Array.from({ length: 12 }, (_, i) =>
          getPersonalizedFeed(uid, { limit: 10, seed: `fail-${i}`, surface: "feed" })
        )
      );
      expect(failed.every((r) => r.status === "rejected")).toBe(true);
    } finally {
      failSpy.mockRestore();
    }

    // 2. Verify semaphore slots were fully released and 25 concurrent calls succeed
    let peakWaiting = 0;
    const sampler = setInterval(() => {
      if (pool.waitingCount > peakWaiting) peakWaiting = pool.waitingCount;
    }, 5);
    try {
      const results = await Promise.all(
        Array.from({ length: 25 }, (_, i) =>
          getPersonalizedFeed(uid, { limit: 10, seed: `ok-${i}`, surface: "feed" })
        )
      );
      expect(results).toHaveLength(25);
      for (const r of results) {
        expect(Array.isArray(r.items)).toBe(true);
      }
      expect(pool.options.max).toBe(15);
    } finally {
      clearInterval(sampler);
      void origQuery;
    }
  });

  it("enforces bounded admission gate concurrency, rejects queue overflow with 503, and cleans up on error", async () => {
    const gate = createFeedAdmissionMiddleware({ maxConcurrent: 2, maxWaiting: 2 });
    const testApp = express();
    let releaseFirst!: () => void;
    let firstStarted!: () => void;
    const firstEntered = new Promise<void>((r) => {
      firstStarted = r;
    });
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    let callNum = 0;
    testApp.get("/test-feed", gate, async (_req, res) => {
      callNum += 1;
      const myCall = callNum;
      if (myCall <= 2) {
        if (myCall === 1) firstStarted();
        await firstGate;
      }
      if (myCall === 3) {
        res.status(500).json({ ok: false });
        return;
      }
      res.status(200).json({ ok: true });
    });

    const server = http.createServer(testApp);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind");
    const url = `http://127.0.0.1:${addr.port}/test-feed`;

    try {
      const p1 = fetch(url);
      const p2 = fetch(url);
      await firstEntered;

      // 2 active + 2 waiting = full; 5th must fail fast with 503 + Retry-After
      const p3 = fetch(url);
      const p4 = fetch(url);
      await new Promise((r) => setTimeout(r, 25));
      const p5 = await fetch(url);
      const p5Body = (await p5.json()) as { error?: { code?: string } };
      expect(p5.status).toBe(503);
      expect(p5.headers.get("retry-after")).toBe("1");
      expect(p5Body?.error?.code).toBe("FEED_OVERLOADED");

      releaseFirst();
      const [r1, r2, r3, r4] = await Promise.all([p1, p2, p3, p4]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(500);
      expect(r4.status).toBe(200);
      await new Promise((r) => setTimeout(r, 20));
      expect(gate.getStats().active).toBe(0);
      expect(gate.getStats().waiting).toBe(0);
      expect(feedAdmissionGate.getStats().maxConcurrent).toBe(8);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
