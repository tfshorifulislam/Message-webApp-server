import http from "http";
import request from "supertest";
import { io as createSocketClient, Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import app from "../src/app";
import config from "../src/config";
import { closeDatabasePool, pool } from "../src/config/database";
import { googleOAuthClient } from "../src/config/google";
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

describe("Callink Backend Integration Tests", () => {
  const testRunId = Date.now().toString();
  const createdUserIds: string[] = [];

  let userA: { id: string; email: string; username: string; cookieHeader: string; csrf: string; token: string };
  let userB: { id: string; email: string; username: string; cookieHeader: string; csrf: string; token: string };
  let userC: { id: string; email: string; username: string; cookieHeader: string; csrf: string; token: string };

  let httpServer: http.Server;
  let ioServer: ReturnType<typeof initializeSocketServer>;
  let serverUrl: string;
  let conversationId: string;
  let messageId: string;

  beforeAll(async () => {
    await pool.query("DELETE FROM rate_limit_counters WHERE key LIKE 'rl:auth:%'");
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
        name: `Test User ${suffix}`,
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
  });

  afterAll(async () => {
    await pool.query("DELETE FROM rate_limit_counters WHERE key LIKE 'rl:auth:%'");
    await new Promise<void>((resolve) => ioServer.close(() => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (createdUserIds.length > 0) {
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUserIds]);
    }
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await closeDatabasePool();
  });

  describe("Health & Security", () => {
    it("GET /health returns ok with connected database", async () => {
      const res = await request(app).get("/health");
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.database).toBe("connected");
    });

    it("rejects unauthenticated access to protected routes", async () => {
      const res = await request(app).get("/api/auth/me");
      expect(res.status).toBe(401);
      expect(res.body.success).toBe(false);
    });

    it("rejects invalid JWT token", async () => {
      const res = await request(app)
        .get("/api/auth/me")
        .set("Cookie", `${config.cookie.authName}=invalid.jwt.token`);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("INVALID_TOKEN");
    });
  });

  describe("Google OAuth Flow", () => {
    it("GET /api/auth/google sets state cookie and redirects to Google", async () => {
      const res = await request(app).get("/api/auth/google");
      expect(res.status).toBe(302);
      expect(res.headers.location).toContain("https://accounts.google.com/o/oauth2/v2/auth");
      const cookies = extractCookies(res.headers["set-cookie"]);
      expect(cookies[config.cookie.oauthStateName]).toBeTruthy();
    });

    it("GET /api/auth/google/callback rejects mismatched state", async () => {
      const res = await request(app)
        .get("/api/auth/google/callback?code=fake&state=wrong")
        .set("Cookie", `${config.cookie.oauthStateName}=expected`);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("INVALID_OAUTH_STATE");
    });

    it("GET /api/auth/google/callback creates user on first login and sets HttpOnly cookie", async () => {
      const getTokenSpy = vi
        .spyOn(googleOAuthClient, "getToken")
        .mockResolvedValueOnce({
          tokens: { id_token: "mock-id-token" },
          res: null,
        } as never);

      const verifySpy = vi
        .spyOn(googleOAuthClient, "verifyIdToken")
        .mockResolvedValueOnce({
          getPayload: () => ({
            sub: `oauth_sub_${testRunId}`,
            email: `oauth_${testRunId}@example.com`,
            email_verified: true,
            name: "OAuth Test User",
            picture: "https://example.com/pic.jpg",
          }),
        } as never);

      const state = "valid-oauth-state-value";
      const res = await request(app)
        .get(`/api/auth/google/callback?code=auth-code&state=${state}`)
        .set("Cookie", `${config.cookie.oauthStateName}=${state}`);

      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(config.frontendUrl);

      const cookies = extractCookies(res.headers["set-cookie"]);
      expect(cookies[config.cookie.authName]).toBeTruthy();
      expect(cookies[config.cookie.csrfName]).toBeTruthy();

      const dbUser = await pool.query<{ id: string }>(
        "SELECT id FROM users WHERE google_id = $1",
        [`oauth_sub_${testRunId}`]
      );
      expect(dbUser.rowCount).toBe(1);
      createdUserIds.push(dbUser.rows[0].id);

      getTokenSpy.mockRestore();
      verifySpy.mockRestore();
    });

    it("keeps existing profile fields when a Google user logs in again", async () => {
      const regressionGoogleId = `test_google_${testRunId}_profile_regression`;
      const regressionEmail = `test_${testRunId}_profile_regression@example.com`;

      const created = await findOrCreateGoogleUser({
        googleId: regressionGoogleId,
        email: regressionEmail,
        name: "Regression Google User",
        avatarUrl: "https://example.com/regression-original.png",
      });
      createdUserIds.push(created.user.id);

      const dbBeforeUpdate = await pool.query<{
        name: string;
        username: string;
        avatar_url: string | null;
      }>(
        "SELECT name, username, avatar_url FROM users WHERE id = $1",
        [created.user.id]
      );
      expect(dbBeforeUpdate.rowCount).toBe(1);
      expect(dbBeforeUpdate.rows[0]).toMatchObject({
        name: "Regression Google User",
        avatar_url: "https://example.com/regression-original.png",
      });
      expect(dbBeforeUpdate.rows[0].username).toMatch(/^beesky\.[a-z0-9_]{3,30}$/);

      const meRes = await request(app)
        .get("/api/auth/me")
        .set("Cookie", `${config.cookie.authName}=${created.token}`);
      const csrf =
        extractCookies(meRes.headers["set-cookie"])[config.cookie.csrfName] ||
        meRes.body.csrfToken;
      const cookieHeader = `${config.cookie.authName}=${created.token}; ${config.cookie.csrfName}=${csrf}`;

      const customName = "Custom QMeet Name";
      const customAvatar = "https://example.com/custom-avatar.png";
      const customUsername = `custom_${Date.now().toString(36)}`;

      const updateRes = await request(app)
        .patch("/api/users/me")
        .set("Cookie", cookieHeader)
        .set("x-csrf-token", csrf)
        .send({
          name: customName,
          avatarUrl: customAvatar,
          username: customUsername,
        });

      expect(updateRes.status).toBe(200);
      expect(updateRes.body.data.name).toBe(customName);
      expect(updateRes.body.data.avatarUrl).toBe(customAvatar);
      expect(updateRes.body.data.username).toBe(`beesky.${customUsername}`);

      const dbAfterUpdate = await pool.query<{
        name: string;
        username: string;
        avatar_url: string | null;
      }>(
        "SELECT name, username, avatar_url FROM users WHERE id = $1",
        [created.user.id]
      );
      expect(dbAfterUpdate.rowCount).toBe(1);
      expect(dbAfterUpdate.rows[0]).toMatchObject({
        name: customName,
        username: `beesky.${customUsername}`,
        avatar_url: customAvatar,
      });

      const getTokenSpy = vi
        .spyOn(googleOAuthClient, "getToken")
        .mockResolvedValueOnce({
          tokens: { id_token: "mock-id-token" },
          res: null,
        } as never);

      const verifySpy = vi
        .spyOn(googleOAuthClient, "verifyIdToken")
        .mockResolvedValueOnce({
          getPayload: () => ({
            sub: regressionGoogleId,
            email: regressionEmail,
            email_verified: true,
            name: "Different Google Name",
            picture: "https://example.com/google-changed.png",
          }),
        } as never);

      const state = "valid-oauth-state-existing-user";
      const callbackRes = await request(app)
        .get(`/api/auth/google/callback?code=auth-code&state=${state}`)
        .set("Cookie", `${config.cookie.oauthStateName}=${state}`);

      expect(callbackRes.status).toBe(302);
      expect(callbackRes.headers.location).toBe(config.frontendUrl);

      getTokenSpy.mockRestore();
      verifySpy.mockRestore();

      const dbAfterLogin = await pool.query<{
        name: string;
        username: string;
        avatar_url: string | null;
      }>(
        "SELECT name, username, avatar_url FROM users WHERE id = $1",
        [created.user.id]
      );
      expect(dbAfterLogin.rowCount).toBe(1);
      expect(dbAfterLogin.rows[0]).toMatchObject({
        name: customName,
        username: `beesky.${customUsername}`,
        avatar_url: customAvatar,
      });

      const callbackCookies = extractCookies(callbackRes.headers["set-cookie"]);
      const freshAuthCookie =
        callbackCookies[config.cookie.authName] ?? created.token;

      const afterRes = await request(app)
        .get("/api/users/me")
        .set("Cookie", `${config.cookie.authName}=${freshAuthCookie}`);

      expect(afterRes.status).toBe(200);
      expect(afterRes.body.data.name).toBe(customName);
      expect(afterRes.body.data.avatarUrl).toBe(customAvatar);
      expect(afterRes.body.data.username).toBe(`beesky.${customUsername}`);
      expect(afterRes.body.data.name).toBe(dbAfterLogin.rows[0].name);
      expect(afterRes.body.data.avatarUrl).toBe(dbAfterLogin.rows[0].avatar_url);
      expect(afterRes.body.data.username).toBe(dbAfterLogin.rows[0].username);
    });

    it("creates a new Google user with Google profile fields and a generated username", async () => {
      const googleId = `oauth_sub_${testRunId}_profile_creation`;
      const email = `oauth_${testRunId}_profile_creation@example.com`;
      const googleName = "New Google Profile User";
      const googleAvatar = "https://example.com/new-google-avatar.png";

      const getTokenSpy = vi
        .spyOn(googleOAuthClient, "getToken")
        .mockResolvedValueOnce({
          tokens: { id_token: "mock-id-token" },
          res: null,
        } as never);

      const verifySpy = vi
        .spyOn(googleOAuthClient, "verifyIdToken")
        .mockResolvedValueOnce({
          getPayload: () => ({
            sub: googleId,
            email,
            email_verified: true,
            name: googleName,
            picture: googleAvatar,
          }),
        } as never);

      const state = "valid-oauth-state-new-user";
      const callbackRes = await request(app)
        .get(`/api/auth/google/callback?code=auth-code&state=${state}`)
        .set("Cookie", `${config.cookie.oauthStateName}=${state}`);

      expect(callbackRes.status).toBe(302);
      expect(callbackRes.headers.location).toBe(config.frontendUrl);

      const cookies = extractCookies(callbackRes.headers["set-cookie"]);
      expect(cookies[config.cookie.authName]).toBeTruthy();

      const meRes = await request(app)
        .get("/api/auth/me")
        .set("Cookie", `${config.cookie.authName}=${cookies[config.cookie.authName]}`);

      expect(meRes.status).toBe(200);
      expect(meRes.body.data.name).toBe(googleName);
      expect(meRes.body.data.avatarUrl).toBe(googleAvatar);
      expect(meRes.body.data.username).toMatch(/^beesky\.[a-z0-9_]{3,30}$/);

      const dbUser = await pool.query<{ id: string }>(
        "SELECT id FROM users WHERE google_id = $1",
        [googleId]
      );
      expect(dbUser.rowCount).toBe(1);
      createdUserIds.push(dbUser.rows[0].id);

      getTokenSpy.mockRestore();
      verifySpy.mockRestore();
    });

    it("GET /api/auth/google/callback redirects to /login with error when Google token exchange fails", async () => {
      const getTokenSpy = vi
        .spyOn(googleOAuthClient, "getToken")
        .mockRejectedValueOnce(new Error("invalid_grant") as never);

      const state = "valid-oauth-state-fail";
      const res = await request(app)
        .get(`/api/auth/google/callback?code=bad-code&state=${state}`)
        .set("Cookie", `${config.cookie.oauthStateName}=${state}`);

      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(`${config.frontendUrl}/login?error=oauth_failed`);

      getTokenSpy.mockRestore();
    });

    it("POST /api/auth/logout clears auth cookies", async () => {
      const res = await request(app)
        .post("/api/auth/logout")
        .set("Cookie", userA.cookieHeader)
        .set("x-csrf-token", userA.csrf);
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it("GET /api/auth/socket-token returns a short-lived socket-only token", async () => {
      const unauthRes = await request(app).get("/api/auth/socket-token");
      expect(unauthRes.status).toBe(401);

      const tokenRes = await request(app)
        .get("/api/auth/socket-token")
        .set("Cookie", userA.cookieHeader);
      expect(tokenRes.status).toBe(200);
      const socketToken = tokenRes.body.data.token as string;
      expect(typeof socketToken).toBe("string");
      expect(socketToken.length).toBeGreaterThan(20);

      // Socket-only token must be rejected by HTTP auth endpoints
      const bearerMeRes = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${socketToken}`);
      expect(bearerMeRes.status).toBe(401);

      // Socket-only token must authenticate Socket.IO handshake
      const socket = createSocketClient(serverUrl, {
        transports: ["websocket"],
        auth: { token: socketToken },
      });

      await new Promise<void>((resolve, reject) => {
        socket.on("connect", () => {
          socket.close();
          resolve();
        });
        socket.on("connect_error", (err) => {
          socket.close();
          reject(err);
        });
      });
    });
  });

  describe("Users & Discovery", () => {
    it("searches users by name/username and excludes self", async () => {
      const res = await request(app)
        .get(`/api/users/search?q=${encodeURIComponent(userB.username)}`)
        .set("Cookie", userA.cookieHeader);

      expect(res.status).toBe(200);
      expect(res.body.data.some((u: { id: string }) => u.id === userB.id)).toBe(true);
      expect(res.body.data.some((u: { id: string }) => u.id === userA.id)).toBe(false);
    });

    it("updates own profile and fetches by username", async () => {
      const updateRes = await request(app)
        .patch("/api/users/me")
        .set("Cookie", userA.cookieHeader)
        .set("x-csrf-token", userA.csrf)
        .send({ bio: "Hello from Callink!" });

      expect(updateRes.status).toBe(200);
      expect(updateRes.body.data.bio).toBe("Hello from Callink!");
      // Fresh accounts have no followers/following yet: owner counts are 0,
      // present on both own-profile and public-profile payloads.
      expect(updateRes.body.data.followersCount).toBe(0);
      expect(updateRes.body.data.followingCount).toBe(0);

      const lookupRes = await request(app)
        .get(`/api/users/${userA.username}`)
        .set("Cookie", userA.cookieHeader);

      expect(lookupRes.status).toBe(200);
      expect(lookupRes.body.data.id).toBe(userA.id);
      expect(lookupRes.body.data.followersCount).toBe(0);

      // The count belongs to the profile owner (userA), whoever asks:
      // userB viewing userA sees the same 0, not userB's own total.
      const lookupByOther = await request(app)
        .get(`/api/users/${userA.username}`)
        .set("Cookie", userB.cookieHeader);

      expect(lookupByOther.status).toBe(200);
      expect(lookupByOther.body.data.followersCount).toBe(0);
    });

    it("enforces 200-character bio limit, preserves line breaks, and allows clearing bio", async () => {
      const multiline200 = `${"a".repeat(100)}\n${"b".repeat(99)}`;
      expect(multiline200.length).toBe(200);

      const okRes = await request(app)
        .patch("/api/users/me")
        .set("Cookie", userA.cookieHeader)
        .set("x-csrf-token", userA.csrf)
        .send({ bio: `  ${multiline200}  ` });

      expect(okRes.status).toBe(200);
      expect(okRes.body.data.bio).toBe(multiline200);

      const overLimitRes = await request(app)
        .patch("/api/users/me")
        .set("Cookie", userA.cookieHeader)
        .set("x-csrf-token", userA.csrf)
        .send({ bio: "c".repeat(201) });

      expect(overLimitRes.status).toBe(400);
      expect(overLimitRes.body.error.code).toBe("VALIDATION_ERROR");
      expect(overLimitRes.body.error.message).toBe("Bio must be 200 characters or less");

      // Existing bio must remain intact after rejected validation
      const afterReject = await request(app)
        .get("/api/users/me")
        .set("Cookie", userA.cookieHeader);
      expect(afterReject.status).toBe(200);
      expect(afterReject.body.data.bio).toBe(multiline200);

      // Clearing bio with empty string removes existing bio
      const clearRes = await request(app)
        .patch("/api/users/me")
        .set("Cookie", userA.cookieHeader)
        .set("x-csrf-token", userA.csrf)
        .send({ bio: "" });

      expect(clearRes.status).toBe(200);
      expect(clearRes.body.data.bio).toBe("");
    });
  });

  describe("Conversations & CSRF", () => {
    it("blocks state-changing cookie request without CSRF token", async () => {
      const res = await request(app)
        .post("/api/conversations")
        .set("Cookie", userA.cookieHeader)
        .send({ participantId: userB.id });

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("CSRF_INVALID");
    });

    it("rejects starting a conversation with yourself", async () => {
      const res = await request(app)
        .post("/api/conversations")
        .set("Cookie", userA.cookieHeader)
        .set("x-csrf-token", userA.csrf)
        .send({ participantId: userA.id });

      expect(res.status).toBe(400);
    });

    it("creates a private conversation and prevents duplicates", async () => {
      const first = await request(app)
        .post("/api/conversations")
        .set("Cookie", userA.cookieHeader)
        .set("x-csrf-token", userA.csrf)
        .send({ participantId: userB.id });

      expect(first.status).toBe(201);
      expect(first.body.created).toBe(true);
      conversationId = first.body.data.id;

      const second = await request(app)
        .post("/api/conversations")
        .set("Cookie", userB.cookieHeader)
        .set("x-csrf-token", userB.csrf)
        .send({ participantId: userA.id });

      expect(second.status).toBe(200);
      expect(second.body.created).toBe(false);
      expect(second.body.data.id).toBe(conversationId);
    });

    it("prevents non-participants from accessing the conversation", async () => {
      const res = await request(app)
        .get(`/api/conversations/${conversationId}`)
        .set("Cookie", userC.cookieHeader);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("FORBIDDEN_CONVERSATION");
    });
  });

  describe("Messages & Authorization", () => {
    const makeEnvelopes = (body: string) => [
      { recipientUserId: userA.id, recipientDeviceId: 101, type: 9, body: `${body}:a` },
      { recipientUserId: userB.id, recipientDeviceId: 201, type: 3, body: `${body}:b` },
    ];

    it("sends, paginates, edits, marks read, and deletes messages", async () => {
      const send1 = await request(app)
        .post(`/api/conversations/${conversationId}/messages`)
        .set("Cookie", userA.cookieHeader)
        .set("x-csrf-token", userA.csrf)
        .send({
          content: "[Encrypted message]",
          isEncrypted: true,
          encryptionVersion: 1,
          senderDeviceId: 101,
          encryptedEnvelopes: makeEnvelopes("first"),
        });

      expect(send1.status).toBe(201);
      expect(send1.body.data.isEncrypted).toBe(true);
      expect(send1.body.data.content).toBe("[Encrypted message]");
      messageId = send1.body.data.id;

      const send2 = await request(app)
        .post(`/api/conversations/${conversationId}/messages`)
        .set("Cookie", userA.cookieHeader)
        .set("x-csrf-token", userA.csrf)
        .send({
          content: "[Encrypted message]",
          replyToId: messageId,
          isEncrypted: true,
          encryptionVersion: 1,
          senderDeviceId: 101,
          encryptedEnvelopes: makeEnvelopes("second"),
        });

      expect(send2.status).toBe(201);
      expect(send2.body.data.replyToId).toBe(messageId);

      const pageRes = await request(app)
        .get(`/api/conversations/${conversationId}/messages?page=1&limit=1`)
        .set("Cookie", userB.cookieHeader);

      expect(pageRes.status).toBe(200);
      expect(pageRes.body.data).toHaveLength(1);
      expect(pageRes.body.pagination.total).toBe(2);

      const forbiddenEdit = await request(app)
        .patch(`/api/messages/${messageId}`)
        .set("Cookie", userB.cookieHeader)
        .set("x-csrf-token", userB.csrf)
        .send({
          content: "[Encrypted message]",
          isEncrypted: true,
          encryptionVersion: 1,
          senderDeviceId: 201,
          encryptedEnvelopes: makeEnvelopes("hacked"),
        });

      expect(forbiddenEdit.status).toBe(403);

      const editRes = await request(app)
        .patch(`/api/messages/${messageId}`)
        .set("Cookie", userA.cookieHeader)
        .set("x-csrf-token", userA.csrf)
        .send({
          content: "[Encrypted message]",
          isEncrypted: true,
          encryptionVersion: 1,
          senderDeviceId: 101,
          encryptedEnvelopes: makeEnvelopes("edited"),
        });

      expect(editRes.status).toBe(200);
      expect(editRes.body.data.content).toBe("[Encrypted message]");
      expect(editRes.body.data.isEncrypted).toBe(true);

      const readRes = await request(app)
        .patch(`/api/messages/${messageId}/read`)
        .set("Cookie", userB.cookieHeader)
        .set("x-csrf-token", userB.csrf);

      expect(readRes.status).toBe(200);
      expect(readRes.body.data.status).toBe("read");

      const deleteRes = await request(app)
        .delete(`/api/messages/${messageId}`)
        .set("Cookie", userA.cookieHeader)
        .set("x-csrf-token", userA.csrf);

      expect(deleteRes.status).toBe(200);
      expect(deleteRes.body.data.deletedAt).toBeTruthy();
    });
  });

  describe("Socket.IO Real-Time Messaging", () => {
    it("rejects unauthenticated socket connections", async () => {
      const client = createSocketClient(serverUrl, {
        transports: ["websocket"],
        reconnection: false,
      });

      await new Promise<void>((resolve) => {
        client.on("connect_error", (err) => {
          expect(err.message).toContain("Authentication required");
          client.close();
          resolve();
        });
      });
    });

    it("delivers real-time messages and read receipts between authenticated users", async () => {
      const acceptRes = await request(app)
        .post(`/api/conversations/${conversationId}/request/accept`)
        .set("Cookie", userB.cookieHeader)
        .set("x-csrf-token", userB.csrf);
      expect(acceptRes.status).toBe(200);
      expect(acceptRes.body.data.requestStatus).toBe("accepted");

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

      try {
        const receivedMessage = new Promise<{ id: string; content: string; isEncrypted: boolean }>((resolve) => {
          socketB.on("message:new", (msg) => {
            if (msg.conversationId === conversationId && msg.isEncrypted) {
              resolve(msg);
            }
          });
        });

        const sendAck = await new Promise<{ ok: boolean; data: { id: string } }>((resolve) => {
          socketA.emit(
            "message:send",
            {
              conversationId,
              content: "[Encrypted message]",
              isEncrypted: true,
              encryptionVersion: 1,
              senderDeviceId: 101,
              encryptedEnvelopes: [
                { recipientUserId: userA.id, recipientDeviceId: 101, type: 9, body: "sock:a" },
                { recipientUserId: userB.id, recipientDeviceId: 201, type: 3, body: "sock:b" },
              ],
            },
            (ack: { ok: boolean; data: { id: string } }) => resolve(ack)
          );
        });

        expect(sendAck.ok).toBe(true);
        const msg = await receivedMessage;
        expect(msg.id).toBe(sendAck.data.id);

        const statusUpdate = new Promise<{ messageId: string; status: string }>((resolve) => {
          socketA.on("message:status", (payload) => {
            if (payload.messageId === msg.id && payload.status === "read") {
              resolve(payload);
            }
          });
        });

        socketB.emit("message:read", { messageId: msg.id });
        const statusPayload = await statusUpdate;
        expect(statusPayload.status).toBe("read");
      } finally {
        socketA.close();
        socketB.close();
      }
    });
  });
});
