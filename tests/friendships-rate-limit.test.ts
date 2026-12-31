import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { PostgresRateLimitStore } from "../src/middleware/postgres-rate-limit.store";
import { signAuthToken } from "../src/utils/jwt";

const app = createApp();
const runId = Date.now().toString();

interface TestUser {
  id: string;
  email: string;
  token: string;
}

const users: Record<"A" | "B", TestUser> = {} as Record<"A" | "B", TestUser>;
const targets: TestUser[] = [];
const createdUserIds: string[] = [];

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `frlimit_${runId}_${suffix}@example.com`;
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [
      `friend-limit-test-${runId}-${suffix}`,
      `Limit ${suffix}`,
      email,
      `fl${runId}${suffix}`.slice(0, 50),
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, token: signAuthToken({ sub: id, email }) };
}

async function follow(by: TestUser, targetId: string) {
  return request(app)
    .post(`/api/follows/${targetId}`)
    .set(auth(by));
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  users.A = await createUser("a");
  users.B = await createUser("b");
  for (let i = 1; i <= 7; i += 1) {
    targets.push(await createUser(`t${i}`));
  }
});

afterAll(async () => {
  if (createdUserIds.length > 0) {
    await pool.query("DELETE FROM rate_limit_counters WHERE key LIKE $1", [
      `%${users.A.id}%`,
    ]);
    await pool.query("DELETE FROM rate_limit_counters WHERE key LIKE $1", [
      `%${users.B.id}%`,
    ]);
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
      createdUserIds,
    ]);
  }
  await closeDatabasePool();
});

describe("PostgresRateLimitStore", () => {
  it("increments atomically and resets after the window expires", async () => {
    const prefix = `test:${runId}:`;
    const store = new PostgresRateLimitStore(prefix);
    await store.init({ windowMs: 60_000 } as never);
    const key = `user-${runId}`;

    try {
      const first = await store.increment(key);
      expect(first.totalHits).toBe(1);
      const second = await store.increment(key);
      expect(second.totalHits).toBe(2);
      expect(second.resetTime!.getTime()).toBe(first.resetTime!.getTime());

      await pool.query(
        `UPDATE rate_limit_counters
         SET reset_time = NOW() - INTERVAL '1 second'
         WHERE key = $1`,
        [`${prefix}${key}`]
      );
      expect(await store.get(key)).toBeUndefined();

      const afterWindow = await store.increment(key);
      expect(afterWindow.totalHits).toBe(1);

      await store.decrement(key);
      expect((await store.get(key))?.totalHits).toBe(0);

      await store.resetKey(key);
      expect(await store.get(key)).toBeUndefined();
    } finally {
      await store.resetAll();
    }
  });
});

describe("Follow route PostgreSQL per-user rate limit (POST /api/follows/:userId)", () => {
  it("enforces 5 follow requests per minute per user with 429 and Retry-After while keeping other users isolated", async () => {
    for (let i = 0; i < 5; i += 1) {
      const res = await follow(users.A, targets[i].id);
      expect(res.status).toBe(200);
      expect(res.body.data.weeklyQuota).toMatchObject({
        limit: 30,
        used: i + 1,
        remaining: 29 - i,
      });
    }

    // 6th request within 1 minute hits Postgres-backed followRateLimiter
    const blocked = await follow(users.A, targets[5].id);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("FOLLOW_RATE_LIMIT_EXCEEDED");
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);

    // Independent user B is unaffected by user A's 429
    const otherUserRes = await follow(users.B, targets[0].id);
    expect(otherUserRes.status).toBe(200);
    expect(otherUserRes.body.data.weeklyQuota.used).toBe(1);
  });

  it("unauthenticated follow requests are rejected with 401", async () => {
    const res = await request(app).post(`/api/follows/${users.B.id}`);
    expect(res.status).toBe(401);
  });
});
