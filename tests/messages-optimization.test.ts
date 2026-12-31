import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config/database", () => {
  let queryCount = 0;
  let insertCount = 0;
  let createdAtCounter = 0;
  const insertedClientIds = new Set<string>();

  const reset = () => {
    queryCount = 0;
    insertCount = 0;
    createdAtCounter = 0;
    insertedClientIds.clear();
  };
  const getCount = () => queryCount;
  const getInsertCount = () => insertCount;

  const dispatch = (sql: string, params: unknown[]) => {
    queryCount++;
    const n = sql.replace(/\s+/g, " ").trim();

    // authorizeConversation: combined authz + snapshot (accepted private)
    if (n.includes("effective_status") && n.includes("JOIN conversation_participants cp")) {
      return {
        rows: [{
          role: "member",
          type: "private",
          disappearing_ttl_seconds: null,
          relationship_id: null,
          request_status: "accepted",
          request_initiator_id: null,
          effective_status: "accepted",
        }],
      };
    }

    // idempotency lookup by client_message_id (params: [conv, sender, clientMessageId])
    if (n.includes("client_message_id = $3")) {
      const clientMessageId = params[2] as string;
      if (insertedClientIds.has(clientMessageId)) {
        return {
          rows: [{
            id: `dedup-msg-${clientMessageId}`,
            conversation_id: params[0] as string,
            sender_id: params[1] as string,
            reply_to_id: null,
            content: "deduped",
            message_type: "text",
            expires_at: null,
            disappearing_ttl_seconds: null,
            first_read_at: null,
            read_completed_at: null,
            client_message_id: clientMessageId,
            is_encrypted: false,
            encryption_version: null,
            sender_device_id: null,
            encrypted_envelopes: null,
            created_at: new Date(),
            updated_at: new Date(),
            deleted_at: null,
            aggregated_status: "sent",
          }],
        };
      }
      return { rows: [] };
    }

    // INSERT INTO messages (bulk 22-column VALUES)
    if (n.startsWith("INSERT INTO messages")) {
      insertCount++;
      const rows: unknown[] = [];
      for (let i = 0; i < params.length; i += 22) {
        const id = params[i] as string;
        const clientMessageId = params[i + 11] as string | null;
        if (clientMessageId) {
          insertedClientIds.add(clientMessageId);
        }
        rows.push({
          id,
          conversation_id: params[i + 1] as string,
          sender_id: params[i + 2] as string,
          reply_to_id: params[i + 3] ?? null,
          content: params[i + 4] as string,
          message_type: params[i + 5] as string,
          expires_at: params[i + 6] ?? null,
          client_message_id: clientMessageId,
          disappearing_ttl_seconds: params[i + 12] ?? null,
          first_read_at: params[i + 13] ?? null,
          read_completed_at: params[i + 14] ?? null,
          is_encrypted: params[i + 7] === true,
          encryption_version: params[i + 8] as number | null,
          sender_device_id: params[i + 9] as number | null,
          encrypted_envelopes: params[i + 10] as string | null,
          created_at: params[i + 19] as Date,
          updated_at: params[i + 20] as Date,
          deleted_at: params[i + 21] ?? null,
          aggregated_status: "sent",
        });
      }
      return { rows, rowCount: rows.length };
    }

    // merged unhide + recipients + touch conversation
    if (n.includes("WITH unhidden") && n.includes("recipient_ids")) {
      return { rows: [{ recipient_ids: ["peer"], unhidden_ids: [], _touched: true }] };
    }

    // insert delivery statuses
    if (n.startsWith("INSERT INTO message_statuses")) {
      return { rows: [] };
    }

    // markMessageAsRead: initial select with participant join
    if (n.includes("LEFT JOIN conversation_participants cp") && n.includes("cp.user_id AS participant_id")) {
      return { rows: [{
        id: params[0] as string,
        conversation_id: "conv-1",
        sender_id: "alice",
        disappearing_ttl_seconds: null,
        participant_id: params[1] as string,
      }] };
    }

    // markMessageAsRead: aggregate
    if (n.includes("BOOL_AND")) {
      return { rows: [{ aggregated_status: "read" }] };
    }

    return { rows: [], rowCount: 0 };
  };

  return {
    query: vi.fn(async (sql: string, params: unknown[] = []) => dispatch(sql, params)),
    withTransaction: vi.fn(async (cb: any) => {
      const client = {
        query: vi.fn(async (sql: string, params: unknown[] = []) => dispatch(sql, params)),
      };
      return await cb(client);
    }),
    pool: {},
    resetDbQueryCount: reset,
    getDbQueryCount: getCount,
    getDbInsertCount: getInsertCount,
  };
});

