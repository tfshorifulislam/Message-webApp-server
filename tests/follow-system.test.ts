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
const users: Record<string, TestUser> = {};

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `flw_${runId}_${suffix}@example.com`;
  const username = `flw${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active)
     VALUES ($1, $2, $3, $4, TRUE)
     RETURNING id`,
    [`flw-test-${runId}-${suffix}`, `Follow User ${suffix}`, email, username]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, username, token: signAuthToken({ sub: id, email }) };
}

async function getCounts(userId: string) {
  const res = await pool.query<{
    followers_count: number;
    following_count: number;
  }>(
    `SELECT followers_count, following_count FROM users WHERE id = $1`,
    [userId]
  );
  return {
    followersCount: Number(res.rows[0].followers_count),
    followingCount: Number(res.rows[0].following_count),
  };
}

async function getFollowNotifications(recipientId: string, actorId: string) {
  const res = await pool.query<{ type: string }>(
    `SELECT type FROM notifications
     WHERE recipient_id = $1 AND actor_id = $2
       AND type IN ('follow', 'follow_back')
     ORDER BY created_at ASC`,
    [recipientId, actorId]
  );
  return res.rows.map((r) => r.type);
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  users.a = await createUser("a");
  users.b = await createUser("b");
  users.blocked = await createUser("blocked");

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
  if (createdUserIds.length > 0) {
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
      createdUserIds,
    ]);
  }
  await closeDatabasePool();
});

