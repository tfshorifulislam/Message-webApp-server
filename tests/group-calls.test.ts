import http from "http";
import request from "supertest";
import { io as createSocketClient, Socket as ClientSocket } from "socket.io-client";
import { TokenVerifier } from "livekit-server-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../src/app";
import config from "../src/config";
import { closeDatabasePool, pool } from "../src/config/database";
import { findOrCreateGoogleUser } from "../src/modules/auth/auth.service";
import { createLiveKitRoomToken } from "../src/modules/calls/livekit.service";
import { initializeSocketServer } from "../src/sockets";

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

describe("Callink LiveKit Group Calling Integration Tests", () => {
  const testRunId = `gcall_${Date.now()}`;
  const createdUserIds: string[] = [];
  const createdConvIds: string[] = [];

  // Provide deterministic test LiveKit credentials if not configured in .env
  const testApiKey = config.livekit.apiKey || "devkey_test_callink";
  const testApiSecret =
    config.livekit.apiSecret || "secret_test_callink_super_secure_32bytes";
  const testLiveKitUrl = config.livekit.url || "wss://test-callink.livekit.cloud";

  let userA: {
    id: string;
    email: string;
    username: string;
    cookieHeader: string;
    csrf: string;
    token: string;
  };
  let userB: typeof userA;
  let userC: typeof userA;
  let outsider: typeof userA;

  let httpServer: http.Server;
  let ioServer: ReturnType<typeof initializeSocketServer>;
  let serverUrl: string;
  let groupConvId: string;
  let secondGroupConvId: string;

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

  beforeAll(async () => {
    // Ensure config.livekit has values for the test run
    (config.livekit as { apiKey: string; apiSecret: string; url: string }).apiKey =
      testApiKey;
    (config.livekit as { apiKey: string; apiSecret: string; url: string }).apiSecret =
      testApiSecret;
    (config.livekit as { apiKey: string; apiSecret: string; url: string }).url =
      testLiveKitUrl;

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
    outsider = await createTestUser("outsider");

    const g1 = await request(app)
      .post("/api/conversations")
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({
        type: "group",
        name: "Engineering Sync",
        memberIds: [userB.id, userC.id],
      });
    groupConvId = g1.body.data.id;
    createdConvIds.push(groupConvId);

    const g2 = await request(app)
      .post("/api/conversations")
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({
        type: "group",
        name: "Design Sync",
        memberIds: [userB.id],
      });
    secondGroupConvId = g2.body.data.id;
    createdConvIds.push(secondGroupConvId);
  });

  afterAll(async () => {
    ioServer.close();
    httpServer.close();
    if (createdConvIds.length > 0) {
      await pool.query("DELETE FROM conversations WHERE id = ANY($1::uuid[])", [
        createdConvIds,
      ]);
    }
    if (createdUserIds.length > 0) {
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
        createdUserIds,
      ]);
    }
    await closeDatabasePool();
  });

  it("generates valid LiveKit JWT tokens scoped to the room and user", async () => {
    const { token, livekitUrl } = await createLiveKitRoomToken({
      roomName: "callink-group-test-room",
      userId: userA.id,
      name: "Group User alpha",
      username: userA.username,
      avatarUrl: null,
    });

    expect(livekitUrl).toBe(testLiveKitUrl);
    const verifier = new TokenVerifier(testApiKey, testApiSecret);
    const claims = await verifier.verify(token);
    expect(claims.sub).toBe(userA.id);
    expect(claims.video?.room).toBe("callink-group-test-room");
    expect(claims.video?.roomJoin).toBe(true);
    expect(claims.video?.canPublish).toBe(true);
    expect(claims.video?.canSubscribe).toBe(true);
  });

  it("supports group audio call start, incoming notifications, multi-user join, leave without ending, and unauthorized rejection", async () => {
    const sockA = await connectClient(userA.token);
    const sockB = await connectClient(userB.token);
    const sockC = await connectClient(userC.token);
    const sockOutsider = await connectClient(outsider.token);

    let outsiderReceivedIncoming = false;
    sockOutsider.on("group-call:incoming", () => {
      outsiderReceivedIncoming = true;
    });

    const incomingBPromise = new Promise<{ callId: string }>((resolve) => {
      sockB.once("group-call:incoming", (payload) => {
        resolve({ callId: payload.summary.callId });
      });
    });

    // User A starts a group audio call
    const startAck = await new Promise<{
      ok: boolean;
      data?: {
        call: { id: string };
        summary: { callId: string; roomName: string };
        token: string;
        livekitUrl: string;
      };
      error?: string;
    }>((resolve) => {
      sockA.emit(
        "group-call:start",
        { conversationId: groupConvId, callType: "audio" },
        resolve
      );
    });

    expect(startAck.ok).toBe(true);
    expect(startAck.data?.token).toBeTruthy();
    expect(startAck.data?.livekitUrl).toBe(testLiveKitUrl);
    const callId = startAck.data!.summary.callId;

    const incomingB = await incomingBPromise;
    expect(incomingB.callId).toBe(callId);
    expect(outsiderReceivedIncoming).toBe(false);

    // Duplicate start in the same group fails
    const dupAck = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
      sockB.emit(
        "group-call:start",
        { conversationId: groupConvId, callType: "video" },
        resolve
      );
    });
    expect(dupAck.ok).toBe(false);

    // Simultaneous join by User B and User C
    const [joinBAck, joinCAck] = await Promise.all([
      new Promise<{ ok: boolean; data?: { token: string; summary: { participantCount: number } } }>(
        (resolve) => sockB.emit("group-call:join", { callId }, resolve)
      ),
      new Promise<{ ok: boolean; data?: { token: string; summary: { participantCount: number } } }>(
        (resolve) => sockC.emit("group-call:join", { callId }, resolve)
      ),
    ]);

    expect(joinBAck.ok).toBe(true);
    expect(joinCAck.ok).toBe(true);
    expect(joinBAck.data?.token).toBeTruthy();
    expect(joinCAck.data?.token).toBeTruthy();

    // Unauthorized outsider cannot join
    const outsiderJoinAck = await new Promise<{ ok: boolean; error?: string }>(
      (resolve) => sockOutsider.emit("group-call:join", { callId }, resolve)
    );
    expect(outsiderJoinAck.ok).toBe(false);

    // REST active group calls returns the call for member B, not for outsider
    const activeB = await request(app)
      .get("/api/calls/group/active")
      .set("Cookie", userB.cookieHeader);
    expect(activeB.status).toBe(200);
    expect(activeB.body.data.length).toBeGreaterThanOrEqual(1);

    const activeOutsider = await request(app)
      .get("/api/calls/group/active")
      .set("Cookie", outsider.cookieHeader);
    expect(activeOutsider.status).toBe(200);
    expect(
      activeOutsider.body.data.some(
        (c: { callId: string }) => c.callId === callId
      )
    ).toBe(false);

    // User A leaves without ending the call for B and C
    const leaveAAck = await new Promise<{
      ok: boolean;
      data?: { remainingParticipants: unknown[]; endedCall: unknown };
    }>((resolve) => sockA.emit("group-call:leave", { callId }, resolve));
    expect(leaveAAck.ok).toBe(true);
    expect(leaveAAck.data?.remainingParticipants.length).toBe(2);
    expect(leaveAAck.data?.endedCall).toBeNull();

    // User B and User C leave -> call auto-ends
    await new Promise((resolve) =>
      sockB.emit("group-call:leave", { callId }, resolve)
    );
    const leaveCAck = await new Promise<{
      ok: boolean;
      data?: { remainingParticipants: unknown[]; endedCall: { id: string; status: string } };
    }>((resolve) => sockC.emit("group-call:leave", { callId }, resolve));
    expect(leaveCAck.ok).toBe(true);
    expect(leaveCAck.data?.remainingParticipants.length).toBe(0);
    expect(leaveCAck.data?.endedCall?.status).toBe("completed");

    const activeAfterEnd = await request(app)
      .get("/api/calls/group/active")
      .set("Cookie", userB.cookieHeader);
    expect(activeAfterEnd.status).toBe(200);
    expect(
      activeAfterEnd.body.data.some(
        (c: { callId: string }) => c.callId === callId
      )
    ).toBe(false);

    const dbCall = await pool.query<{ status: string }>(
      "SELECT status FROM calls WHERE id = $1",
      [callId]
    );
    expect(dbCall.rows[0]?.status).toBe("completed");

    const dbParticipants = await pool.query<{ active_count: number }>(
      `SELECT COUNT(*)::int AS active_count
       FROM call_participants
       WHERE call_id = $1 AND left_at IS NULL`,
      [callId]
    );
    expect(dbParticipants.rows[0]?.active_count).toBe(0);

    sockA.disconnect();
    sockB.disconnect();
    sockC.disconnect();
    sockOutsider.disconnect();
  });

  it("allows independent active calls in separate groups simultaneously", async () => {
    const sockA = await connectClient(userA.token);
    const sockB = await connectClient(userB.token);

    const start1 = await new Promise<{
      ok: boolean;
      data?: { summary: { callId: string } };
    }>((resolve) =>
      sockA.emit(
        "group-call:start",
        { conversationId: groupConvId, callType: "video" },
        resolve
      )
    );
    const start2 = await new Promise<{
      ok: boolean;
      data?: { summary: { callId: string } };
    }>((resolve) =>
      sockB.emit(
        "group-call:start",
        { conversationId: secondGroupConvId, callType: "audio" },
        resolve
      )
    );

    expect(start1.ok).toBe(true);
    expect(start2.ok).toBe(true);
    expect(start1.data?.summary.callId).not.toBe(start2.data?.summary.callId);

    await new Promise((resolve) =>
      sockA.emit(
        "group-call:end",
        { callId: start1.data!.summary.callId },
        resolve
      )
    );
    await new Promise((resolve) =>
      sockB.emit(
        "group-call:end",
        { callId: start2.data!.summary.callId },
        resolve
      )
    );

    sockA.disconnect();
    sockB.disconnect();
  });
});
