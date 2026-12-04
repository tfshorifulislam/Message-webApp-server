import http from "http";
import request from "supertest";
import { io as createSocketClient, Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../src/app";
import config from "../src/config";
import { closeDatabasePool, pool } from "../src/config/database";
import { findOrCreateGoogleUser } from "../src/modules/auth/auth.service";
import { initializeSocketServer } from "../src/sockets";
import { signAuthToken } from "../src/utils/jwt";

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

describe("Callink Group Chat Integration Tests", () => {
  const testRunId = `grp_${Date.now()}`;
  const createdUserIds: string[] = [];

  let userA: { id: string; email: string; username: string; cookieHeader: string; csrf: string; token: string };
  let userB: { id: string; email: string; username: string; cookieHeader: string; csrf: string; token: string };
  let userC: { id: string; email: string; username: string; cookieHeader: string; csrf: string; token: string };
  let userD: { id: string; email: string; username: string; cookieHeader: string; csrf: string; token: string };

  let httpServer: http.Server;
  let ioServer: ReturnType<typeof initializeSocketServer>;
  let serverUrl: string;
  let groupId: string;

  beforeAll(async () => {
    httpServer = http.createServer(app);
    ioServer = initializeSocketServer(httpServer);

    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => {
        const address = httpServer.address();
        if (address && typeof address === "object") {
          serverUrl = `http://127.0.0.1:${address.port}`;
        }
        resolve();
      });
    });

    const createTestUser = async (suffix: string) => {
      const res = await findOrCreateGoogleUser({
        googleId: `test_google_${testRunId}_${suffix}`,
        email: `test_${testRunId}_${suffix}@example.com`,
        name: `Group User ${suffix}`,
        avatarUrl: "https://example.com/avatar.png",
      });
      createdUserIds.push(res.user.id);

      const meRes = await request(app)
        .get("/api/auth/me")
        .set("Cookie", `${config.cookie.authName}=${res.token}`);
      const cookies = extractCookies(meRes.headers["set-cookie"]);
      const csrf = cookies[config.cookie.csrfName] || meRes.body.csrfToken;

      return {
        id: res.user.id,
        email: res.user.email,
        username: res.user.username,
        token: res.token,
        csrf,
        cookieHeader: `${config.cookie.authName}=${res.token}; ${config.cookie.csrfName}=${csrf}`,
      };
    };

    userA = await createTestUser("alpha");
    userB = await createTestUser("beta");
    userC = await createTestUser("gamma");
    userD = await createTestUser("delta");
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => ioServer.close(() => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (groupId) {
      await pool.query("DELETE FROM conversations WHERE id = $1", [groupId]);
    }
    if (createdUserIds.length > 0) {
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUserIds]);
    }
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await closeDatabasePool();
  });

  it("creates a group conversation and assigns creator as admin", async () => {
    const res = await request(app)
      .post("/api/conversations")
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({
        type: "group",
        name: "Core Engineering",
        description: "Backend and frontend sync",
        avatarUrl: "https://example.com/group.png",
        memberIds: [userB.id, userC.id],
      });

    expect(res.status).toBe(201);
    expect(res.body.data.type).toBe("group");
    expect(res.body.data.name).toBe("Core Engineering");
    expect(res.body.data.description).toBe("Backend and frontend sync");
    expect(res.body.data.memberCount).toBe(3);
    expect(res.body.data.currentUserRole).toBe("admin");
    groupId = res.body.data.id;

    const participantsRes = await request(app)
      .get(`/api/conversations/${groupId}/participants`)
      .set("Cookie", userB.cookieHeader);

    expect(participantsRes.status).toBe(200);
    expect(participantsRes.body.data).toHaveLength(3);
    const admin = participantsRes.body.data.find((p: { id: string }) => p.id === userA.id);
    const member = participantsRes.body.data.find((p: { id: string }) => p.id === userB.id);
    expect(admin.role).toBe("admin");
    expect(member.role).toBe("member");
  });

  it("lists group conversations and supports search", async () => {
    const res = await request(app)
      .get("/api/conversations?search=Core")
      .set("Cookie", userB.cookieHeader);

    expect(res.status).toBe(200);
    const found = res.body.data.find((c: { id: string }) => c.id === groupId);
    expect(found).toBeDefined();
    expect(found.type).toBe("group");
    expect(found.currentUserRole).toBe("member");
  });

  it("enforces admin permissions and blocks non-members", async () => {
    // Non-member (userD) cannot access group
    const nonMemberGet = await request(app)
      .get(`/api/conversations/${groupId}`)
      .set("Cookie", userD.cookieHeader);
    expect(nonMemberGet.status).toBe(403);

    const nonMemberMsgs = await request(app)
      .get(`/api/conversations/${groupId}/messages`)
      .set("Cookie", userD.cookieHeader);
    expect(nonMemberMsgs.status).toBe(403);

    // Normal member (userB) cannot update group info or add members
    const memberUpdate = await request(app)
      .patch(`/api/conversations/${groupId}`)
      .set("Cookie", userB.cookieHeader)
      .set("x-csrf-token", userB.csrf)
      .send({ name: "Hacked Name" });
    expect(memberUpdate.status).toBe(403);

    const memberAdd = await request(app)
      .post(`/api/conversations/${groupId}/participants`)
      .set("Cookie", userB.cookieHeader)
      .set("x-csrf-token", userB.csrf)
      .send({ memberIds: [userD.id] });
    expect(memberAdd.status).toBe(403);

    // Admin (userA) can update group info
    const adminUpdate = await request(app)
      .patch(`/api/conversations/${groupId}`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ name: "Platform Engineering", description: "Updated desc" });
    expect(adminUpdate.status).toBe(200);
    expect(adminUpdate.body.data.name).toBe("Platform Engineering");
  });

  it("adds members, prevents duplicates, promotes/demotes, and removes members", async () => {
    // Add userD
    const addRes = await request(app)
      .post(`/api/conversations/${groupId}/participants`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ memberIds: [userD.id] });
    expect(addRes.status).toBe(201);
    expect(addRes.body.data).toHaveLength(4);

    // Duplicate member prevention
    const dupRes = await request(app)
      .post(`/api/conversations/${groupId}/participants`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ memberIds: [userD.id] });
    expect(dupRes.status).toBe(409);

    // Promote userB to admin
    const promoteRes = await request(app)
      .patch(`/api/conversations/${groupId}/participants/${userB.id}/role`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ role: "admin" });
    expect(promoteRes.status).toBe(200);
    const promotedB = promoteRes.body.data.find((p: { id: string }) => p.id === userB.id);
    expect(promotedB.role).toBe("admin");

    // Demote userB back to member
    const demoteRes = await request(app)
      .patch(`/api/conversations/${groupId}/participants/${userB.id}/role`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ role: "member" });
    expect(demoteRes.status).toBe(200);

    // Cannot demote last admin (userA)
    const lastAdminDemote = await request(app)
      .patch(`/api/conversations/${groupId}/participants/${userA.id}/role`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ role: "member" });
    expect(lastAdminDemote.status).toBe(400);

    // Remove userD
    const removeRes = await request(app)
      .delete(`/api/conversations/${groupId}/participants/${userD.id}`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf);
    expect(removeRes.status).toBe(200);
  });

  it("delivers group messages and aggregates group read receipts via Socket.IO", async () => {
    const connectClient = (token: string): Promise<ClientSocket> =>
      new Promise((resolve, reject) => {
        const socket = createSocketClient(serverUrl, {
          transports: ["websocket"],
          extraHeaders: {
            Cookie: `${config.cookie.authName}=${token}`,
          },
        });
        socket.on("connect", () => resolve(socket));
        socket.on("connect_error", reject);
      });

    const socketA = await connectClient(signAuthToken({ sub: userA.id, email: userA.email }));
    const socketB = await connectClient(signAuthToken({ sub: userB.id, email: userB.email }));
    const socketC = await connectClient(signAuthToken({ sub: userC.id, email: userC.email }));
    const socketD = await connectClient(signAuthToken({ sub: userD.id, email: userD.email }));

    try {
      // Authorized members join group room
      const joinAckB = await new Promise<{ ok: boolean }>((resolve) => {
        socketB.emit("group:join", { conversationId: groupId }, (ack: { ok: boolean }) => resolve(ack));
      });
      const joinAckC = await new Promise<{ ok: boolean }>((resolve) => {
        socketC.emit("group:join", { conversationId: groupId }, (ack: { ok: boolean }) => resolve(ack));
      });
      expect(joinAckB.ok).toBe(true);
      expect(joinAckC.ok).toBe(true);

      // Non-member userD cannot join group room
      const unauthorizedJoin = await new Promise<{ ok: boolean }>((resolve) => {
        socketD.emit(
          "group:join",
          { conversationId: groupId },
          (ack: { ok: boolean }) => resolve(ack)
        );
      });
      expect(unauthorizedJoin.ok).toBe(false);

      const receivedB = new Promise<{ id: string; content: string }>((resolve) => {
        socketB.on("message:new", (msg) => {
          if (msg.conversationId === groupId && msg.content === "Hello group!") {
            resolve(msg);
          }
        });
      });
      const receivedC = new Promise<{ id: string; content: string }>((resolve) => {
        socketC.on("message:new", (msg) => {
          if (msg.conversationId === groupId && msg.content === "Hello group!") {
            resolve(msg);
          }
        });
      });

      const sendAck = await new Promise<{ ok: boolean; data: { id: string } }>((resolve) => {
        socketA.emit(
          "message:send",
          { conversationId: groupId, content: "Hello group!" },
          (ack: { ok: boolean; data: { id: string } }) => resolve(ack)
        );
      });

      expect(sendAck.ok).toBe(true);
      const [msgB, msgC] = await Promise.all([receivedB, receivedC]);
      expect(msgB.id).toBe(sendAck.data.id);
      expect(msgC.id).toBe(sendAck.data.id);

      // When only userB reads, aggregated status should NOT be 'read' yet (should be 'delivered')
      const statusAfterB = new Promise<{ messageId: string; status: string }>((resolve) => {
        socketA.on("message:status", (payload) => {
          if (payload.messageId === sendAck.data.id && payload.userId === userB.id) {
            resolve(payload);
          }
        });
      });
      socketB.emit("message:read", { messageId: sendAck.data.id });
      const firstStatus = await statusAfterB;
      expect(firstStatus.status).toBe("delivered");

      // When userC also reads, aggregated status becomes 'read'
      const statusAfterC = new Promise<{ messageId: string; status: string }>((resolve) => {
        socketA.on("message:status", (payload) => {
          if (payload.messageId === sendAck.data.id && payload.userId === userC.id) {
            resolve(payload);
          }
        });
      });
      socketC.emit("message:read", { messageId: sendAck.data.id });
      const secondStatus = await statusAfterC;
      expect(secondStatus.status).toBe("read");
    } finally {
      socketA.close();
      socketB.close();
      socketC.close();
      socketD.close();
    }
  });

  it("handles last admin leaving by promoting another member and allows deleting group", async () => {
    // userA (the only admin) leaves -> userB (earliest member) should become admin
    const leaveRes = await request(app)
      .post(`/api/conversations/${groupId}/leave`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf);

    expect(leaveRes.status).toBe(200);
    expect(leaveRes.body.data.groupDeleted).toBe(false);
    const promotedId = leaveRes.body.data.promotedUserId as string;
    expect([userB.id, userC.id]).toContain(promotedId);

    const promotedUser = promotedId === userB.id ? userB : userC;

    // Promoted user is now admin and can delete the group
    const deleteRes = await request(app)
      .delete(`/api/conversations/${groupId}`)
      .set("Cookie", promotedUser.cookieHeader)
      .set("x-csrf-token", promotedUser.csrf);

    expect(deleteRes.status).toBe(200);
    groupId = "";
  });
});
