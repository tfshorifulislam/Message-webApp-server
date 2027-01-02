import fs from "fs";
import path from "path";
import crypto from "crypto";
import { afterAll, describe, expect, it } from "vitest";
import { closeDatabasePool, pool } from "../src/config/database";
import { flushMessageBatchOnShutdown } from "../src/modules/messages/message-batcher";
import { sendMessage } from "../src/modules/messages/messages.service";

describe("Messages concurrent send deadlock regression", () => {
  const createdUserIds: string[] = [];
  const createdConversationIds: string[] = [];

  afterAll(async () => {
    await flushMessageBatchOnShutdown(5000);
    if (createdConversationIds.length > 0) {
      await pool.query("DELETE FROM messages WHERE conversation_id = ANY($1::uuid[])", [
        createdConversationIds,
      ]);
      await pool.query(
        "DELETE FROM conversation_participants WHERE conversation_id = ANY($1::uuid[])",
        [createdConversationIds]
      );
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

  it("does not acquire FOR SHARE OF c before UPDATE conversations in messages.service.ts", () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), "src", "modules", "messages", "messages.service.ts"),
      "utf8"
    );
    const authzStart = source.indexOf("async function authorizeConversation(");
    const authzEnd = source.indexOf("async function enforceRequestQuota(");
    const authzBlock = source.slice(authzStart, authzEnd);
    expect(authzBlock).not.toMatch(/FOR\s+SHARE\s+OF\s+c/i);
  });

  it("handles 20 concurrent sends to the same group conversation without PostgreSQL 40P01 deadlocks", async () => {
    const runId = Date.now().toString();
    const senderCount = 10;
    for (let i = 0; i < senderCount; i++) {
      const res = await pool.query<{ id: string }>(
        `INSERT INTO users (google_id, name, email, username, is_active)
         VALUES ($1, $2, $3, $4, TRUE)
         RETURNING id`,
        [
          `dl-google-${runId}-${i}`,
          `Deadlock Test ${i}`,
          `dl_${runId}_${i}@example.com`,
          `dl${runId}${i}`.slice(0, 50),
        ]
      );
      createdUserIds.push(res.rows[0].id);
    }

    const convRes = await pool.query<{ id: string }>(
      `INSERT INTO conversations (type, name, created_by, request_status)
       VALUES ('group', $1, $2, 'accepted')
       RETURNING id`,
      [`dl-group-${runId}`, createdUserIds[0]]
    );
    const conversationId = convRes.rows[0].id;
    createdConversationIds.push(conversationId);

    const placeholders = createdUserIds
      .map((_, idx) => `($1, $${idx + 2}, 'member', TRUE)`)
      .join(", ");
    await pool.query(
      `INSERT INTO conversation_participants (conversation_id, user_id, role, is_hidden)
       VALUES ${placeholders}`,
      [conversationId, ...createdUserIds]
    );

    const sends = Array.from({ length: 20 }, (_, i) => {
      const senderId = createdUserIds[i % senderCount];
      const recipientId = createdUserIds[(i + 1) % senderCount];
      return sendMessage(conversationId, senderId, {
        content: `concurrent-${i}`,
        messageType: "text",
        isEncrypted: true,
        senderDeviceId: 1,
        encryptedEnvelopes: [
          {
            recipientUserId: recipientId,
            recipientDeviceId: 1,
            type: 1,
            body: `cipher-${i}`,
          },
        ],
        clientMessageId: crypto.randomUUID(),
      });
    });

    const results = await Promise.all(sends);
    expect(results).toHaveLength(20);
    for (const r of results) {
      expect(r.conversationId).toBe(conversationId);
    }
  });
});
