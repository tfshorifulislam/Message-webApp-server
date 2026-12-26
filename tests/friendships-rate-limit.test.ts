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

async function send(to: TestUser, recipientId: string) {
  return request(app)
    .post("/api/friendships/requests")
    .set(auth(to))
    .send({ recipientId });
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  users.A = await createUser("a");
  users.B = await createUser("b");
  for (let i = 1; i <= 32; i += 1) {
    targets.push(await createUser(`t${i}`));
  }
});

afterAll(async () => {
  if (createdUserIds.length > 0) {
    await pool.query(
      "DELETE FROM friendship_requests WHERE sender_id = ANY($1::uuid[]) OR recipient_id = ANY($1::uuid[])",
      [createdUserIds]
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

describe("Mutual request rolling 7-day limit (production route)", () => {
  it("allows 30 outgoing requests within an hour (no hourly limit) and rejects the 31st with exact weekly 429", async () => {
    for (let i = 0; i < 30; i += 1) {
      const res = await send(users.A, targets[i].id);
      expect(res.status).toBe(201);
      expect(res.headers["x-mutual-weekly-ratelimit-limit"]).toBe("30");
      expect(res.headers["x-mutual-weekly-ratelimit-remaining"]).toBe(
        String(29 - i)
      );
    }

    // Duplicate pending request returns 409, not 429 hourly limit, and does
    // not change the quota check before it.
    const dup = await send(users.A, targets[0].id);
    expect(dup.status).toBe(409);

    const blocked = await send(users.A, targets[30].id);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("WEEKLY_MUTUAL_REQUEST_LIMIT_REACHED");
    expect(blocked.body.error.message).toBe(
      "Weekly mutual request limit reached"
    );
    expect(blocked.body.error.message.toLowerCase()).not.toContain("hour");
    expect(blocked.headers["x-mutual-weekly-ratelimit-limit"]).toBe("30");
    expect(blocked.headers["x-mutual-weekly-ratelimit-remaining"]).toBe("0");

    const retryAfter = Number(blocked.headers["retry-after"]);
    expect(Number.isFinite(retryAfter)).toBe(true);
    // Oldest of the 30 just-created requests expires ~7 days from now.
    expect(retryAfter).toBeGreaterThan(6 * 24 * 60 * 60);
  });

  it("User B keeps an independent rolling 7-day counter and cancelled requests still count", async () => {
    const first = await send(users.B, targets[0].id);
    expect(first.status).toBe(201);

    const cancelRes = await request(app)
      .post(`/api/friendships/requests/${first.body.data.id}/cancel`)
      .set(auth(users.B));
    expect(cancelRes.status).toBe(200);

    // Cancel did not restore quota: remaining should still be 29.
    const second = await send(users.B, targets[1].id);
    expect(second.status).toBe(201);
    expect(second.headers["x-mutual-weekly-ratelimit-remaining"]).toBe("28");
  });

  it("allows sending again once the oldest request ages outside the rolling 7-day window", async () => {
    await pool.query(
      `UPDATE friendship_requests
       SET created_at = NOW() - INTERVAL '8 days'
       WHERE id = (
         SELECT id FROM friendship_requests
         WHERE sender_id = $1
         ORDER BY created_at ASC
         LIMIT 1
       )`,
      [users.A.id]
    );

    const allowed = await send(users.A, targets[30].id);
    expect(allowed.status).toBe(201);
    expect(allowed.headers["x-mutual-weekly-ratelimit-remaining"]).toBe("0");

    const blockedAgain = await send(users.A, targets[31].id);
    expect(blockedAgain.status).toBe(429);
    expect(blockedAgain.body.error.message).toBe(
      "Weekly mutual request limit reached"
    );
  });

  it("unauthenticated requests are rejected with 401", async () => {
    const res = await request(app)
      .post("/api/friendships/requests")
      .send({ recipientId: users.B.id });
    expect(res.status).toBe(401);
  });
});

describe("Mutual request global rolling 7-day withdrawal limit", () => {
  it("does not count failed withdrawals and allows the first valid withdrawal", async () => {
    const sender = await createUser("w1");
    const recipient1 = await createUser("w1r1");
    const recipient2 = await createUser("w1r2");

    // Failed withdrawal: non-existent request
    const notFound = await request(app)
      .post(
        "/api/friendships/requests/99999999-9999-4999-8999-999999999999/cancel"
      )
      .set(auth(sender));
    expect(notFound.status).toBe(404);

    // Send a request to recipient1
    const send1 = await send(sender, recipient1.id);
    expect(send1.status).toBe(201);
    const req1Id = send1.body.data.id;

    // Failed withdrawal: unauthorized user (recipient1 tries to cancel)
    const forbidden = await request(app)
      .post(`/api/friendships/requests/${req1Id}/cancel`)
      .set(auth(recipient1));
    expect(forbidden.status).toBe(403);

    // First valid withdrawal by sender succeeds
    const firstCancel = await request(app)
      .post(`/api/friendships/requests/${req1Id}/cancel`)
      .set(auth(sender));
    expect(firstCancel.status).toBe(200);
    expect(firstCancel.body.data.status).toBe("cancelled");
    expect(firstCancel.body.data.respondedAt).toBeTruthy();

    // Failed withdrawal: cancelling an already-cancelled request returns 409
    const alreadyCancelled = await request(app)
      .post(`/api/friendships/requests/${req1Id}/cancel`)
      .set(auth(sender));
    expect(alreadyCancelled.status).toBe(409);

    // Re-send to the same recipient1 -> second withdrawal is blocked with 429
    const sendAgainSame = await send(sender, recipient1.id);
    expect(sendAgainSame.status).toBe(201);
    const secondCancelSame = await request(app)
      .post(`/api/friendships/requests/${sendAgainSame.body.data.id}/cancel`)
      .set(auth(sender));
    expect(secondCancelSame.status).toBe(429);
    expect(secondCancelSame.body.error.code).toBe(
      "WEEKLY_MUTUAL_WITHDRAWAL_LIMIT_REACHED"
    );
    expect(secondCancelSame.body.error.message).toMatch(/Try again in/i);
    expect(secondCancelSame.body.error.details).toMatchObject({
      limit: 1,
      windowDays: 7,
    });
    expect(
      secondCancelSame.body.error.details.retryAfterSeconds
    ).toBeGreaterThan(6 * 24 * 60 * 60);
    expect(
      Number(secondCancelSame.headers["retry-after"])
    ).toBeGreaterThan(6 * 24 * 60 * 60);

    // Send to a DIFFERENT recipient2 -> withdrawal is STILL blocked (per-user, not per-recipient)
    const sendOther = await send(sender, recipient2.id);
    expect(sendOther.status).toBe(201);
    const blockedDifferentRecipient = await request(app)
      .post(`/api/friendships/requests/${sendOther.body.data.id}/cancel`)
      .set(auth(sender));
    expect(blockedDifferentRecipient.status).toBe(429);
    expect(blockedDifferentRecipient.body.error.code).toBe(
      "WEEKLY_MUTUAL_WITHDRAWAL_LIMIT_REACHED"
    );

    // Age the previous withdrawal outside the 7-day rolling window
    await pool.query(
      `UPDATE friendship_requests
       SET responded_at = NOW() - INTERVAL '7 days 1 minute'
       WHERE id = $1`,
      [req1Id]
    );

    // Withdrawal is now allowed again
    const allowedAfter7Days = await request(app)
      .post(`/api/friendships/requests/${sendOther.body.data.id}/cancel`)
      .set(auth(sender));
    expect(allowedAfter7Days.status).toBe(200);
    expect(allowedAfter7Days.body.data.status).toBe("cancelled");
  });

  it("prevents concurrent withdrawals by the same user from bypassing the 7-day limit", async () => {
    const sender = await createUser("wc");
    const r1 = await createUser("wcr1");
    const r2 = await createUser("wcr2");

    const [s1, s2] = await Promise.all([send(sender, r1.id), send(sender, r2.id)]);
    expect(s1.status).toBe(201);
    expect(s2.status).toBe(201);

    const [c1, c2] = await Promise.all([
      request(app)
        .post(`/api/friendships/requests/${s1.body.data.id}/cancel`)
        .set(auth(sender)),
      request(app)
        .post(`/api/friendships/requests/${s2.body.data.id}/cancel`)
        .set(auth(sender)),
    ]);

    const statuses = [c1.status, c2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 429]);
  });
});
