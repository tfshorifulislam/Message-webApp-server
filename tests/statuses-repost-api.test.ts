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
const users: Record<string, TestUser> = {};
let textStatusId = "";
let reelStatusId = "";
let deletedStatusId = "";
let expiredStatusId = "";

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `repost_${runId}_${suffix}@example.com`;
  const username = `rp${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, avatar_url, is_active)
     VALUES ($1, $2, $3, $4, $5, TRUE)
     RETURNING id`,
    [
      `repost-test-${runId}-${suffix}`,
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

async function createStatus(
  ownerId: string,
  type: "text" | "video",
  overrides: { deleted?: boolean; expired?: boolean } = {}
): Promise<string> {
  const res =
    type === "video"
      ? await pool.query<{ id: string }>(
          `INSERT INTO user_statuses (user_id, type, text_content, video_url, expires_at, deleted_at)
           VALUES ($1, 'video', 'reel caption', 'https://example.com/reel.mp4', $2, $3)
           RETURNING id`,
          [
            ownerId,
            overrides.expired
              ? new Date(Date.now() - 60_000)
              : new Date(Date.now() + 60 * 60_000),
            overrides.deleted ? new Date() : null,
          ]
        )
      : await pool.query<{ id: string }>(
          `INSERT INTO user_statuses (user_id, type, text_content, expires_at, deleted_at)
           VALUES ($1, 'text', 'hello repost', $2, $3)
           RETURNING id`,
          [
            ownerId,
            overrides.expired
              ? new Date(Date.now() - 60_000)
              : new Date(Date.now() + 60 * 60_000),
            overrides.deleted ? new Date() : null,
          ]
        );
  createdStatusIds.push(res.rows[0].id);
  return res.rows[0].id;
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });

  users.owner = await createUser("owner");
  users.alice = await createUser("alice");
  users.bob = await createUser("bob");

  textStatusId = await createStatus(users.owner.id, "text");
  reelStatusId = await createStatus(users.owner.id, "video");
  deletedStatusId = await createStatus(users.owner.id, "text", {
    deleted: true,
  });
  expiredStatusId = await createStatus(users.owner.id, "video", {
    expired: true,
  });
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

describe("POST /api/statuses/:statusId/repost", () => {
  it("toggles repost on and off with an empty body", async () => {
    const on = await request(app)
      .post(`/api/statuses/${textStatusId}/repost`)
      .set(auth(users.alice));
    expect(on.status).toBe(200);
    expect(on.body.success).toBe(true);
    expect(on.body.data).toMatchObject({
      statusId: textStatusId,
      reposted: true,
      repostedByMe: true,
      isReposted: true,
      repostCount: 1,
    });

    const off = await request(app)
      .post(`/api/statuses/${textStatusId}/repost`)
      .set(auth(users.alice));
    expect(off.status).toBe(200);
    expect(off.body.data).toMatchObject({
      statusId: textStatusId,
      reposted: false,
      repostedByMe: false,
      repostCount: 0,
    });
  });

  it("explicit { reposted: true } is idempotent — no duplicate reposts", async () => {
    for (let i = 0; i < 2; i++) {
      const res = await request(app)
        .post(`/api/statuses/${textStatusId}/repost`)
        .set(auth(users.alice))
        .send({ reposted: true });
      expect(res.status).toBe(200);
      expect(res.body.data.repostedByMe).toBe(true);
      expect(res.body.data.repostCount).toBe(1);
    }

    const rows = await pool.query(
      `SELECT COUNT(*)::int AS count FROM status_reposts
       WHERE status_id = $1 AND user_id = $2`,
      [textStatusId, users.alice.id]
    );
    expect(rows.rows[0].count).toBe(1);

    const off = await request(app)
      .post(`/api/statuses/${textStatusId}/repost`)
      .set(auth(users.alice))
      .send({ reposted: false });
    expect(off.body.data.repostedByMe).toBe(false);
    expect(off.body.data.repostCount).toBe(0);

    // Undoing again stays un-reposted instead of erroring.
    const offAgain = await request(app)
      .post(`/api/statuses/${textStatusId}/repost`)
      .set(auth(users.alice))
      .send({ reposted: false });
    expect(offAgain.status).toBe(200);
    expect(offAgain.body.data.repostCount).toBe(0);
  });

  it("DELETE undoes a repost idempotently", async () => {
    await request(app)
      .post(`/api/statuses/${textStatusId}/repost`)
      .set(auth(users.alice))
      .send({ reposted: true });

    const del = await request(app)
      .delete(`/api/statuses/${textStatusId}/repost`)
      .set(auth(users.alice));
    expect(del.status).toBe(200);
    expect(del.body.data.repostedByMe).toBe(false);
    expect(del.body.data.repostCount).toBe(0);

    const delAgain = await request(app)
      .delete(`/api/statuses/${textStatusId}/repost`)
      .set(auth(users.alice));
    expect(delAgain.status).toBe(200);
    expect(delAgain.body.data.repostCount).toBe(0);
  });

  it("works for Reels (video statuses) through the same endpoint", async () => {
    const res = await request(app)
      .post(`/api/statuses/${reelStatusId}/repost`)
      .set(auth(users.bob));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      statusId: reelStatusId,
      repostedByMe: true,
      repostCount: 1,
    });
  });

  it("status payloads expose viewer-specific repost state and counts", async () => {
    await request(app)
      .post(`/api/statuses/${textStatusId}/repost`)
      .set(auth(users.alice))
      .send({ reposted: true });
    await request(app)
      .post(`/api/statuses/${textStatusId}/repost`)
      .set(auth(users.bob))
      .send({ reposted: true });

    const forAlice = await request(app)
      .get(`/api/statuses/${textStatusId}`)
      .set(auth(users.alice));
    expect(forAlice.status).toBe(200);
    expect(forAlice.body.data.repostCount).toBe(2);
    expect(forAlice.body.data.repostedByMe).toBe(true);

    const forOwner = await request(app)
      .get(`/api/statuses/${textStatusId}`)
      .set(auth(users.owner));
    expect(forOwner.body.data.repostCount).toBe(2);
    expect(forOwner.body.data.repostedByMe).toBe(false);
  });

  it("love reactions still work alongside reposts", async () => {
    const res = await request(app)
      .post(`/api/statuses/${textStatusId}/reaction`)
      .set(auth(users.alice))
      .send({ reacted: true });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ reactedByMe: true, reactionCount: 1 });

    const status = await request(app)
      .get(`/api/statuses/${textStatusId}`)
      .set(auth(users.alice));
    expect(status.body.data.repostCount).toBe(2);
    expect(status.body.data.repostedByMe).toBe(true);
  });

  it("unauthenticated request receives 401", async () => {
    const res = await request(app).post(
      `/api/statuses/${textStatusId}/repost`
    );
    expect(res.status).toBe(401);
  });

  it("invalid status UUID receives 400", async () => {
    const res = await request(app)
      .post("/api/statuses/not-a-uuid/repost")
      .set(auth(users.alice));
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it("missing, deleted and expired statuses preserve 404 behavior", async () => {
    for (const id of [
      "99999999-9999-4999-8999-999999999999",
      deletedStatusId,
      expiredStatusId,
    ]) {
      const res = await request(app)
        .post(`/api/statuses/${id}/repost`)
        .set(auth(users.alice));
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe("STATUS_NOT_FOUND");
    }
  });
});
