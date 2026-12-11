import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { signAuthToken } from "../src/utils/jwt";
import {
  listFriendshipsQuerySchema,
  sendFriendshipRequestSchema,
} from "../src/modules/friendships/friendships.validation";

const app = createApp();
const runId = Date.now().toString();

interface TestUser {
  id: string;
  email: string;
  username: string;
  token: string;
}

const users: Record<"A" | "B" | "C" | "D", TestUser> = {} as Record<
  "A" | "B" | "C" | "D",
  TestUser
>;
const createdUserIds: string[] = [];
let abRequestId = "";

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
  users.D = await createUser("d");
});

afterAll(async () => {
  if (createdUserIds.length > 0) {
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
      createdUserIds,
    ]);
  }
  await closeDatabasePool();
});

describe("friendship validation schemas", () => {
  it("requires a UUID recipient and bounds pagination", () => {
    expect(
      sendFriendshipRequestSchema.safeParse({ recipientId: "nope" }).success
    ).toBe(false);
    expect(
      sendFriendshipRequestSchema.safeParse({ recipientId: users.A.id }).success
    ).toBe(true);
    expect(listFriendshipsQuerySchema.parse({}).limit).toBe(20);
    expect(
      listFriendshipsQuerySchema.safeParse({ limit: 101 }).success
    ).toBe(false);
  });
});

