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

const createdUserIds: string[] = [];
const createdStatusIds: string[] = [];

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `repost_${runId}_${suffix}@example.com`;
  const username = `rp${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, avatar_url)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [
      `repost-${runId}-${suffix}`,
      `Reposter ${suffix}`,
      email,
      username,
      `https://example.com/${suffix}.png`,
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, username, token: signAuthToken({ sub: id, email }) };
}

async function createPost(
  userId: string,
  label: string,
  deletedAt: Date | null = null
): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO user_statuses (user_id, type, text_content, background_color, visibility, deleted_at)
     VALUES ($1, 'text', $2, '#1f2c34', 'public', $3)
     RETURNING id`,
    [userId, label, deletedAt]
  );
  createdStatusIds.push(res.rows[0].id);
  return res.rows[0].id;
}

describe("Repost & Quote Repost API", () => {
  let alice: TestUser;
  let bob: TestUser;
  let charlie: TestUser;
  let quotaUser: TestUser;
  let quoteQuotaUser: TestUser;
  let concUser: TestUser;
  let rateUser: TestUser;
  const posts: string[] = [];
  let aliceOwnPost: string;
  let deletedBobPost: string;

  beforeAll(async () => {
    await initializeDatabaseSchema();
    alice = await createUser("alice");
    bob = await createUser("bob");
    charlie = await createUser("charlie");
    quotaUser = await createUser("quota");
    quoteQuotaUser = await createUser("qquota");
    concUser = await createUser("conc");
    rateUser = await createUser("rate");

    for (let i = 0; i < 36; i += 1) {
      posts.push(await createPost(bob.id, `Bob Post ${i + 1}`));
    }
    aliceOwnPost = await createPost(alice.id, "Alice Own Post");
    deletedBobPost = await createPost(bob.id, "Bob Deleted Post", new Date());
  });

  afterAll(async () => {
    if (createdStatusIds.length > 0) {
      await pool.query("DELETE FROM user_statuses WHERE id = ANY($1::uuid[])", [
        createdStatusIds,
      ]);
    }
    if (createdUserIds.length > 0) {
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
        createdUserIds,
      ]);
    }
    await closeDatabasePool();
  });

  it("supports normal repost & undo, prevents duplicate reposts from consuming quota, and blocks reposting own post", async () => {
    const ownRes = await request(app)
      .post(`/api/statuses/${aliceOwnPost}/repost`)
      .set(auth(alice));
    expect(ownRes.status).toBe(400);
    expect(ownRes.body.error.code).toBe("CANNOT_REPOST_OWN_POST");

    const r1 = await request(app)
      .post(`/api/statuses/${posts[0]}/repost`)
      .set(auth(alice));
    expect(r1.status).toBe(200);
    expect(r1.body.data.repostedByMe).toBe(true);
    expect(r1.body.data.repostCount).toBe(1);
    expect(r1.body.data.alreadyReposted).toBe(false);
    expect(r1.body.data.repostQuota.used).toBe(1);

    // Duplicate repost must not consume quota or increment count
    const dup = await request(app)
      .post(`/api/statuses/${posts[0]}/repost`)
      .set(auth(alice));
    expect(dup.status).toBe(200);
    expect(dup.body.data.alreadyReposted).toBe(true);
    expect(dup.body.data.repostCount).toBe(1);
    expect(dup.body.data.repostQuota.used).toBe(1);

    // Notification created for Bob
    const notifRes = await pool.query<{ type: string; actor_id: string }>(
      `SELECT type, actor_id FROM notifications
       WHERE recipient_id = $1 AND status_id = $2 AND type = 'post_repost'`,
      [bob.id, posts[0]]
    );
    expect(notifRes.rows.length).toBe(1);
    expect(notifRes.rows[0].actor_id).toBe(alice.id);

    // Undo repost does not restore quota
    const undo = await request(app)
      .delete(`/api/statuses/${posts[0]}/repost`)
      .set(auth(alice));
    expect(undo.status).toBe(200);
    expect(undo.body.data.repostedByMe).toBe(false);
    expect(undo.body.data.repostCount).toBe(0);
    const quotaRow = await pool.query<{ post_repost_count: number }>(
      `SELECT post_repost_count FROM users WHERE id = $1`,
      [alice.id]
    );
    expect(quotaRow.rows[0].post_repost_count).toBe(1);
  });

  it("supports quote reposts, validates non-empty quoteText, and creates quote notifications", async () => {
    const emptyQuote = await request(app)
      .post(`/api/statuses/${posts[1]}/quote`)
      .set(auth(alice))
      .send({ quoteText: "   " });
    expect(emptyQuote.status).toBe(400);

    const quote = await request(app)
      .post(`/api/statuses/${posts[1]}/quote`)
      .set(auth(alice))
      .send({ quoteText: "Great take!" });
    expect(quote.status).toBe(200);
    expect(quote.body.data.repostedByMe).toBe(true);
    expect(quote.body.data.repostCount).toBe(1);
    expect(quote.body.data.repostQuota.used).toBe(1);

    const notifRes = await pool.query<{ type: string }>(
      `SELECT type FROM notifications
       WHERE recipient_id = $1 AND status_id = $2 AND type = 'post_quote_repost'`,
      [bob.id, posts[1]]
    );
    expect(notifRes.rows.length).toBe(1);
  });

  it("enforces separate 15+15 daily limits, undo does not restore quota, and resets at Bangladesh midnight", async () => {
    for (let i = 0; i < 15; i += 1) {
      const res = await request(app)
        .post(`/api/statuses/${posts[i]}/repost`)
        .set(auth(quotaUser));
      expect(res.status).toBe(200);
    }

    // Undo one normal repost — quota must stay at 15
    const undoRes = await request(app)
      .delete(`/api/statuses/${posts[0]}/repost`)
      .set(auth(quotaUser));
    expect(undoRes.status).toBe(200);

    // 16th normal repost must fail with 429
    const overNormal = await request(app)
      .post(`/api/statuses/${posts[15]}/repost`)
      .set(auth(quotaUser));
    expect(overNormal.status).toBe(429);
    expect(overNormal.body.error.code).toBe("DAILY_REPOST_LIMIT_REACHED");

    // Quote repost has a separate 15/day quota (use separate user to avoid 30 req/min rate limit)
    for (let i = 15; i < 30; i += 1) {
      const qRes = await request(app)
        .post(`/api/statuses/${posts[i]}/quote`)
        .set(auth(quoteQuotaUser))
        .send({ quoteText: `Quote ${i}` });
      expect(qRes.status).toBe(200);
    }

    const overQuote = await request(app)
      .post(`/api/statuses/${posts[30]}/quote`)
      .set(auth(quoteQuotaUser))
      .send({ quoteText: "Over limit" });
    expect(overQuote.status).toBe(429);
    expect(overQuote.body.error.code).toBe("DAILY_QUOTE_REPOST_LIMIT_REACHED");

    // Simulate Bangladesh midnight reset by moving quota dates to a previous Dhaka day
    await pool.query(
      `UPDATE users
       SET post_repost_date = '2020-01-01',
           post_quote_repost_date = '2020-01-01'
       WHERE id = ANY($1::uuid[])`,
      [[quotaUser.id, quoteQuotaUser.id]]
    );

    const afterMidnight = await request(app)
      .post(`/api/statuses/${posts[31]}/repost`)
      .set(auth(quotaUser));
    expect(afterMidnight.status).toBe(200);
    expect(afterMidnight.body.data.repostQuota.used).toBe(1);

    const quoteAfterMidnight = await request(app)
      .post(`/api/statuses/${posts[32]}/quote`)
      .set(auth(quoteQuotaUser))
      .send({ quoteText: "After midnight quote" });
    expect(quoteAfterMidnight.status).toBe(200);
    expect(quoteAfterMidnight.body.data.repostQuota.used).toBe(1);
  });

  it("enforces atomic quota under concurrent repost requests", async () => {
    const responses = await Promise.all(
      posts.slice(0, 20).map((statusId) =>
        request(app)
          .post(`/api/statuses/${statusId}/repost`)
          .set(auth(concUser))
      )
    );
    const successes = responses.filter((r) => r.status === 200);
    const limited = responses.filter((r) => r.status === 429);
    expect(successes.length).toBe(15);
    expect(limited.length).toBe(5);
  });

  it("enforces combined 30 req/min rate limit across repost and undo", async () => {
    const results: number[] = [];
    for (let i = 0; i < 31; i += 1) {
      const res =
        i % 2 === 0
          ? await request(app)
              .post(`/api/statuses/${posts[0]}/repost`)
              .set(auth(rateUser))
          : await request(app)
              .delete(`/api/statuses/${posts[0]}/repost`)
              .set(auth(rateUser));
      results.push(res.status);
    }
    expect(results.slice(0, 30).every((s) => s === 200)).toBe(true);
    expect(results[30]).toBe(429);
  });

  it("respects blocked users and deleted posts", async () => {
    // Soft-deleted post returns 404
    const softDelRes = await request(app)
      .post(`/api/statuses/${deletedBobPost}/repost`)
      .set(auth(alice));
    expect(softDelRes.status).toBe(404);

    // Block relationship prevents reposting (returns 404)
    const [u1, u2] = [bob.id, charlie.id].sort();
    await pool.query(
      `INSERT INTO user_relationships (pair_key, user_one_id, user_two_id, status, initiator_id, blocked_by)
       VALUES ($1, $2, $3, 'blocked', $4, $4)`,
      [`${u1}:${u2}`, u1, u2, bob.id]
    );
    const blockedRes = await request(app)
      .post(`/api/statuses/${posts[2]}/repost`)
      .set(auth(charlie));
    expect(blockedRes.status).toBe(404);
    await pool.query(
      `DELETE FROM user_relationships WHERE user_one_id = $1 AND user_two_id = $2`,
      [u1, u2]
    );

    // Hard-deleted post returns 404
    const deletedId = await createPost(bob.id, "Temp post");
    await pool.query(`DELETE FROM user_statuses WHERE id = $1`, [deletedId]);
    const delRes = await request(app)
      .post(`/api/statuses/${deletedId}/repost`)
      .set(auth(charlie));
    expect(delRes.status).toBe(404);
  });

  it("returns reposts in Home Feed and supports Profile Reposts pagination", async () => {
    // Have charlie quote an older post so it is not already in the top-5 organic feed
    const oldPostId = posts[0];
    await pool.query(
      `UPDATE user_statuses SET created_at = NOW() - INTERVAL '5 days' WHERE id = $1`,
      [oldPostId]
    );
    const quoteRes = await request(app)
      .post(`/api/statuses/${oldPostId}/quote`)
      .set(auth(charlie))
      .send({ quoteText: "Feed quote check" });
    expect(quoteRes.status).toBe(200);

    const feedRes = await request(app).get("/api/feed?limit=5").set(auth(alice));
    expect(feedRes.status).toBe(200);
    const feedItems = feedRes.body.data.items as Array<{
      id: string;
      repost?: { quoteText?: string | null };
    }>;
    expect(
      feedItems.some((item) => item.repost?.quoteText === "Feed quote check")
    ).toBe(true);

    const p1 = await request(app)
      .get("/api/statuses/reposts?page=1&limit=5")
      .set(auth(quotaUser));
    expect(p1.status).toBe(200);
    expect(p1.body.data.items.length).toBe(5);
    expect(p1.body.data.pagination.page).toBe(1);
    expect(p1.body.data.pagination.total).toBeGreaterThan(5);

    // Another user viewing quotaUser's Reposts tab via ?userId=
    const otherProfileReposts = await request(app)
      .get(`/api/statuses/reposts?page=1&limit=5&userId=${quotaUser.id}`)
      .set(auth(alice));
    expect(otherProfileReposts.status).toBe(200);
    expect(otherProfileReposts.body.data.items.length).toBe(5);

    // Blocked user cannot see quotaUser's reposts
    const [bu1, bu2] = [alice.id, quotaUser.id].sort();
    await pool.query(
      `INSERT INTO user_relationships (pair_key, user_one_id, user_two_id, status, initiator_id, blocked_by)
       VALUES ($1, $2, $3, 'blocked', $4, $4)`,
      [`${bu1}:${bu2}`, bu1, bu2, quotaUser.id]
    );
    const blockedProfileReposts = await request(app)
      .get(`/api/statuses/reposts?page=1&limit=5&userId=${quotaUser.id}`)
      .set(auth(alice));
    expect(blockedProfileReposts.status).toBe(200);
    expect(blockedProfileReposts.body.data.items).toEqual([]);
    await pool.query(
      `DELETE FROM user_relationships WHERE pair_key = $1`,
      [`${bu1}:${bu2}`]
    );
  });
});
