import http from "http";
import { io as ioClient, type Socket as ClientSocket } from "socket.io-client";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import {
  flushMessageBatch,
  MESSAGE_BATCH_MAX_QUEUE_BYTES,
  messageBatcher,
} from "../src/modules/messages/message-batcher";
import { sendMessage } from "../src/modules/messages/messages.service";
import { initializeSocketServer } from "../src/sockets";
import { signAuthToken, signSocketToken } from "../src/utils/jwt";

const runId = Date.now().toString();
const createdUserIds: string[] = [];
const createdConversationIds: string[] = [];

let server: http.Server;
let baseUrl: string;

interface TestUser {
  id: string;
  email: string;
  token: string;
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `msgsync_${runId}_${suffix}@example.com`;
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [
      `msgsync-${runId}-${suffix}`,
      `Sync User ${suffix}`,
      email,
      `ms${runId}${suffix}`.slice(0, 30),
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, token: signAuthToken({ sub: id, email }) };
}

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function connectSocket(user: TestUser, deviceId?: number): Promise<ClientSocket> {
  const token = signSocketToken({ sub: user.id, email: user.email });
  const sock = ioClient(baseUrl, {
    transports: ["websocket"],
    auth: deviceId ? { token, deviceId } : { token },
    reconnection: false,
  });
  await new Promise<void>((resolve, reject) => {
    sock.once("connect", () => resolve());
    sock.once("connect_error", (err) => reject(err));
  });
  return sock;
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  server = http.createServer(app);
  initializeSocketServer(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind test HTTP server");
  }
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

afterAll(async () => {
  await flushMessageBatch();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (createdConversationIds.length > 0) {
    await pool.query("DELETE FROM conversations WHERE id = ANY($1::uuid[])", [
      createdConversationIds,
    ]);
  }
  if (createdUserIds.length > 0) {
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
      createdUserIds,
    ]);
  }
  await closeDatabasePool();
});

