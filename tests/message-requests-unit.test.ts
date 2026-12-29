import { beforeEach, describe, expect, it, vi } from "vitest";

type MockRelationship = {
  id: string;
  pair_key: string;
  status: "pending" | "accepted" | "blocked";
  initiator_id: string;
  blocked_by: string | null;
  pending_message_count: number;
  pending_char_count: number;
};

type MockConversation = {
  id: string;
  type: "private" | "group";
  relationship_id: string | null;
  request_status: "pending" | "accepted" | "rejected";
  request_initiator_id: string | null;
};

type MockMessage = {
  id: string;
  conversation_id: string;
  sender_id: string;
  content: string;
};

const relationships = new Map<string, MockRelationship>();
const conversations = new Map<string, MockConversation>();
const participants = new Map<
  string,
  Array<{ user_id: string; role: "admin" | "member"; is_hidden: boolean }>
>();
const messages: MockMessage[] = [];
const emittedEvents: Array<{ room: string; event: string; payload: unknown }> = [];

vi.mock("../src/config/database", () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    if (
      sql.includes("FROM conversation_participants cp") &&
      sql.includes("JOIN conversations c")
    ) {
      const [convId, userId] = params as [string, string];
      const conv = conversations.get(convId);
      const member = (participants.get(convId) ?? []).find(
        (p) => p.user_id === userId
      );
      return { rows: conv && member ? [{ role: member.role, type: conv.type }] : [] };
    }
    if (
      sql.includes("FROM messages") &&
      sql.includes("WHERE id = $1")
    ) {
      const msg = messages.find((m) => m.id === params[0]);
      return { rows: msg ? [{ ...msg, deleted_at: null, message_type: "text" }] : [] };
    }
    if (
      sql.includes("SELECT user_id FROM conversation_participants WHERE conversation_id = $1")
    ) {
      const members = participants.get(String(params[0])) ?? [];
      return { rows: members.map((m) => ({ user_id: m.user_id })) };
    }
    return { rows: [], rowCount: 0 };
  }),
  withTransaction: vi.fn(
    async (
      cb: (client: {
        query: (
          sql: string,
          params?: unknown[]
        ) => Promise<{ rows: unknown[]; rowCount?: number }>;
      }) => Promise<unknown>
    ) => {
const client = {
        query: async (sql: string, params: unknown[] = []) => {
          const normalized = sql.replace(/\s+/g, " ").trim();

          // authorizeConversation (combined authz + snapshot)
          if (normalized.includes("effective_status") && normalized.includes("JOIN conversation_participants cp")) {
            const [convId, userId] = params as [string, string];
            const conv = conversations.get(convId);
            const member = (participants.get(convId) ?? []).find((p) => p.user_id === userId);
            if (!conv || !member) return { rows: [] };
            const rel = conv.relationship_id ? relationships.get(conv.relationship_id) : undefined;
            const effectiveStatus = rel
              ? rel.status
              : conv.request_status === "rejected"
                ? "blocked"
                : conv.request_status;
            return {
              rows: [{
                role: member.role,
                type: conv.type,
                disappearing_ttl_seconds: (conv as any).disappearing_ttl_seconds ?? null,
                relationship_id: conv.relationship_id,
                request_status: conv.request_status,
                request_initiator_id: conv.request_initiator_id,
                effective_status: effectiveStatus,
              }],
            };
          }

          // merged unhide + recipients + conversation updated_at
          if (normalized.includes("recipient_ids") && normalized.includes("WITH unhidden")) {
            const [convId, senderId] = params as [string, string];
            return {
              rows: [{
                recipient_ids: (participants.get(convId) ?? [])
                  .filter((p) => p.user_id !== senderId)
                  .map((p) => p.user_id),
                unhidden_ids: [],
                _touched: true,
              }],
            };
          }

          if (normalized.includes("FROM conversations") && normalized.includes("FOR UPDATE")) {
            const conv = conversations.get(String(params[0]));
            return { rows: conv ? [conv] : [] };
          }
          if (normalized.includes("FROM user_relationships") && normalized.includes("FOR UPDATE")) {
            const rel = relationships.get(String(params[0]));
            return { rows: rel ? [rel] : [] };
          }
          if (normalized.startsWith("UPDATE user_relationships SET pending_message_count")) {
            const [addMsgs, addChars, relId] = params as [number, number, string];
            const rel = relationships.get(relId);
            if (rel) {
              rel.pending_message_count = Math.max(0, rel.pending_message_count + addMsgs);
              rel.pending_char_count = Math.max(0, rel.pending_char_count + addChars);
            }
            return { rows: [] };
          }
          if (normalized.startsWith("UPDATE user_relationships SET status = 'accepted'")) {
            const rel = relationships.get(String(params[0]));
            if (rel) {
              rel.status = "accepted";
              rel.blocked_by = null;
            }
            return { rows: [] };
          }
          if (normalized.startsWith("UPDATE user_relationships SET status = 'blocked'")) {
            const [blockedBy, relId] = params as [string, string];
            const rel = relationships.get(relId);
            if (rel) {
              rel.status = "blocked";
              rel.blocked_by = blockedBy;
            }
            return { rows: [] };
          }
          if (normalized.startsWith("INSERT INTO messages")) {
            const rows: unknown[] = [];
            for (let i = 0; i < params.length; i += 22) {
              const id = params[i] as string;
              const convId = params[i + 1] as string;
              const senderId = params[i + 2] as string;
              const replyToId = params[i + 3] as string | null;
              const content = params[i + 4] as string;
              const messageType = params[i + 5] as "text";
              const createdAt = (params[i + 19] as Date) ?? new Date();
              const updatedAt = (params[i + 20] as Date) ?? createdAt;
              messages.push({ id, conversation_id: convId, sender_id: senderId, content });
              rows.push({
                id,
                conversation_id: convId,
                sender_id: senderId,
                reply_to_id: replyToId,
                content,
                message_type: messageType,
                created_at: createdAt,
                updated_at: updatedAt,
                deleted_at: null,
                aggregated_status: "sent",
              });
            }
            return { rows, rowCount: rows.length };
          }
          if (normalized.startsWith("UPDATE messages") && normalized.includes("SET content = $1")) {
            const [content, msgId] = params as [string, string];
            const target = messages.find((m) => m.id === msgId)!;
            target.content = content;
            const now = new Date();
            return {
              rows: [
                {
                  id: target.id,
                  conversation_id: target.conversation_id,
                  sender_id: target.sender_id,
                  reply_to_id: null,
                  content: target.content,
                  message_type: "text",
                  created_at: now,
                  updated_at: now,
                  deleted_at: null,
                  aggregated_status: "sent",
                },
              ],
            };
          }
          if (normalized.startsWith("UPDATE conversation_participants SET is_hidden = FALSE")) {
            return { rows: [] };
          }
          if (normalized.includes("WHERE conversation_id = $1 AND user_id != $2")) {
            const [convId, senderId] = params as [string, string];
            return {
              rows: (participants.get(convId) ?? [])
                .filter((p) => p.user_id !== senderId)
                .map((p) => ({ user_id: p.user_id })),
            };
          }
          if (normalized.includes("SELECT user_id FROM conversation_participants WHERE conversation_id = $1")) {
            return {
              rows: (participants.get(String(params[0])) ?? []).map((p) => ({
                user_id: p.user_id,
              })),
            };
          }
          if (normalized.startsWith("UPDATE conversations") && normalized.includes("SET request_status = $1")) {
            const [status, convId] = params as ["accepted" | "rejected", string];
            const conv = conversations.get(convId);
            if (conv) conv.request_status = status;
            return { rows: [] };
          }
          return { rows: [], rowCount: 1 };
        },
      };
      return cb(client);
    }
  ),
}));

