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

describe("Delete Conversation (permanent database cleanup)", () => {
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

  it("permanently deletes conversation, messages, message_statuses, calls, and call_participants without affecting unrelated chats", async () => {
    const targetConv = await request(app)
      .post("/api/conversations")
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ participantId: userC.id });
    const targetId = targetConv.body.data.id as string;

    const unrelatedConv = await request(app)
      .post("/api/conversations")
      .set("Cookie", userB.cookieHeader)
      .set("x-csrf-token", userB.csrf)
      .send({ participantId: userC.id });
    const unrelatedId = unrelatedConv.body.data.id as string;

    // Seed messages + statuses + calls + call_participants in both conversations
    const targetMsgRes = await request(app)
      .post(`/api/conversations/${targetId}/messages`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ content: "to be permanently deleted" });
    const targetMsgId = targetMsgRes.body.data.id as string;

    const unrelatedMsgRes = await request(app)
      .post(`/api/conversations/${unrelatedId}/messages`)
      .set("Cookie", userB.cookieHeader)
      .set("x-csrf-token", userB.csrf)
      .send({ content: "keep intact" });
    const unrelatedMsgId = unrelatedMsgRes.body.data.id as string;

    const targetCallRes = await pool.query<{ id: string }>(
      `INSERT INTO calls (conversation_id, caller_id, receiver_id, call_type, status, duration_seconds, ended_at)
       VALUES ($1, $2, $3, 'audio', 'completed', 45, NOW())
       RETURNING id`,
      [targetId, userA.id, userC.id]
    );
    const targetCallId = targetCallRes.rows[0].id;
    await pool.query(
      `INSERT INTO call_participants (call_id, user_id) VALUES ($1, $2), ($1, $3)`,
      [targetCallId, userA.id, userC.id]
    );

    const unrelatedCallRes = await pool.query<{ id: string }>(
      `INSERT INTO calls (conversation_id, caller_id, receiver_id, call_type, status, duration_seconds, ended_at)
       VALUES ($1, $2, $3, 'video', 'completed', 30, NOW())
       RETURNING id`,
      [unrelatedId, userB.id, userC.id]
    );
    const unrelatedCallId = unrelatedCallRes.rows[0].id;
    await pool.query(
      `INSERT INTO call_participants (call_id, user_id) VALUES ($1, $2), ($1, $3)`,
      [unrelatedCallId, userB.id, userC.id]
    );

    // Permanently delete target conversation
    const del = await request(app)
      .delete(`/api/conversations/${targetId}/for-me`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf);
    expect(del.status).toBe(200);
    expect(del.body.success).toBe(true);

    // Removed from both participants' lists
    expect(await listConversationIds(userA)).not.toContain(targetId);
    expect(await listConversationIds(userC)).not.toContain(targetId);

    // All DB records for target conversation are permanently gone
    expect(
      (await pool.query("SELECT id FROM conversations WHERE id = $1", [targetId]))
        .rowCount
    ).toBe(0);
    expect(
      (
        await pool.query(
          "SELECT id FROM conversation_participants WHERE conversation_id = $1",
          [targetId]
        )
      ).rowCount
    ).toBe(0);
    expect(
      (
        await pool.query("SELECT id FROM messages WHERE conversation_id = $1", [
          targetId,
        ])
      ).rowCount
    ).toBe(0);
    expect(
      (
        await pool.query(
          "SELECT id FROM message_statuses WHERE message_id = $1",
          [targetMsgId]
        )
      ).rowCount
    ).toBe(0);
    expect(
      (
        await pool.query("SELECT id FROM calls WHERE conversation_id = $1", [
          targetId,
        ])
      ).rowCount
    ).toBe(0);
    expect(
      (
        await pool.query(
          "SELECT id FROM call_participants WHERE call_id = $1",
          [targetCallId]
        )
      ).rowCount
    ).toBe(0);

    // Unrelated conversation and all its messages/statuses/calls remain untouched
    expect(await listConversationIds(userB)).toContain(unrelatedId);
    expect(await listConversationIds(userC)).toContain(unrelatedId);
    expect(
      (
        await pool.query("SELECT id FROM messages WHERE id = $1", [
          unrelatedMsgId,
        ])
      ).rowCount
    ).toBe(1);
    expect(
      (
        await pool.query("SELECT id FROM calls WHERE id = $1", [
          unrelatedCallId,
        ])
      ).rowCount
    ).toBe(1);
    expect(
      (
        await pool.query(
          "SELECT id FROM call_participants WHERE call_id = $1",
          [unrelatedCallId]
        )
      ).rowCount
    ).toBe(2);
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
