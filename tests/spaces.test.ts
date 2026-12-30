import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { buildPairKey } from "../src/modules/relationships/relationships.queries";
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
const createdSpaceIds: string[] = [];
const users: Record<string, TestUser> = {};

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(
  suffix: string,
  options?: { role?: "admin" | "member"; privateAccount?: boolean }
): Promise<TestUser> {
  const email = `spc_${runId}_${suffix}@example.com`;
  const username = `spc${runId}${suffix}`.slice(0, 50);
  const role = options?.role ?? "member";
  const privacy = options?.privateAccount ? { privateAccount: true } : {};
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, role, privacy_settings, is_active)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, TRUE)
     RETURNING id`,
    [
      `spc-test-${runId}-${suffix}`,
      `Space User ${suffix}`,
      email,
      username,
      role,
      JSON.stringify(privacy),
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, username, token: signAuthToken({ sub: id, email }) };
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  users.admin = await createUser("admin", { role: "admin" });
  users.a = await createUser("a");
  users.b = await createUser("b");
  users.c = await createUser("c");
  users.blocked = await createUser("blocked");
  users.privateUser = await createUser("priv", { privateAccount: true });

  const pair = buildPairKey(users.a.id, users.blocked.id);
  await pool.query(
    `INSERT INTO user_relationships (
       pair_key, user_one_id, user_two_id, status, initiator_id, blocked_by
     )
     VALUES ($1, $2, $3, 'blocked', $4, $4)
     ON CONFLICT (pair_key) DO NOTHING`,
    [pair.pairKey, pair.userOneId, pair.userTwoId, users.a.id]
  );
});

afterAll(async () => {
  if (createdSpaceIds.length > 0) {
    await pool.query("DELETE FROM spaces WHERE id = ANY($1::uuid[])", [
      createdSpaceIds,
    ]);
  }
  if (createdUserIds.length > 0) {
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
      createdUserIds,
    ]);
  }
  await closeDatabasePool();
});

describe("QMeet Spaces System", () => {
  let spaceIds: string[] = [];

  it("enforces admin-only Space creation and case-insensitive unique names", async () => {
    const forbiddenRes = await request(app)
      .post("/api/spaces")
      .set(auth(users.a))
      .send({ name: `Unauthorized Space ${runId}`, description: "nope" });
    expect(forbiddenRes.status).toBe(403);

    for (let i = 1; i <= 6; i += 1) {
      const res = await request(app)
        .post("/api/spaces")
        .set(auth(users.admin))
        .send({
          name: `DesignTalk ${runId} #${i}`,
          description: `Space description ${i}`,
        });
      expect(res.status).toBe(201);
      expect(res.body.data.name).toBe(`DesignTalk ${runId} #${i}`);
      expect(res.body.data.memberCount).toBe(0);
      spaceIds.push(res.body.data.id);
      createdSpaceIds.push(res.body.data.id);
    }

    const dupRes = await request(app)
      .post("/api/spaces")
      .set(auth(users.admin))
      .send({ name: `designtalk ${runId} #1`, description: "dup" });
    expect(dupRes.status).toBe(409);
  });

  it("supports search and pagination", async () => {
    const searchRes = await request(app)
      .get(`/api/spaces?q=${encodeURIComponent(`DesignTalk ${runId} #2`)}&page=1&limit=5`)
      .set(auth(users.a));
    expect(searchRes.status).toBe(200);
    expect(searchRes.body.data.length).toBe(1);
    expect(searchRes.body.data[0].id).toBe(spaceIds[1]);

    const pageRes = await request(app)
      .get(`/api/spaces?q=${encodeURIComponent(`DesignTalk ${runId}`)}&page=1&limit=2`)
      .set(auth(users.a));
    expect(pageRes.status).toBe(200);
    expect(pageRes.body.data.length).toBe(2);
    expect(pageRes.body.pagination.total).toBe(6);
    expect(pageRes.body.pagination.totalPages).toBe(3);
  });

  it("handles join, duplicate join prevention, leave, and 5-Space limit", async () => {
    // Join first Space twice -> idempotent, memberCount stays 1
    const join1 = await request(app)
      .post(`/api/spaces/${spaceIds[0]}/join`)
      .set(auth(users.a));
    expect(join1.status).toBe(200);
    expect(join1.body.data.isMember).toBe(true);
    expect(join1.body.data.memberCount).toBe(1);

    const join1Dup = await request(app)
      .post(`/api/spaces/${spaceIds[0]}/join`)
      .set(auth(users.a));
    expect(join1Dup.status).toBe(200);
    expect(join1Dup.body.data.memberCount).toBe(1);

    // Join spaces 2..5
    for (let i = 1; i < 5; i += 1) {
      const r = await request(app)
        .post(`/api/spaces/${spaceIds[i]}/join`)
        .set(auth(users.a));
      expect(r.status).toBe(200);
      expect(r.body.data.isMember).toBe(true);
    }

    // 6th Space must fail with SPACE_JOIN_LIMIT_REACHED
    const join6 = await request(app)
      .post(`/api/spaces/${spaceIds[5]}/join`)
      .set(auth(users.a));
    expect(join6.status).toBe(400);
    expect(join6.body.error.code).toBe("SPACE_JOIN_LIMIT_REACHED");

    // Leave Space 5 -> memberCount drops to 0, then can join Space 6
    const leave5 = await request(app)
      .delete(`/api/spaces/${spaceIds[4]}/join`)
      .set(auth(users.a));
    expect(leave5.status).toBe(200);
    expect(leave5.body.data.isMember).toBe(false);
    expect(leave5.body.data.memberCount).toBe(0);

    const join6Now = await request(app)
      .post(`/api/spaces/${spaceIds[5]}/join`)
      .set(auth(users.a));
    expect(join6Now.status).toBe(200);
    expect(join6Now.body.data.isMember).toBe(true);

    // Profile joined spaces for user A returns 5 spaces
    const userSpaces = await request(app)
      .get(`/api/spaces/user/${users.a.id}`)
      .set(auth(users.b));
    expect(userSpaces.status).toBe(200);
    expect(userSpaces.body.data.length).toBe(5);

    // Blocked user sees empty joined spaces for user A
    const blockedSpaces = await request(app)
      .get(`/api/spaces/user/${users.a.id}`)
      .set(auth(users.blocked));
    expect(blockedSpaces.status).toBe(200);
    expect(blockedSpaces.body.data).toEqual([]);
  });

  it("enforces the 5-Space limit under concurrent join requests", async () => {
    const results = await Promise.all(
      spaceIds.map((id) =>
        request(app)
          .post(`/api/spaces/${id}/join`)
          .set(auth(users.b))
      )
    );
    const successes = results.filter((r) => r.status === 200);
    const limitErrors = results.filter(
      (r) => r.status === 400 && r.body?.error?.code === "SPACE_JOIN_LIMIT_REACHED"
    );
    expect(successes.length).toBe(5);
    expect(limitErrors.length).toBe(1);
  });

  it("creates posts with and without spaceId and enforces privacy/block rules in Space feed", async () => {
    const targetSpaceId = spaceIds[0];

    // Ordinary post without spaceId
    const ordinaryPost = await request(app)
      .post("/api/statuses")
      .set(auth(users.a))
      .send({ textContent: "Ordinary post without space" });
    expect(ordinaryPost.status).toBe(201);
    expect(ordinaryPost.body.data.space).toBeNull();

    // Invalid spaceId rejected
    const badSpacePost = await request(app)
      .post("/api/statuses")
      .set(auth(users.a))
      .send({
        textContent: "Invalid space post",
        spaceId: "99999999-9999-4999-8999-999999999999",
      });
    expect(badSpacePost.status).toBe(404);

    // Post with valid spaceId
    const spacePostA = await request(app)
      .post("/api/statuses")
      .set(auth(users.a))
      .send({ textContent: "Hello Space from A", spaceId: targetSpaceId });
    expect(spacePostA.status).toBe(201);
    expect(spacePostA.body.data.space).toEqual({
      id: targetSpaceId,
      name: `DesignTalk ${runId} #1`,
    });

    // Blocked user posts in the same Space
    const spacePostBlocked = await request(app)
      .post("/api/statuses")
      .set(auth(users.blocked))
      .send({ textContent: "Blocked user space post", spaceId: targetSpaceId });
    expect(spacePostBlocked.status).toBe(201);

    // Private account posts in the same Space
    const spacePostPrivate = await request(app)
      .post("/api/statuses")
      .set(auth(users.privateUser))
      .send({ textContent: "Private user space post", spaceId: targetSpaceId });
    expect(spacePostPrivate.status).toBe(201);

    // User A fetches Space feed: sees A's post, NOT blocked user's post, NOT private user's post
    const feedA = await request(app)
      .get(`/api/spaces/${targetSpaceId}/posts?page=1&limit=10`)
      .set(auth(users.a));
    expect(feedA.status).toBe(200);
    const idsA = feedA.body.data.map((p: { id: string }) => p.id);
    expect(idsA).toContain(spacePostA.body.data.id);
    expect(idsA).not.toContain(ordinaryPost.body.data.id);
    expect(idsA).not.toContain(spacePostBlocked.body.data.id);
    expect(idsA).not.toContain(spacePostPrivate.body.data.id);

    // User C follows privateUser -> User C can see privateUser's Space post
    const followPriv = await request(app)
      .post(`/api/follows/${users.privateUser.id}`)
      .set(auth(users.c));
    expect(followPriv.status).toBe(200);

    const feedC = await request(app)
      .get(`/api/spaces/${targetSpaceId}/posts?page=1&limit=10`)
      .set(auth(users.c));
    expect(feedC.status).toBe(200);
    const idsC = feedC.body.data.map((p: { id: string }) => p.id);
    expect(idsC).toContain(spacePostPrivate.body.data.id);
  });

  it("deletes a Space safely while preserving posts with space_id = NULL", async () => {
    const tempSpaceRes = await request(app)
      .post("/api/spaces")
      .set(auth(users.admin))
      .send({ name: `TempSpace ${runId}`, description: "to delete" });
    expect(tempSpaceRes.status).toBe(201);
    const tempSpaceId = tempSpaceRes.body.data.id;
    createdSpaceIds.push(tempSpaceId);

    const postRes = await request(app)
      .post("/api/statuses")
      .set(auth(users.c))
      .send({ textContent: "Post in temp space", spaceId: tempSpaceId });
    expect(postRes.status).toBe(201);
    const postId = postRes.body.data.id;

    const delRes = await request(app)
      .delete(`/api/spaces/${tempSpaceId}`)
      .set(auth(users.admin));
    expect(delRes.status).toBe(200);

    const fetchedPost = await request(app)
      .get(`/api/statuses/${postId}`)
      .set(auth(users.c));
    expect(fetchedPost.status).toBe(200);
    expect(fetchedPost.body.data.space).toBeNull();
  });
});
