import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../src/app";
import config from "../src/config";
import { closeDatabasePool, pool } from "../src/config/database";
import { findOrCreateGoogleUser } from "../src/modules/auth/auth.service";

function extractCookies(
  setCookieHeader: string[] | string | undefined
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!setCookieHeader) return result;
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : [setCookieHeader];
  for (const cookieStr of list) {
    const [pair] = cookieStr.split(";");
    const eqIdx = pair.indexOf("=");
    if (eqIdx > 0) {
      result[pair.slice(0, eqIdx).trim()] = decodeURIComponent(
        pair.slice(eqIdx + 1).trim()
      );
    }
  }
  return result;
}

describe("Delete Conversation (per-user history cleanup & persistent relationship)", () => {
  const testRunId = Date.now().toString();
  const createdUserIds: string[] = [];

  let userA: { id: string; cookieHeader: string; csrf: string };
  let userB: { id: string; cookieHeader: string; csrf: string };
  let userC: { id: string; cookieHeader: string; csrf: string };

  beforeAll(async () => {
    const createTestUser = async (suffix: string) => {
      const res = await findOrCreateGoogleUser({
        googleId: `test_google_del_${testRunId}_${suffix}`,
        email: `test_del_${testRunId}_${suffix}@example.com`,
        name: `Delete Test ${suffix}`,
        avatarUrl: null,
      });
      createdUserIds.push(res.user.id);

      const meRes = await request(app)
        .get("/api/auth/me")
        .set("Cookie", `${config.cookie.authName}=${res.token}`);
      const cookies = extractCookies(meRes.headers["set-cookie"]);
      const csrf = cookies[config.cookie.csrfName] || meRes.body.csrfToken;

      return {
        id: res.user.id,
        csrf,
        cookieHeader: `${config.cookie.authName}=${res.token}; ${config.cookie.csrfName}=${csrf}`,
      };
    };

    userA = await createTestUser("alpha");
    userB = await createTestUser("beta");
    userC = await createTestUser("gamma");
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
        createdUserIds,
      ]);
    }
    await closeDatabasePool();
  });

  async function listConversationIds(user: {
    cookieHeader: string;
  }): Promise<string[]> {
    const res = await request(app)
      .get("/api/conversations?limit=50")
      .set("Cookie", user.cookieHeader);
    expect(res.status).toBe(200);
    return (res.body.data as { id: string }[]).map((c) => c.id);
  }

  it("requires CSRF token for delete", async () => {
    const conv = await request(app)
      .post("/api/conversations")
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ participantId: userB.id });
    const conversationId = conv.body.data.id as string;

    const res = await request(app)
      .delete(`/api/conversations/${conversationId}/for-me`)
      .set("Cookie", userA.cookieHeader);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("CSRF_INVALID");
  });

  it("rejects non-participants", async () => {
    const conv = await request(app)
      .post("/api/conversations")
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ participantId: userB.id });
    const conversationId = conv.body.data.id as string;

    const res = await request(app)
      .delete(`/api/conversations/${conversationId}/for-me`)
      .set("Cookie", userC.cookieHeader)
      .set("x-csrf-token", userC.csrf);
    expect(res.status).toBe(403);
  });

  it("deleting a conversation clears only the deleting user's history, keeps relationship & other user's messages, and creates a new accepted conversation when chatting again", async () => {
    const conv = await request(app)
      .post("/api/conversations")
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ participantId: userC.id });
    const oldConvId = conv.body.data.id as string;

    await request(app)
      .post(`/api/conversations/${oldConvId}/messages`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({
        content: "[Encrypted message]",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 101,
        encryptedEnvelopes: [
          { recipientUserId: userA.id, recipientDeviceId: 101, type: 9, body: "enc-hello-a" },
          { recipientUserId: userC.id, recipientDeviceId: 301, type: 3, body: "enc-hello-c" },
        ],
      });

    // User C accepts the relationship
    const acceptRes = await request(app)
      .post(`/api/conversations/${oldConvId}/request/accept`)
      .set("Cookie", userC.cookieHeader)
      .set("x-csrf-token", userC.csrf);
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.data.relationshipStatus).toBe("accepted");

    // User A deletes their conversation
    const del = await request(app)
      .delete(`/api/conversations/${oldConvId}/for-me`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf);
    expect(del.status).toBe(200);

    // Removed from A's list, A's history cleared, C's conversation & messages untouched
    expect(await listConversationIds(userA)).not.toContain(oldConvId);
    expect(await listConversationIds(userC)).toContain(oldConvId);

    const msgsC = await request(app)
      .get(`/api/conversations/${oldConvId}/messages`)
      .set("Cookie", userC.cookieHeader);
    expect(msgsC.status).toBe(200);
    expect(msgsC.body.data.length).toBe(1);

    // Relationship remains accepted in DB
    const pairKey = [userA.id, userC.id].sort().join(":");
    const relRes = await pool.query<{ status: string }>(
      "SELECT status FROM user_relationships WHERE pair_key = $1",
      [pairKey]
    );
    expect(relRes.rows[0]?.status).toBe("accepted");

    // Accepted pair starts chatting again -> creates a NEW conversation without a message request
    const restart = await request(app)
      .post("/api/conversations")
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ participantId: userC.id });
    expect(restart.status).toBe(201);
    expect(restart.body.created).toBe(true);
    expect(restart.body.data.id).not.toBe(oldConvId);
    expect(restart.body.data.relationshipStatus).toBe("accepted");
    expect(restart.body.data.requestStatus).toBe("accepted");

    // New conversation starts fresh with 0 messages for A and unrestricted sending
    const msgsNewA = await request(app)
      .get(`/api/conversations/${restart.body.data.id}/messages`)
      .set("Cookie", userA.cookieHeader);
    expect(msgsNewA.body.data.length).toBe(0);

    const longMsg = await request(app)
      .post(`/api/conversations/${restart.body.data.id}/messages`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({
        content: "[Encrypted message]",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 101,
        encryptedEnvelopes: [
          { recipientUserId: userA.id, recipientDeviceId: 101, type: 9, body: "enc-long-a" },
          { recipientUserId: userC.id, recipientDeviceId: 301, type: 3, body: "enc-long-c" },
        ],
      });
    expect(longMsg.status).toBe(201);
  });

  it("existing group deletion (admin delete group) cleans up all records", async () => {
    const conv = await request(app)
      .post("/api/conversations")
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ type: "group", name: `Temp ${testRunId}`, memberIds: [userB.id] });
    const conversationId = conv.body.data.id as string;

    const del = await request(app)
      .delete(`/api/conversations/${conversationId}`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf);
    expect(del.status).toBe(200);

    expect(await listConversationIds(userB)).not.toContain(conversationId);
    const check = await pool.query(
      "SELECT id FROM conversations WHERE id = $1",
      [conversationId]
    );
    expect(check.rowCount).toBe(0);
  });

  it("existing pin functionality unaffected", async () => {
    const conv = await request(app)
      .post("/api/conversations")
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ participantId: userB.id });
    const conversationId = conv.body.data.id as string;

    const pin = await request(app)
      .patch(`/api/conversations/${conversationId}/pin`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ pinned: true });
    expect(pin.status).toBe(200);
  });
});
