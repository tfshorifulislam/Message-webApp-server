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

describe("Callink 1-to-1 Calling Integration Tests", () => {
  const testRunId = `call_${Date.now()}`;
  const createdUserIds: string[] = [];

  let userA: { id: string; email: string; username: string; cookieHeader: string; csrf: string; token: string };
  let userB: { id: string; email: string; username: string; cookieHeader: string; csrf: string; token: string };
  let userC: { id: string; email: string; username: string; cookieHeader: string; csrf: string; token: string };

  let httpServer: http.Server;
  let ioServer: ReturnType<typeof initializeSocketServer>;
  let serverUrl: string;
  let directConvId: string;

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
        name: `Call User ${suffix}`,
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

    const convRes = await request(app)
      .post("/api/conversations")
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ participantId: userB.id });

    directConvId = convRes.body.data.id;

    // New private conversations start as pending message requests; calls are
    // blocked until the recipient accepts, so accept for the test users.
    await request(app)
      .post(`/api/conversations/${directConvId}/request/accept`)
      .set("Cookie", userB.cookieHeader)
      .set("x-csrf-token", userB.csrf);
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => ioServer.close(() => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (directConvId) {
      await pool.query("DELETE FROM conversations WHERE id = $1", [directConvId]);
    }
    if (createdUserIds.length > 0) {
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUserIds]);
    }
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await closeDatabasePool();
  });

  it("returns ICE servers only to authenticated users", async () => {
    const unauth = await request(app).get("/api/calls/ice-servers");
    expect(unauth.status).toBe(401);

    const auth = await request(app)
      .get("/api/calls/ice-servers")
      .set("Cookie", userA.cookieHeader);
    expect(auth.status).toBe(200);
    expect(Array.isArray(auth.body.data.iceServers)).toBe(true);
    expect(auth.body.data.iceServers.length).toBeGreaterThan(0);
  });

  it("handles audio call initiation, accept, WebRTC SDP/ICE relay, and end", async () => {
    const socketA = await connectClient(signAuthToken({ sub: userA.id, email: userA.email }));
    const socketB = await connectClient(signAuthToken({ sub: userB.id, email: userB.email }));
    const socketC = await connectClient(signAuthToken({ sub: userC.id, email: userC.email }));

    try {
      // Unauthorized userC cannot initiate call in A<->B conversation
      const unauthInit = await new Promise<{ ok: boolean }>((resolve) => {
        socketC.emit(
          "call:initiate",
          { conversationId: directConvId, callType: "audio" },
          (ack: { ok: boolean }) => resolve(ack)
        );
      });
      expect(unauthInit.ok).toBe(false);

      const incomingPromise = new Promise<{ call: { id: string; callType: string }; caller: { id: string } }>((resolve) => {
        socketB.once("call:incoming", resolve);
      });

      const initAck = await new Promise<{ ok: boolean; data: { id: string } }>((resolve) => {
        socketA.emit(
          "call:initiate",
          { conversationId: directConvId, callType: "audio" },
          (ack: { ok: boolean; data: { id: string } }) => resolve(ack)
        );
      });
      expect(initAck.ok).toBe(true);
      const callId = initAck.data.id;

      const incoming = await incomingPromise;
      expect(incoming.call.id).toBe(callId);
      expect(incoming.call.callType).toBe("audio");
      expect(incoming.caller.id).toBe(userA.id);

      // Accept call
      const acceptedPromise = new Promise<{ callId: string }>((resolve) => {
        socketA.once("call:accepted", resolve);
      });
      const acceptAck = await new Promise<{ ok: boolean }>((resolve) => {
        socketB.emit("call:accept", { callId }, (ack: { ok: boolean }) => resolve(ack));
      });
      expect(acceptAck.ok).toBe(true);
      const accepted = await acceptedPromise;
      expect(accepted.callId).toBe(callId);

      // Accepting must not start the billing/duration clock.
      const activeAfterAccept = await request(app)
        .get("/api/calls/active")
        .set("Cookie", userA.cookieHeader);
      expect(activeAfterAccept.status).toBe(200);
      expect(activeAfterAccept.body.data.startedAt).toBeNull();

      // Unauthorized userC cannot relay SDP offer
      const unauthOffer = await new Promise<{ ok: boolean }>((resolve) => {
        socketC.emit(
          "call:offer",
          { callId, sdp: { type: "offer", sdp: "fake-sdp" } },
          (ack: { ok: boolean }) => resolve(ack)
        );
      });
      expect(unauthOffer.ok).toBe(false);

      // Relay offer, answer, and ICE candidate between A and B
      const offerPromise = new Promise<{ callId: string; sdp: { type: string } }>((resolve) => {
        socketB.once("call:offer", resolve);
      });
      socketA.emit("call:offer", { callId, sdp: { type: "offer", sdp: "v=0\r\n" } });
      const relayedOffer = await offerPromise;
      expect(relayedOffer.callId).toBe(callId);
      expect(relayedOffer.sdp.type).toBe("offer");

      const answerPromise = new Promise<{ callId: string; sdp: { type: string } }>((resolve) => {
        socketA.once("call:answer", resolve);
      });
      socketB.emit("call:answer", { callId, sdp: { type: "answer", sdp: "v=0\r\n" } });
      const relayedAnswer = await answerPromise;
      expect(relayedAnswer.sdp.type).toBe("answer");

      const icePromise = new Promise<{ callId: string; candidate: { candidate: string } }>((resolve) => {
        socketB.once("call:ice-candidate", resolve);
      });
      socketA.emit("call:ice-candidate", {
        callId,
        candidate: { candidate: "candidate:1 1 UDP 2122252543 192.0.2.1 5000 typ host" },
      });
      const relayedIce = await icePromise;
      expect(relayedIce.callId).toBe(callId);

      // Busy check: userC calling userB while B is in call with A
      const bcConv = await request(app)
        .post("/api/conversations")
        .set("Cookie", userB.cookieHeader)
        .set("x-csrf-token", userB.csrf)
        .send({ participantId: userC.id });

      await request(app)
        .post(`/api/conversations/${bcConv.body.data.id}/request/accept`)
        .set("Cookie", userC.cookieHeader)
        .set("x-csrf-token", userC.csrf);

      const busyInit = await new Promise<{ ok: boolean; error: string }>((resolve) => {
        socketC.emit(
          "call:initiate",
          { conversationId: bcConv.body.data.id, callType: "audio" },
          (ack: { ok: boolean; error: string }) => resolve(ack)
        );
      });
      expect(busyInit.ok).toBe(false);
      expect(busyInit.error).toContain("busy");

      // End call
      const endedPromise = new Promise<{ callId: string; call: { status: string } }>((resolve) => {
        socketB.once("call:ended", resolve);
      });
      const endAck = await new Promise<{
        ok: boolean;
        data: { status: string; durationSeconds: number; startedAt: string | null };
      }>((resolve) => {
        socketA.emit("call:end", { callId }, (ack: {
          ok: boolean;
          data: { status: string; durationSeconds: number; startedAt: string | null };
        }) => resolve(ack));
      });
      expect(endAck.ok).toBe(true);
      expect(endAck.data.status).toBe("completed");
      // No call:connected event was sent, so the connection never completed
      // and the persisted duration must stay at zero.
      expect(endAck.data.startedAt).toBeNull();
      expect(endAck.data.durationSeconds).toBe(0);
      const ended = await endedPromise;
      expect(ended.call.status).toBe("completed");

      await pool.query("DELETE FROM conversations WHERE id = $1", [bcConv.body.data.id]);
    } finally {
      socketA.close();
      socketB.close();
      socketC.close();
    }
  });

  it("starts the call timer only after the WebRTC connection is reported connected", async () => {
    const socketA = await connectClient(signAuthToken({ sub: userA.id, email: userA.email }));
    const socketB = await connectClient(signAuthToken({ sub: userB.id, email: userB.email }));

    try {
      const incomingPromise = new Promise<{ call: { id: string } }>((resolve) => {
        socketB.once("call:incoming", resolve);
      });
      const initAck = await new Promise<{ ok: boolean; data: { id: string } }>((resolve) => {
        socketA.emit(
          "call:initiate",
          { conversationId: directConvId, callType: "audio" },
          (ack: { ok: boolean; data: { id: string } }) => resolve(ack)
        );
      });
      expect(initAck.ok).toBe(true);
      const callId = initAck.data.id;
      await incomingPromise;

      const acceptAck = await new Promise<{ ok: boolean }>((resolve) => {
        socketB.emit("call:accept", { callId }, (ack: { ok: boolean }) => resolve(ack));
      });
      expect(acceptAck.ok).toBe(true);

      // Both peers report the peer connection is up; the server must treat
      // the first report as the start and ignore the duplicate.
      const connectedA = await new Promise<{ ok: boolean }>((resolve) => {
        socketA.emit("call:connected", { callId }, (ack: { ok: boolean }) => resolve(ack));
      });
      const connectedB = await new Promise<{ ok: boolean }>((resolve) => {
        socketB.emit("call:connected", { callId }, (ack: { ok: boolean }) => resolve(ack));
      });
      expect(connectedA.ok).toBe(true);
      expect(connectedB.ok).toBe(true);

      const activeAfterConnect = await request(app)
        .get("/api/calls/active")
        .set("Cookie", userA.cookieHeader);
      expect(activeAfterConnect.body.data.startedAt).not.toBeNull();

      await new Promise((resolve) => setTimeout(resolve, 1100));

      const endAck = await new Promise<{
        ok: boolean;
        data: { status: string; durationSeconds: number; startedAt: string | null };
      }>((resolve) => {
        socketA.emit("call:end", { callId }, (ack: {
          ok: boolean;
          data: { status: string; durationSeconds: number; startedAt: string | null };
        }) => resolve(ack));
      });
      expect(endAck.ok).toBe(true);
      expect(endAck.data.status).toBe("completed");
      expect(endAck.data.startedAt).not.toBeNull();
      expect(endAck.data.durationSeconds).toBeGreaterThanOrEqual(1);
    } finally {
      socketA.close();
      socketB.close();
    }
  });

  it("handles video call reject, caller cancel, and call history persistence", async () => {
    const socketA = await connectClient(signAuthToken({ sub: userA.id, email: userA.email }));
    const socketB = await connectClient(signAuthToken({ sub: userB.id, email: userB.email }));

    try {
      // 1. Video call rejected
      const incomingVideo = new Promise<{ call: { id: string; callType: string } }>((resolve) => {
        socketB.once("call:incoming", resolve);
      });
      const init1 = await new Promise<{ ok: boolean; data: { id: string } }>((resolve) => {
        socketA.emit(
          "call:initiate",
          { conversationId: directConvId, callType: "video" },
          (ack: { ok: boolean; data: { id: string } }) => resolve(ack)
        );
      });
      expect(init1.ok).toBe(true);
      const inc1 = await incomingVideo;
      expect(inc1.call.callType).toBe("video");

      const rejectedPromise = new Promise<{ call: { status: string } }>((resolve) => {
        socketA.once("call:rejected", resolve);
      });
      socketB.emit("call:reject", { callId: init1.data.id });
      const rej = await rejectedPromise;
      expect(rej.call.status).toBe("rejected");

      // 2. Caller cancels before receiver accepts
      const incoming2 = new Promise<{ call: { id: string } }>((resolve) => {
        socketB.once("call:incoming", resolve);
      });
      const init2 = await new Promise<{ ok: boolean; data: { id: string } }>((resolve) => {
        socketA.emit(
          "call:initiate",
          { conversationId: directConvId, callType: "audio" },
          (ack: { ok: boolean; data: { id: string } }) => resolve(ack)
        );
      });
      await incoming2;

      const cancelledPromise = new Promise<{ call: { status: string } }>((resolve) => {
        socketB.once("call:cancelled", resolve);
      });
      socketA.emit("call:cancel", { callId: init2.data.id });
      const cancelled = await cancelledPromise;
      expect(cancelled.call.status).toBe("cancelled");

      // 3. Verify call history persisted in PostgreSQL
      const historyRes = await request(app)
        .get(`/api/conversations/${directConvId}/calls`)
        .set("Cookie", userA.cookieHeader);

      expect(historyRes.status).toBe(200);
      expect(historyRes.body.data.length).toBeGreaterThanOrEqual(3);
      const statuses = historyRes.body.data.map((c: { status: string }) => c.status);
      expect(statuses).toContain("completed");
      expect(statuses).toContain("rejected");
      expect(statuses).toContain("cancelled");
    } finally {
      socketA.close();
      socketB.close();
    }
  });
});
