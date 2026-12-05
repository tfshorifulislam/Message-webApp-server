import { beforeEach, describe, expect, it, vi } from "vitest";

type MockConversation = {
  id: string;
  type: "private" | "group";
  request_status: "pending" | "accepted" | "rejected";
  request_initiator_id: string | null;
};

type MockMessage = {
  id: string;
  conversation_id: string;
  sender_id: string;
  content: string;
};

const conversations = new Map<string, MockConversation>();
const participants = new Map<string, Array<{ user_id: string; role: "admin" | "member"; is_hidden: boolean }>>();
const messages: MockMessage[] = [];
const emittedEvents: Array<{ room: string; event: string; payload: unknown }> = [];

vi.mock("../src/config/database", () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("FROM conversation_participants cp") && sql.includes("JOIN conversations c")) {
      const [convId, userId] = params as [string, string];
      const conv = conversations.get(convId);
      const member = (participants.get(convId) ?? []).find((p) => p.user_id === userId);
      return { rows: conv && member ? [{ role: member.role, type: conv.type }] : [] };
    }
    if (sql.includes("SELECT id, conversation_id, sender_id, content, deleted_at FROM messages")) {
      const msg = messages.find((m) => m.id === params[0]);
      return { rows: msg ? [{ ...msg, deleted_at: null }] : [] };
    }
    if (sql.includes("SELECT user_id FROM conversation_participants WHERE conversation_id = $1")) {
      const members = participants.get(String(params[0])) ?? [];
      return { rows: members.map((m) => ({ user_id: m.user_id })) };
    }
    return { rows: [], rowCount: 0 };
  }),
  withTransaction: vi.fn(async (cb: (client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount?: number }> }) => Promise<unknown>) => {
    const client = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes("FROM conversations") && sql.includes("FOR UPDATE")) {
          const conv = conversations.get(String(params[0]));
          return { rows: conv ? [conv] : [] };
        }
        if (sql.includes("COUNT(*)::int AS message_count") && sql.includes("FROM messages")) {
          const [convId, senderId] = params as [string, string];
          const matching = messages.filter(
            (m) => m.conversation_id === convId && m.sender_id === senderId
          );
          const total_chars = matching.reduce(
            (sum, m) => sum + [...m.content].length,
            0
          );
          return { rows: [{ message_count: matching.length, total_chars }] };
        }
        if (sql.startsWith("INSERT INTO messages")) {
          const [convId, senderId, replyToId, content, messageType] = params as [
            string,
            string,
            string | null,
            string,
            "text",
          ];
          const id = `msg-${messages.length + 1}`;
          messages.push({ id, conversation_id: convId, sender_id: senderId, content });
          const now = new Date();
          return {
            rows: [
              {
                id,
                conversation_id: convId,
                sender_id: senderId,
                reply_to_id: replyToId,
                content,
                message_type: messageType,
                created_at: now,
                updated_at: now,
                deleted_at: null,
                aggregated_status: "sent",
              },
            ],
          };
        }
        if (sql.startsWith("UPDATE messages") && sql.includes("SET content = $1")) {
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
        if (sql.includes("SELECT user_id FROM conversation_participants WHERE conversation_id = $1 AND user_id != $2")) {
          const [convId, senderId] = params as [string, string];
          return {
            rows: (participants.get(convId) ?? [])
              .filter((p) => p.user_id !== senderId)
              .map((p) => ({ user_id: p.user_id })),
          };
        }
        if (sql.includes("SELECT user_id FROM conversation_participants WHERE conversation_id = $1")) {
          return {
            rows: (participants.get(String(params[0])) ?? []).map((p) => ({
              user_id: p.user_id,
            })),
          };
        }
        if (sql.startsWith("UPDATE conversations") && sql.includes("SET request_status = $1")) {
          const [status, convId] = params as ["accepted" | "rejected", string];
          const conv = conversations.get(convId);
          if (conv) conv.request_status = status;
          return { rows: [] };
        }
        if (sql.startsWith("UPDATE conversation_participants")) {
          return { rows: [] };
        }
        return { rows: [], rowCount: 1 };
      },
    };
    return cb(client);
  }),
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

import { editMessage, sendMessage } from "../src/modules/messages/messages.service";
import { rejectMessageRequest } from "../src/modules/conversations/conversations.service";

describe("Message Request limits & transitions (unit)", () => {
  beforeEach(() => {
    conversations.clear();
    participants.clear();
    messages.length = 0;
    emittedEvents.length = 0;

    conversations.set("conv-req", {
      id: "conv-req",
      type: "private",
      request_status: "pending",
      request_initiator_id: "user-a",
    });
    participants.set("conv-req", [
      { user_id: "user-a", role: "member", is_hidden: false },
      { user_id: "user-b", role: "member", is_hidden: false },
    ]);
  });

  it("enforces max 3 messages before acceptance", async () => {
    await sendMessage("conv-req", "user-a", { content: "Hi" });
    await sendMessage("conv-req", "user-a", { content: "Are" });
    await sendMessage("conv-req", "user-a", { content: "You?" });

    await expect(
      sendMessage("conv-req", "user-a", { content: "4th" })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "MESSAGE_REQUEST_LIMIT_REACHED",
    });
  });

  it("enforces combined 50-character total across messages and edits", async () => {
    const first = await sendMessage("conv-req", "user-a", {
      content: "a".repeat(30),
    });
    await sendMessage("conv-req", "user-a", { content: "b".repeat(15) }); // 45 total

    // 45 + 6 = 51 -> blocked
    await expect(
      sendMessage("conv-req", "user-a", { content: "cccccc" })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "MESSAGE_REQUEST_CHAR_LIMIT_REACHED",
    });

    // Editing first message beyond combined 50 chars -> blocked
    await expect(
      editMessage(first.id, "user-a", "a".repeat(40))
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "MESSAGE_REQUEST_CHAR_LIMIT_REACHED",
    });

    // 45 + 5 = 50 -> allowed
    await expect(
      sendMessage("conv-req", "user-a", { content: "ccccc" })
    ).resolves.toMatchObject({ content: "ccccc" });
  });

  it("blocks receiver from replying before accepting, and lifts limits once accepted", async () => {
    await sendMessage("conv-req", "user-a", { content: "Hey there!" });

    await expect(
      sendMessage("conv-req", "user-b", { content: "Hello" })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "MESSAGE_REQUEST_PENDING_ACCEPTANCE",
    });

    // Once accepted, both users can send arbitrarily long & many messages
    conversations.get("conv-req")!.request_status = "accepted";

    await expect(
      sendMessage("conv-req", "user-b", { content: "x".repeat(120) })
    ).resolves.toMatchObject({ senderId: "user-b" });

    for (let i = 0; i < 4; i++) {
      await sendMessage("conv-req", "user-a", { content: "y".repeat(80) });
    }
    expect(messages.length).toBe(6);
  });

  it("blocks initiator from accepting/rejecting own request and blocks sending after reject", async () => {
    await expect(
      rejectMessageRequest("conv-req", "user-a")
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "FORBIDDEN_REQUEST_ACTION",
    });

    await rejectMessageRequest("conv-req", "user-b");
    expect(conversations.get("conv-req")!.request_status).toBe("rejected");

    await expect(
      sendMessage("conv-req", "user-a", { content: "Please" })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "MESSAGE_REQUEST_REJECTED",
    });
  });
});
