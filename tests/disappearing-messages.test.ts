import { randomUUID } from "crypto";
import http from "http";
import request from "supertest";
import { io as createSocketClient, Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../src/app";
import config from "../src/config";
import { closeDatabasePool, pool } from "../src/config/database";
import { findOrCreateGoogleUser } from "../src/modules/auth/auth.service";
import { runDisappearingCleanupOnce } from "../src/modules/messages/disappearing-cleanup";
import { flushMessageBatch } from "../src/modules/messages/message-batcher";
import {
  decodeMessageCursor,
  encodeMessageCursor,
} from "../src/modules/messages/messages.service";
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

type TestUser = {
  id: string;
  email: string;
  cookieHeader: string;
  csrf: string;
  token: string;
};

describe("Disappearing messages, cursor pagination & idempotent send", () => {
  const testRunId = `disp_${Date.now()}`;
  const createdUserIds: string[] = [];

  let httpServer: http.Server;
  let ioServer: ReturnType<typeof initializeSocketServer>;
  let serverUrl: string;

  let userA: TestUser;
  let userB: TestUser;
  let userC: TestUser;
  let userD: TestUser;
  let userE: TestUser;
  let userF: TestUser;
  let userG: TestUser;
  let userH: TestUser;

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

    const createTestUser = async (suffix: string): Promise<TestUser> => {
      const res = await findOrCreateGoogleUser({
        googleId: `test_google_${testRunId}_${suffix}`,
        email: `test_${testRunId}_${suffix}@example.com`,
        name: `Disappearing User ${suffix}`,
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
        token: res.token,
        csrf,
        cookieHeader: `${config.cookie.authName}=${res.token}; ${config.cookie.csrfName}=${csrf}`,
      };
    };

    userA = await createTestUser("alpha");
    userB = await createTestUser("beta");
    userC = await createTestUser("gamma");
    userD = await createTestUser("delta");
    userE = await createTestUser("epsilon");
    userF = await createTestUser("zeta");
    userG = await createTestUser("eta");
    userH = await createTestUser("theta");
  });

  afterAll(async () => {
    await flushMessageBatch();
    await new Promise<void>((resolve) => ioServer.close(() => resolve()));
    await new Promise((resolve) => setTimeout(resolve, 150));
    if (createdUserIds.length > 0) {
      await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUserIds]);
    }
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await closeDatabasePool();
  });

  const createPrivate = async (initiator: TestUser, other: TestUser): Promise<string> => {
    const created = await request(app)
      .post("/api/conversations")
      .set("Cookie", initiator.cookieHeader)
      .set("x-csrf-token", initiator.csrf)
      .send({ participantId: other.id });
    expect(created.status).toBe(201);
    const conversationId = created.body.data.id as string;

    const accept = await request(app)
      .post(`/api/conversations/${conversationId}/request/accept`)
      .set("Cookie", other.cookieHeader)
      .set("x-csrf-token", other.csrf);
    expect(accept.status).toBe(200);
    return conversationId;
  };

  const createGroup = async (creator: TestUser, memberIds: string[]): Promise<string> => {
    const res = await request(app)
      .post("/api/conversations")
      .set("Cookie", creator.cookieHeader)
      .set("x-csrf-token", creator.csrf)
      .send({ type: "group", name: `Disappearing Group ${randomUUID().slice(0, 8)}`, memberIds });
    expect(res.status).toBe(201);
    return res.body.data.id as string;
  };

  const setTtl = async (user: TestUser, conversationId: string, ttlSeconds: number | null) =>
    request(app)
      .patch(`/api/conversations/${conversationId}/disappearing`)
      .set("Cookie", user.cookieHeader)
      .set("x-csrf-token", user.csrf)
      .send({ ttlSeconds });

  const send = async (
    user: TestUser,
    conversationId: string,
    content: string,
    clientMessageId?: string
  ) =>
    request(app)
      .post(`/api/conversations/${conversationId}/messages`)
      .set("Cookie", user.cookieHeader)
      .set("x-csrf-token", user.csrf)
      .send({
        content: "[Encrypted message]",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 101,
        encryptedEnvelopes: [
          { recipientUserId: userA.id, recipientDeviceId: 101, type: 3, body: `${content}:a` },
          { recipientUserId: userB.id, recipientDeviceId: 201, type: 3, body: `${content}:b` },
        ],
        ...(clientMessageId ? { clientMessageId } : {}),
      });

  const readMessage = async (user: TestUser, messageId: string) =>
    request(app)
      .patch(`/api/messages/${messageId}/read`)
      .set("Cookie", user.cookieHeader)
      .set("x-csrf-token", user.csrf);

  const readConversation = async (user: TestUser, conversationId: string) =>
    request(app)
      .patch(`/api/conversations/${conversationId}/read`)
      .set("Cookie", user.cookieHeader)
      .set("x-csrf-token", user.csrf);

  const historyIds = async (user: TestUser, conversationId: string): Promise<string[]> => {
    const res = await request(app)
      .get(`/api/conversations/${conversationId}/messages?limit=100`)
      .set("Cookie", user.cookieHeader);
    expect(res.status).toBe(200);
    return res.body.data.map((m: { id: string }) => m.id);
  };

  const dbMessage = async (messageId: string) => {
    await flushMessageBatch();
    const res = await pool.query<{
      id: string;
      expires_at: Date | null;
      disappearing_ttl_seconds: number | null;
      first_read_at: Date | null;
      read_completed_at: Date | null;
    }>(
      `SELECT id, expires_at, disappearing_ttl_seconds, first_read_at, read_completed_at
       FROM messages WHERE id = $1`,
      [messageId]
    );
    return res.rows[0] ?? null;
  };

  const connectClient = (user: TestUser): Promise<ClientSocket> =>
    new Promise((resolve, reject) => {
      const socket = createSocketClient(serverUrl, {
        transports: ["websocket"],
        extraHeaders: {
          Cookie: `${config.cookie.authName}=${signAuthToken({ sub: user.id, email: user.email })}`,
        },
      });
      socket.on("connect", () => resolve(socket));
      socket.on("connect_error", reject);
    });

  it("encodes/decodes cursors and rejects malformed cursors", () => {
    const cursor = { createdAt: "2026-12-12T10:00:00.000Z", id: randomUUID() };
    expect(decodeMessageCursor(encodeMessageCursor(cursor))).toEqual(cursor);
    expect(() => decodeMessageCursor("not-a-valid-cursor!!!")).toThrow();
    expect(() => decodeMessageCursor(Buffer.from("{}").toString("base64url"))).toThrow();
  });

  it("starts expiry only on first read, hides expired history, cleans up and emits message:expired", async () => {
    const conversationId = await createPrivate(userA, userB);

    const ttlRes = await setTtl(userA, conversationId, 30);
    expect(ttlRes.status).toBe(200);
    expect(ttlRes.body.data.disappearingTtlSeconds).toBe(30);

    const sent = await send(userA, conversationId, "read-triggered secret");
    expect(sent.status).toBe(201);
    const messageId = sent.body.data.id as string;
    expect(sent.body.data.disappearingTtlSeconds).toBe(30);
    expect(sent.body.data.expiresAt).toBeNull();

    // Unread: no expiry is scheduled yet.
    let row = await dbMessage(messageId);
    expect(row?.disappearing_ttl_seconds).toBe(30);
    expect(row?.expires_at).toBeNull();
    expect(row?.first_read_at).toBeNull();
    expect(row?.read_completed_at).toBeNull();

    const readRes = await readMessage(userB, messageId);
    expect(readRes.status).toBe(200);
    expect(readRes.body.data.expiresAt).toBeTruthy();

    row = await dbMessage(messageId);
    expect(row?.first_read_at).toBeTruthy();
    expect(row?.read_completed_at).toBeTruthy();
    expect(row?.expires_at).toBeTruthy();
    const ttlMs =
      (row!.expires_at as Date).getTime() - (row!.read_completed_at as Date).getTime();
    expect(ttlMs).toBeGreaterThanOrEqual(28_000);
    expect(ttlMs).toBeLessThanOrEqual(32_000);

    // Still visible to both participants before the expiry instant.
    expect(await historyIds(userA, conversationId)).toContain(messageId);
    expect(await historyIds(userB, conversationId)).toContain(messageId);

    // Simulate the passage of time and confirm history filtering.
    await pool.query("UPDATE messages SET expires_at = NOW() - interval '1 second' WHERE id = $1", [
      messageId,
    ]);
    expect(await historyIds(userA, conversationId)).not.toContain(messageId);
    expect(await historyIds(userB, conversationId)).not.toContain(messageId);

    // Cleanup deletes the row and notifies conversation room members (ids only).
    const socketB = await connectClient(userB);
    try {
      const expiredPromise = new Promise<{ conversationId: string; messageIds: string[] }>(
        (resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("message:expired not received")), 5000);
          socketB.on("message:expired", (payload) => {
            if (payload.messageIds?.includes(messageId)) {
              clearTimeout(timer);
              resolve(payload);
            }
          });
        }
      );
      socketB.emit("conversation:join", { conversationId });
      // Give the join a tick to register before sweeping.
      await new Promise((resolve) => setTimeout(resolve, 150));

      const swept = await runDisappearingCleanupOnce();
      expect(swept).toBeGreaterThanOrEqual(1);

      const payload = await expiredPromise;
      expect(payload.conversationId).toBe(conversationId);
      expect(payload.messageIds).toContain(messageId);
      expect(payload).not.toHaveProperty("content");
    } finally {
      socketB.close();
    }

    expect(await dbMessage(messageId)).toBeNull();
    expect(await historyIds(userB, conversationId)).not.toContain(messageId);
  });

  it("applies settings changes only to newly sent messages (per-message TTL snapshot)", async () => {
    const conversationId = await createPrivate(userC, userD);
    expect((await setTtl(userC, conversationId, 30)).status).toBe(200);

    const first = await send(userC, conversationId, "first snapshot");
    expect(first.status).toBe(201);
    const firstId = first.body.data.id as string;
    expect((await readMessage(userD, firstId)).status).toBe(200);

    expect((await setTtl(userC, conversationId, 60)).status).toBe(200);

    const second = await send(userC, conversationId, "second snapshot");
    expect(second.status).toBe(201);
    const secondId = second.body.data.id as string;
    expect(second.body.data.disappearingTtlSeconds).toBe(60);
    expect((await readMessage(userD, secondId)).status).toBe(200);

    const firstRow = await dbMessage(firstId);
    const secondRow = await dbMessage(secondId);
    expect(firstRow?.disappearing_ttl_seconds).toBe(30);
    expect(secondRow?.disappearing_ttl_seconds).toBe(60);
    const diffMs =
      (secondRow!.expires_at as Date).getTime() - (firstRow!.expires_at as Date).getTime();
    expect(diffMs).toBeGreaterThanOrEqual(25_000);
    expect(diffMs).toBeLessThanOrEqual(35_000);
  });

  it("expires group messages only after every eligible recipient has read", async () => {
    const groupId = await createGroup(userE, [userF.id, userG.id]);
    expect((await setTtl(userE, groupId, 30)).status).toBe(200);

    const sent = await send(userE, groupId, "group secret");
    expect(sent.status).toBe(201);
    const messageId = sent.body.data.id as string;

    expect((await readMessage(userF, messageId)).status).toBe(200);
    let row = await dbMessage(messageId);
    expect(row?.first_read_at).toBeTruthy();
    expect(row?.read_completed_at).toBeNull();
    expect(row?.expires_at).toBeNull();

    expect((await readMessage(userG, messageId)).status).toBe(200);
    row = await dbMessage(messageId);
    expect(row?.read_completed_at).toBeTruthy();
    expect(row?.expires_at).toBeTruthy();
    const ttlMs =
      (row!.expires_at as Date).getTime() - (row!.read_completed_at as Date).getTime();
    expect(ttlMs).toBeGreaterThanOrEqual(28_000);
    expect(ttlMs).toBeLessThanOrEqual(32_000);
  });

  it("handles simultaneous group reads without double-completing expiry", async () => {
    const groupId = await createGroup(userE, [userF.id, userH.id]);
    expect((await setTtl(userE, groupId, 30)).status).toBe(200);

    const sent = await send(userE, groupId, "simultaneous read secret");
    expect(sent.status).toBe(201);
    const messageId = sent.body.data.id as string;

    const [readF, readH] = await Promise.all([
      readMessage(userF, messageId),
      readMessage(userH, messageId),
    ]);
    expect(readF.status).toBe(200);
    expect(readH.status).toBe(200);

    const row = await dbMessage(messageId);
    expect(row?.read_completed_at).toBeTruthy();
    expect(row?.expires_at).toBeTruthy();
    const ttlMs =
      (row!.expires_at as Date).getTime() - (row!.read_completed_at as Date).getTime();
    expect(ttlMs).toBeGreaterThanOrEqual(28_000);
    expect(ttlMs).toBeLessThanOrEqual(32_000);
  });

  it("returns expirations for bulk conversation reads", async () => {
    const conversationId = await createPrivate(userA, userC);
    expect((await setTtl(userA, conversationId, 30)).status).toBe(200);

    const first = await send(userA, conversationId, "bulk one");
    const second = await send(userA, conversationId, "bulk two");
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);

    const readRes = await readConversation(userC, conversationId);
    expect(readRes.status).toBe(200);
    const expirationIds = (readRes.body.data.expirations as Array<{ messageId: string }>).map(
      (e) => e.messageId
    );
    expect(expirationIds).toContain(first.body.data.id);
    expect(expirationIds).toContain(second.body.data.id);

    for (const id of [first.body.data.id, second.body.data.id]) {
      const row = await dbMessage(id);
      expect(row?.read_completed_at).toBeTruthy();
      expect(row?.expires_at).toBeTruthy();
    }
  });

  it("rejects invalid TTLs, outsiders, and non-admin group changes; accepts custom durations", async () => {
    const conversationId = await createPrivate(userB, userD);

    const tooShort = await setTtl(userB, conversationId, 29);
    expect(tooShort.status).toBe(400);

    const custom = await setTtl(userB, conversationId, 45);
    expect(custom.status).toBe(200);
    expect(custom.body.data.disappearingTtlSeconds).toBe(45);

    const outsider = await setTtl(userH, conversationId, 60);
    expect(outsider.status).toBe(403);

    const groupId = await createGroup(userE, [userF.id, userG.id]);
    const nonAdmin = await setTtl(userF, groupId, 60);
    expect(nonAdmin.status).toBe(403);
    expect(nonAdmin.body.error.code).toBe("ADMIN_REQUIRED");
  });

  it("paginates older history with disjoint cursor pages and rejects bad cursors", async () => {
    const conversationId = await createPrivate(userF, userG);

    const sentIds: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const res = await send(userF, conversationId, `cursor-msg-${i}`);
      expect(res.status).toBe(201);
      sentIds.push(res.body.data.id);
    }

    const page1 = await request(app)
      .get(`/api/conversations/${conversationId}/messages?limit=4`)
      .set("Cookie", userG.cookieHeader);
    expect(page1.status).toBe(200);
    expect(page1.body.data.map((m: { id: string }) => m.id)).toEqual(
      sentIds.slice(6, 10)
    );
    expect(page1.body.pagination.total).toBe(10);
    expect(page1.body.pagination.hasMore).toBe(true);
    expect(page1.body.pagination.nextCursor).toBeTruthy();

    const page2 = await request(app)
      .get(
        `/api/conversations/${conversationId}/messages?limit=4&before=${encodeURIComponent(page1.body.pagination.nextCursor)}`
      )
      .set("Cookie", userG.cookieHeader);
    expect(page2.status).toBe(200);
    expect(page2.body.data.map((m: { id: string }) => m.id)).toEqual(
      sentIds.slice(2, 6)
    );
    expect(page2.body.pagination.total).toBeNull();
    expect(page2.body.pagination.hasMore).toBe(true);
    expect(page2.body.pagination.nextCursor).toBeTruthy();

    const page3 = await request(app)
      .get(
        `/api/conversations/${conversationId}/messages?limit=4&before=${encodeURIComponent(page2.body.pagination.nextCursor)}`
      )
      .set("Cookie", userG.cookieHeader);
    expect(page3.status).toBe(200);
    expect(page3.body.data.map((m: { id: string }) => m.id)).toEqual(
      sentIds.slice(0, 2)
    );
    expect(page3.body.pagination.hasMore).toBe(false);
    expect(page3.body.pagination.nextCursor).toBeNull();

    const allIds = [
      ...page1.body.data.map((m: { id: string }) => m.id),
      ...page2.body.data.map((m: { id: string }) => m.id),
      ...page3.body.data.map((m: { id: string }) => m.id),
    ];
    expect(new Set(allIds).size).toBe(10);
    expect(new Set(allIds)).toEqual(new Set(sentIds));

    const badCursor = await request(app)
      .get(`/api/conversations/${conversationId}/messages?limit=4&before=garbage!!!`)
      .set("Cookie", userG.cookieHeader);
    expect(badCursor.status).toBe(400);
    expect(badCursor.body.error.code).toBe("INVALID_CURSOR");
  });

  it("deduplicates retried sends by clientMessageId", async () => {
    const conversationId = await createPrivate(userG, userH);
    const clientMessageId = randomUUID();

    const first = await send(userG, conversationId, "idempotent hello", clientMessageId);
    expect(first.status).toBe(201);

    const retry = await send(userG, conversationId, "idempotent hello", clientMessageId);
    expect(retry.status).toBe(201);
    expect(retry.body.data.id).toBe(first.body.data.id);
    expect(retry.body.data.clientMessageId).toBe(clientMessageId);

    await flushMessageBatch();
    const count = await pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM messages WHERE conversation_id = $1 AND client_message_id = $2",
      [conversationId, clientMessageId]
    );
    expect(count.rows[0]?.count).toBe("1");
  });

  it("never exposes expired messages in conversation previews even before physical cleanup", async () => {
    const conversationId = await createGroup(userG, [userH.id]);

    // Send a permanent (non-expiring) message first
    const permanent = await send(userG, conversationId, "permanent preview");
    expect(permanent.status).toBe(201);

    // Send a disappearing message and expire it in DB without running physical cleanup
    await setTtl(userG, conversationId, 60);
    const ephemeral = await send(userG, conversationId, "secret expired preview");
    expect(ephemeral.status).toBe(201);
    await flushMessageBatch();

    await pool.query(
      `UPDATE messages
       SET expires_at = NOW() - INTERVAL '1 minute'
       WHERE id = $1`,
      [ephemeral.body.data.id]
    );

    // Conversation list and single-conversation summary must fall back to the permanent message
    const listRes = await request(app)
      .get("/api/conversations")
      .set("Cookie", userG.cookieHeader);
    expect(listRes.status).toBe(200);
    const convInList = (
      listRes.body.data as Array<{
        id: string;
        lastMessage: string;
        lastMessageAt: string | null;
      }>
    ).find((c) => c.id === conversationId);
    expect(convInList?.lastMessage).toBe("[Encrypted message]");
    expect(convInList?.lastMessageAt).toBe(permanent.body.data.createdAt);

    const singleRes = await request(app)
      .get(`/api/conversations/${conversationId}`)
      .set("Cookie", userG.cookieHeader);
    expect(singleRes.status).toBe(200);
    expect(singleRes.body.data.lastMessage).toBe("[Encrypted message]");
    expect(singleRes.body.data.lastMessageAt).toBe(permanent.body.data.createdAt);
  });
});
