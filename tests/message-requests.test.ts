import http from "http";
import request from "supertest";
import { io as createSocketClient } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../src/app";
import config from "../src/config";
import { closeDatabasePool, pool } from "../src/config/database";
import { findOrCreateGoogleUser } from "../src/modules/auth/auth.service";
import { initializeSocketServer } from "../src/sockets";
import { signAuthToken } from "../src/utils/jwt";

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

describe("Message Requests Integration Tests", () => {
  const testRunId = `req_${Date.now()}`;
  const createdUserIds: string[] = [];
  let httpServer: http.Server;
  let ioServer: ReturnType<typeof initializeSocketServer>;
  let serverUrl: string;

  let userA: { id: string; email: string; cookieHeader: string; csrf: string };
  let userB: { id: string; email: string; cookieHeader: string; csrf: string };
  let userC: { id: string; email: string; cookieHeader: string; csrf: string };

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

    const createUser = async (suffix: string) => {
      const res = await findOrCreateGoogleUser({
        googleId: `test_google_${testRunId}_${suffix}`,
        email: `test_${testRunId}_${suffix}@example.com`,
        name: `Req User ${suffix}`,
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
        email: res.user.email,
        csrf,
        cookieHeader: `${config.cookie.authName}=${res.token}; ${config.cookie.csrfName}=${csrf}`,
      };
    };

    userA = await createUser("alpha");
    userB = await createUser("beta");
    userC = await createUser("gamma");
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => ioServer.close(() => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (createdUserIds.length > 0) {
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
        createdUserIds,
      ]);
    }
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await closeDatabasePool();
  });

  it("enforces message-request limits via REST & Socket.IO until accepted", async () => {
    const createRes = await request(app)
      .post("/api/conversations")
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ participantId: userB.id });

    expect(createRes.status).toBe(201);
    expect(createRes.body.data.requestStatus).toBe("pending");
    expect(createRes.body.data.requestInitiatorId).toBe(userA.id);
    const convId = createRes.body.data.id as string;

    const makeEnvelopes = (tag: string) => [
      { recipientUserId: userA.id, recipientDeviceId: 101, type: 9, body: `${tag}:a` },
      { recipientUserId: userB.id, recipientDeviceId: 201, type: 3, body: `${tag}:b` },
    ];
    const encBody = (tag: string) => ({
      content: "[Encrypted message]",
      isEncrypted: true as const,
      encryptionVersion: 1,
      senderDeviceId: 101,
      encryptedEnvelopes: makeEnvelopes(tag),
    });

    // 2 encrypted messages (2 * 19 = 38 chars <= 50) succeed while pending
    const m1 = await request(app)
      .post(`/api/conversations/${convId}/messages`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send(encBody("m1"));
    expect(m1.status).toBe(201);

    const m2 = await request(app)
      .post(`/api/conversations/${convId}/messages`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send(encBody("m2"));
    expect(m2.status).toBe(201);

    // 3rd encrypted message (3 * 19 = 57 > 50 chars) blocked
    const m3TooLong = await request(app)
      .post(`/api/conversations/${convId}/messages`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send(encBody("m3"));
    expect(m3TooLong.status).toBe(403);
    expect(m3TooLong.body.error.code).toBe("MESSAGE_REQUEST_CHAR_LIMIT_REACHED");

    // 4th attempt via Socket.IO blocked too
    const socketA = createSocketClient(serverUrl, {
      transports: ["websocket"],
      extraHeaders: {
        Cookie: `${config.cookie.authName}=${signAuthToken({ sub: userA.id, email: userA.email })}`,
      },
    });
    await new Promise<void>((resolve) => socketA.on("connect", () => resolve()));

    const ack4 = await new Promise<{ ok: boolean; error?: string }>((resolve) => {
      socketA.emit(
        "message:send",
        { conversationId: convId, ...encBody("m4") },
        resolve
      );
    });
    expect(ack4.ok).toBe(false);

    // Receiver accepts
    const acceptRes = await request(app)
      .post(`/api/conversations/${convId}/request/accept`)
      .set("Cookie", userB.cookieHeader)
      .set("x-csrf-token", userB.csrf);
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.body.data.requestStatus).toBe("accepted");

    // Now unlimited messaging works for both users
    const m4AfterAccept = await new Promise<{ ok: boolean }>((resolve) => {
      socketA.emit(
        "message:send",
        { conversationId: convId, ...encBody("after-accept") },
        resolve
      );
    });
    expect(m4AfterAccept.ok).toBe(true);
    socketA.close();

    const replyB = await request(app)
      .post(`/api/conversations/${convId}/messages`)
      .set("Cookie", userB.cookieHeader)
      .set("x-csrf-token", userB.csrf)
      .send({
        content: "[Encrypted message]",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 201,
        encryptedEnvelopes: makeEnvelopes("reply-b"),
      });
    expect(replyB.status).toBe(201);
  });

  it("handles message request rejection", async () => {
    const createRes = await request(app)
      .post("/api/conversations")
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({ participantId: userC.id });
    const convId = createRes.body.data.id as string;

    await request(app)
      .post(`/api/conversations/${convId}/messages`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({
        content: "[Encrypted message]",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 101,
        encryptedEnvelopes: [
          { recipientUserId: userA.id, recipientDeviceId: 101, type: 9, body: "rej:a" },
          { recipientUserId: userC.id, recipientDeviceId: 301, type: 3, body: "rej:c" },
        ],
      });

    const rejectRes = await request(app)
      .post(`/api/conversations/${convId}/request/reject`)
      .set("Cookie", userC.cookieHeader)
      .set("x-csrf-token", userC.csrf);
    expect(rejectRes.status).toBe(200);

    const blockedAfterReject = await request(app)
      .post(`/api/conversations/${convId}/messages`)
      .set("Cookie", userA.cookieHeader)
      .set("x-csrf-token", userA.csrf)
      .send({
        content: "[Encrypted message]",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 101,
        encryptedEnvelopes: [
          { recipientUserId: userA.id, recipientDeviceId: 101, type: 9, body: "blk:a" },
          { recipientUserId: userC.id, recipientDeviceId: 301, type: 3, body: "blk:c" },
        ],
      });
    expect(blockedAfterReject.status).toBe(403);
    expect(blockedAfterReject.body.error.code).toBe("RELATIONSHIP_BLOCKED");
  });
});
