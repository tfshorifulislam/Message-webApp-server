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

    // INSERT INTO messages (params: [conv, sender, replyTo, content, type, NULL, encrypted, encVer, devId, envelopes, clientMessageId, ttl])
    if (n.startsWith("INSERT INTO messages")) {
      insertCount++;
      const id = `msg-${++createdAtCounter}`;
      const now = new Date(Date.now() + createdAtCounter);
      insertedClientIds.add(params[9] as string);
      return {
        rows: [{
          id,
          conversation_id: params[0] as string,
          sender_id: params[1] as string,
          reply_to_id: params[2] ?? null,
          content: params[3] as string,
          message_type: params[4] as string,
          expires_at: null,
          client_message_id: params[9] ?? null,
          disappearing_ttl_seconds: params[10] ?? null,
          first_read_at: null,
          read_completed_at: null,
          is_encrypted: params[5] === true,
          encryption_version: params[6] as number | null,
          sender_device_id: params[7] as number | null,
          encrypted_envelopes: params[8] as string | null,
          created_at: now,
          updated_at: now,
          deleted_at: null,
          aggregated_status: "sent",
        }],
      };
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

import { sendMessage, markMessageAsRead } from "../src/modules/messages/messages.service";
import * as databaseModule from "../src/config/database";

const db = databaseModule as {
  resetDbQueryCount: () => void;
  getDbQueryCount: () => number;
  getDbInsertCount: () => number;
};

describe("Message pipeline optimization (unit, query counts)", () => {
  beforeEach(() => {
    db.resetDbQueryCount();
  });

  it("sends a single text message in exactly 5 DB round trips", async () => {
    const msg = await sendMessage("conv-1", "alice", {
      content: "hello",
      clientMessageId: "cm-1",
    });
    expect(msg.content).toBe("hello");
    expect(msg.id).toBeDefined();
    expect(db.getDbQueryCount()).toBe(5); // authz + idempotency + insert + unhide/touch + statuses
    expect(db.getDbInsertCount()).toBe(1);
  });

  it("sends 10 rapidly in 50 round trips with distinct ordered ids", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const m = await sendMessage("conv-1", "alice", {
        content: `msg-${i}`,
        clientMessageId: `cm-rapid-${i}`,
      });
      ids.push(m.id);
    }
    expect(db.getDbQueryCount()).toBe(50); // 10 x 5
    expect(db.getDbInsertCount()).toBe(10);
    expect(new Set(ids).size).toBe(10); // distinct ids
    expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))); // created_at-ordered
  });

  it("deduplicates a concurrent retry with same clientMessageId", async () => {
    await sendMessage("conv-1", "alice", { content: "once", clientMessageId: "cm-dedup" });
    const beforeInserts = db.getDbInsertCount();
    const beforeQueries = db.getDbQueryCount();

    const deduped = await sendMessage("conv-1", "alice", {
      content: "once-retry",
      clientMessageId: "cm-dedup",
    });
    expect(deduped.deduped).toBe(true);
    expect(db.getDbInsertCount()).toBe(beforeInserts); // no new insert
    expect(db.getDbQueryCount()).toBe(beforeQueries + 2); // authz + idempotency only
  });

  it("marks a single message as read in 4 round trips", async () => {
    const res = await markMessageAsRead("msg-1", "bob");
    expect(res.status).toBe("read");
    expect(db.getDbQueryCount()).toBe(4); // initial select + update status + update last_read + aggregate
  });
});
