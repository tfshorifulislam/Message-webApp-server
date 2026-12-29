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
  const email = `saved_${runId}_${suffix}@example.com`;
  const username = `sv${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, avatar_url)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [
      `saved-${runId}-${suffix}`,
      `Saver ${suffix}`,
      email,
      username,
      `https://example.com/${suffix}.png`,
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, username, token: signAuthToken({ sub: id, email }) };
}

async function createPost(userId: string, label: string): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO user_statuses (user_id, type, text_content, background_color, visibility)
     VALUES ($1, 'text', $2, '#1f2c34', 'public')
     RETURNING id`,
    [userId, label]
  );
  createdStatusIds.push(res.rows[0].id);
  return res.rows[0].id;
}

describe("Saved / Bookmarked Posts API", () => {
  let alice: TestUser;
  let bob: TestUser;
  let rateUser: TestUser;
  let concurrentUser: TestUser;
  const posts: string[] = [];

  beforeAll(async () => {
    await initializeDatabaseSchema();
    alice = await createUser("alice");
    bob = await createUser("bob");
    rateUser = await createUser("rate");
    concurrentUser = await createUser("conc");

    for (let i = 0; i < 16; i += 1) {
      posts.push(await createPost(bob.id, `Post ${i + 1}`));
    }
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

  it("toggles save/unsave, prevents duplicate saves from consuming quota, and hydrates savedByMe", async () => {
    const save1 = await request(app)
      .post(`/api/statuses/${posts[0]}/save`)
      .set(auth(alice));
    expect(save1.status).toBe(200);
    expect(save1.body.data.savedByMe).toBe(true);
    expect(save1.body.data.alreadySaved).toBe(false);
    expect(save1.body.data.saveQuota.used).toBe(1);

    // Duplicate save must not consume quota
    const dupSave = await request(app)
      .post(`/api/statuses/${posts[0]}/save`)
      .set(auth(alice));
    expect(dupSave.status).toBe(200);
    expect(dupSave.body.data.alreadySaved).toBe(true);
    expect(dupSave.body.data.saveQuota.used).toBe(1);

    const detailSaved = await request(app)
      .get(`/api/statuses/${posts[0]}`)
      .set(auth(alice));
    expect(detailSaved.status).toBe(200);
    expect(detailSaved.body.data.savedByMe).toBe(true);

    // Privacy: Bob's saved list does not contain Alice's saved posts
    const bobSaved = await request(app)
      .get("/api/statuses/saved")
      .set(auth(bob));
    expect(bobSaved.status).toBe(200);
    expect(bobSaved.body.data.items).toHaveLength(0);

    // Unsave
    const unsave1 = await request(app)
      .delete(`/api/statuses/${posts[0]}/save`)
      .set(auth(alice));
    expect(unsave1.status).toBe(200);
    expect(unsave1.body.data.savedByMe).toBe(false);

    const detailUnsaved = await request(app)
      .get(`/api/statuses/${posts[0]}`)
      .set(auth(alice));
    expect(detailUnsaved.status).toBe(200);
    expect(detailUnsaved.body.data.savedByMe).toBe(false);
  });

  it("enforces daily save limit of 10, does not restore quota on unsave, and resets at Bangladesh midnight", async () => {
    // Alice already used 1 quota above; save 9 more (posts 1..9) -> total 10
    for (let i = 1; i <= 9; i += 1) {
      const res = await request(app)
        .post(`/api/statuses/${posts[i]}/save`)
        .set(auth(alice));
      expect(res.status).toBe(200);
    }

    // Unsave 3 posts -> quota must NOT be restored
    for (let i = 1; i <= 3; i += 1) {
      const del = await request(app)
        .delete(`/api/statuses/${posts[i]}/save`)
        .set(auth(alice));
      expect(del.status).toBe(200);
    }

    // 11th unique save today must fail with 429
    const overLimit = await request(app)
      .post(`/api/statuses/${posts[10]}/save`)
      .set(auth(alice));
    expect(overLimit.status).toBe(429);
    expect(overLimit.body.error.code).toBe("DAILY_SAVE_LIMIT_REACHED");
    expect(overLimit.body.error.message).toBe(
      "Daily save limit reached. Try again tomorrow."
    );

    // Simulate Bangladesh midnight rollover by setting post_save_date to yesterday
    await pool.query(
      `UPDATE users
       SET post_save_date = ((NOW() AT TIME ZONE 'Asia/Dhaka')::date - INTERVAL '1 day')::date
       WHERE id = $1`,
      [alice.id]
    );

    const afterReset = await request(app)
      .post(`/api/statuses/${posts[10]}/save`)
      .set(auth(alice));
    expect(afterReset.status).toBe(200);
    expect(afterReset.body.data.saveQuota.used).toBe(1);
    expect(afterReset.body.data.saveQuota.remaining).toBe(9);
  });

  it("paginates saved posts in newest-save-first order and excludes deleted posts", async () => {
    const page1 = await request(app)
      .get("/api/statuses/saved?page=1&limit=3")
      .set(auth(alice));
    expect(page1.status).toBe(200);
    expect(page1.body.data.items).toHaveLength(3);
    expect(page1.body.data.items[0].id).toBe(posts[10]);
    expect(page1.body.data.items[0].savedByMe).toBe(true);
    expect(page1.body.data.pagination.total).toBe(7);

    const page2 = await request(app)
      .get("/api/statuses/saved?page=2&limit=3")
      .set(auth(alice));
    expect(page2.status).toBe(200);
    expect(page2.body.data.items).toHaveLength(3);

    // Deleted post returns 404 on save
    const deletedId = await createPost(bob.id, "To be deleted");
    await pool.query(
      `UPDATE user_statuses SET deleted_at = NOW() WHERE id = $1`,
      [deletedId]
    );
    const saveDeleted = await request(app)
      .post(`/api/statuses/${deletedId}/save`)
      .set(auth(alice));
    expect(saveDeleted.status).toBe(404);
  });

  it("prevents concurrent save requests from exceeding the daily limit of 10", async () => {
    const results = await Promise.all(
      posts.slice(0, 14).map((id) =>
        request(app).post(`/api/statuses/${id}/save`).set(auth(concurrentUser))
      )
    );
    const successes = results.filter((r) => r.status === 200);
    const limitErrors = results.filter((r) => r.status === 429);
    expect(successes.length).toBe(10);
    expect(limitErrors.length).toBe(4);
  });

  it("enforces combined 30 req/min per-user rate limit across save and unsave", async () => {
    const postId = posts[0];
    // 15 POST /save (first saves postId; remaining 14 are idempotent so daily quota stays at 1)
    for (let i = 0; i < 15; i += 1) {
      const res = await request(app)
        .post(`/api/statuses/${postId}/save`)
        .set(auth(rateUser));
      expect(res.status).toBe(200);
    }
    // 15 DELETE /save (first unsaves postId; remaining 14 are idempotent)
    for (let i = 0; i < 15; i += 1) {
      const res = await request(app)
        .delete(`/api/statuses/${postId}/save`)
        .set(auth(rateUser));
      expect(res.status).toBe(200);
    }

    // 31st request within 1 minute hits the combined 30 req/min rate limiter
    const throttled = await request(app)
      .post(`/api/statuses/${postId}/save`)
      .set(auth(rateUser));
    expect(throttled.status).toBe(429);
    expect(throttled.body.error.code).toBe("SAVE_RATE_LIMIT_EXCEEDED");
    expect(throttled.body.error.message).toMatch(/Too many save requests/i);
  });
});
