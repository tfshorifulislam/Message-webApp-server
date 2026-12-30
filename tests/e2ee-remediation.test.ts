import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../src/app";
import { pool } from "../src/config/database";
import { messageBatcher } from "../src/modules/messages/message-batcher";
import { signAuthToken } from "../src/utils/jwt";

interface TestUser {
  id: string;
  token: string;
}

const createdUserIds: string[] = [];

async function createUser(prefix: string): Promise<TestUser> {
  const unique = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (email, google_id, name, username, is_active)
     VALUES ($1, $2, $3, $4, TRUE)
     RETURNING id`,
    [
      `${unique}@example.com`,
      `google-${unique}`,
      `User ${unique}`,
      unique.replace(/[^a-z0-9_]/gi, "").slice(0, 24),
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return {
    id,
    token: signAuthToken({ sub: id, email: `${unique}@example.com` }),
  };
}

describe("E2EE Remediation Backend Enforcement", () => {
  let alice: TestUser;
  let bob: TestUser;
  let charlie: TestUser;
  let conversationId: string;
  let encryptedMessageId: string;

  beforeAll(async () => {
    alice = await createUser("e2ee_alice");
    bob = await createUser("e2ee_bob");
    charlie = await createUser("e2ee_charlie");

    // Mutual follow so Alice & Bob can message directly
    await pool.query(
      `INSERT INTO user_follows (follower_id, following_id)
       VALUES ($1, $2), ($2, $1) ON CONFLICT DO NOTHING`,
      [alice.id, bob.id]
    );

    const convRes = await pool.query<{ id: string }>(
      `INSERT INTO conversations (type, name, created_by)
       VALUES ('private', '', $1)
       RETURNING id`,
      [alice.id]
    );
    conversationId = convRes.rows[0].id;
    await pool.query(
      `INSERT INTO conversation_participants (conversation_id, user_id, role)
       VALUES ($1, $2, 'member'), ($1, $3, 'member')`,
      [conversationId, alice.id, bob.id]
    );
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [
        createdUserIds,
      ]);
    }
  });

  it("rejects plaintext message creation (isEncrypted=false or missing envelopes)", async () => {
    const res1 = await request(app)
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${alice.token}`)
      .send({
        content: "plaintext leak attempt",
        messageType: "text",
        isEncrypted: false,
      });
    expect(res1.status).toBe(400);

    const res2 = await request(app)
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${alice.token}`)
      .send({
        content: "[Encrypted message]",
        messageType: "text",
        isEncrypted: true,
        senderDeviceId: 100001,
        encryptedEnvelopes: [],
      });
    expect(res2.status).toBe(400);
  });

  it("accepts encrypted 1:1 message, isolates envelopes per recipient/device, and rejects plaintext edit", async () => {
    const sendRes = await request(app)
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${alice.token}`)
      .send({
        content: "should-be-masked-by-backend",
        messageType: "text",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 100001,
        encryptedEnvelopes: [
          {
            recipientUserId: alice.id,
            recipientDeviceId: 100001,
            type: 9,
            body: "self-ciphertext",
          },
          {
            recipientUserId: bob.id,
            recipientDeviceId: 200001,
            type: 3,
            body: "bob-ciphertext",
          },
        ],
      });
    expect(sendRes.status).toBe(201);
    encryptedMessageId = sendRes.body.data.id;
    expect(sendRes.body.data.content).toBe("[Encrypted message]");
    expect(sendRes.body.data.isEncrypted).toBe(true);

    // Bob fetches messages with his device header: only Bob's device envelope is returned
    const bobMsgs = await request(app)
      .get(`/api/conversations/${conversationId}/messages`)
      .set("Authorization", `Bearer ${bob.token}`)
      .set("X-E2EE-Device-Id", "200001");
    expect(bobMsgs.status).toBe(200);
    const target = bobMsgs.body.data.find(
      (m: { id: string }) => m.id === encryptedMessageId
    );
    expect(target).toBeDefined();
    expect(target.encryptedEnvelopes).toHaveLength(1);
    expect(target.encryptedEnvelopes[0].recipientUserId).toBe(bob.id);
    expect(target.encryptedEnvelopes[0].recipientDeviceId).toBe(200001);

    // Plaintext edit rejected
    const editRes = await request(app)
      .patch(`/api/messages/${encryptedMessageId}`)
      .set("Authorization", `Bearer ${alice.token}`)
      .send({
        content: "plaintext edit",
        isEncrypted: false,
      });
    expect(editRes.status).toBe(400);

    // Flush queued message to PostgreSQL and verify DB record never stores plaintext
    await messageBatcher.flush();
    const dbMsgRes = await pool.query<{ content: string; is_encrypted: boolean }>(
      `SELECT content, is_encrypted FROM messages WHERE id = $1`,
      [encryptedMessageId]
    );
    expect(dbMsgRes.rows[0]?.is_encrypted).toBe(true);
    expect(dbMsgRes.rows[0]?.content).toBe("[Encrypted message]");
    expect(dbMsgRes.rows[0]?.content).not.toContain(
      "should-be-masked-by-backend"
    );
  });

  it("rejects legacy unencrypted voice upload and server-side message forwarding with 410", async () => {
    const voiceRes = await request(app)
      .post(`/api/conversations/${conversationId}/voice`)
      .set("Authorization", `Bearer ${alice.token}`)
      .set("Content-Type", "audio/mp4")
      .send(Buffer.from("fake-audio"));
    expect(voiceRes.status).toBe(410);
    expect(voiceRes.body.error.code).toBe("E2EE_REQUIRED");

    const fwdRes = await request(app)
      .post(`/api/messages/${encryptedMessageId}/forward`)
      .set("Authorization", `Bearer ${alice.token}`)
      .send({ conversationIds: [conversationId] });
    expect(fwdRes.status).toBe(410);
    expect(fwdRes.body.error.code).toBe("E2EE_FORWARD_CLIENT_REQUIRED");
  });

  it("supports signed prekey rotation without dummy one-time prekeys and blocks unauthorized bundle access", async () => {
    const regRes = await request(app)
      .post("/api/e2ee/devices/register")
      .set("Authorization", `Bearer ${alice.token}`)
      .send({
        deviceId: 100001,
        deviceName: "Alice Phone",
        registrationId: 1234,
        identityKey: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
        signedPreKey: {
          keyId: 1,
          publicKey: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=",
          signature: "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC=",
        },
        oneTimePreKeys: [],
      });
    expect(regRes.status).toBe(201);

    const rotRes = await request(app)
      .post("/api/e2ee/devices/100001/prekeys")
      .set("Authorization", `Bearer ${alice.token}`)
      .send({
        signedPreKey: {
          keyId: 2,
          publicKey: "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD=",
          signature: "EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE=",
        },
      });
    expect(rotRes.status).toBe(200);

    // Charlie (unrelated) cannot fetch Alice's prekey bundle
    const unauthBundle = await request(app)
      .get(`/api/e2ee/users/${alice.id}/bundle`)
      .set("Authorization", `Bearer ${charlie.token}`);
    expect(unauthBundle.status).toBe(403);
  });
});
