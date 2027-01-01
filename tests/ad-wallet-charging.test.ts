import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { signAuthToken } from "../src/utils/jwt";

const app = createApp();
const runId = Date.now().toString();

const INSUFFICIENT_MESSAGE =
  "Insufficient wallet balance. Please add money to your wallet.";
const MIN_BUDGET_MESSAGE = "Minimum ad budget is ৳100.";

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
  const email = `adw_${runId}_${suffix}@example.com`;
  const username = `aw${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active)
     VALUES ($1, $2, $3, $4, TRUE)
     RETURNING id`,
    [`adw-test-${runId}-${suffix}`, `AdW ${suffix}`, email, username]
  );
  createdUserIds.push(res.rows[0].id);
  return {
    id: res.rows[0].id,
    email,
    username,
    token: signAuthToken({ sub: res.rows[0].id, email }),
  };
}

async function createPost(author: TestUser): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO user_statuses (user_id, type, text_content, visibility)
     VALUES ($1, 'text', 'promotable post', 'public')
     RETURNING id`,
    [author.id]
  );
  return res.rows[0].id;
}

async function setBalance(user: TestUser, poisha: number): Promise<void> {
  await pool.query(
    `INSERT INTO wallets (user_id, balance_poisha)
     VALUES ($1, $2)
     ON CONFLICT (user_id) DO UPDATE SET balance_poisha = $2`,
    [user.id, poisha]
  );
}

async function getBalance(user: TestUser): Promise<number> {
  const res = await request(app).get("/api/wallet/me").set(auth(user)).expect(200);
  return res.body.data.balance as number;
}

async function countCampaigns(user: TestUser): Promise<number> {
  const res = await pool.query<{ count: string }>(
    "SELECT COUNT(*)::text AS count FROM ad_campaigns WHERE advertiser_id = $1",
    [user.id]
  );
  return Number(res.rows[0].count);
}

async function adTransactions(
  user: TestUser,
  campaignId?: string
): Promise<Array<Record<string, unknown>>> {
  const res = await pool.query(
    `SELECT kind, category, status, amount_poisha::text AS amount_poisha,
            reference_id
     FROM wallet_transactions
     WHERE user_id = $1 AND category IN ('ad_campaign', 'refund')
       AND ($2::uuid IS NULL OR reference_id = $2)
     ORDER BY created_at, id`,
    [user.id, campaignId ?? null]
  );
  return res.rows as Array<Record<string, unknown>>;
}

function campaignDates() {
  return {
    startAt: new Date(Date.now() - 3600000).toISOString(),
    endAt: new Date(Date.now() + 7 * 86400000).toISOString(),
  };
}

function createCampaign(user: TestUser, postId: string, budget: number) {
  return request(app)
    .post("/api/ads/campaigns")
    .set(auth(user))
    .send({ postId, budget, ...campaignDates() });
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  users.admin = await createUser("admin");
  await pool.query("UPDATE users SET role = 'admin' WHERE id = $1", [
    users.admin.id,
  ]);
  users.zero = await createUser("zero");
  users.below = await createUser("below");
  users.exact = await createUser("exact");
  users.larger = await createUser("larger");
  users.concurrent = await createUser("concurrent");
  users.retry = await createUser("retry");
  users.rollback = await createUser("rollback");
  users.reject = await createUser("reject");
  users.cancel = await createUser("cancel");
  users.delta = await createUser("delta");
});

afterAll(async () => {
  for (const id of createdUserIds) {
    await pool.query("DELETE FROM users WHERE id = $1", [id]);
  }
  await closeDatabasePool();
});

describe("ad creation wallet/ minimum-budget gates", () => {
  it("rejects a campaign with a zero wallet balance and deducts nothing", async () => {
    const postId = await createPost(users.zero);
    const res = await createCampaign(users.zero, postId, 100).expect(400);
    expect(res.body.error.message).toBe(INSUFFICIENT_MESSAGE);
    expect(res.body.error.code).toBe("INSUFFICIENT_BALANCE");
    expect(await countCampaigns(users.zero)).toBe(0);
    expect(await getBalance(users.zero)).toBe(0);
    expect(await adTransactions(users.zero)).toHaveLength(0);
  });

  it("rejects when the balance is below ৳100 and deducts nothing", async () => {
    await setBalance(users.below, 5000); // ৳50
    const postId = await createPost(users.below);
    const res = await createCampaign(users.below, postId, 100).expect(400);
    expect(res.body.error.message).toBe(INSUFFICIENT_MESSAGE);
    expect(await countCampaigns(users.below)).toBe(0);
    expect(await getBalance(users.below)).toBe(50);
    expect(await adTransactions(users.below)).toHaveLength(0);
  });

  it("accepts exactly ৳100 balance for a ৳100 budget and drains the wallet", async () => {
    await setBalance(users.exact, 10000); // ৳100
    const postId = await createPost(users.exact);
    const res = await createCampaign(users.exact, postId, 100).expect(201);
    expect(res.body.data.status).toBe("pending");
    expect(await getBalance(users.exact)).toBe(0);
    expect(await countCampaigns(users.exact)).toBe(1);
    const txns = await adTransactions(users.exact, res.body.data.id);
    expect(txns).toHaveLength(1);
    expect(txns[0]).toMatchObject({
      kind: "debit",
      category: "ad_campaign",
      status: "pending",
      amount_poisha: "10000",
    });
  });

  it("accepts a larger campaign when the balance covers it", async () => {
    await setBalance(users.larger, 50000); // ৳500
    const postId = await createPost(users.larger);
    const res = await createCampaign(users.larger, postId, 250).expect(201);
    expect(res.body.data.budget).toBe(250);
    expect(await getBalance(users.larger)).toBe(250);
    const txns = await adTransactions(users.larger, res.body.data.id);
    expect(txns).toHaveLength(1);
    expect(txns[0]).toMatchObject({ amount_poisha: "25000", status: "pending" });
  });

  it("rejects a budget below ৳100 with the exact minimum error", async () => {
    await setBalance(users.rollback, 50000); // ample balance, isolating the minimum gate
    const postId = await createPost(users.rollback);
    const res = await createCampaign(users.rollback, postId, 99).expect(400);
    expect(res.body.error.message).toBe(MIN_BUDGET_MESSAGE);
    expect(res.body.error.code).toBe("MIN_AD_BUDGET");
    expect(await countCampaigns(users.rollback)).toBe(0);
    expect(await getBalance(users.rollback)).toBe(500);
    expect(await adTransactions(users.rollback)).toHaveLength(0);
  });

  it("rolls back the campaign insert when the wallet charge fails", async () => {
    // Budget (৳200) exceeds balance (৳150): the charge fails after the
    // campaign insert inside the transaction, so nothing persists.
    await setBalance(users.rollback, 15000);
    const postId = await createPost(users.rollback);
    const res = await createCampaign(users.rollback, postId, 200).expect(400);
    expect(res.body.error.message).toBe(INSUFFICIENT_MESSAGE);
    expect(await countCampaigns(users.rollback)).toBe(0);
    expect(await getBalance(users.rollback)).toBe(150);
    expect(await adTransactions(users.rollback)).toHaveLength(0);
  });
});

describe("ad wallet concurrency and retries", () => {
  it("allows only one of two concurrent campaigns the balance can fund", async () => {
    await setBalance(users.concurrent, 100000); // ৳1000
    const firstPostId = await createPost(users.concurrent);
    const secondPostId = await createPost(users.concurrent);

    const [first, second] = await Promise.all([
      createCampaign(users.concurrent, firstPostId, 1000),
      createCampaign(users.concurrent, secondPostId, 1000),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([201, 400]);
    const loser = first.status === 400 ? first : second;
    expect(loser.body.error.message).toBe(INSUFFICIENT_MESSAGE);

    expect(await countCampaigns(users.concurrent)).toBe(1);
    expect(await getBalance(users.concurrent)).toBe(0);
    const txns = await adTransactions(users.concurrent);
    expect(txns).toHaveLength(1);
    expect(txns[0]).toMatchObject({
      kind: "debit",
      category: "ad_campaign",
      amount_poisha: "100000",
    });
  });

  it("does not double-deduct on a duplicate create/retry for the same post", async () => {
    await setBalance(users.retry, 10000); // exactly one ৳100 campaign
    const postId = await createPost(users.retry);
    await createCampaign(users.retry, postId, 100).expect(201);

    const retry = await createCampaign(users.retry, postId, 100).expect(409);
    expect(retry.body.error.code).toBe("CAMPAIGN_EXISTS");

    expect(await countCampaigns(users.retry)).toBe(1);
    expect(await getBalance(users.retry)).toBe(0);
    expect(await adTransactions(users.retry)).toHaveLength(1);
  });
});

describe("ad wallet lifecycle (approve / reject / cancel / budget edits)", () => {
  it("settles the debit on admin approval without moving money again", async () => {
    await setBalance(users.larger, 50000);
    const postId = await createPost(users.larger);
    const created = await createCampaign(users.larger, postId, 100).expect(201);
    const campaignId = created.body.data.id as string;
    expect(await getBalance(users.larger)).toBe(400);

    await request(app)
      .patch(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.admin))
      .send({ status: "active" })
      .expect(200);

    expect(await getBalance(users.larger)).toBe(400);
    const txns = await adTransactions(users.larger, campaignId);
    expect(txns).toHaveLength(1);
    expect(txns[0]).toMatchObject({ kind: "debit", status: "completed" });
  });

  it("refunds a pending campaign rejected by an admin", async () => {
    await setBalance(users.reject, 100000); // ৳1000
    const postId = await createPost(users.reject);
    const created = await createCampaign(users.reject, postId, 100).expect(201);
    const campaignId = created.body.data.id as string;
    expect(await getBalance(users.reject)).toBe(900);

    await request(app)
      .patch(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.admin))
      .send({ status: "rejected" })
      .expect(200);

    expect(await getBalance(users.reject)).toBe(1000);
    const txns = await adTransactions(users.reject, campaignId);
    expect(txns).toHaveLength(2);
    expect(txns[0]).toMatchObject({
      kind: "debit",
      category: "ad_campaign",
      status: "rejected",
    });
    expect(txns[1]).toMatchObject({
      kind: "credit",
      category: "refund",
      status: "completed",
      amount_poisha: "10000",
    });
  });

  it("refunds a pending campaign cancelled by its owner", async () => {
    await setBalance(users.cancel, 100000); // ৳1000
    const postId = await createPost(users.cancel);
    const created = await createCampaign(users.cancel, postId, 100).expect(201);
    const campaignId = created.body.data.id as string;
    expect(await getBalance(users.cancel)).toBe(900);

    await request(app)
      .delete(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.cancel))
      .expect(200);

    expect(await getBalance(users.cancel)).toBe(1000);
  });

  it("charges/refunds budget deltas atomically and rejects underfunded increases", async () => {
    await setBalance(users.delta, 30000); // ৳300
    const postId = await createPost(users.delta);
    const created = await createCampaign(users.delta, postId, 100).expect(201);
    const campaignId = created.body.data.id as string;
    expect(await getBalance(users.delta)).toBe(200);

    // Increase 100 -> 250 charges the ৳150 delta.
    const raised = await request(app)
      .patch(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.delta))
      .send({ budget: 250 })
      .expect(200);
    expect(raised.body.data.budget).toBe(250);
    expect(await getBalance(users.delta)).toBe(50);

    // Increase beyond the balance fails and leaves budget/balance intact.
    const tooHigh = await request(app)
      .patch(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.delta))
      .send({ budget: 400 })
      .expect(400);
    expect(tooHigh.body.error.message).toBe(INSUFFICIENT_MESSAGE);
    expect(await getBalance(users.delta)).toBe(50);
    const current = await request(app)
      .get(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.delta))
      .expect(200);
    expect(current.body.data.budget).toBe(250);

    // Below-minimum budgets are rejected on update too.
    const belowMin = await request(app)
      .patch(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.delta))
      .send({ budget: 50 })
      .expect(400);
    expect(belowMin.body.error.message).toBe(MIN_BUDGET_MESSAGE);

    // Decrease 250 -> 150 refunds the ৳100 delta.
    await request(app)
      .patch(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.delta))
      .send({ budget: 150 })
      .expect(200);
    expect(await getBalance(users.delta)).toBe(150);
  });

  it("refunds an active campaign with 0 impressions on deletion and prevents double-refund", async () => {
    await setBalance(users.cancel, 50000); // ৳500
    const postId = await createPost(users.cancel);
    const created = await createCampaign(users.cancel, postId, 120).expect(201);
    const campaignId = created.body.data.id as string;
    expect(await getBalance(users.cancel)).toBe(380);

    await request(app)
      .patch(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.admin))
      .send({ status: "active" })
      .expect(200);

    await request(app)
      .delete(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.cancel))
      .expect(200);
    expect(await getBalance(users.cancel)).toBe(500);

    // Second delete must fail with 409 and NOT refund again
    await request(app)
      .delete(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.cancel))
      .expect(409);
    expect(await getBalance(users.cancel)).toBe(500);
  });

  it("refunds only the unspent budget when deleting an active campaign with served impressions", async () => {
    await setBalance(users.larger, 50000); // ৳500
    const postId = await createPost(users.larger);
    const created = await createCampaign(users.larger, postId, 100).expect(201);
    const campaignId = created.body.data.id as string;
    expect(await getBalance(users.larger)).toBe(400);

    await request(app)
      .patch(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.admin))
      .send({ status: "active" })
      .expect(200);

    // Record 25 impressions (৳25 spent)
    for (let i = 0; i < 25; i++) {
      const viewerRes = await pool.query<{ id: string }>(
        `INSERT INTO users (google_id, name, email, username)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [
          `g-imp-${Date.now()}-${i}`,
          `Imp ${i}`,
          `imp_${Date.now()}_${i}@test.local`,
          `imp_${Date.now()}_${i}`,
        ]
      );
      createdUserIds.push(viewerRes.rows[0].id);
      await pool.query(
        `INSERT INTO ad_impressions (campaign_id, post_id, user_id) VALUES ($1, $2, $3)`,
        [campaignId, postId, viewerRes.rows[0].id]
      );
    }

    await request(app)
      .delete(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.larger))
      .expect(200);

    // 400 + (100 - 25) = 475
    expect(await getBalance(users.larger)).toBe(475);
  });

  it("refunds exactly once under concurrent campaign deletion requests", async () => {
    await setBalance(users.reject, 50000); // ৳500
    const postId = await createPost(users.reject);
    const created = await createCampaign(users.reject, postId, 100).expect(201);
    const campaignId = created.body.data.id as string;
    expect(await getBalance(users.reject)).toBe(400);

    const [r1, r2] = await Promise.all([
      request(app)
        .delete(`/api/ads/campaigns/${campaignId}`)
        .set(auth(users.reject)),
      request(app)
        .delete(`/api/ads/campaigns/${campaignId}`)
        .set(auth(users.reject)),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    expect(await getBalance(users.reject)).toBe(500);
    const refunds = (await adTransactions(users.reject, campaignId)).filter(
      (t) => t.kind === "credit" && t.category === "refund"
    );
    expect(refunds).toHaveLength(1);
  });

  it("refunds a live campaign once when the underlying post is deleted", async () => {
    await setBalance(users.delta, 50000); // ৳500
    const postId = await createPost(users.delta);
    const created = await createCampaign(users.delta, postId, 100).expect(201);
    const campaignId = created.body.data.id as string;
    expect(await getBalance(users.delta)).toBe(400);

    await request(app)
      .patch(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.admin))
      .send({ status: "active" })
      .expect(200);

    await request(app)
      .delete(`/api/statuses/${postId}`)
      .set(auth(users.delta))
      .expect(200);

    expect(await getBalance(users.delta)).toBe(500);
  });

  it("serializes concurrent post deletion and ad campaign creation without losing wallet funds", async () => {
    await setBalance(users.cancel, 50000); // ৳500
    const postId = await createPost(users.cancel);

    const [delRes, createRes] = await Promise.all([
      request(app).delete(`/api/statuses/${postId}`).set(auth(users.cancel)),
      createCampaign(users.cancel, postId, 100),
    ]);

    expect(delRes.status).toBe(200);
    expect([201, 404, 422]).toContain(createRes.status);
    // Whether campaign was created before delete (and refunded) or rejected after delete,
    // wallet balance must always be ৳500.
    expect(await getBalance(users.cancel)).toBe(500);
  });
});
