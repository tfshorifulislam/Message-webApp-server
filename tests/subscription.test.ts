import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { signAuthToken } from "../src/utils/jwt";

const app = createApp();
const runId = Date.now().toString();

interface TestUser {
  id: string;
  email: string;
  username: string;
  token: string;
}

const users: Record<string, TestUser> = {};
const createdUserIds: string[] = [];

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `sub_${runId}_${suffix}@example.com`;
  const username = `sq${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active)
     VALUES ($1, $2, $3, $4, TRUE)
     RETURNING id`,
    [`sub-test-${runId}-${suffix}`, `Sub ${suffix}`, email, username]
  );
  createdUserIds.push(res.rows[0].id);
  return {
    id: res.rows[0].id,
    email,
    username,
    token: signAuthToken({ sub: res.rows[0].id, email }),
  };
}

async function fundWallet(userId: string, amountBdt: number): Promise<void> {
  await pool.query(
    `INSERT INTO wallets (user_id, balance_poisha)
     VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET balance_poisha = $2`,
    [userId, amountBdt * 100]
  );
}

async function getBalance(user: TestUser): Promise<number> {
  const res = await request(app)
    .get("/api/wallet/me")
    .set(auth(user))
    .expect(200);
  return res.body.data.balance as number;
}

async function getSubscription(user: TestUser) {
  return request(app)
    .get("/api/subscription/me")
    .set(auth(user))
    .expect(200);
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  users.free = await createUser("free");
  users.funded = await createUser("funded");
  users.exact = await createUser("exact");
  users.admin = await createUser("admin");
  await pool.query("UPDATE users SET role = 'admin' WHERE id = $1", [
    users.admin.id,
  ]);
  await fundWallet(users.funded.id, 1000);
  await fundWallet(users.exact.id, 150);
});

afterAll(async () => {
  for (const id of createdUserIds) {
    await pool.query("DELETE FROM users WHERE id = $1", [id]);
  }
  await closeDatabasePool();
});

describe("subscription plan and status", () => {
  it("requires authentication for status", async () => {
    await request(app).get("/api/subscription/me").expect(401);
  });

  it("requires authentication for purchase", async () => {
    await request(app).post("/api/subscription/purchase").expect(401);
  });

  it("returns the verified creator plan", async () => {
    const res = await request(app)
      .get("/api/subscription/plan")
      .set(auth(users.free))
      .expect(200);
    expect(res.body.data.plan).toBe("verified_creator");
    expect(res.body.data.amount).toBe(150);
    expect(res.body.data.days).toBe(30);
    expect(res.body.data.currency).toBe("BDT");
  });

  it("reports not subscribed for a user with no subscription", async () => {
    const res = await getSubscription(users.free);
    expect(res.body.data.status).toBe("expired");
    expect(res.body.data.isActive).toBe(false);
    expect(res.body.data.expiresAt).toBeNull();
    expect(res.body.data.daysRemaining).toBe(0);
  });
});

