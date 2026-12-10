import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { PostgresRateLimitStore } from "../src/middleware/postgres-rate-limit.store";
import {
  FRIENDSHIP_HOURLY_COUNTER_PREFIX,
  FRIENDSHIP_WEEKLY_COUNTER_PREFIX,
} from "../src/middleware/rate-limit.middleware";
import { signAuthToken } from "../src/utils/jwt";

const app = createApp();
const runId = Date.now().toString();

interface TestUser {
  id: string;
  email: string;
  token: string;
}

const users: Record<"A" | "B", TestUser> = {} as Record<"A" | "B", TestUser>;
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

async function send(to: TestUser, recipientId: string) {
  return request(app)
    .post("/api/friendships/requests")
    .set(auth(to))
    .send({ recipientId });
}

async function counterRow(prefix: string, userId: string) {
  const res = await pool.query<{ total_hits: number; reset_time: Date }>(
    "SELECT total_hits, reset_time FROM rate_limit_counters WHERE key = $1",
    [`${prefix}${userId}`]
  );
  return res.rows[0];
}

async function expireWindow(prefix: string, userId: string) {
  await pool.query(
    `UPDATE rate_limit_counters
     SET reset_time = NOW() - INTERVAL '1 second'
     WHERE key = $1`,
    [`${prefix}${userId}`]
  );
}

async function seedHits(prefix: string, userId: string, hits: number) {
  await pool.query(
    `INSERT INTO rate_limit_counters (key, total_hits, reset_time)
     VALUES ($1, $2, NOW() + INTERVAL '7 days')
     ON CONFLICT (key) DO UPDATE SET
       total_hits = EXCLUDED.total_hits,
       reset_time = EXCLUDED.reset_time,
       updated_at = NOW()`,
    [`${prefix}${userId}`, hits]
  );
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  // Direct table creation in the store is idempotent, but ensure counters
  // for these fresh users start from a clean slate if re-run.
  users.A = await createUser("a");
  users.B = await createUser("b");
});

afterAll(async () => {
  if (createdUserIds.length > 0) {
    await pool.query(
      `DELETE FROM rate_limit_counters
       WHERE key = ANY($1::text[])`,
      [
        createdUserIds.flatMap((id) => [
          `${FRIENDSHIP_HOURLY_COUNTER_PREFIX}${id}`,
          `${FRIENDSHIP_WEEKLY_COUNTER_PREFIX}${id}`,
        ]),
      ]
    );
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

      // Expire the window deterministically (instead of sleeping past a
      // sub-second window, which DB round-trip latency would make flaky).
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

describe("Mutual request rate limits (production route)", () => {
  it("blocks User A on the 31st request within an hour with an hourly 429", async () => {
    for (let i = 0; i < 30; i += 1) {
      const res = await send(users.A, users.B.id);
      // 1st creates the pending request; repeats are duplicates (409) but
      // still pass through the limiter and must not be 429 yet.
      expect(res.status).toBe(i === 0 ? 201 : 409);
    }

    const blocked = await send(users.A, users.B.id);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe(
      "FRIENDSHIP_REQUEST_HOURLY_LIMIT_EXCEEDED"
    );
    expect(blocked.body.error.message).toContain("hour");
    expect(blocked.body.error.message).toContain("30");

    expect(
      (await counterRow(FRIENDSHIP_HOURLY_COUNTER_PREFIX, users.A.id))!
        .total_hits
    ).toBe(31);
  });

  it("User B keeps an independent hourly counter (30 allowed, 31st blocked)", async () => {
    for (let i = 0; i < 30; i += 1) {
      const res = await send(users.B, users.A.id);
      // A's pending request means these are duplicates (409), proving B
      // passed A's exhausted limiter while keeping his own count.
      expect(res.status).toBe(409);
    }

    const blocked = await send(users.B, users.A.id);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe(
      "FRIENDSHIP_REQUEST_HOURLY_LIMIT_EXCEEDED"
    );
  });

  it("blocks User A at the weekly limit independently of the hourly window", async () => {
    // Hourly window expires (counter resets on next hit) while the weekly
    // counter is seeded at the cap. Next send must hit the weekly limit.
    await expireWindow(FRIENDSHIP_HOURLY_COUNTER_PREFIX, users.A.id);
    await seedHits(FRIENDSHIP_WEEKLY_COUNTER_PREFIX, users.A.id, 70);

    const blocked = await send(users.A, users.B.id);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe(
      "FRIENDSHIP_REQUEST_WEEKLY_LIMIT_EXCEEDED"
    );
    expect(blocked.body.error.message).toContain("7 days");
    expect(blocked.body.error.message).toContain("70");

    // Hourly really did reset (its counter restarted), and weekly counts
    // the blocked attempt too.
    expect(
      (await counterRow(FRIENDSHIP_HOURLY_COUNTER_PREFIX, users.A.id))!
        .total_hits
    ).toBe(1);
    expect(
      (await counterRow(FRIENDSHIP_WEEKLY_COUNTER_PREFIX, users.A.id))!
        .total_hits
    ).toBe(71);
  });

  it("User B's weekly limit remains independent of User A's", async () => {
    await expireWindow(FRIENDSHIP_HOURLY_COUNTER_PREFIX, users.B.id);

    const res = await send(users.B, users.A.id);
    // Not weekly-blocked: passes both limiters, fails on duplicate (409).
    expect(res.status).toBe(409);
    expect(
      (await counterRow(FRIENDSHIP_WEEKLY_COUNTER_PREFIX, users.B.id))!
        .total_hits
    ).toBeLessThan(70);
  });

  it("both windows reset after expiry and sending works again", async () => {
    await expireWindow(FRIENDSHIP_HOURLY_COUNTER_PREFIX, users.A.id);
    await expireWindow(FRIENDSHIP_WEEKLY_COUNTER_PREFIX, users.A.id);

    const res = await send(users.A, users.B.id);
    expect(res.status).toBe(409); // duplicate pending, i.e. limiter passed
    expect(
      (await counterRow(FRIENDSHIP_HOURLY_COUNTER_PREFIX, users.A.id))!
        .total_hits
    ).toBe(1);
    expect(
      (await counterRow(FRIENDSHIP_WEEKLY_COUNTER_PREFIX, users.A.id))!
        .total_hits
    ).toBe(1);
  });

  it("unauthenticated requests are rejected with 401 before any limiter", async () => {
    const res = await request(app)
      .post("/api/friendships/requests")
      .send({ recipientId: users.B.id });
    expect(res.status).toBe(401);
  });
});