describe("Mutual friendship API", () => {
  it("requires authentication", async () => {
    const res = await request(app).get("/api/friendships");
    expect(res.status).toBe(401);
  });

  it("rejects self-requests and missing target users", async () => {
    const self = await request(app)
      .post("/api/friendships/requests")
      .set(auth(users.A))
      .send({ recipientId: users.A.id });
    expect(self.status).toBe(400);
    expect(self.body.error.code).toBe("SELF_FRIENDSHIP_REQUEST");

    const missing = await request(app)
      .post("/api/friendships/requests")
      .set(auth(users.A))
      .send({ recipientId: "99999999-9999-4999-8999-999999999999" });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("USER_NOT_FOUND");

    const statusMissing = await request(app)
      .get("/api/friendships/status/99999999-9999-4999-8999-999999999999")
      .set(auth(users.A));
    expect(statusMissing.status).toBe(404);
  });

  it("A sends a Mutual request to B; status and lists reflect pending direction", async () => {
    const res = await request(app)
      .post("/api/friendships/requests")
      .set(auth(users.A))
      .send({ recipientId: users.B.id });
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({
      senderId: users.A.id,
      recipientId: users.B.id,
      status: "pending",
    });
    abRequestId = res.body.data.id;

    const aStatus = await request(app)
      .get(`/api/friendships/status/${users.B.id}`)
      .set(auth(users.A));
    expect(aStatus.status).toBe(200);
    expect(aStatus.body.data).toMatchObject({
      status: "outgoing_pending",
      isMutual: false,
      requestId: abRequestId,
    });

    const bStatus = await request(app)
      .get(`/api/friendships/status/${users.A.id}`)
      .set(auth(users.B));
    expect(bStatus.body.data).toMatchObject({
      status: "incoming_pending",
      isMutual: false,
      requestId: abRequestId,
    });

    const bIncoming = await request(app)
      .get("/api/friendships/requests/incoming?page=1&limit=1")
      .set(auth(users.B));
    expect(bIncoming.status).toBe(200);
    expect(bIncoming.body.pagination).toMatchObject({ total: 1, limit: 1 });
    expect(bIncoming.body.data[0]).toMatchObject({
      id: abRequestId,
      direction: "incoming",
      user: { id: users.A.id, username: users.A.username },
    });

    const aOutgoing = await request(app)
      .get("/api/friendships/requests/outgoing")
      .set(auth(users.A));
    expect(aOutgoing.body.data).toHaveLength(1);
    expect(aOutgoing.body.data[0].user.id).toBe(users.B.id);

    const aIncoming = await request(app)
      .get("/api/friendships/requests/incoming")
      .set(auth(users.A));
    expect(aIncoming.body.data).toHaveLength(0);
  });

  it("prevents duplicate and opposite-direction pending requests", async () => {
    const dup = await request(app)
      .post("/api/friendships/requests")
      .set(auth(users.A))
      .send({ recipientId: users.B.id });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("FRIENDSHIP_REQUEST_ALREADY_PENDING");

    const reverse = await request(app)
      .post("/api/friendships/requests")
      .set(auth(users.B))
      .send({ recipientId: users.A.id });
    expect(reverse.status).toBe(409);
    expect(reverse.body.error.code).toBe("FRIENDSHIP_REQUEST_ALREADY_PENDING");
  });

  it("rejects unauthorized accept/cancel attempts", async () => {
    const senderAccept = await request(app)
      .post(`/api/friendships/requests/${abRequestId}/accept`)
      .set(auth(users.A));
    expect(senderAccept.status).toBe(403);
    expect(senderAccept.body.error.code).toBe("FORBIDDEN_FRIENDSHIP_RESPONSE");

    const thirdPartyAccept = await request(app)
      .post(`/api/friendships/requests/${abRequestId}/accept`)
      .set(auth(users.C));
    expect(thirdPartyAccept.status).toBe(403);

    const recipientCancel = await request(app)
      .post(`/api/friendships/requests/${abRequestId}/cancel`)
      .set(auth(users.B));
    expect(recipientCancel.status).toBe(403);
    expect(recipientCancel.body.error.code).toBe("FORBIDDEN_FRIENDSHIP_CANCEL");

    const thirdPartyCancel = await request(app)
      .post(`/api/friendships/requests/${abRequestId}/cancel`)
      .set(auth(users.C));
    expect(thirdPartyCancel.status).toBe(403);
  });

  it("recipient can reject, then sender can re-request and cancel", async () => {
    const send1 = await request(app)
      .post("/api/friendships/requests")
      .set(auth(users.A))
      .send({ recipientId: users.C.id });
    expect(send1.status).toBe(201);
    const req1 = send1.body.data.id;

    const senderReject = await request(app)
      .post(`/api/friendships/requests/${req1}/reject`)
      .set(auth(users.A));
    expect(senderReject.status).toBe(403);

    const rejected = await request(app)
      .post(`/api/friendships/requests/${req1}/reject`)
      .set(auth(users.C));
    expect(rejected.status).toBe(200);
    expect(rejected.body.data).toMatchObject({ status: "rejected", mutual: false });

    const again = await request(app)
      .post(`/api/friendships/requests/${req1}/accept`)
      .set(auth(users.C));
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("FRIENDSHIP_REQUEST_NOT_PENDING");

    const send2 = await request(app)
      .post("/api/friendships/requests")
      .set(auth(users.A))
      .send({ recipientId: users.C.id });
    expect(send2.status).toBe(201);

    const cancelled = await request(app)
      .post(`/api/friendships/requests/${send2.body.data.id}/cancel`)
      .set(auth(users.A));
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.data.status).toBe("cancelled");

    const status = await request(app)
      .get(`/api/friendships/status/${users.C.id}`)
      .set(auth(users.A));
    expect(status.body.data).toMatchObject({ status: "none", isMutual: false });
  });

  it("B accepts A; both users are mutual friends", async () => {
    const res = await request(app)
      .post(`/api/friendships/requests/${abRequestId}/accept`)
      .set(auth(users.B));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ status: "accepted", mutual: true });
    expect(res.body.data.friendshipId).toBeTruthy();

    const aStatus = await request(app)
      .get(`/api/friendships/status/${users.B.id}`)
      .set(auth(users.A));
    expect(aStatus.body.data).toMatchObject({
      status: "mutual",
      isMutual: true,
      friendshipId: res.body.data.friendshipId,
    });

    const aFriends = await request(app)
      .get("/api/friendships?page=1&limit=20")
      .set(auth(users.A));
    expect(aFriends.body.data).toHaveLength(1);
    expect(aFriends.body.data[0].user).toMatchObject({
      id: users.B.id,
      username: users.B.username,
    });

    const bFriends = await request(app)
      .get("/api/friendships")
      .set(auth(users.B));
    expect(bFriends.body.data).toHaveLength(1);
    expect(bFriends.body.data[0].user.id).toBe(users.A.id);
  });

  it("prevents new requests between existing mutual friends and double-accept", async () => {
    const send = await request(app)
      .post("/api/friendships/requests")
      .set(auth(users.A))
      .send({ recipientId: users.B.id });
    expect(send.status).toBe(409);
    expect(send.body.error.code).toBe("ALREADY_MUTUAL_FRIENDS");

    const again = await request(app)
      .post(`/api/friendships/requests/${abRequestId}/accept`)
      .set(auth(users.B));
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("FRIENDSHIP_REQUEST_NOT_PENDING");
  });

  it("either user can Unmutual; lists and status update for both", async () => {
    const thirdParty = await request(app)
      .delete(`/api/friendships/${users.B.id}`)
      .set(auth(users.C));
    expect(thirdParty.status).toBe(404);
    expect(thirdParty.body.error.code).toBe("NOT_MUTUAL_FRIENDS");

    const res = await request(app)
      .delete(`/api/friendships/${users.B.id}`)
      .set(auth(users.A));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      targetUserId: users.B.id,
      status: "none",
      isMutual: false,
    });

    const bStatus = await request(app)
      .get(`/api/friendships/status/${users.A.id}`)
      .set(auth(users.B));
    expect(bStatus.body.data).toMatchObject({ status: "none", isMutual: false });

    const aFriends = await request(app)
      .get("/api/friendships")
      .set(auth(users.A));
    expect(aFriends.body.data).toHaveLength(0);
    const bFriends = await request(app)
      .get("/api/friendships")
      .set(auth(users.B));
    expect(bFriends.body.data).toHaveLength(0);

    const again = await request(app)
      .delete(`/api/friendships/${users.B.id}`)
      .set(auth(users.A));
    expect(again.status).toBe(404);
    expect(again.body.error.code).toBe("NOT_MUTUAL_FRIENDS");
  });

  it("concurrent opposite-direction requests create exactly one pending request", async () => {
    const [r1, r2, r3] = await Promise.all([
      request(app)
        .post("/api/friendships/requests")
        .set(auth(users.C))
        .send({ recipientId: users.D.id }),
      request(app)
        .post("/api/friendships/requests")
        .set(auth(users.D))
        .send({ recipientId: users.C.id }),
      request(app)
        .post("/api/friendships/requests")
        .set(auth(users.C))
        .send({ recipientId: users.D.id }),
    ]);

    const results = [r1, r2, r3];
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 409)).toHaveLength(2);

    const pendingCount = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM friendship_requests
       WHERE status = 'pending'
         AND (
           (sender_id = $1 AND recipient_id = $2)
           OR (sender_id = $2 AND recipient_id = $1)
         )`,
      [users.C.id, users.D.id]
    );
    expect(pendingCount.rows[0].count).toBe("1");

    const winner = results.find((r) => r.status === 201)!;
    const recipientUser =
      winner.body.data.recipientId === users.C.id ? users.C : users.D;

    const [a1, a2] = await Promise.all([
      request(app)
        .post(`/api/friendships/requests/${winner.body.data.id}/accept`)
        .set(auth(recipientUser)),
      request(app)
        .post(`/api/friendships/requests/${winner.body.data.id}/accept`)
        .set(auth(recipientUser)),
    ]);
    const accepts = [a1, a2];
    expect(accepts.filter((r) => r.status === 200)).toHaveLength(1);
    expect(accepts.filter((r) => r.status === 409)).toHaveLength(1);

    const friendshipCount = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM mutual_friendships
       WHERE (user_one_id = $1 AND user_two_id = $2)
          OR (user_one_id = $2 AND user_two_id = $1)`,
      [users.C.id, users.D.id]
    );
    expect(friendshipCount.rows[0].count).toBe("1");
  });

  it("tracks unread incoming requests and marks them read per recipient (migration 022)", async () => {
    const sender = await createUser("e");
    const recipient = await createUser("f");

    const send = await request(app)
      .post("/api/friendships/requests")
      .set(auth(sender))
      .send({ recipientId: recipient.id });
    expect(send.status).toBe(201);
    expect(send.body.data.recipientReadAt).toBeNull();
    const requestId = send.body.data.id;

    const unreadBefore = await request(app)
      .get("/api/friendships/requests/incoming/unread-count")
      .set(auth(recipient));
    expect(unreadBefore.status).toBe(200);
    expect(unreadBefore.body.data).toMatchObject({ unreadCount: 1 });

    // The sender (not the recipient) cannot mark it read.
    const forbidden = await request(app)
      .post(`/api/friendships/requests/${requestId}/read`)
      .set(auth(sender));
    expect(forbidden.status).toBe(404);

    const markRead = await request(app)
      .post(`/api/friendships/requests/${requestId}/read`)
      .set(auth(recipient));
    expect(markRead.status).toBe(200);
    expect(markRead.body.data.unreadCount).toBe(0);
    expect(markRead.body.data.request.recipientReadAt).not.toBeNull();

    // Idempotent: a second mark-read keeps the count at zero and does not
    // move recipientReadAt.
    const again = await request(app)
      .post(`/api/friendships/requests/${requestId}/read`)
      .set(auth(recipient));
    expect(again.status).toBe(200);
    expect(again.body.data.unreadCount).toBe(0);
    expect(again.body.data.request.recipientReadAt).toBe(
      markRead.body.data.request.recipientReadAt
    );

    const unreadAfter = await request(app)
      .get("/api/friendships/requests/incoming/unread-count")
      .set(auth(recipient));
    expect(unreadAfter.body.data).toMatchObject({ unreadCount: 0 });
  });

  it("profile mutualCount belongs to the owner and is identical for every viewer", async () => {
    const owner = await createUser("g");
    const viewer = await createUser("h");
    const bystander = await createUser("i");

    // Pending requests must not count: viewer -> owner stays pending.
    const send = await request(app)
      .post("/api/friendships/requests")
      .set(auth(viewer))
      .send({ recipientId: owner.id });
    expect(send.status).toBe(201);
    const requestId = send.body.data.id;

    const pendingView = await request(app)
      .get(`/api/users/${owner.username}`)
      .set(auth(bystander));
    expect(pendingView.status).toBe(200);
    expect(pendingView.body.data.mutualCount).toBe(0);

    // Accept: owner now has exactly one Mutual (the viewer).
    const accept = await request(app)
      .post(`/api/friendships/requests/${requestId}/accept`)
      .set(auth(owner));
    expect(accept.status).toBe(200);

    const allMutual = await request(app)
      .get("/api/friendships?limit=50")
      .set(auth(owner));
    expect(allMutual.status).toBe(200);
    expect(allMutual.body.pagination.total).toBe(1);

    // Same owner count from every angle: own /users/me, the friend who
    // is viewing, and an unrelated account — always the owner's 1.
    const ownProfile = await request(app)
      .get("/api/users/me")
      .set(auth(owner));
    expect(ownProfile.body.data.mutualCount).toBe(1);

    const friendView = await request(app)
      .get(`/api/users/${owner.username}`)
      .set(auth(viewer));
    expect(friendView.body.data.mutualCount).toBe(1);

    const bystanderView = await request(app)
      .get(`/api/users/${owner.username}`)
      .set(auth(bystander));
    expect(bystanderView.body.data.mutualCount).toBe(1);

    // Zero is preserved as the owner's own 0 — never the viewer's total:
    // owner viewing the bystander (0 mutuals) sees 0, not owner's 1.
    const zeroView = await request(app)
      .get(`/api/users/${bystander.username}`)
      .set(auth(owner));
    expect(zeroView.body.data.mutualCount).toBe(0);
  });
});