vi.mock("../src/sockets/io", () => ({ getSocketIO: () => null }));
vi.mock("../src/sockets/presence", () => ({ isUserOnline: () => false }));
vi.mock("../src/modules/notifications/push.service", () => ({
  sendMessagePushNotification: vi.fn(async () => undefined),
}));

import { flushMessageBatch, messageBatcher } from "../src/modules/messages/message-batcher";
import { sendMessage, markMessageAsRead } from "../src/modules/messages/messages.service";
import * as databaseModule from "../src/config/database";

const db = databaseModule as {
  resetDbQueryCount: () => void;
  getDbQueryCount: () => number;
  getDbInsertCount: () => number;
};

describe("Message pipeline optimization (unit, query counts)", () => {
  beforeEach(() => {
    messageBatcher.resetForTests();
    db.resetDbQueryCount();
  });

  const encPayload = {
    content: "[Encrypted message]",
    isEncrypted: true as const,
    encryptionVersion: 1,
    senderDeviceId: 100001,
    encryptedEnvelopes: [
      { recipientUserId: "alice", recipientDeviceId: 100001, type: 9, body: "self-enc" },
      { recipientUserId: "bob", recipientDeviceId: 200001, type: 3, body: "peer-enc" },
    ],
  };

  it("sends a single text message in 3 DB round trips without immediate INSERT, then flushes in 1 bulk INSERT", async () => {
    const msg = await sendMessage("conv-1", "alice", {
      ...encPayload,
      clientMessageId: "cm-1",
    });
    expect(msg.content).toBe("[Encrypted message]");
    expect(msg.isEncrypted).toBe(true);
    expect(msg.id).toBeDefined();
    expect(db.getDbQueryCount()).toBe(3); // authz + idempotency + unhide/touch
    expect(db.getDbInsertCount()).toBe(0); // deferred to global batcher

    await flushMessageBatch();
    expect(db.getDbInsertCount()).toBe(1);
  });

  it("sends 10 rapidly in 30 round trips with 0 immediate inserts, then 1 bulk INSERT on flush", async () => {
    const createdAts: number[] = [];
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const m = await sendMessage("conv-1", "alice", {
        ...encPayload,
        clientMessageId: `cm-rapid-${i}`,
      });
      ids.push(m.id);
      createdAts.push(Date.parse(m.createdAt));
    }
    expect(db.getDbQueryCount()).toBe(30); // 10 x 3
    expect(db.getDbInsertCount()).toBe(0); // queued in RAM
    expect(new Set(ids).size).toBe(10); // distinct ids
    expect(createdAts).toEqual([...createdAts].sort((a, b) => a - b)); // strictly ordered

    await flushMessageBatch();
    expect(db.getDbInsertCount()).toBe(1); // single bulk INSERT for all 10
  });

  it("deduplicates a concurrent retry with same clientMessageId in RAM", async () => {
    await sendMessage("conv-1", "alice", { ...encPayload, clientMessageId: "cm-dedup" });
    const beforeInserts = db.getDbInsertCount();
    const beforeQueries = db.getDbQueryCount();

    const deduped = await sendMessage("conv-1", "alice", {
      ...encPayload,
      clientMessageId: "cm-dedup",
    });
    expect(deduped.deduped).toBe(true);
    expect(db.getDbInsertCount()).toBe(beforeInserts); // no new insert
    expect(db.getDbQueryCount()).toBe(beforeQueries + 1); // authz only; deduped in RAM
  });

  it("marks a single message as read in 4 round trips", async () => {
    const res = await markMessageAsRead("msg-1", "bob");
    expect(res.status).toBe("read");
    expect(db.getDbQueryCount()).toBe(4); // initial select + update status + update last_read + aggregate
  });
});