describe("One-Way Follow System", () => {
  it("Scenario A-D: one-way follow, follow back, unfollow, and counts", async () => {
    // A follows B
    const followAB = await request(app)
      .post(`/api/follows/${users.b.id}`)
      .set(auth(users.a));
    expect(followAB.status).toBe(200);
    expect(followAB.body.data.isFollowing).toBe(true);
    expect(followAB.body.data.followsMe).toBe(false);
    expect(followAB.body.data.status).toBe("following");
    expect(followAB.body.data.followersCount).toBe(1);

    expect(await getCounts(users.a.id)).toEqual({
      followersCount: 0,
      followingCount: 1,
    });
    expect(await getCounts(users.b.id)).toEqual({
      followersCount: 1,
      followingCount: 0,
    });

    // B receives a 'follow' notification
    expect(await getFollowNotifications(users.b.id, users.a.id)).toEqual([
      "follow",
    ]);

    // Duplicate follow A -> B does not double-increment or duplicate notification
    const dupFollowAB = await request(app)
      .post(`/api/follows/${users.b.id}`)
      .set(auth(users.a));
    expect(dupFollowAB.status).toBe(200);
    expect(await getCounts(users.b.id)).toEqual({
      followersCount: 1,
      followingCount: 0,
    });
    expect(await getFollowNotifications(users.b.id, users.a.id)).toEqual([
      "follow",
    ]);

    // B sees "follow_back" for A before following back
    const statusBA = await request(app)
      .get(`/api/follows/status/${users.a.id}`)
      .set(auth(users.b));
    expect(statusBA.status).toBe(200);
    expect(statusBA.body.data.status).toBe("follow_back");
    expect(statusBA.body.data.followsMe).toBe(true);
    expect(statusBA.body.data.isFollowing).toBe(false);

    // Scenario B: B follows A back -> A receives 'follow_back' notification
    const followBA = await request(app)
      .post(`/api/follows/${users.a.id}`)
      .set(auth(users.b));
    expect(followBA.status).toBe(200);
    expect(followBA.body.data.isFollowing).toBe(true);
    expect(followBA.body.data.followsMe).toBe(true);
    expect(followBA.body.data.status).toBe("following");
    expect(await getFollowNotifications(users.a.id, users.b.id)).toEqual([
      "follow_back",
    ]);

    // Scenario C: A unfollows B -> B still follows A, no notification generated
    const unfollowAB = await request(app)
      .delete(`/api/follows/${users.b.id}`)
      .set(auth(users.a));
    expect(unfollowAB.status).toBe(200);
    expect(unfollowAB.body.data.isFollowing).toBe(false);
    expect(unfollowAB.body.data.followsMe).toBe(true);
    expect(unfollowAB.body.data.status).toBe("follow_back");

    expect(await getCounts(users.a.id)).toEqual({
      followersCount: 1,
      followingCount: 0,
    });
    expect(await getCounts(users.b.id)).toEqual({
      followersCount: 0,
      followingCount: 1,
    });

    // B's notification count from A remains 1 (unfollow generated no notification)
    expect(await getFollowNotifications(users.b.id, users.a.id)).toEqual([
      "follow",
    ]);

    // Scenario D: A sees Follow Back and taps Follow Back -> creates only A -> B
    const statusAB = await request(app)
      .get(`/api/follows/status/${users.b.id}`)
      .set(auth(users.a));
    expect(statusAB.status).toBe(200);
    expect(statusAB.body.data.status).toBe("follow_back");

    const followBackAB = await request(app)
      .post(`/api/follows/${users.b.id}`)
      .set(auth(users.a));
    expect(followBackAB.status).toBe(200);
    expect(followBackAB.body.data.status).toBe("following");
    expect(await getCounts(users.b.id)).toEqual({
      followersCount: 1,
      followingCount: 1,
    });
  });

  it("Scenario E: prevents self-follow, enforces block restrictions, and lists followers/following", async () => {
    const selfRes = await request(app)
      .post(`/api/follows/${users.a.id}`)
      .set(auth(users.a));
    expect(selfRes.status).toBe(400);

    const blockedRes = await request(app)
      .post(`/api/follows/${users.blocked.id}`)
      .set(auth(users.a));
    expect(blockedRes.status).toBe(403);

    const followersRes = await request(app)
      .get(`/api/follows/${users.b.id}/followers`)
      .set(auth(users.b));
    expect(followersRes.status).toBe(200);
    expect(followersRes.body.data.items.length).toBe(1);
    expect(followersRes.body.data.items[0].user.id).toBe(users.a.id);

    const followingRes = await request(app)
      .get(`/api/follows/${users.a.id}/following`)
      .set(auth(users.a));
    expect(followingRes.status).toBe(200);
    expect(followingRes.body.data.items.length).toBe(1);
    expect(followingRes.body.data.items[0].user.id).toBe(users.b.id);
  });

  it("Scenario F: notifications API returns isFollowingActor and enforces recipient, actor, and duplicate prevention", async () => {
    const c = await createUser("c");
    const d = await createUser("d");

    // D follows C -> C gets a follow notification, D gets none, isFollowingActor is false
    const dFollowsC = await request(app)
      .post(`/api/follows/${c.id}`)
      .set(auth(d));
    expect(dFollowsC.status).toBe(200);

    const notifsBefore = await request(app)
      .get("/api/notifications")
      .set(auth(c));
    expect(notifsBefore.status).toBe(200);
    const followNotifBefore = notifsBefore.body.data.find(
      (n: { actor: { id: string }; type: string }) =>
        n.actor?.id === d.id && (n.type === "follow" || n.type === "follow_back"),
    );
    expect(followNotifBefore).toBeDefined();
    expect(followNotifBefore.isFollowingActor).toBe(false);

    // Actor (D) must NOT receive a notification for D following C
    expect(await getFollowNotifications(d.id, d.id)).toEqual([]);
    expect(await getFollowNotifications(d.id, c.id)).toEqual([]);

    // C follows D back -> C's notification for D now has isFollowingActor: true, and D receives follow_back
    const followBackRes = await request(app)
      .post(`/api/follows/${d.id}`)
      .set(auth(c));
    expect(followBackRes.status).toBe(200);

    // Duplicate follow request from C -> D must not create a duplicate notification
    const dupFollowRes = await request(app)
      .post(`/api/follows/${d.id}`)
      .set(auth(c));
    expect(dupFollowRes.status).toBe(200);

    const notifsAfter = await request(app)
      .get("/api/notifications")
      .set(auth(c));
    expect(notifsAfter.status).toBe(200);
    const followNotifAfter = notifsAfter.body.data.find(
      (n: { actor: { id: string }; type: string }) =>
        n.actor?.id === d.id && (n.type === "follow" || n.type === "follow_back"),
    );
    expect(followNotifAfter).toBeDefined();
    expect(followNotifAfter.isFollowingActor).toBe(true);

    // D's notifications from C should have exactly one follow_back (not duplicated)
    expect(await getFollowNotifications(d.id, c.id)).toEqual(["follow_back"]);
  });
});
