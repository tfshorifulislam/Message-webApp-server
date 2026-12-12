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
  users.heartbeat = await createUser("heartbeat");
  users.multiSession = await createUser("multisession");
  users.windowUser = await createUser("windowuser");
  users.eventsOnly = await createUser("eventsonly");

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

  // Monetization fixtures for the eligible user: 200-day-old account,
  // 1,000 mutuals, 5 public videos, and exactly 10 qualifying active
  // days (UTC) inside the trailing 30-day window. A 59-minute day and a
  // qualifying day 31 days ago must NOT add to the count, and neither
  // must the activity-event posts created below.
  await pool.query(
    `UPDATE users SET created_at = NOW() - INTERVAL '200 days'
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
  await pool.query(
    `INSERT INTO user_daily_active_seconds
       (user_id, activity_date, credited_seconds, qualified_at)
     SELECT $1,
            (NOW() AT TIME ZONE 'UTC')::date - g,
            3600,
            NOW()
     FROM generate_series(0, 9) AS g`,
    [users.eligible.id]
  );
  await pool.query(
    `INSERT INTO user_daily_active_seconds
       (user_id, activity_date, credited_seconds)
     VALUES ($1, (NOW() AT TIME ZONE 'UTC')::date - 10, 3599),
            ($1, (NOW() AT TIME ZONE 'UTC')::date - 31, 3600)`,
    [users.eligible.id]
  );
  for (let i = 0; i < 10; i += 1) {
    await createPost(users.eligible, "text", `eligible noise event ${i}`);
  }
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
    expect(res.body.data.requiredMutuals).toBeGreaterThan(1);
    expect(res.body.data.activeDays).toBe(0);
    expect(res.body.data.requiredActiveDays).toBe(10);
    expect(res.body.data).not.toHaveProperty("isActiveUser");
    expect(res.body.data.criteria).toHaveLength(4);
    expect(
      res.body.data.criteria.find(
        (c: { key: string }) => c.key === "account_age"
      )?.met
    ).toBe(false);
    const activeDaysCriterion = res.body.data.criteria.find(
      (c: { key: string }) => c.key === "active_days"
    );
    expect(activeDaysCriterion).toMatchObject({
      label: "Active Days: 0/10",
      current: 0,
      required: 10,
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
    expect(res.body.data.accountAgeDays).toBeGreaterThanOrEqual(180);
    expect(res.body.data.videoCount).toBe(5);
    // Exactly the 10 seeded qualifying days count: the 59-minute day,
    // the day 31 days ago, and the 10 text posts contribute nothing.
    expect(res.body.data.activeDays).toBe(10);
    expect(res.body.data.requiredActiveDays).toBe(10);
    expect(res.body.data.activeDaysWindowDays).toBe(30);
    expect(res.body.data.activeDayRequiredSeconds).toBe(3600);
    expect(res.body.data.todayActiveSeconds).toBe(3600);
    expect(res.body.data.todayQualified).toBe(true);
    expect(res.body.data).not.toHaveProperty("isActiveUser");
    expect(
      res.body.data.criteria.find(
        (c: { key: string }) => c.key === "active_days"
      )
    ).toMatchObject({ label: "Active Days: 10/10", met: true });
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

describe("monetization active days (foreground heartbeats)", () => {
  // Simulates server wall-clock time passing between heartbeats. The
  // client API itself never sends durations or timestamps.
  async function backdateSession(sessionId: string, seconds: number) {
    await pool.query(
      `UPDATE user_activity_sessions
       SET last_heartbeat_at = NOW() - make_interval(secs => $2::double precision)
       WHERE id = $1`,
      [sessionId, seconds]
    );
  }

  async function startSession(user: TestUser): Promise<string> {
    const res = await request(app)
      .post("/api/monetization/activity/session/start")
      .set(auth(user))
      .send({})
      .expect(201);
    expect(res.body.data.status).toBe("open");
    expect(res.body.data.creditedSeconds).toBe(0);
    return res.body.data.sessionId as string;
  }

  function heartbeat(
    user: TestUser,
    body: Record<string, unknown>,
    expectedStatus = 200
  ) {
    return request(app)
      .post("/api/monetization/activity/heartbeat")
      .set(auth(user))
      .send(body)
      .expect(expectedStatus);
  }

  it("requires authentication for activity endpoints", async () => {
    await request(app)
      .post("/api/monetization/activity/session/start")
      .send({})
      .expect(401);
    await request(app)
      .post("/api/monetization/activity/heartbeat")
      .send({
        sessionId: "123e4567-e89b-12d3-a456-426614174000",
        sequence: 1,
      })
      .expect(401);
  });

  it("does not count posts, reactions, or last_seen as active days", async () => {
    for (let i = 0; i < 12; i += 1) {
      await createPost(users.eventsOnly, "text", `noise post ${i}`);
    }
    const targetPostId = await createPost(
      users.owner,
      "text",
      "reaction target"
    );
    await pool.query(
      `INSERT INTO status_reactions (status_id, user_id)
       VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [targetPostId, users.eventsOnly.id]
    );

    const res = await request(app)
      .get("/api/monetization/eligibility")
      .set(auth(users.eventsOnly))
      .expect(200);
    expect(res.body.data.activeDays).toBe(0);
    expect(res.body.data.todayActiveSeconds).toBe(0);
  });

  it("credits only server-measured elapsed time, capped per heartbeat", async () => {
    const sessionId = await startSession(users.heartbeat);

    const first = await heartbeat(users.heartbeat, { sessionId, sequence: 1 });
    expect(first.body.data.creditedSeconds).toBeLessThanOrEqual(5);
    expect(first.body.data.todayQualified).toBe(false);

    await backdateSession(sessionId, 30);
    const second = await heartbeat(users.heartbeat, {
      sessionId,
      sequence: 2,
    });
    expect(second.body.data.creditedSeconds).toBeGreaterThanOrEqual(29);
    expect(second.body.data.creditedSeconds).toBeLessThanOrEqual(31);
    expect(second.body.data.todayActiveSeconds).toBeGreaterThanOrEqual(29);

    // A one-hour gap (background/killed app) earns at most the 60s cap.
    await backdateSession(sessionId, 3600);
    const third = await heartbeat(users.heartbeat, {
      sessionId,
      sequence: 3,
    });
    expect(third.body.data.creditedSeconds).toBe(60);

    // Replayed sequence numbers are rejected and credit nothing.
    await heartbeat(users.heartbeat, { sessionId, sequence: 3 }, 409);

    // Client-claimed durations are rejected outright.
    await heartbeat(
      users.heartbeat,
      { sessionId, sequence: 4, durationSeconds: 3600 },
      400
    );

    // Idle foreground time (no interaction) credits zero.
    await backdateSession(sessionId, 30);
    const idle = await heartbeat(users.heartbeat, {
      sessionId,
      sequence: 4,
      interactive: false,
    });
    expect(idle.body.data.creditedSeconds).toBe(0);

    // Accumulate the rest of today's hour across further heartbeats:
    // multiple intervals/sessions on one day reach 60 minutes together.
    await pool.query(
      `UPDATE user_daily_active_seconds SET credited_seconds = 3540
       WHERE user_id = $1
         AND activity_date = (NOW() AT TIME ZONE 'UTC')::date`,
      [users.heartbeat.id]
    );
    await backdateSession(sessionId, 30);
    const partial = await heartbeat(users.heartbeat, {
      sessionId,
      sequence: 5,
    });
    expect(partial.body.data.todayQualified).toBe(false);

    await backdateSession(sessionId, 60);
    const qualified = await heartbeat(users.heartbeat, {
      sessionId,
      sequence: 6,
    });
    expect(qualified.body.data.todayActiveSeconds).toBe(3600);
    expect(qualified.body.data.todayQualified).toBe(true);
    expect(qualified.body.data.activeDays).toBe(1);

    // Further heartbeats the same day never create a second active day.
    const extra = await heartbeat(users.heartbeat, {
      sessionId,
      sequence: 7,
    });
    expect(extra.body.data.todayActiveSeconds).toBe(3600);
    expect(extra.body.data.activeDays).toBe(1);

    const eligibility = await request(app)
      .get("/api/monetization/eligibility")
      .set(auth(users.heartbeat))
      .expect(200);
    expect(eligibility.body.data.activeDays).toBe(1);
    expect(
      eligibility.body.data.criteria.find(
        (c: { key: string }) => c.key === "active_days"
      )?.label
    ).toBe("Active Days: 1/10");
  });

  it("accumulates across sessions, supersedes the open session, and ends idempotently", async () => {
    await pool.query(
      `INSERT INTO user_daily_active_seconds
         (user_id, activity_date, credited_seconds)
       VALUES ($1, (NOW() AT TIME ZONE 'UTC')::date, 1800)
       ON CONFLICT (user_id, activity_date) DO NOTHING`,
      [users.multiSession.id]
    );

    const firstSessionId = await startSession(users.multiSession);
    await backdateSession(firstSessionId, 30);
    const firstBeat = await heartbeat(users.multiSession, {
      sessionId: firstSessionId,
      sequence: 1,
    });
    expect(firstBeat.body.data.todayActiveSeconds).toBeGreaterThanOrEqual(1829);

    // Starting a new session supersedes the previous open one.
    const secondSessionId = await startSession(users.multiSession);
    await heartbeat(
      users.multiSession,
      { sessionId: firstSessionId, sequence: 2 },
      409
    );

    await backdateSession(secondSessionId, 30);
    const secondBeat = await heartbeat(users.multiSession, {
      sessionId: secondSessionId,
      sequence: 1,
    });
    expect(secondBeat.body.data.todayActiveSeconds).toBeGreaterThanOrEqual(1859);

    const ended = await request(app)
      .post("/api/monetization/activity/session/end")
      .set(auth(users.multiSession))
      .send({ sessionId: secondSessionId, sequence: 2 })
      .expect(200);
    expect(ended.body.data.status).toBe("ended");

    const endedAgain = await request(app)
      .post("/api/monetization/activity/session/end")
      .set(auth(users.multiSession))
      .send({ sessionId: secondSessionId })
      .expect(200);
    expect(endedAgain.body.data.creditedSeconds).toBe(0);

    await heartbeat(
      users.multiSession,
      { sessionId: secondSessionId, sequence: 3 },
      409
    );

    // Another user cannot heartbeat someone else's session.
    await heartbeat(users.owner, { sessionId: secondSessionId, sequence: 1 }, 404);
  });

  it("counts the trailing-window boundary day and excludes older or short days", async () => {
    await pool.query(
      `INSERT INTO user_daily_active_seconds
         (user_id, activity_date, credited_seconds)
       VALUES ($1, (NOW() AT TIME ZONE 'UTC')::date - 29, 3600),
              ($1, (NOW() AT TIME ZONE 'UTC')::date - 30, 3600),
              ($1, (NOW() AT TIME ZONE 'UTC')::date - 1, 3599),
              ($1, (NOW() AT TIME ZONE 'UTC')::date - 2, 3600)`,
      [users.windowUser.id]
    );

    const res = await request(app)
      .get("/api/monetization/eligibility")
      .set(auth(users.windowUser))
      .expect(200);
    // today-29 (boundary, inside) + today-2 qualify; today-30 is outside
    // the trailing 30 days and the 3599s day is below 60 minutes.
    expect(res.body.data.activeDays).toBe(2);

    // The (user_id, activity_date) primary key blocks duplicate rows.
    await expect(
      pool.query(
        `INSERT INTO user_daily_active_seconds
           (user_id, activity_date, credited_seconds)
         VALUES ($1, (NOW() AT TIME ZONE 'UTC')::date - 2, 3600)`,
        [users.windowUser.id]
      )
    ).rejects.toMatchObject({ code: "23505" });
  });
});