vi.mock("../src/sockets/io", () => ({
  getSocketIO: () => ({
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => {
        emittedEvents.push({ room, event, payload });
      },
    }),
    in: () => ({
      socketsJoin: () => {},
      socketsLeave: () => {},
    }),
  }),
}));

vi.mock("../src/sockets/presence", () => ({
  isUserOnline: () => false,
}));

import { flushMessageBatch, messageBatcher } from "../src/modules/messages/message-batcher";
import { editMessage, sendMessage } from "../src/modules/messages/messages.service";
import { rejectMessageRequest } from "../src/modules/conversations/conversations.service";

describe("Persistent Relationship & Message Request Limits (unit)", () => {
  beforeEach(() => {
    messageBatcher.resetForTests();
    relationships.clear();
    conversations.clear();
    participants.clear();
    messages.length = 0;
    emittedEvents.length = 0;

    relationships.set("rel-1", {
      id: "rel-1",
      pair_key: "user-a:user-b",
      status: "pending",
      initiator_id: "user-a",
      blocked_by: null,
      pending_message_count: 0,
      pending_char_count: 0,
    });
    conversations.set("conv-req", {
      id: "conv-req",
      type: "private",
      relationship_id: "rel-1",
      request_status: "pending",
      request_initiator_id: "user-a",
    });
    participants.set("conv-req", [
      { user_id: "user-a", role: "member", is_hidden: false },
      { user_id: "user-b", role: "member", is_hidden: false },
    ]);
  });

  it("enforces max 3 messages for pending relationship", async () => {
    await sendMessage("conv-req", "user-a", { content: "Hi" });
    await sendMessage("conv-req", "user-a", { content: "Are" });
    await sendMessage("conv-req", "user-a", { content: "You?" });

    expect(relationships.get("rel-1")!.pending_message_count).toBe(3);

    await expect(
      sendMessage("conv-req", "user-a", { content: "4th" })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "MESSAGE_REQUEST_LIMIT_REACHED",
    });
  });

  it("enforces combined 50-character total on pending relationship across sends & edits", async () => {
    const first = await sendMessage("conv-req", "user-a", {
      content: "a".repeat(30),
    });
    await sendMessage("conv-req", "user-a", { content: "b".repeat(15) });

    await expect(
      sendMessage("conv-req", "user-a", { content: "cccccc" })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "MESSAGE_REQUEST_CHAR_LIMIT_REACHED",
    });

    await expect(
      editMessage(first.id, "user-a", "a".repeat(40))
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "MESSAGE_REQUEST_CHAR_LIMIT_REACHED",
    });

    await expect(
      sendMessage("conv-req", "user-a", { content: "ccccc" })
    ).resolves.toMatchObject({ content: "ccccc" });
    expect(relationships.get("rel-1")!.pending_char_count).toBe(50);
  });

  it("blocks receiver before accept and lifts all restrictions once relationship is accepted", async () => {
    await sendMessage("conv-req", "user-a", { content: "Hey there!" });

    await expect(
      sendMessage("conv-req", "user-b", { content: "Hello" })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "MESSAGE_REQUEST_PENDING_ACCEPTANCE",
    });

    relationships.get("rel-1")!.status = "accepted";

    await expect(
      sendMessage("conv-req", "user-b", { content: "x".repeat(120) })
    ).resolves.toMatchObject({ senderId: "user-b" });

    for (let i = 0; i < 4; i++) {
      await sendMessage("conv-req", "user-a", { content: "y".repeat(80) });
    }
    await flushMessageBatch();
    expect(messages.length).toBe(6);
  });

  it("transitions relationship to blocked on reject and blocks further messages", async () => {
    await expect(
      rejectMessageRequest("conv-req", "user-a")
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "FORBIDDEN_REQUEST_ACTION",
    });

    await rejectMessageRequest("conv-req", "user-b");
    expect(relationships.get("rel-1")!.status).toBe("blocked");
    expect(relationships.get("rel-1")!.blocked_by).toBe("user-b");

    await expect(
      sendMessage("conv-req", "user-a", { content: "Please" })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "RELATIONSHIP_BLOCKED",
    });
  });
});
