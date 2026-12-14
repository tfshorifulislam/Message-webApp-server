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
let adPostId = "";
let organicPostId = "";
let campaignId = "";

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `dash_${runId}_${suffix}@example.com`;
  const username = `ds${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active)
     VALUES ($1, $2, $3, $4, TRUE)
     RETURNING id`,
    [`dash-test-${runId}-${suffix}`, `Dash ${suffix}`, email, username]
  );
  createdUserIds.push(res.rows[0].id);
  return {
    id: res.rows[0].id,
    email,
    username,
    token: signAuthToken({ sub: res.rows[0].id, email }),
  };
}

async function createPost(author: TestUser, type: "text" | "video", text: string) {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO user_statuses (user_id, type, text_content, visibility)
     VALUES ($1, $2, $3, 'public')
     RETURNING id`,
    [author.id, type, text]
  );
  return res.rows[0].id;
}

function futureDays(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });

  users.owner = await createUser("owner");
  users.viewer = await createUser("viewer");
  users.advertiser = await createUser("advertiser");
  users.other = await createUser("other");
  users.admin = await createUser("admin");
  users.eligible = await createUser("eligible");

  await pool.query("UPDATE users SET role = 'admin' WHERE id = $1", [
    users.admin.id,
  ]);

  // Fund the advertiser's wallet (100_000 BDT) for wallet-charged ads.
  await pool.query(
    `INSERT INTO wallets (user_id, balance_poisha)
     VALUES ($1, 10000000)
     ON CONFLICT (user_id) DO UPDATE SET balance_poisha = 10000000`,
    [users.advertiser.id]
  );

  // Dashboard fixtures: owner's post viewed by viewer; one new mutual.
  const ownerPostId = await createPost(users.owner, "text", "owner post");
  await pool.query(
    `INSERT INTO feed_impressions (user_id, status_id) VALUES ($1, $2)
     ON CONFLICT DO NOTHING`,
    [users.viewer.id, ownerPostId]
  );
  const [mfOne, mfTwo] = [users.owner.id, users.other.id].sort();
  await pool.query(
    `INSERT INTO mutual_friendships (user_one_id, user_two_id)
     VALUES ($1, $2)`,
    [mfOne, mfTwo]
  );

  // Ads fixtures: advertiser post + an unrelated organic post.
  adPostId = await createPost(users.advertiser, "text", "promoted post");
  organicPostId = await createPost(users.other, "text", "organic post");

  // Monetization fixtures for the eligible user: 200-day-old account
  // (>= 90 days), 1,000 mutuals (>= 300), 5 public videos/reels, and a
  // verified account â€” all four current criteria met.
  await pool.query(
    `UPDATE users SET created_at = NOW() - INTERVAL '200 days',
                        is_verified = TRUE
     WHERE id = $1`,
    [users.eligible.id]
  );
  await pool.query(
    `INSERT INTO users (google_id, name, email, username, is_active)
     SELECT 'mz-test-${runId}-' || g,
            'MZ ' || g,
            'mz_${runId}_' || g || '@example.com',
            'mz${runId}' || g,
            TRUE
     FROM generate_series(1, 1000) AS g`
  );
  await pool.query(
    `INSERT INTO mutual_friendships (user_one_id, user_two_id)
     SELECT LEAST(u.id, $1), GREATEST(u.id, $1)
     FROM users u
     WHERE u.email LIKE 'mz_${runId}_%@example.com'`,
    [users.eligible.id]
  );
  for (let i = 0; i < 5; i += 1) {
    await createPost(users.eligible, "video", `eligible video ${i}`);
  }

  // The monetization "verified" criterion is now the paid Verified
  // Creator subscription. Give the eligible user an active 30-day
  // subscription so all four criteria can be met.
  await pool.query(
    `INSERT INTO creator_subscriptions (user_id, expires_at)
     VALUES ($1, NOW() + INTERVAL '30 days')`,
    [users.eligible.id]
  );
});

afterAll(async () => {
  await pool.query("DELETE FROM users WHERE email LIKE $1", [
    `mz_${runId}_%@example.com`,
  ]);
  for (const id of createdUserIds) {
    await pool.query("DELETE FROM users WHERE id = $1", [id]);
  }
  await closeDatabasePool();
});

describe("dashboard insights", () => {
  it("requires authentication", async () => {
    await request(app).get("/api/dashboard/insights").expect(401);
  });

  it("returns real views and new mutuals for the default period", async () => {
    const res = await request(app)
      .get("/api/dashboard/insights")
      .set(auth(users.owner))
      .expect(200);
    expect(res.body.data.views).toBe(1);
    expect(res.body.data.newMutuals).toBe(1);
    expect(res.body.data.verified).toBe(false);
    expect(new Date(res.body.data.periodEnd).getTime()).toBeGreaterThan(
      new Date(res.body.data.periodStart).getTime()
    );
  });

  it("returns zero for a past period with no events", async () => {
    const from = new Date(Date.now() - 400 * 86400000).toISOString();
    const to = new Date(Date.now() - 300 * 86400000).toISOString();
    const res = await request(app)
      .get(`/api/dashboard/insights?from=${from}&to=${to}`)
      .set(auth(users.owner))
      .expect(200);
    expect(res.body.data.views).toBe(0);
    expect(res.body.data.newMutuals).toBe(0);
  });

  it("rejects an inverted period", async () => {
    const res = await request(app)
      .get(
        `/api/dashboard/insights?from=${futureDays(1)}&to=${futureDays(-1)}`
      )
      .set(auth(users.owner));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});

describe("ad campaigns", () => {
  it("creates a campaign in pending review state", async () => {
    const res = await request(app)
      .post("/api/ads/campaigns")
      .set(auth(users.advertiser))
      .send({
        postId: adPostId,
        budget: 1000,
        startAt: new Date(Date.now() - 3600000).toISOString(),
        endAt: futureDays(7),
      })
      .expect(201);
    campaignId = res.body.data.id;
    expect(res.body.data.status).toBe("pending");
    expect(res.body.data.effectiveStatus).toBe("pending");

    // The ৳1000 budget is charged atomically: wallet debited and a
    // pending ad_campaign ledger row references the campaign.
    const wallet = await request(app)
      .get("/api/wallet/me")
      .set(auth(users.advertiser))
      .expect(200);
    expect(wallet.body.data.balance).toBe(99000);
    const debit = await pool.query<{
      status: string;
      amount_poisha: string;
      category: string;
    }>(
      `SELECT status, amount_poisha, category FROM wallet_transactions
       WHERE reference_id = $1 AND category = 'ad_campaign' AND kind = 'debit'`,
      [campaignId]
    );
    expect(debit.rows).toHaveLength(1);
    expect(debit.rows[0]).toMatchObject({
      status: "pending",
      amount_poisha: "100000",
      category: "ad_campaign",
    });
  });

  it("rejects promoting another user's post", async () => {
    await request(app)
      .post("/api/ads/campaigns")
      .set(auth(users.viewer))
      .send({
        postId: adPostId,
        budget: 1000,
        startAt: new Date().toISOString(),
        endAt: futureDays(7),
      })
      .expect(404);
  });

  it("rejects a duplicate live campaign for the same post", async () => {
    await request(app)
      .post("/api/ads/campaigns")
      .set(auth(users.advertiser))
      .send({
        postId: adPostId,
        budget: 1000,
        startAt: new Date().toISOString(),
        endAt: futureDays(7),
      })
      .expect(409);
  });

  it("rejects a budget below the ৳100 minimum with the exact error", async () => {
    const res = await request(app)
      .post("/api/ads/campaigns")
      .set(auth(users.advertiser))
      .send({
        postId: organicPostId,
        budget: 10,
        startAt: new Date().toISOString(),
        endAt: futureDays(7),
      })
      .expect(400);
    expect(res.body.error.message).toBe("Minimum ad budget is ৳100.");
    expect(res.body.error.code).toBe("MIN_AD_BUDGET");
  });

  it("does not deliver pending campaigns in /ads/feed", async () => {
    const res = await request(app)
      .get("/api/ads/feed")
      .set(auth(users.viewer))
      .expect(200);
    expect(
      res.body.data.items.some((item: { id: string }) => item.id === adPostId)
    ).toBe(false);
  });

  it("owner cannot self-approve; admin approval activates delivery", async () => {
    await request(app)
      .patch(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.advertiser))
      .send({ status: "active" })
      .expect(403);

    const approved = await request(app)
      .patch(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.admin))
      .send({ status: "active" })
      .expect(200);
    expect(approved.body.data.status).toBe("active");

    // Approval settles the pending wallet debit to completed.
    const debit = await pool.query<{ status: string }>(
      `SELECT status FROM wallet_transactions
       WHERE reference_id = $1 AND category = 'ad_campaign' AND kind = 'debit'`,
      [campaignId]
    );
    expect(debit.rows[0]?.status).toBe("completed");
  });

  it("delivers the sponsored post via /ads/feed after approval", async () => {
    const res = await request(app)
      .get("/api/ads/feed")
      .set(auth(users.viewer))
      .expect(200);
    const item = res.body.data.items.find(
      (entry: { id: string }) => entry.id === adPostId
    );
    expect(item).toBeDefined();
    expect(item.feedSource).toBe("sponsored");
    expect(item.sponsoredCampaignId).toBe(campaignId);
  });

  it("inserts sponsored posts into the personalized feed without replacing organic items", async () => {
    const res = await request(app)
      .get("/api/feed?limit=50")
      .set(auth(users.viewer))
      .expect(200);
    const items = res.body.data.items as Array<{
      id: string;
      feedSource: string;
    }>;
    const sponsoredIndex = items.findIndex(
      (item) => item.id === adPostId && item.feedSource === "sponsored"
    );
    expect(sponsoredIndex).toBeGreaterThanOrEqual(1);
    expect(items.some((item) => item.id === organicPostId)).toBe(true);
  });

  it("records one counted impression per viewer per day (frequency cap)", async () => {
    const first = await request(app)
      .post("/api/ads/impressions")
      .set(auth(users.viewer))
      .send({ campaignId, postId: adPostId })
      .expect(200);
    expect(first.body.data.counted).toBe(true);

    const second = await request(app)
      .post("/api/ads/impressions")
      .set(auth(users.viewer))
      .send({ campaignId, postId: adPostId })
      .expect(200);
    expect(second.body.data.counted).toBe(false);
  });

  it("records one counted click per viewer per day", async () => {
    const first = await request(app)
      .post("/api/ads/clicks")
      .set(auth(users.viewer))
      .send({ campaignId, postId: adPostId })
      .expect(200);
    expect(first.body.data.counted).toBe(true);

    const second = await request(app)
      .post("/api/ads/clicks")
      .set(auth(users.viewer))
      .send({ campaignId, postId: adPostId })
      .expect(200);
    expect(second.body.data.counted).toBe(false);
  });

  it("marks the campaign completed when the impression budget is exhausted", async () => {
    await pool.query(
      `INSERT INTO ad_impressions (campaign_id, post_id, user_id)
       SELECT $1, $2, id FROM users WHERE id <> $3 LIMIT 200`,
      [campaignId, adPostId, users.advertiser.id]
    );
    // Budget is 1000; raise the served count past it directly.
    await pool.query("UPDATE ad_campaigns SET budget = 100 WHERE id = $1", [
      campaignId,
    ]);

    const res = await request(app)
      .get(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.advertiser))
      .expect(200);
    expect(res.body.data.effectiveStatus).toBe("completed");
    expect(res.body.data.impressions).toBeGreaterThanOrEqual(100);
  });

  it("lists eligible posts with the live-campaign flag", async () => {
    const res = await request(app)
      .get("/api/ads/my-posts")
      .set(auth(users.advertiser))
      .expect(200);
    const item = res.body.data.items.find(
      (entry: { id: string }) => entry.id === adPostId
    );
    expect(item.hasLiveCampaign).toBe(true);
  });

  it("hides other users' campaigns", async () => {
    await request(app)
      .get(`/api/ads/campaigns/${campaignId}`)
      .set(auth(users.viewer))
      .expect(404);
  });
});

describe("monetization", () => {
  it("reports an ineligible fresh account with per-criterion progress", async () => {
    const res = await request(app)
      .get("/api/monetization/eligibility")
      .set(auth(users.other))
      .expect(200);
    expect(res.body.data.eligible).toBe(false);
    expect(res.body.data.mutuals).toBe(1); // the dashboard fixture mutual
    expect(res.body.data.requiredMutuals).toBe(300);
    expect(res.body.data.requiredAccountAgeDays).toBe(90);
    expect(res.body.data.reelCount).toBe(0);
    expect(res.body.data.requiredReelCount).toBe(5);
    expect(res.body.data.isVerified).toBe(false);
    expect(res.body.data).not.toHaveProperty("activeDays");
    expect(res.body.data).not.toHaveProperty("isActiveUser");
    expect(res.body.data.criteria).toHaveLength(4);
    expect(
      res.body.data.criteria.find(
        (c: { key: string }) => c.key === "account_age"
      )?.met
    ).toBe(false);
    const reelsCriterion = res.body.data.criteria.find(
      (c: { key: string }) => c.key === "reels"
    );
    expect(reelsCriterion).toMatchObject({
      label: "5 Reels",
      current: 0,
      required: 5,
      met: false,
    });
    const verifiedCriterion = res.body.data.criteria.find(
      (c: { key: string }) => c.key === "verified"
    );
    expect(verifiedCriterion).toMatchObject({
      label: "Verified Account",
      current: 0,
      required: 1,
      met: false,
    });
  });

  it("rejects a monetization request from an ineligible account", async () => {
    await request(app)
      .post("/api/monetization/requests")
      .set(auth(users.other))
      .expect(403);
  });

  it("reports a fully eligible account", async () => {
    const res = await request(app)
      .get("/api/monetization/eligibility")
      .set(auth(users.eligible))
      .expect(200);
    expect(res.body.data.mutuals).toBe(1000);
    expect(res.body.data.requiredMutuals).toBe(300);
    expect(res.body.data.accountAgeDays).toBeGreaterThanOrEqual(180);
    expect(res.body.data.requiredAccountAgeDays).toBe(90);
    expect(res.body.data.reelCount).toBe(5);
    expect(res.body.data.requiredReelCount).toBe(5);
    expect(res.body.data.isVerified).toBe(true);
    expect(res.body.data).not.toHaveProperty("activeDays");
    expect(res.body.data).not.toHaveProperty("isActiveUser");
    expect(
      res.body.data.criteria.find(
        (c: { key: string }) => c.key === "reels"
      )
    ).toMatchObject({ label: "5 Reels", current: 5, required: 5, met: true });
    expect(
      res.body.data.criteria.find(
        (c: { key: string }) => c.key === "verified"
      )
    ).toMatchObject({
      label: "Verified Account",
      current: 1,
      required: 1,
      met: true,
    });
    expect(res.body.data.eligible).toBe(true);
  });

  it("accepts one pending request and blocks duplicates", async () => {
    const created = await request(app)
      .post("/api/monetization/requests")
      .set(auth(users.eligible))
      .expect(201);
    expect(created.body.data.status).toBe("pending");

    await request(app)
      .post("/api/monetization/requests")
      .set(auth(users.eligible))
      .expect(409);

    const mine = await request(app)
      .get("/api/monetization/requests/me")
      .set(auth(users.eligible))
      .expect(200);
    expect(mine.body.data.status).toBe("pending");
    expect(mine.body.data.id).toBe(created.body.data.id);
  });

  it("requires admin to review and records rejection, then allows resubmission", async () => {
    const mine = await request(app)
      .get("/api/monetization/requests/me")
      .set(auth(users.eligible))
      .expect(200);
    const requestId = mine.body.data.id as string;

    await request(app)
      .patch(`/api/monetization/requests/${requestId}`)
      .set(auth(users.other))
      .send({ status: "approved" })
      .expect(403);

    const rejected = await request(app)
      .patch(`/api/monetization/requests/${requestId}`)
      .set(auth(users.admin))
      .send({ status: "rejected" })
      .expect(200);
    expect(rejected.body.data.status).toBe("rejected");

    const resubmitted = await request(app)
      .post("/api/monetization/requests")
      .set(auth(users.eligible))
      .expect(201);
    expect(resubmitted.body.data.status).toBe("pending");

    await request(app)
      .patch(`/api/monetization/requests/${resubmitted.body.data.id}`)
      .set(auth(users.admin))
      .send({ status: "approved" })
      .expect(200);

    const mineAfter = await request(app)
      .get("/api/monetization/requests/me")
      .set(auth(users.eligible))
      .expect(200);
    expect(mineAfter.body.data.status).toBe("approved");

    await request(app)
      .post("/api/monetization/requests")
      .set(auth(users.eligible))
      .expect(409);
  });
});

