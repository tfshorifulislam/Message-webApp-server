import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../src/app";
import config from "../src/config";
import { closeDatabasePool, pool } from "../src/config/database";
import { findOrCreateGoogleUser } from "../src/modules/auth/auth.service";

function extractCookies(setCookieHeader: string[] | string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!setCookieHeader) return result;
  const list = Array.isArray(setCookieHeader) ? setCookieHeader : [setCookieHeader];
  for (const cookieStr of list) {
    const [pair] = cookieStr.split(";");
    const eqIdx = pair.indexOf("=");
    if (eqIdx > 0) {
      result[pair.slice(0, eqIdx).trim()] = decodeURIComponent(pair.slice(eqIdx + 1).trim());
    }
  }
  return result;
}

describe("Delete Conversation (per-user persistent deletion)", () => {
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
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUserIds]);
    }
    await closeDatabasePool();
  });

  async function listConversationIds(user: { cookieHeader: string }): Promise<string[]> {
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

  it("direct chat: removes only current user's list entry persistently, other participant unaffected", async () => {
    const conv = await request(app)
      .post("/api/conversations")
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ participantId: userC.id });
    const conversationId = conv.body.data.id as string;

    // send a message first
    await request(app)
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ content: "hello" });

    expect(await listConversationIds(userA)).toContain(conversationId);
    expect(await listConversationIds(userC)).toContain(conversationId);

    const del = await request(app)
      .delete(`/api/conversations/${conversationId}/for-me`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf);
    expect(del.status).toBe(200);
    expect(del.body.success).toBe(true);

    // persistent: repeated list calls for A exclude it
    expect(await listConversationIds(userA)).not.toContain(conversationId);
    expect(await listConversationIds(userA)).not.toContain(conversationId);
    // other participant unaffected
    expect(await listConversationIds(userC)).toContain(conversationId);

    // conversation itself + messages + participants intact
    const detail = await request(app)
      .get(`/api/conversations/${conversationId}`)
      .set("Cookie", userC.cookieHeader);
    expect(detail.status).toBe(200);
    expect(detail.body.data.memberCount).toBe(2);

    const msgs = await request(app)
      .get(`/api/conversations/${conversationId}/messages`)
      .set("Cookie", userC.cookieHeader);
    expect(msgs.status).toBe(200);
    expect(msgs.body.data.length).toBe(1);

    // membership rows still exist in DB for both users
    const members = await pool.query(
      "SELECT user_id, is_hidden FROM conversation_participants WHERE conversation_id = $1 ORDER BY user_id",
      [conversationId]
    );
    expect(members.rowCount).toBe(2);
    const byUser = new Map(members.rows.map((r) => [r.user_id, r.is_hidden]));
    expect(byUser.get(userA.id)).toBe(true);
    expect(byUser.get(userC.id)).toBe(false);

    // other participant can still send; conversation data for them unaffected
    const send = await request(app)
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Cookie", userC.cookieHeader)
      .set("x-csrf-token", userC.csrf)
      .send({ content: "still here" });
    expect(send.status).toBe(201);
  });

  it("group chat: deletion only affects current user's list, others' data untouched", async () => {
    const conv = await request(app)
      .post("/api/conversations")
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ type: "group", name: `Group ${testRunId}`, memberIds: [userB.id, userC.id] });
    expect(conv.status).toBe(201);
    const conversationId = conv.body.data.id as string;

    await request(app)
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Cookie", userB.cookieHeader)
      .set("x-csrf-token", userB.csrf)
      .send({ content: "group message" });

    expect(await listConversationIds(userA)).toContain(conversationId);
    expect(await listConversationIds(userB)).toContain(conversationId);
    expect(await listConversationIds(userC)).toContain(conversationId);

    const del = await request(app)
      .delete(`/api/conversations/${conversationId}/for-me`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf);
    expect(del.status).toBe(200);

    // current user no longer sees it; others still do
    expect(await listConversationIds(userA)).not.toContain(conversationId);
    expect(await listConversationIds(userB)).toContain(conversationId);
    expect(await listConversationIds(userC)).toContain(conversationId);

    // group not destroyed; member counts for other participants unchanged
    const detailB = await request(app)
      .get(`/api/conversations/${conversationId}`)
      .set("Cookie", userB.cookieHeader);
    expect(detailB.status).toBe(200);
    expect(detailB.body.data.memberCount).toBe(3);
    expect(detailB.body.data.name).toBe(`Group ${testRunId}`);

    // current user remains a member in DB; nothing removed for others
    const members = await pool.query(
      "SELECT user_id, is_hidden FROM conversation_participants WHERE conversation_id = $1",
      [conversationId]
    );
    expect(members.rowCount).toBe(3);
    const byUser = new Map(members.rows.map((r) => [r.user_id, r.is_hidden]));
    expect(byUser.get(userA.id)).toBe(true);
    expect(byUser.get(userB.id)).toBe(false);
    expect(byUser.get(userC.id)).toBe(false);

    // messages intact
    const msgs = await request(app)
      .get(`/api/conversations/${conversationId}/messages`)
      .set("Cookie", userB.cookieHeader);
    expect(msgs.body.data.length).toBe(1);
  });

  it("existing group deletion (admin delete group) still works and is separate", async () => {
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
    const check = await pool.query("SELECT id FROM conversations WHERE id = $1", [conversationId]);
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
