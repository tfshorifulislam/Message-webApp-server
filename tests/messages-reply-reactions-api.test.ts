import http from "http";
import request from "supertest";
import { io as createSocketClient, Socket as ClientSocket } from "socket.io-client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { config } from "../src/config";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { flushMessageBatch } from "../src/modules/messages/message-batcher";
import { initializeSocketServer } from "../src/sockets";
import { signAuthToken } from "../src/utils/jwt";
import { ALLOWED_MESSAGE_REACTIONS } from "../src/modules/messages/messages.types";

const app = createApp();
const runId = Date.now().toString();

interface TestUser {
  id: string;
  name: string;
  email: string;
  username: string;
  token: string;
}

const createdUserIds: string[] = [];
const createdConversationIds: string[] = [];

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string, displayName: string): Promise<TestUser> {
  const email = `msg_rr_${runId}_${suffix}@example.com`;
  const username = `mrr${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, avatar_url)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [
      `msg-rr-${runId}-${suffix}`,
      displayName,
      email,
      username,
      `https://example.com/${suffix}.png`,
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return {
    id,
    name: displayName,
    email,
    username,
    token: signAuthToken({ sub: id, email }),
  };
}

describe("Message Replies & 7-Emoji Reactions API", () => {
  let userA: TestUser;
  let userB: TestUser;
  let outsider: TestUser;
  let conversationId = "";
  let httpServer: http.Server;
  let serverUrl = "";

  beforeAll(async () => {
    await initializeDatabaseSchema({ schema: "public" });
    userA = await createUser("a", "Alice Sender");
    userB = await createUser("b", "Bob Peer");
    outsider = await createUser("c", "Charlie Outsider");

    // Seed an accepted relationship & private conversation.
    const [u1, u2] = userA.id < userB.id ? [userA.id, userB.id] : [userB.id, userA.id];
    await pool.query(
      `INSERT INTO user_relationships (pair_key, user_one_id, user_two_id, status, initiator_id, accepted_at)
       VALUES ($1, $2, $3, 'accepted', $4, NOW())
       ON CONFLICT DO NOTHING`,
      [`${u1}:${u2}`, u1, u2, userA.id]
    );

    const convRes = await request(app)
      .post("/api/conversations")
      .set(auth(userA))
      .send({ participantId: userB.id });
    expect([200, 201]).toContain(convRes.status);
    conversationId = convRes.body.data.id;
    createdConversationIds.push(conversationId);

    httpServer = http.createServer(app);
    initializeSocketServer(httpServer);
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => {
        const addr = httpServer.address();
        if (addr && typeof addr === "object") {
          serverUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await flushMessageBatch();
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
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

  it("supports all 7 Unicode reactions, single-reaction switching, toggle removal, invalid rejection, and real-time sync between participants", async () => {
    const makeEnvelopes = (tag: string) => [
      { recipientUserId: userA.id, recipientDeviceId: 101, type: 3, body: `${tag}:a` },
      { recipientUserId: userB.id, recipientDeviceId: 201, type: 3, body: `${tag}:b` },
    ];

    const sent = await request(app)
      .post(`/api/conversations/${conversationId}/messages`)
      .set(auth(userA))
      .send({
        content: "[Encrypted message]",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 101,
        encryptedEnvelopes: makeEnvelopes("react"),
      });
    expect(sent.status).toBe(201);
    const messageId = sent.body.data.id;

    // Invalid emojis are rejected cleanly.
    const invalidRes = await request(app)
      .post(`/api/messages/${messageId}/reactions`)
      .set(auth(userA))
      .send({ emoji: "🔥" });
    expect(invalidRes.status).toBe(400);

    // Outsider cannot react.
    const forbidden = await request(app)
      .post(`/api/messages/${messageId}/reactions`)
      .set(auth(outsider))
      .send({ emoji: "❤️" });
    expect([403, 404]).toContain(forbidden.status);

    // Connect both participants via Socket.IO to verify live sync.
    const connectClient = (token: string): Promise<ClientSocket> =>
      new Promise((resolve, reject) => {
        const socket = createSocketClient(serverUrl, {
          transports: ["websocket"],
          extraHeaders: { Cookie: `${config.cookie.authName}=${token}` },
        });
        socket.on("connect", () => resolve(socket));
        socket.on("connect_error", reject);
      });

    const socketA = await connectClient(userA.token);
    const socketB = await connectClient(userB.token);
    socketA.emit("conversation:join", { conversationId });
    socketB.emit("conversation:join", { conversationId });
    await new Promise((r) => setTimeout(r, 150));

    // User A cycles through all 7 allowed reactions: each replaces previous rather than duplicating!
    for (const emoji of ALLOWED_MESSAGE_REACTIONS) {
      const res = await request(app)
        .post(`/api/messages/${messageId}/reactions`)
        .set(auth(userA))
        .send({ emoji });
      expect(res.status).toBe(200);
      expect(res.body.data.reactions).toHaveLength(1);
      expect(res.body.data.reactions[0]).toMatchObject({
        emoji,
        count: 1,
        reactedByMe: true,
        userIds: [userA.id],
      });
    }

    // Wait for socket event when User B reacts with ❤️ while User A currently has 👎.
    const peerEvent = new Promise<{
      messageId: string;
      reactions: Array<{ emoji: string; count: number; userIds: string[] }>;
    }>((resolve) => {
      socketA.once("message:reaction:updated", resolve);
    });

    const userBReact = await request(app)
      .post(`/api/messages/${messageId}/reactions`)
      .set(auth(userB))
      .send({ emoji: "❤️" });
    expect(userBReact.status).toBe(200);
    expect(userBReact.body.data.reactions).toHaveLength(2);

    const broadcasted = await peerEvent;
    expect(broadcasted.messageId).toBe(messageId);
    expect(broadcasted.reactions).toEqual(
      expect.arrayContaining([
        { emoji: "👎", count: 1, userIds: [userA.id] },
        { emoji: "❤️", count: 1, userIds: [userB.id] },
      ])
    );

    // User B switches to 👎 -> merges into same count=2 chip cleanly.
    const userBSwitch = await request(app)
      .post(`/api/messages/${messageId}/reactions`)
      .set(auth(userB))
      .send({ emoji: "👎" });
    expect(userBSwitch.status).toBe(200);
    expect(userBSwitch.body.data.reactions).toEqual([
      {
        emoji: "👎",
        count: 2,
        userIds: [userA.id, userB.id],
        reactedByMe: true,
      },
    ]);

    // Tapping the same active emoji again removes User A's reaction.
    const userARemove = await request(app)
      .post(`/api/messages/${messageId}/reactions`)
      .set(auth(userA))
      .send({ emoji: "👎" });
    expect(userARemove.status).toBe(200);
    expect(userARemove.body.data.reactions).toEqual([
      {
        emoji: "👎",
        count: 1,
        userIds: [userB.id],
        reactedByMe: false,
      },
    ]);

    // Concurrent requests from same user cannot create duplicate rows.
    await Promise.all([
      request(app).post(`/api/messages/${messageId}/reactions`).set(auth(userA)).send({ emoji: "😂" }),
      request(app).post(`/api/messages/${messageId}/reactions`).set(auth(userA)).send({ emoji: "😮" }),
      request(app).post(`/api/messages/${messageId}/reactions`).set(auth(userA)).send({ emoji: "😡" }),
    ]);

    const dbRows = await pool.query<{ emoji: string }>(
      `SELECT emoji FROM message_reactions WHERE message_id = $1 AND user_id = $2`,
      [messageId, userA.id]
    );
    expect(dbRows.rowCount).toBeLessThanOrEqual(1);

    socketA.disconnect();
    socketB.disconnect();
  });

  it("hydrates replyTo context for text, image, video, voice, pagination, and deleted originals", async () => {
    // Seed original messages across text, image, video, and voice directly so all attachment types are covered.
    const makeEnvelopes = (tag: string) => [
      { recipientUserId: userA.id, recipientDeviceId: 101, type: 3, body: `${tag}:a` },
      { recipientUserId: userB.id, recipientDeviceId: 201, type: 3, body: `${tag}:b` },
    ];

    const origText = await request(app)
      .post(`/api/conversations/${conversationId}/messages`)
      .set(auth(userB))
      .send({
        content: "[Encrypted message]",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 201,
        encryptedEnvelopes: makeEnvelopes("orig"),
      });
    expect(origText.status).toBe(201);
    const origTextId = origText.body.data.id;

    const imgMsgRes = await pool.query<{ id: string }>(
      `INSERT INTO messages (conversation_id, sender_id, content, message_type)
       VALUES ($1, $2, 'photo.jpg', 'image') RETURNING id`,
      [conversationId, userB.id]
    );
    const origImageId = imgMsgRes.rows[0].id;
    await pool.query(
      `INSERT INTO message_attachments (message_id, conversation_id, sender_id, file_name, mime_type, byte_size, attachment_data)
       VALUES ($1, $2, $3, 'sunset.jpg', 'image/jpeg', 2048, $4)`,
      [origImageId, conversationId, userB.id, Buffer.from("img")]
    );

    const vidMsgRes = await pool.query<{ id: string }>(
      `INSERT INTO messages (conversation_id, sender_id, content, message_type)
       VALUES ($1, $2, 'clip.mp4', 'file') RETURNING id`,
      [conversationId, userB.id]
    );
    const origVideoId = vidMsgRes.rows[0].id;
    await pool.query(
      `INSERT INTO message_attachments (message_id, conversation_id, sender_id, file_name, mime_type, byte_size, attachment_data)
       VALUES ($1, $2, $3, 'clip.mp4', 'video/mp4', 4096, $4)`,
      [origVideoId, conversationId, userB.id, Buffer.from("vid")]
    );

    const voiceMsgRes = await pool.query<{ id: string }>(
      `INSERT INTO messages (conversation_id, sender_id, content, message_type)
       VALUES ($1, $2, 'Voice message', 'voice') RETURNING id`,
      [conversationId, userB.id]
    );
    const origVoiceId = voiceMsgRes.rows[0].id;
    await pool.query(
      `INSERT INTO voice_messages (message_id, conversation_id, sender_id, mime_type, byte_size, duration_ms, waveform, audio_data)
       VALUES ($1, $2, $3, 'audio/mp4', 1024, 12000, '[]'::jsonb, $4)`,
      [origVoiceId, conversationId, userB.id, Buffer.from("aud")]
    );

    // Send replies referencing each type.
    const rText = await request(app)
      .post(`/api/conversations/${conversationId}/messages`)
      .set(auth(userA))
      .send({
        content: "[Encrypted message]",
        replyToId: origTextId,
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 101,
        encryptedEnvelopes: makeEnvelopes("rtext"),
      });
    expect(rText.status).toBe(201);
    expect(rText.body.data.replyTo).toMatchObject({
      id: origTextId,
      senderId: userB.id,
      senderName: "Bob Peer",
      messageType: "text",
      content: "[Encrypted message]",
      isUnavailable: false,
    });

    const rImg = await request(app)
      .post(`/api/conversations/${conversationId}/messages`)
      .set(auth(userA))
      .send({
        content: "[Encrypted message]",
        replyToId: origImageId,
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 101,
        encryptedEnvelopes: makeEnvelopes("rimg"),
      });
    expect(rImg.status).toBe(201);
    expect(rImg.body.data.replyTo).toMatchObject({
      id: origImageId,
      messageType: "image",
      attachment: { fileName: "sunset.jpg", mimeType: "image/jpeg" },
      isUnavailable: false,
    });

    const rVid = await request(app)
      .post(`/api/conversations/${conversationId}/messages`)
      .set(auth(userA))
      .send({
        content: "[Encrypted message]",
        replyToId: origVideoId,
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 101,
        encryptedEnvelopes: makeEnvelopes("rvid"),
      });
    expect(rVid.status).toBe(201);
    expect(rVid.body.data.replyTo?.attachment?.mimeType).toBe("video/mp4");

    const rVoice = await request(app)
      .post(`/api/conversations/${conversationId}/messages`)
      .set(auth(userA))
      .send({
        content: "[Encrypted message]",
        replyToId: origVoiceId,
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 101,
        encryptedEnvelopes: makeEnvelopes("rvoice"),
      });
    expect(rVoice.status).toBe(201);
    expect(rVoice.body.data.replyTo).toMatchObject({
      id: origVoiceId,
      messageType: "voice",
      voice: { durationMs: 12000, mimeType: "audio/mp4" },
      isUnavailable: false,
    });

    // Pagination resolves older replies too (fetch small limit page=1 & page=2).
    const page1 = await request(app)
      .get(`/api/conversations/${conversationId}/messages?page=1&limit=2`)
      .set(auth(userA));
    expect(page1.status).toBe(200);
    const page2 = await request(app)
      .get(`/api/conversations/${conversationId}/messages?page=2&limit=2`)
      .set(auth(userA));
    expect(page2.status).toBe(200);
    const rTextInPage = page2.body.data.find((m: { id: string }) => m.id === rText.body.data.id);
    expect(rTextInPage?.replyTo?.content).toBe("[Encrypted message]");

    // Soft-delete the original text message -> replyTo resolves safe unavailable state.
    const delRes = await request(app)
      .delete(`/api/messages/${origTextId}`)
      .set(auth(userB));
    expect(delRes.status).toBe(200);

    const afterDelete = await request(app)
      .get(`/api/conversations/${conversationId}/messages?page=2&limit=2`)
      .set(auth(userA));
    const updatedReply = afterDelete.body.data.find(
      (m: { id: string }) => m.id === rText.body.data.id
    );
    expect(updatedReply?.replyTo?.isUnavailable).toBe(true);
  });
});
