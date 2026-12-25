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

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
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
      true,
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, username, token: signAuthToken({ sub: id, email }) };
}

async function createStatus(ownerId: string): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO user_statuses (user_id, type, text_content, expires_at)
     VALUES ($1, 'text', 'hello love count', $2)
     RETURNING id`,
    [ownerId, new Date(Date.now() + 60 * 60_000)]
  );
  createdStatusIds.push(res.rows[0].id);
  return res.rows[0].id;
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });

  users.owner = await createUser("owner");
  users.liker1 = await createUser("one");
  users.liker2 = await createUser("two");

  mainStatusId = await createStatus(users.owner.id);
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

describe("Status Love Reactions (without reaction users list)", () => {
  it("returns 404 for removed GET /api/statuses/:statusId/reactions endpoint", async () => {
    const res = await request(app)
      .get(`/api/statuses/${mainStatusId}/reactions`)
      .set(auth(users.owner));

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("NOT_FOUND");
  });

  it("supports adding love, removing love, and returning total love count", async () => {
    const add1 = await request(app)
      .post(`/api/statuses/${mainStatusId}/reaction`)
      .set(auth(users.liker1))
      .send({ reaction: "love" });

    expect(add1.status).toBe(200);
    expect(add1.body.data).toEqual({
      statusId: mainStatusId,
      reactionCount: 1,
      reactedByMe: true,
    });

    const add2 = await request(app)
      .post(`/api/statuses/${mainStatusId}/reaction`)
      .set(auth(users.liker2))
      .send({ reaction: "love" });

    expect(add2.status).toBe(200);
    expect(add2.body.data).toEqual({
      statusId: mainStatusId,
      reactionCount: 2,
      reactedByMe: true,
    });

    const fetchStatus = await request(app)
      .get(`/api/statuses/${mainStatusId}`)
      .set(auth(users.owner));

    expect(fetchStatus.status).toBe(200);
    expect(fetchStatus.body.data.reactionCount).toBe(2);
    expect(fetchStatus.body.data.reactedByMe).toBe(false);

    const remove1 = await request(app)
      .post(`/api/statuses/${mainStatusId}/reaction`)
      .set(auth(users.liker1))
      .send({ reaction: "love" });

    expect(remove1.status).toBe(200);
    expect(remove1.body.data).toEqual({
      statusId: mainStatusId,
      reactionCount: 1,
      reactedByMe: false,
    });
  });
});
