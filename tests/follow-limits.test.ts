import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { followUser } from "../src/modules/follows/follows.service";
import { buildPairKey } from "../src/modules/relationships/relationships.queries";
import { signAuthToken } from "../src/utils/jwt";

const app = createApp();
const runId = Date.now().toString();

interface TestUser {
  id: string;
  email: string;
  token: string;
}

const createdUserIds: string[] = [];
const targets: TestUser[] = [];
let userA: TestUser;
let userB: TestUser;
let userC: TestUser;
let blockedUser: TestUser;

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `flwlim_${runId}_${suffix}@example.com`;
  const username = `flim${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active)
     VALUES ($1, $2, $3, $4, TRUE)
     RETURNING id`,
    [`flwlim-${runId}-${suffix}`, `Follow Limit ${suffix}`, email, username]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, token: signAuthToken({ sub: id, email }) };
}

async function clearRateLimits(userIds: string[]) {
  if (userIds.length === 0) return;
  const keys = userIds.map((id) => `rl:user:follow:user:${id}`);
  await pool.query(`DELETE FROM rate_limit_counters WHERE key = ANY($1::text[])`, [keys]);
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  userA = await createUser("a");
  userB = await createUser("b");
  userC = await createUser("c");
  blockedUser = await createUser("blk");

  const pair = buildPairKey(userA.id, blockedUser.id);
  await pool.query(
    `INSERT INTO user_relationships (
       pair_key, user_one_id, user_two_id, status, initiator_id, blocked_by
     )
     VALUES ($1, $2, $3, 'blocked', $4, $4)
     ON CONFLICT (pair_key) DO NOTHING`,
    [pair.pairKey, pair.userOneId, pair.userTwoId, userA.id]
  );

  for (let i = 1; i <= 35; i += 1) {
    targets.push(await createUser(`t${i}`));
  }
});

beforeEach(async () => {
  await clearRateLimits([userA.id, userB.id, userC.id]);
});

afterAll(async () => {
  await clearRateLimits(createdUserIds);
  if (createdUserIds.length > 0) {
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
      createdUserIds,
    ]);
  }
  await closeDatabasePool();
});

