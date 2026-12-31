import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { signAuthToken } from "../src/utils/jwt";

const app = createApp();
const runId = Date.now().toString();
const createdUserIds: string[] = [];
const createdConversationIds: string[] = [];

interface TestUser {
  id: string;
  email: string;
  token: string;
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `e2ee_auth_${runId}_${suffix}@example.com`;
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [
      `e2ee-auth-${runId}-${suffix}`,
      `E2EE User ${suffix}`,
      email,
      `e2ee${runId}${suffix}`.slice(0, 30),
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, token: signAuthToken({ sub: id, email }) };
}

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function registerTestDevice(user: TestUser, deviceId = 1) {
  const res = await request(app)
    .post("/api/e2ee/devices/register")
    .set(auth(user))
    .send({
      deviceId,
      deviceName: "Test Device",
      registrationId: 1000 + deviceId,
      identityKey: "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      signedPreKey: {
        keyId: 1,
        publicKey: "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        signature: "SIGAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      },
      oneTimePreKeys: [
        { keyId: 1, publicKey: "PK1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
        { keyId: 2, publicKey: "PK2AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
      ],
    });
  expect(res.status).toBe(201);
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
});

afterAll(async () => {
  await pool.query(
    "DELETE FROM rate_limit_counters WHERE key LIKE 'rl:e2ee_bundle:%'"
  );
  if (createdConversationIds.length > 0) {
    await pool.query("DELETE FROM conversations WHERE id = ANY($1::uuid[])", [
      createdConversationIds,
    ]);
  }
  if (createdUserIds.length > 0) {
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
      createdUserIds,
    ]);
  }
  await closeDatabasePool();
});

describe("E2EE peer bundle authorization (GET /api/e2ee/users/:userId/bundle)", () => {
  it("allows mutual friends in both canonical directions and rejects strangers", async () => {
    const u1 = await createUser("m1");
    const u2 = await createUser("m2");
    const stranger = await createUser("stranger");

    await registerTestDevice(u1, 1);
    await registerTestDevice(u2, 1);

    // Mutual follow in both directions under the current user_follows schema
    const [first, second] = u1.id < u2.id ? [u1, u2] : [u2, u1];
    await pool.query(
      `INSERT INTO user_follows (follower_id, following_id)
       VALUES ($1, $2), ($2, $1)
       ON CONFLICT DO NOTHING`,
      [first.id, second.id]
    );

    // Direction 1: user_one -> user_two
    const res1 = await request(app)
      .get(`/api/e2ee/users/${second.id}/bundle`)
      .set(auth(first));
    expect(res1.status).toBe(200);
    expect(res1.body.data).toHaveLength(1);
    expect(res1.body.data[0].userId).toBe(second.id);

    // Direction 2: user_two -> user_one
    const res2 = await request(app)
      .get(`/api/e2ee/users/${first.id}/bundle`)
      .set(auth(second));
    expect(res2.status).toBe(200);
    expect(res2.body.data).toHaveLength(1);
    expect(res2.body.data[0].userId).toBe(first.id);

    // Unrelated user is rejected
    const forbidden = await request(app)
      .get(`/api/e2ee/users/${first.id}/bundle`)
      .set(auth(stranger));
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe("E2EE_PEER_NOT_AUTHORIZED");
  });

  it("allows pending message requests in both directions and blocks rejected requests", async () => {
    const sender = await createUser("mr_s");
    const recipient = await createUser("mr_r");

    await registerTestDevice(sender, 1);
    await registerTestDevice(recipient, 1);

    const convRes = await request(app)
      .post("/api/conversations")
      .set(auth(sender))
      .send({ participantId: recipient.id });
    expect([200, 201]).toContain(convRes.status);
    const convId = convRes.body.data.id as string;
    createdConversationIds.push(convId);

    // Pending message request: both sender -> recipient and recipient -> sender are allowed
    const senderFetch = await request(app)
      .get(`/api/e2ee/users/${recipient.id}/bundle`)
      .set(auth(sender));
    expect(senderFetch.status).toBe(200);
    expect(senderFetch.body.data).toHaveLength(1);

    const recipientFetch = await request(app)
      .get(`/api/e2ee/users/${sender.id}/bundle`)
      .set(auth(recipient));
    expect(recipientFetch.status).toBe(200);
    expect(recipientFetch.body.data).toHaveLength(1);

    // Reject the message request -> bundle retrieval is blocked
    const rejectRes = await request(app)
      .post(`/api/conversations/${convId}/request/reject`)
      .set(auth(recipient));
    expect(rejectRes.status).toBe(200);

    const afterReject = await request(app)
      .get(`/api/e2ee/users/${recipient.id}/bundle`)
      .set(auth(sender));
    expect(afterReject.status).toBe(403);
    expect(afterReject.body.error.code).toBe("E2EE_PEER_NOT_AUTHORIZED");
  });
});
