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
  users.creator = await createUser("creator");
  users.concurrentA = await createUser("conca");
  users.concurrentB = await createUser("concb");
  users.rateLimiter = await createUser("rl");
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

  it("allows authenticated Space creation, auto-joins creator, and enforces validation, duplicates, and 5-Space limit", async () => {
    const unauthRes = await request(app)
      .post("/api/spaces")
      .send({ name: `Unauth Space ${runId}` });
    expect(unauthRes.status).toBe(401);

    // Validation checks
    for (const badName of ["a", "   ", "x".repeat(61), "bad\nname"]) {
      const badRes = await request(app)
        .post("/api/spaces")
        .set(auth(users.creator))
        .send({ name: badName });
      expect(badRes.status).toBe(400);
    }

    // Non-admin user can create up to 5 Spaces and is auto-joined to each
    for (let i = 1; i <= 5; i += 1) {
      const res = await request(app)
        .post("/api/spaces")
        .set(auth(users.creator))
        .send({
          name: `DesignTalk ${runId} #${i}`,
          description: `Space description ${i}`,
        });
      expect(res.status).toBe(201);
      expect(res.body.data.name).toBe(`DesignTalk ${runId} #${i}`);
      expect(res.body.data.memberCount).toBe(1);
      expect(res.body.data.isMember).toBe(true);
      spaceIds.push(res.body.data.id);
      createdSpaceIds.push(res.body.data.id);
    }

    // Duplicate name (case-insensitive) rejected with 409
    const dupRes = await request(app)
      .post("/api/spaces")
      .set(auth(users.admin))
      .send({ name: `designtalk ${runId} #1`, description: "dup" });
    expect(dupRes.status).toBe(409);
    expect(dupRes.body.error.code).toBe("SPACE_NAME_TAKEN");

    // 6th Space creation by same user hits 5-Space ownership limit
    const overLimitRes = await request(app)
      .post("/api/spaces")
      .set(auth(users.creator))
      .send({ name: `DesignTalk ${runId} #6`, description: "over limit" });
    expect(overLimitRes.status).toBe(400);
    expect(overLimitRes.body.error.code).toBe("SPACE_CREATE_LIMIT_REACHED");

    // Another user can create the 6th Space
    const sixthRes = await request(app)
      .post("/api/spaces")
      .set(auth(users.admin))
      .send({ name: `DesignTalk ${runId} #6`, description: "Space description 6" });
    expect(sixthRes.status).toBe(201);
    spaceIds.push(sixthRes.body.data.id);
    createdSpaceIds.push(sixthRes.body.data.id);

    // Creators leave these fixture Spaces so subsequent join/leave memberCount assertions start at 0
    for (let i = 0; i < 5; i += 1) {
      await request(app).delete(`/api/spaces/${spaceIds[i]}/join`).set(auth(users.creator));
    }
    await request(app).delete(`/api/spaces/${spaceIds[5]}/join`).set(auth(users.admin));
  });

  it("handles concurrent duplicate creation and concurrent 5-Space creation limit safely", async () => {
    const sharedName = `ConcurrentTopic ${runId}`;
    const [r1, r2] = await Promise.all([
      request(app)
        .post("/api/spaces")
        .set(auth(users.concurrentA))
        .send({ name: sharedName }),
      request(app)
        .post("/api/spaces")
        .set(auth(users.concurrentB))
        .send({ name: sharedName.toLowerCase() }),
    ]);

    const created = [r1, r2].filter((r) => r.status === 201);
    const conflicts = [r1, r2].filter(
      (r) => r.status === 409 && r.body?.error?.code === "SPACE_NAME_TAKEN"
    );
    expect(created.length).toBe(1);
    expect(conflicts.length).toBe(1);
    createdSpaceIds.push(created[0].body.data.id);

    // Fresh user creating 6 different Spaces concurrently must succeed for exactly 5
    const concurrentBurstUser = await createUser("concburst");
    const burst = await Promise.all(
      [1, 2, 3, 4, 5, 6].map((n) =>
        request(app)
          .post("/api/spaces")
          .set(auth(concurrentBurstUser))
          .send({ name: `BurstSpace ${runId} ${n}` })
      )
    );
    const burstCreated = burst.filter((r) => r.status === 201);
    const burstLimit = burst.filter(
      (r) => r.status === 400 && r.body?.error?.code === "SPACE_CREATE_LIMIT_REACHED"
    );
    expect(burstCreated.length).toBe(5);
    expect(burstLimit.length).toBe(1);
    for (const r of burstCreated) {
      createdSpaceIds.push(r.body.data.id);
    }
  });

  it("enforces per-user rate limiting on Space creation", async () => {
    for (let i = 1; i <= 10; i += 1) {
      const r = await request(app)
        .post("/api/spaces")
        .set(auth(users.rateLimiter))
        .send({ name: `RateLimitSpace ${runId} ${i}` });
      // First 5 succeed (201), next 5 hit 5-Space limit (400), all count toward rate limit
      expect([201, 400]).toContain(r.status);
      if (r.status === 201) {
        createdSpaceIds.push(r.body.data.id);
      }
    }

    const limitedRes = await request(app)
      .post("/api/spaces")
      .set(auth(users.rateLimiter))
      .send({ name: `RateLimitSpace ${runId} 11` });
    expect(limitedRes.status).toBe(429);
    expect(limitedRes.body.error.code).toBe("SPACE_CREATE_RATE_LIMIT_EXCEEDED");
  });

  it("enforces separate 5-owned + 5-joined-other (10 total) limits and frees slots on leave/delete", async () => {
    const ownerUser = await createUser("owner10");
    const otherCreator = await createUser("other10");

    // otherCreator creates 6 Spaces (via 5 owned + 1 by admin)
    const otherSpaceIds: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const r = await request(app)
        .post("/api/spaces")
        .set(auth(otherCreator))
        .send({ name: `OtherSpace10 ${runId} ${i}` });
      expect(r.status).toBe(201);
      otherSpaceIds.push(r.body.data.id);
      createdSpaceIds.push(r.body.data.id);
    }
    const sixthOtherRes = await request(app)
      .post("/api/spaces")
      .set(auth(users.admin))
      .send({ name: `OtherSpace10 ${runId} 6` });
    expect(sixthOtherRes.status).toBe(201);
    otherSpaceIds.push(sixthOtherRes.body.data.id);
    createdSpaceIds.push(sixthOtherRes.body.data.id);

    // ownerUser creates 5 own Spaces (counts toward owned limit, NOT joined-other limit)
    const ownedSpaceIds: string[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const r = await request(app)
        .post("/api/spaces")
        .set(auth(ownerUser))
        .send({ name: `OwnedSpace10 ${runId} ${i}` });
      expect(r.status).toBe(201);
      ownedSpaceIds.push(r.body.data.id);
      createdSpaceIds.push(r.body.data.id);
    }

    // 6th owned Space fails with SPACE_CREATE_LIMIT_REACHED
    const sixthOwned = await request(app)
      .post("/api/spaces")
      .set(auth(ownerUser))
      .send({ name: `OwnedSpace10 ${runId} 6` });
    expect(sixthOwned.status).toBe(400);
    expect(sixthOwned.body.error.code).toBe("SPACE_CREATE_LIMIT_REACHED");

    // ownerUser can STILL join 5 Spaces created by others (total = 10)
    for (let i = 0; i < 5; i += 1) {
      const j = await request(app)
        .post(`/api/spaces/${otherSpaceIds[i]}/join`)
        .set(auth(ownerUser));
      expect(j.status).toBe(200);
      expect(j.body.data.isMember).toBe(true);
    }

    // 6th joined-other Space fails with SPACE_JOIN_LIMIT_REACHED
    const sixthJoin = await request(app)
      .post(`/api/spaces/${otherSpaceIds[5]}/join`)
      .set(auth(ownerUser));
    expect(sixthJoin.status).toBe(400);
    expect(sixthJoin.body.error.code).toBe("SPACE_JOIN_LIMIT_REACHED");

    // Profile joined spaces returns all 10 Spaces (5 owned + 5 joined)
    const joinedAll = await request(app)
      .get(`/api/spaces/user/${ownerUser.id}`)
      .set(auth(ownerUser));
    expect(joinedAll.status).toBe(200);
    expect(joinedAll.body.data.length).toBe(10);

    // Leaving one other-user Space frees a joined-other slot
    const leaveOther = await request(app)
      .delete(`/api/spaces/${otherSpaceIds[0]}/join`)
      .set(auth(ownerUser));
    expect(leaveOther.status).toBe(200);

    const joinSixthNow = await request(app)
      .post(`/api/spaces/${otherSpaceIds[5]}/join`)
      .set(auth(ownerUser));
    expect(joinSixthNow.status).toBe(200);

    // Deleting an owned Space frees the creator's ownership slot
    const delOwned = await request(app)
      .delete(`/api/spaces/${ownedSpaceIds[0]}`)
      .set(auth(users.admin));
    expect(delOwned.status).toBe(200);

    const createAfterDel = await request(app)
      .post("/api/spaces")
      .set(auth(ownerUser))
      .send({ name: `OwnedSpace10 ${runId} replacement` });
    expect(createAfterDel.status).toBe(201);
    createdSpaceIds.push(createAfterDel.body.data.id);

    // Deleting an other-user Space frees a joined-other slot for ownerUser
    const delOther = await request(app)
      .delete(`/api/spaces/${otherSpaceIds[5]}`)
      .set(auth(users.admin));
    expect(delOther.status).toBe(200);

    const rejoinFirstOther = await request(app)
      .post(`/api/spaces/${otherSpaceIds[0]}/join`)
      .set(auth(ownerUser));
    expect(rejoinFirstOther.status).toBe(200);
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

    // Relevance ordering: exact match -> prefix match -> partial match (case-insensitive)
    const token = `web${runId.slice(-5)}`;
    const searcher = await createUser("searchrel");
    const partialRes = await request(app)
      .post("/api/spaces")
      .set(auth(searcher))
      .send({ name: `Modern ${token} Design` });
    const prefixRes = await request(app)
      .post("/api/spaces")
      .set(auth(searcher))
      .send({ name: `${token} Development` });
    const exactRes = await request(app)
      .post("/api/spaces")
      .set(auth(searcher))
      .send({ name: token.toUpperCase() });
    expect(partialRes.status).toBe(201);
    expect(prefixRes.status).toBe(201);
    expect(exactRes.status).toBe(201);
    createdSpaceIds.push(
      partialRes.body.data.id,
      prefixRes.body.data.id,
      exactRes.body.data.id
    );

    const relRes = await request(app)
      .get(`/api/spaces?q=${encodeURIComponent(token)}&page=1&limit=20`)
      .set(auth(users.a));
    expect(relRes.status).toBe(200);
    const names = relRes.body.data.map((s: { name: string }) => s.name);
    expect(names).toEqual([
      token.toUpperCase(),
      `${token} Development`,
      `Modern ${token} Design`,
    ]);
    expect(new Set(relRes.body.data.map((s: { id: string }) => s.id)).size).toBe(3);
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

  it("allows only the Space owner (or admin) to edit description and delete Space", async () => {
    const ownerSpaceRes = await request(app)
      .post("/api/spaces")
      .set(auth(users.b))
      .send({ name: `OwnerSpace ${runId}`, description: "Initial bio" });
    expect(ownerSpaceRes.status).toBe(201);
    const ownerSpaceId = ownerSpaceRes.body.data.id;
    createdSpaceIds.push(ownerSpaceId);

    // Non-owner cannot edit description
    const forbiddenEdit = await request(app)
      .patch(`/api/spaces/${ownerSpaceId}`)
      .set(auth(users.c))
      .send({ description: "Hacked bio" });
    expect(forbiddenEdit.status).toBe(403);

    // Owner can edit description
    const updatedEdit = await request(app)
      .patch(`/api/spaces/${ownerSpaceId}`)
      .set(auth(users.b))
      .send({ description: "Updated community bio" });
    expect(updatedEdit.status).toBe(200);
    expect(updatedEdit.body.data.description).toBe("Updated community bio");

    // Owner can clear description to empty string
    const clearedEdit = await request(app)
      .patch(`/api/spaces/${ownerSpaceId}`)
      .set(auth(users.b))
      .send({ description: "" });
    expect(clearedEdit.status).toBe(200);
    expect(clearedEdit.body.data.description).toBe("");

    // Owner can edit Space name
    const renamedEdit = await request(app)
      .patch(`/api/spaces/${ownerSpaceId}`)
      .set(auth(users.b))
      .send({ name: `RenamedSpace ${runId}` });
    expect(renamedEdit.status).toBe(200);
    expect(renamedEdit.body.data.name).toBe(`RenamedSpace ${runId}`);

    // Non-owner cannot delete Space
    const forbiddenDel = await request(app)
      .delete(`/api/spaces/${ownerSpaceId}`)
      .set(auth(users.c));
    expect(forbiddenDel.status).toBe(403);

    // Owner can delete their own Space
    const ownerDel = await request(app)
      .delete(`/api/spaces/${ownerSpaceId}`)
      .set(auth(users.b));
    expect(ownerDel.status).toBe(200);

    const afterDel = await request(app)
      .get(`/api/spaces/${ownerSpaceId}`)
      .set(auth(users.b));
    expect(afterDel.status).toBe(404);
  });
});