describe("Follow Rate Limit & Weekly Follow Quota", () => {
  it("enforces 5 follow requests per minute with 429 + Retry-After and resets after window", async () => {
    for (let i = 0; i < 5; i += 1) {
      const res = await request(app)
        .post(`/api/follows/${targets[i].id}`)
        .set(auth(userB));
      expect(res.status).toBe(200);
    }

    const blocked = await request(app)
      .post(`/api/follows/${targets[5].id}`)
      .set(auth(userB));
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("FOLLOW_RATE_LIMIT_EXCEEDED");
    expect(blocked.body.error.message).toContain("Too many follow requests");
    const retryAfter = Number(blocked.headers["retry-after"]);
    expect(Number.isFinite(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThan(0);
    expect(blocked.body.error.retryAfterSeconds).toBeGreaterThan(0);

    // Expire the 1-minute window in PostgreSQL
    await pool.query(
      `UPDATE rate_limit_counters
       SET reset_time = NOW() - INTERVAL '1 second'
       WHERE key = $1`,
      [`rl:user:follow:user:${userB.id}`]
    );

    const afterReset = await request(app)
      .post(`/api/follows/${targets[5].id}`)
      .set(auth(userB));
    expect(afterReset.status).toBe(200);
    expect(afterReset.body.data.weeklyQuota.used).toBe(6);
  });

  it("does not restore quota on unfollow, counts re-follow, counts follow-back, and ignores failed attempts", async () => {
    // Initial status
    const initStatus = await request(app)
      .get(`/api/follows/status/${targets[0].id}`)
      .set(auth(userA));
    expect(initStatus.status).toBe(200);
    expect(initStatus.body.data.weeklyQuota).toMatchObject({
      limit: 30,
      used: 0,
      remaining: 30,
    });

    // Failed attempts: self-follow (400), invalid UUID (400), missing user (404), blocked (403)
    expect((await request(app).post(`/api/follows/${userA.id}`).set(auth(userA))).status).toBe(400);
    expect((await request(app).post(`/api/follows/not-a-uuid`).set(auth(userA))).status).toBe(400);
    expect((await request(app).post(`/api/follows/99999999-9999-4999-8999-999999999999`).set(auth(userA))).status).toBe(404);
    expect((await request(app).post(`/api/follows/${blockedUser.id}`).set(auth(userA))).status).toBe(403);

    await clearRateLimits([userA.id]);

    const afterFailures = await request(app)
      .get(`/api/follows/status/${targets[0].id}`)
      .set(auth(userA));
    expect(afterFailures.body.data.weeklyQuota.used).toBe(0);
    expect(afterFailures.body.data.weeklyQuota.remaining).toBe(30);

    // Follow target[0] -> used=1
    const f1 = await request(app)
      .post(`/api/follows/${targets[0].id}`)
      .set(auth(userA));
    expect(f1.status).toBe(200);
    expect(f1.body.data.weeklyQuota).toMatchObject({ limit: 30, used: 1, remaining: 29 });

    // Duplicate follow -> idempotent 200, used still 1
    const dup = await request(app)
      .post(`/api/follows/${targets[0].id}`)
      .set(auth(userA));
    expect(dup.status).toBe(200);
    expect(dup.body.data.weeklyQuota.used).toBe(1);

    // Unfollow -> used remains 1 (not restored)
    const unf = await request(app)
      .delete(`/api/follows/${targets[0].id}`)
      .set(auth(userA));
    expect(unf.status).toBe(200);
    expect(unf.body.data.weeklyQuota).toMatchObject({ limit: 30, used: 1, remaining: 29 });

    // Re-follow -> used becomes 2
    const refollow = await request(app)
      .post(`/api/follows/${targets[0].id}`)
      .set(auth(userA));
    expect(refollow.status).toBe(200);
    expect(refollow.body.data.weeklyQuota).toMatchObject({ limit: 30, used: 2, remaining: 28 });

    // Follow Back: target[1] follows userA, then userA follows back -> used becomes 3
    await followUser(targets[1].id, userA.id);
    const statusBeforeBack = await request(app)
      .get(`/api/follows/status/${targets[1].id}`)
      .set(auth(userA));
    expect(statusBeforeBack.body.data.status).toBe("follow_back");

    const followBack = await request(app)
      .post(`/api/follows/${targets[1].id}`)
      .set(auth(userA));
    expect(followBack.status).toBe(200);
    expect(followBack.body.data.status).toBe("following");
    expect(followBack.body.data.weeklyQuota).toMatchObject({ limit: 30, used: 3, remaining: 27 });
  });

  it("enforces 30-follow weekly limit, resets on Monday 00:00 UTC, and prevents concurrent bypass", async () => {
    // userC starts with 0 used; test concurrent 10 requests when 25 are used
    await pool.query(
      `INSERT INTO user_follow_weekly_quotas (user_id, week_start, used_count)
       VALUES ($1, (date_trunc('week', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 25)
       ON CONFLICT (user_id) DO UPDATE SET week_start = EXCLUDED.week_start, used_count = 25`,
      [userC.id]
    );

    // 10 concurrent followUser calls for targets[10..19]: exactly 5 succeed, 5 hit 429
    const results = await Promise.allSettled(
      targets.slice(10, 20).map((t) => followUser(userC.id, t.id))
    );
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(5);
    expect(rejected).toHaveLength(5);

    for (const rej of rejected) {
      if (rej.status === "rejected") {
        expect(rej.reason.statusCode).toBe(429);
        expect(rej.reason.code).toBe("WEEKLY_FOLLOW_LIMIT_REACHED");
      }
    }

    // 31st via HTTP also returns 429 WEEKLY_FOLLOW_LIMIT_REACHED with Retry-After
    const overLimit = await request(app)
      .post(`/api/follows/${targets[20].id}`)
      .set(auth(userC));
    expect(overLimit.status).toBe(429);
    expect(overLimit.body.error.code).toBe("WEEKLY_FOLLOW_LIMIT_REACHED");
    expect(Number(overLimit.headers["retry-after"])).toBeGreaterThan(0);

    // Simulate Monday 00:00 UTC rollover (previous week's week_start)
    await pool.query(
      `UPDATE user_follow_weekly_quotas
       SET week_start = week_start - INTERVAL '7 days'
       WHERE user_id = $1`,
      [userC.id]
    );

    const newWeekRes = await request(app)
      .post(`/api/follows/${targets[20].id}`)
      .set(auth(userC));
    expect(newWeekRes.status).toBe(200);
    expect(newWeekRes.body.data.weeklyQuota).toMatchObject({
      limit: 30,
      used: 1,
      remaining: 29,
    });
  });

  it("prevents count or quota drift under concurrent duplicate follows", async () => {
    const target = targets[25];
    const beforeCounts = await pool.query<{ followers_count: number }>(
      `SELECT followers_count FROM users WHERE id = $1`,
      [target.id]
    );
    expect(Number(beforeCounts.rows[0].followers_count)).toBe(0);

    // Fire 5 concurrent follows for the exact same target
    const concurrent = await Promise.all(
      Array.from({ length: 5 }, () => followUser(userC.id, target.id))
    );
    for (const res of concurrent) {
      expect(res.isFollowing).toBe(true);
    }

    const afterTarget = await pool.query<{ followers_count: number }>(
      `SELECT followers_count FROM users WHERE id = $1`,
      [target.id]
    );
    expect(Number(afterTarget.rows[0].followers_count)).toBe(1);

    const quotaRes = await pool.query<{ used_count: number }>(
      `SELECT used_count FROM user_follow_weekly_quotas WHERE user_id = $1`,
      [userC.id]
    );
    // userC had used=1 from the previous test, so +1 = 2 (never +5)
    expect(Number(quotaRes.rows[0].used_count)).toBe(2);

    const notifRes = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM notifications
       WHERE recipient_id = $1 AND actor_id = $2 AND type = 'follow'`,
      [target.id, userC.id]
    );
    expect(Number(notifRes.rows[0].cnt)).toBe(1);
  });

  it("handles concurrent first-time follows when no quota row exists and enforces 30 max when at 29", async () => {
    const userD = await createUser("d_first");
    const userE = await createUser("e_at29");

    // 1. Concurrent first-time follows when no row exists in user_follow_weekly_quotas
    const firstTimeResults = await Promise.all(
      targets.slice(0, 5).map((t) => followUser(userD.id, t.id))
    );
    expect(firstTimeResults).toHaveLength(5);

    const quotaD = await pool.query<{ used_count: number }>(
      `SELECT used_count FROM user_follow_weekly_quotas WHERE user_id = $1`,
      [userD.id]
    );
    expect(Number(quotaD.rows[0].used_count)).toBe(5);

    // 2. Concurrent follows when quota is at 29: exactly 1 succeeds, 4 fail with 429
    await pool.query(
      `INSERT INTO user_follow_weekly_quotas (user_id, week_start, used_count)
       VALUES ($1, (date_trunc('week', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'), 29)`,
      [userE.id]
    );

    const at29Results = await Promise.allSettled(
      targets.slice(5, 10).map((t) => followUser(userE.id, t.id))
    );
    const fulfilled = at29Results.filter((r) => r.status === "fulfilled");
    const rejected = at29Results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(4);
    for (const rej of rejected) {
      if (rej.status === "rejected") {
        expect(rej.reason.statusCode).toBe(429);
        expect(rej.reason.code).toBe("WEEKLY_FOLLOW_LIMIT_REACHED");
      }
    }

    const quotaE = await pool.query<{ used_count: number }>(
      `SELECT used_count FROM user_follow_weekly_quotas WHERE user_id = $1`,
      [userE.id]
    );
    expect(Number(quotaE.rows[0].used_count)).toBe(30);
  });
});