describe("subscription purchase", () => {
  it("purchases the subscription and debits the wallet", async () => {
    const before = await getBalance(users.funded);
    const res = await request(app)
      .post("/api/subscription/purchase")
      .set(auth(users.funded))
      .expect(200);
    expect(res.body.data.status).toBe("active");
    expect(res.body.data.isRenewal).toBe(false);
    expect(res.body.data.transactionId).toBeDefined();
    expect(res.body.data.balance).toBe(before - 150);
    const expiresAt = new Date(res.body.data.expiresAt);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());

    const status = await getSubscription(users.funded);
    expect(status.body.data.status).toBe("active");
    expect(status.body.data.isActive).toBe(true);
    expect(status.body.data.daysRemaining).toBeGreaterThan(0);

    const txns = await request(app)
      .get("/api/wallet/transactions?limit=5")
      .set(auth(users.funded))
      .expect(200);
    const subTxn = txns.body.data.items.find(
      (entry: { category: string; title: string }) =>
        entry.category === "subscription"
    );
    expect(subTxn).toBeDefined();
    expect(subTxn.kind).toBe("debit");
    expect(subTxn.title).toBe("Verified Creator Subscription");
    expect(subTxn.amount).toBe(150);
    expect(subTxn.status).toBe("completed");
  });

  it("rejects purchase with insufficient balance", async () => {
    await request(app)
      .post("/api/subscription/purchase")
      .set(auth(users.free))
      .expect(400);
    expect(await getBalance(users.free)).toBe(0);
    const status = await getSubscription(users.free);
    expect(status.body.data.status).toBe("expired");
  });

  it("allows purchase with exactly ৳150 balance", async () => {
    const res = await request(app)
      .post("/api/subscription/purchase")
      .set(auth(users.exact))
      .expect(200);
    expect(res.body.data.status).toBe("active");
    expect(res.body.data.balance).toBe(0);
    expect(await getBalance(users.exact)).toBe(0);
  });

  it("renewal extends an active subscription by 30 days", async () => {
    const first = await request(app)
      .post("/api/subscription/purchase")
      .set(auth(users.funded))
      .expect(200);
    const firstExpiry = new Date(first.body.data.expiresAt).getTime();

    await new Promise((resolve) => setTimeout(resolve, 1200));

    const second = await request(app)
      .post("/api/subscription/purchase")
      .set(auth(users.funded))
      .expect(200);
    expect(second.body.data.isRenewal).toBe(true);
    const secondExpiry = new Date(second.body.data.expiresAt).getTime();
    expect(secondExpiry).toBeGreaterThan(firstExpiry);
    const diffDays = (secondExpiry - firstExpiry) / 86_400_000;
    expect(diffDays).toBeGreaterThan(29);
    expect(diffDays).toBeLessThan(31);
  });

  it("prevents concurrent double-purchase with exactly ৳150", async () => {
    const contender = await createUser("contender");
    await fundWallet(contender.id, 150);

    const results = await Promise.all([
      request(app).post("/api/subscription/purchase").set(auth(contender)),
      request(app).post("/api/subscription/purchase").set(auth(contender)),
    ]);

    const successes = results.filter((r) => r.status === 200);
    const failures = results.filter((r) => r.status === 400);
    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0].body.error.code).toBe("INSUFFICIENT_BALANCE");
    expect(await getBalance(contender)).toBe(0);

    const count = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM creator_subscriptions WHERE user_id = $1`,
      [contender.id]
    );
    expect(Number(count.rows[0].count)).toBe(1);
    createdUserIds.push(contender.id);
  });
});

describe("subscription expiry and monetization integration", () => {
  it("expired subscription fails the monetization verified criterion", async () => {
    const expiredUser = await createUser("expired");
    await fundWallet(expiredUser.id, 150);
    await request(app)
      .post("/api/subscription/purchase")
      .set(auth(expiredUser))
      .expect(200);
    // `users.verified_until` is the badge source of truth; expiry is the
    // same instant in both columns (every activation writes both).
    await pool.query(
      `UPDATE creator_subscriptions SET expires_at = NOW() - INTERVAL '1 day' WHERE user_id = $1`,
      [expiredUser.id]
    );
    await pool.query(
      `UPDATE users SET verified_until = NOW() - INTERVAL '1 day' WHERE id = $1`,
      [expiredUser.id]
    );

    const status = await getSubscription(expiredUser);
    expect(status.body.data.status).toBe("expired");
    expect(status.body.data.isActive).toBe(false);

    const eligibility = await request(app)
      .get("/api/monetization/eligibility")
      .set(auth(expiredUser))
      .expect(200);
    const verified = eligibility.body.data.criteria.find(
      (c: { key: string }) => c.key === "verified"
    );
    expect(verified.met).toBe(false);
    expect(eligibility.body.data.eligible).toBe(false);
    createdUserIds.push(expiredUser.id);
  });
});