describe("Message synchronization: real-time socket delivery and cursor pagination", () => {
  it("delivers all burst message:new events to User B even before explicit conversation:join and paginates without omissions", async () => {
    const userA = await createUser("a");
    const userB = await createUser("b");

    // Create conversation before User B connects
    const convRes = await request(app)
      .post("/api/conversations")
      .set(auth(userA))
      .send({ participantId: userB.id });
    expect(convRes.status).toBe(201);
    const convId = convRes.body.data.id;
    createdConversationIds.push(convId);

    await request(app)
      .post(`/api/conversations/${convId}/request/accept`)
      .set(auth(userB));

    // Connect User B socket with deviceId (without manually calling conversation:join)
    const socketB = await connectSocket(userB, 202);
    const receivedIds: string[] = [];
    socketB.on("message:new", (msg: { id: string; conversationId: string; encryptedEnvelopes?: { recipientDeviceId: number }[] }) => {
      if (msg.conversationId === convId) {
        receivedIds.push(msg.id);
        expect(msg.encryptedEnvelopes).toHaveLength(1);
        expect(msg.encryptedEnvelopes?.[0]?.recipientDeviceId).toBe(202);
      }
    });

    // User A sends 5 encrypted messages in rapid succession
    const sentIds: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const res = await request(app)
        .post(`/api/conversations/${convId}/messages`)
        .set(auth(userA))
        .send({
          content: "[Encrypted message]",
          messageType: "text",
          isEncrypted: true,
          encryptionVersion: 1,
          senderDeviceId: 101,
          encryptedEnvelopes: [
            {
              recipientUserId: userA.id,
              recipientDeviceId: 101,
              type: 9,
              body: `SELF_${i}`,
            },
            {
              recipientUserId: userB.id,
              recipientDeviceId: 202,
              type: 3,
              body: `B_${i}`,
            },
          ],
        });
      expect(res.status).toBe(201);
      sentIds.push(res.body.data.id);
    }

    await new Promise<void>((resolve) => setTimeout(resolve, 400));
    socketB.disconnect();

    expect(receivedIds).toEqual(sentIds);

    // Keyset cursor pagination: fetch latest 2, then send 1 more message, then fetch older page using nextCursor
    const page1 = await request(app)
      .get(`/api/conversations/${convId}/messages?limit=2`)
      .set(auth(userB));
    expect(page1.status).toBe(200);
    expect(page1.body.data).toHaveLength(2);
    expect(page1.body.pagination.hasMore).toBe(true);
    const cursor = page1.body.pagination.nextCursor;
    expect(typeof cursor).toBe("string");

    // Concurrent new message arrives while User B is about to scroll up
    await request(app)
      .post(`/api/conversations/${convId}/messages`)
      .set(auth(userA))
      .send({
        content: "[Encrypted message]",
        messageType: "text",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 101,
        encryptedEnvelopes: [
          { recipientUserId: userB.id, recipientDeviceId: 202, type: 3, body: "B_6" },
        ],
      });

    const page2 = await request(app)
      .get(`/api/conversations/${convId}/messages?limit=3&before=${encodeURIComponent(cursor)}`)
      .set(auth(userB));
    expect(page2.status).toBe(200);
    expect(page2.body.data).toHaveLength(3);
    // Zero overlap between page1 and page2, and all 5 original messages accounted for
    const page1Ids = page1.body.data.map((m: { id: string }) => m.id);
    const page2Ids = page2.body.data.map((m: { id: string }) => m.id);
    expect([...page2Ids, ...page1Ids]).toEqual(sentIds);
  });

  it("rejects legacy unencrypted sendVoiceMessage with 410 E2EE_REQUIRED", async () => {
    const userA = await createUser("va");
    const userB = await createUser("vb");

    const convRes = await request(app)
      .post("/api/conversations")
      .set(auth(userA))
      .send({ participantId: userB.id });
    expect(convRes.status).toBe(201);
    const convId = convRes.body.data.id;
    createdConversationIds.push(convId);

    const voiceRes = await request(app)
      .post(`/api/conversations/${convId}/voice?durationMs=1500`)
      .set(auth(userA))
      .set("Content-Type", "audio/mp4")
      .send(Buffer.from("fake-mp4-audio-bytes"));
    expect(voiceRes.status).toBe(410);
    expect(voiceRes.body.error.code).toBe("E2EE_REQUIRED");
  });

  it("defaults to 15 messages per page and paginates older 15-message pages via nextCursor", async () => {
    const userA = await createUser("p15a");
    const userB = await createUser("p15b");

    const convRes = await request(app)
      .post("/api/conversations")
      .set(auth(userA))
      .send({ participantId: userB.id });
    expect(convRes.status).toBe(201);
    const convId = convRes.body.data.id;
    createdConversationIds.push(convId);

    await request(app)
      .post(`/api/conversations/${convId}/request/accept`)
      .set(auth(userB));

    const sentIds: string[] = [];
    for (let i = 1; i <= 35; i++) {
      const msg = await sendMessage(convId, userA.id, {
        content: "[Encrypted message]",
        messageType: "text",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 101,
        encryptedEnvelopes: [
          { recipientUserId: userA.id, recipientDeviceId: 101, type: 9, body: `S_${i}` },
          { recipientUserId: userB.id, recipientDeviceId: 202, type: 3, body: `P_${i}` },
        ],
      });
      sentIds.push(msg.id);
    }

    // Default initial load without explicit limit -> 15 latest messages (21..35)
    const page1 = await request(app)
      .get(`/api/conversations/${convId}/messages`)
      .set(auth(userB));
    expect(page1.status).toBe(200);
    expect(page1.body.data).toHaveLength(15);
    expect(page1.body.pagination.limit).toBe(15);
    expect(page1.body.pagination.hasMore).toBe(true);
    expect(page1.body.data.map((m: { id: string }) => m.id)).toEqual(
      sentIds.slice(20, 35)
    );

    // Load older page 2 via nextCursor -> 15 messages (6..20), hasMore=true
    const page2 = await request(app)
      .get(
        `/api/conversations/${convId}/messages?limit=15&before=${encodeURIComponent(
          page1.body.pagination.nextCursor
        )}`
      )
      .set(auth(userB));
    expect(page2.status).toBe(200);
    expect(page2.body.data).toHaveLength(15);
    expect(page2.body.pagination.limit).toBe(15);
    expect(page2.body.pagination.hasMore).toBe(true);
    expect(page2.body.data.map((m: { id: string }) => m.id)).toEqual(
      sentIds.slice(5, 20)
    );

    // Load older page 3 via nextCursor -> remaining 5 messages (1..5), hasMore=false
    const page3 = await request(app)
      .get(
        `/api/conversations/${convId}/messages?limit=15&before=${encodeURIComponent(
          page2.body.pagination.nextCursor
        )}`
      )
      .set(auth(userB));
    expect(page3.status).toBe(200);
    expect(page3.body.data).toHaveLength(5);
    expect(page3.body.pagination.hasMore).toBe(false);
    expect(page3.body.data.map((m: { id: string }) => m.id)).toEqual(
      sentIds.slice(0, 5)
    );
  });

  it("returns 503 MESSAGE_QUEUE_OVERLOADED and 400 VALIDATION_ERROR codes in Socket.IO message:send ACKs", async () => {
    const userA = await createUser("ack503a");
    const userB = await createUser("ack503b");

    const convRes = await request(app)
      .post("/api/conversations")
      .set(auth(userA))
      .send({ participantId: userB.id });
    expect(convRes.status).toBe(201);
    const convId = convRes.body.data.id;
    createdConversationIds.push(convId);

    const socketA = await connectSocket(userA);
    try {
      const remainingBytes = Math.max(
        1,
        MESSAGE_BATCH_MAX_QUEUE_BYTES - messageBatcher.getQueueBytes()
      );
      const saturation = messageBatcher.reserveCapacity(remainingBytes);
      try {
        const overloadAck = await new Promise<{
          ok: boolean;
          error?: string;
          code?: string;
          statusCode?: number;
        }>((resolve) => {
          socketA.emit(
            "message:send",
            {
              conversationId: convId,
              content: "[Encrypted message]",
              messageType: "text",
              isEncrypted: true,
              encryptionVersion: 1,
              senderDeviceId: 101,
              encryptedEnvelopes: [
                { recipientUserId: userA.id, recipientDeviceId: 101, type: 9, body: "ov:a" },
                { recipientUserId: userB.id, recipientDeviceId: 202, type: 3, body: "ov:b" },
              ],
            },
            resolve
          );
        });
        expect(overloadAck.ok).toBe(false);
        expect(overloadAck.code).toBe("MESSAGE_QUEUE_OVERLOADED");
        expect(overloadAck.statusCode).toBe(503);
      } finally {
        saturation.release();
      }

      const invalidAck = await new Promise<{
        ok: boolean;
        error?: string;
        code?: string;
        statusCode?: number;
      }>((resolve) => {
        socketA.emit(
          "message:send",
          { conversationId: convId, content: "", messageType: "text" },
          resolve
        );
      });
      expect(invalidAck.ok).toBe(false);
      expect(invalidAck.code).toBe("VALIDATION_ERROR");
      expect(invalidAck.statusCode).toBe(400);
    } finally {
      socketA.disconnect();
    }
  });
});
