import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import {
  followUserIdParamSchema,
  listFollowsQuerySchema,
} from "../src/modules/follows/follows.validation";
import { signAuthToken } from "../src/utils/jwt";

const app = createApp();
const runId = Date.now().toString();

interface TestUser {
  id: string;
  email: string;
  username: string;
  token: string;
}

const users: Record<"A" | "B" | "C", TestUser> = {} as Record<
  "A" | "B" | "C",
  TestUser
>;
const createdUserIds: string[] = [];

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `friend_${runId}_${suffix}@example.com`;
  const username = `fr${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [`friend-test-${runId}-${suffix}`, `Friend ${suffix}`, email, username]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return {
    id,
    email,
    username,
    token: signAuthToken({ sub: id, email }),
  };
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  users.A = await createUser("a");
  users.B = await createUser("b");
  users.C = await createUser("c");
});

afterAll(async () => {
  if (createdUserIds.length > 0) {
    await pool.query("DELETE FROM rate_limit_counters WHERE key LIKE $1", [
      `%${users.A.id}%`,
    ]);
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
      createdUserIds,
    ]);
  }
  await closeDatabasePool();
});

describe("Follow & relationship validation schemas", () => {
  it("requires a UUID userId and bounds pagination", () => {
    expect(followUserIdParamSchema.safeParse({ userId: "nope" }).success).toBe(
      false
    );
    expect(
      followUserIdParamSchema.safeParse({ userId: users.A.id }).success
    ).toBe(true);
    expect(listFollowsQuerySchema.parse({}).limit).toBe(20);
    expect(listFollowsQuerySchema.safeParse({ limit: 21 }).success).toBe(false);
    expect(listFollowsQuerySchema.safeParse({ page: 0 }).success).toBe(false);
  });
});

describe("Follow & Block relationship API (replacing legacy friendships)", () => {
  it("requires authentication", async () => {
    const res = await request(app).get(`/api/follows/${users.B.id}/status`);
    expect(res.status).toBe(401);
  });

  it("rejects self-follows and missing target users", async () => {
    const selfRes = await request(app)
      .post(`/api/follows/${users.A.id}`)
      .set(auth(users.A));
    expect(selfRes.status).toBe(400);

    const missingRes = await request(app)
      .post("/api/follows/99999999-9999-4999-8999-999999999999")
      .set(auth(users.A));
    expect(missingRes.status).toBe(404);
  });

  it("supports one-way follow, duplicate follow idempotency, unfollow, and profile counts", async () => {
    const followRes = await request(app)
      .post(`/api/follows/${users.B.id}`)
      .set(auth(users.A));
    expect(followRes.status).toBe(200);
    expect(followRes.body.data.isFollowing).toBe(true);
    expect(followRes.body.data.followersCount).toBe(1);

    // Duplicate follow is idempotent and does not consume additional quota
    const usedAfterFirst = followRes.body.data.weeklyQuota.used;
    const dupRes = await request(app)
      .post(`/api/follows/${users.B.id}`)
      .set(auth(users.A));
    expect(dupRes.status).toBe(200);
    expect(dupRes.body.data.followersCount).toBe(1);
    expect(dupRes.body.data.weeklyQuota.used).toBe(usedAfterFirst);

    // Profile lookup by any viewer reflects owner counts consistently
    const profileFromC = await request(app)
      .get(`/api/users/${users.B.username}`)
      .set(auth(users.C));
    expect(profileFromC.status).toBe(200);
    expect(profileFromC.body.data.followersCount).toBe(1);
    expect(profileFromC.body.data.followingCount).toBe(0);

    const unfollowRes = await request(app)
      .delete(`/api/follows/${users.B.id}`)
      .set(auth(users.A));
    expect(unfollowRes.status).toBe(200);
    expect(unfollowRes.body.data.isFollowing).toBe(false);
    expect(unfollowRes.body.data.followersCount).toBe(0);
  });

  it("enforces bidirectional block restrictions against follow and profile views and lifts them on unblock", async () => {
    const blocker = await createUser("blocker");
    const blockRes = await request(app)
      .post(`/api/users/${users.C.id}/block`)
      .set(auth(blocker));
    expect(blockRes.status).toBe(200);

    const blockedFollow = await request(app)
      .post(`/api/follows/${users.C.id}`)
      .set(auth(blocker));
    expect(blockedFollow.status).toBe(403);
    expect(blockedFollow.body.error.code).toBe("USER_BLOCKED");

    const reverseBlockedFollow = await request(app)
      .post(`/api/follows/${blocker.id}`)
      .set(auth(users.C));
    expect(reverseBlockedFollow.status).toBe(403);
    expect(reverseBlockedFollow.body.error.code).toBe("USER_BLOCKED");

    const blockedProfile = await request(app)
      .get(`/api/users/${blocker.username}`)
      .set(auth(users.C));
    expect(blockedProfile.status).toBe(404);

    // Only blocker can unblock
    const nonBlockerUnblock = await request(app)
      .delete(`/api/users/${blocker.id}/block`)
      .set(auth(users.C));
    expect(nonBlockerUnblock.status).toBe(403);

    const unblockRes = await request(app)
      .delete(`/api/users/${users.C.id}/block`)
      .set(auth(blocker));
    expect(unblockRes.status).toBe(200);

    const followAfterUnblock = await request(app)
      .post(`/api/follows/${users.C.id}`)
      .set(auth(blocker));
    expect(followAfterUnblock.status).toBe(200);
  });
});
