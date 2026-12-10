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
let mainStatusId = "";
let emptyStatusId = "";
let deletedStatusId = "";
let expiredStatusId = "";

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(
  suffix: string,
  overrides: { isActive?: boolean } = {}
): Promise<TestUser> {
  const email = `likers_${runId}_${suffix}@example.com`;
  const username = `lk${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, avatar_url, is_active)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      `likers-test-${runId}-${suffix}`,
      `Liker ${suffix}`,
      email,
      username,
      `https://example.com/${suffix}.png`,
      overrides.isActive ?? true,
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, username, token: signAuthToken({ sub: id, email }) };
}

async function createStatus(
  ownerId: string,
  overrides: { deleted?: boolean; expired?: boolean } = {}
): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO user_statuses (user_id, type, text_content, expires_at, deleted_at)
     VALUES ($1, 'text', 'hello likers', $2, $3)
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

async function addReaction(statusId: string, userId: string, reactedAt: Date) {
  await pool.query(
    `INSERT INTO status_reactions (status_id, user_id, reaction, created_at)
     VALUES ($1, $2, 'love', $3)`,
    [statusId, userId, reactedAt]
  );
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });

  users.owner = await createUser("owner");
  users.liker1 = await createUser("one");
  users.liker2 = await createUser("two");
  users.liker3 = await createUser("three");
  users.inactive = await createUser("inactive", { isActive: false });
  users.stranger = await createUser("stranger");

  mainStatusId = await createStatus(users.owner.id);
  emptyStatusId = await createStatus(users.owner.id);
  deletedStatusId = await createStatus(users.owner.id, { deleted: true });
  expiredStatusId = await createStatus(users.owner.id, { expired: true });

  const base = Date.now() - 3 * 60_000;
  await addReaction(mainStatusId, users.liker1.id, new Date(base));
  await addReaction(mainStatusId, users.liker2.id, new Date(base + 60_000));
  await addReaction(mainStatusId, users.liker3.id, new Date(base + 120_000));
  await addReaction(mainStatusId, users.inactive.id, new Date(base + 180_000));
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

describe("GET /api/statuses/:statusId/reactions", () => {
  it("owner retrieves likers newest-first with user details, inactive excluded", async () => {
    const res = await request(app)
      .get(`/api/statuses/${mainStatusId}/reactions`)
      .set(auth(users.owner));

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.pagination).toEqual({
      page: 1,
      limit: 30,
      total: 3,
      totalPages: 1,
    });
    expect(res.body.data.map((d: { user: { id: string } }) => d.user.id)).toEqual(
      [users.liker3.id, users.liker2.id, users.liker1.id]
    );
    expect(res.body.data[0]).toMatchObject({
      user: {
        id: users.liker3.id,
        name: "Liker three",
        username: users.liker3.username,
        avatarUrl: "https://example.com/three.png",
      },
      reaction: "love",
    });
    expect(typeof res.body.data[0].reactedAt).toBe("string");
    // Inactive liker (newest reaction overall) must not appear anywhere.
    expect(
      res.body.data.some(
        (d: { user: { id: string } }) => d.user.id === users.inactive.id
      )
    ).toBe(false);
    // No private fields leak.
    expect(res.body.data[0].user.email).toBeUndefined();
  });

  it("paginates correctly across pages", async () => {
    const page1 = await request(app)
      .get(`/api/statuses/${mainStatusId}/reactions?page=1&limit=2`)
      .set(auth(users.owner));
    expect(page1.status).toBe(200);
    expect(page1.body.pagination).toEqual({
      page: 1,
      limit: 2,
      total: 3,
      totalPages: 2,
    });
    expect(page1.body.data.map((d: { user: { id: string } }) => d.user.id)).toEqual([
      users.liker3.id,
      users.liker2.id,
    ]);

    const page2 = await request(app)
      .get(`/api/statuses/${mainStatusId}/reactions?page=2&limit=2`)
      .set(auth(users.owner));
    expect(page2.status).toBe(200);
    expect(page2.body.data.map((d: { user: { id: string } }) => d.user.id)).toEqual([
      users.liker1.id,
    ]);
  });

  it("returns empty array with correct pagination for a status with no likers", async () => {
    const res = await request(app)
      .get(`/api/statuses/${emptyStatusId}/reactions`)
      .set(auth(users.owner));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    expect(res.body.pagination).toEqual({
      page: 1,
      limit: 30,
      total: 0,
      totalPages: 1,
    });
  });

  it("non-owner receives 403 STATUS_REACTION_FORBIDDEN", async () => {
    const res = await request(app)
      .get(`/api/statuses/${mainStatusId}/reactions`)
      .set(auth(users.stranger));
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe("STATUS_REACTION_FORBIDDEN");

    // Even a user who liked the status cannot list likers.
    const likerView = await request(app)
      .get(`/api/statuses/${mainStatusId}/reactions`)
      .set(auth(users.liker1));
    expect(likerView.status).toBe(403);
  });

  it("unauthenticated request receives 401", async () => {
    const res = await request(app).get(
      `/api/statuses/${mainStatusId}/reactions`
    );
    expect(res.status).toBe(401);
  });

  it("invalid status UUID receives 400", async () => {
    const res = await request(app)
      .get("/api/statuses/not-a-uuid/reactions")
      .set(auth(users.owner));
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it("missing, deleted, and expired statuses preserve existing 404 behavior", async () => {
    const missing = await request(app)
      .get("/api/statuses/99999999-9999-4999-8999-999999999999/reactions")
      .set(auth(users.owner));
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("STATUS_NOT_FOUND");

    const deleted = await request(app)
      .get(`/api/statuses/${deletedStatusId}/reactions`)
      .set(auth(users.owner));
    expect(deleted.status).toBe(404);
    expect(deleted.body.error.code).toBe("STATUS_NOT_FOUND");

    const expired = await request(app)
      .get(`/api/statuses/${expiredStatusId}/reactions`)
      .set(auth(users.owner));
    expect(expired.status).toBe(404);
    expect(expired.body.error.code).toBe("STATUS_NOT_FOUND");
  });
});
