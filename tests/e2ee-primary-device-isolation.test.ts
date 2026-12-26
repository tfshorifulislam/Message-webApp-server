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
  const email = `e2ee_primary_${runId}_${suffix}@example.com`;
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [
      `e2ee-primary-${runId}-${suffix}`,
      `Primary Test ${suffix}`,
      email,
      `ep${runId}${suffix}`.slice(0, 30),
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, token: signAuthToken({ sub: id, email }) };
}

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function registerDevice(user: TestUser, deviceId: number, name: string) {
  const res = await request(app)
    .post("/api/e2ee/devices/register")
    .set(auth(user))
    .send({
      deviceId,
      deviceName: name,
      registrationId: 2000 + deviceId,
      identityKey: "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      signedPreKey: {
        keyId: 1,
        publicKey: "BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        signature: "SIGAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      },
      oneTimePreKeys: [
        { keyId: 1, publicKey: "PK1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=" },
      ],
    });
  expect(res.status).toBe(201);
  return res.body.data;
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

describe("Primary E2EE device isolation & device-targeted REST delivery", () => {
  it("designates only the first registered device as primary, blocks automatic promotion, and filters REST envelopes by recipientDeviceId", async () => {
    const userA = await createUser("a");
    const userB = await createUser("b");

    const [first, second] = userA.id < userB.id ? [userA, userB] : [userB, userA];
    await pool.query(
      `INSERT INTO mutual_friendships (user_one_id, user_two_id) VALUES ($1, $2)`,
      [first.id, second.id]
    );

    const aDev = await registerDevice(userA, 10, "UserA Phone");
    expect(aDev.isPrimary).toBe(true);

    // Phone 1 registers first -> primary; Phone 2 and Phone 3 stay secondary
    const bPhone1 = await registerDevice(userB, 101, "Phone 1");
    const bPhone2 = await registerDevice(userB, 102, "Phone 2");
    const bPhone3 = await registerDevice(userB, 103, "Phone 3");
    expect(bPhone1.isPrimary).toBe(true);
    expect(bPhone2.isPrimary).toBe(false);
    expect(bPhone3.isPrimary).toBe(false);

    // Peer bundle query returns ONLY User B's primary device (Phone 1)
    const bundleRes = await request(app)
      .get(`/api/e2ee/users/${userB.id}/bundle`)
      .set(auth(userA));
    expect(bundleRes.status).toBe(200);
    expect(bundleRes.body.data).toHaveLength(1);
    expect(bundleRes.body.data[0].deviceId).toBe(101);
    expect(bundleRes.body.data[0].isPrimary).toBe(true);

    // Create conversation & send encrypted message addressed to User B's Phone 1
    const convRes = await request(app)
      .post("/api/conversations")
      .set(auth(userA))
      .send({ participantId: userB.id });
    expect(convRes.status).toBe(201);
    const convId = convRes.body.data.id;
    createdConversationIds.push(convId);

    const sendRes = await request(app)
      .post(`/api/conversations/${convId}/messages`)
      .set(auth(userA))
      .send({
        content: "[Encrypted message]",
        messageType: "text",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 10,
        encryptedEnvelopes: [
          {
            recipientUserId: userA.id,
            recipientDeviceId: 10,
            type: 9,
            body: "SELF_ENV",
          },
          {
            recipientUserId: userB.id,
            recipientDeviceId: 101,
            type: 3,
            body: "PHONE1_ENV",
          },
        ],
      });
    expect(sendRes.status).toBe(201);

    // REST history sync with x-e2ee-device-id:
    // Phone 1 receives its envelope; Phone 2 and Phone 3 receive NO envelopes
    const histPhone1 = await request(app)
      .get(`/api/conversations/${convId}/messages`)
      .set(auth(userB))
      .set("x-e2ee-device-id", "101");
    expect(histPhone1.status).toBe(200);
    expect(histPhone1.body.data[0].encryptedEnvelopes).toHaveLength(1);
    expect(histPhone1.body.data[0].encryptedEnvelopes[0].recipientDeviceId).toBe(101);

    const histPhone2 = await request(app)
      .get(`/api/conversations/${convId}/messages`)
      .set(auth(userB))
      .set("x-e2ee-device-id", "102");
    expect(histPhone2.status).toBe(200);
    expect(histPhone2.body.data[0].encryptedEnvelopes).toEqual([]);

    const histPhone3 = await request(app)
      .get(`/api/conversations/${convId}/messages`)
      .set(auth(userB))
      .set("x-e2ee-device-id", "103");
    expect(histPhone3.status).toBe(200);
    expect(histPhone3.body.data[0].encryptedEnvelopes).toEqual([]);

    // Explicit primary transfer requires confirmTransfer: true
    const transferBlocked = await request(app)
      .post("/api/e2ee/devices/102/primary")
      .set(auth(userB))
      .send({});
    expect(transferBlocked.status).toBe(403);
    expect(transferBlocked.body.error.code).toBe("PRIMARY_TRANSFER_CONFIRMATION_REQUIRED");

    const transferOk = await request(app)
      .post("/api/e2ee/devices/102/primary")
      .set(auth(userB))
      .send({ confirmTransfer: true });
    expect(transferOk.status).toBe(200);
    expect(transferOk.body.data.deviceId).toBe(102);
    expect(transferOk.body.data.isPrimary).toBe(true);

    // Revoking primary device (102) must NOT auto-promote Phone 3 (103)
    const revokeRes = await request(app)
      .delete("/api/e2ee/devices/102")
      .set(auth(userB));
    expect(revokeRes.status).toBe(200);

    const devicesAfterRevoke = await request(app)
      .get("/api/e2ee/devices")
      .set(auth(userB));
    expect(devicesAfterRevoke.status).toBe(200);
    expect(
      devicesAfterRevoke.body.data.some((d: { isPrimary: boolean }) => d.isPrimary)
    ).toBe(false);
  });
});
