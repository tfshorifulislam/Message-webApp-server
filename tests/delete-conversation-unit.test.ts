import { beforeEach, describe, expect, it, vi } from "vitest";

const executedQueries: Array<{ sql: string; params: unknown[] }> = [];
const emittedEvents: Array<{ room: string; event: string; payload: unknown }> = [];
const roomsLeft: string[] = [];

const mockParticipantCheckRows = new Map<
  string,
  Array<{ role: string; type: string }>
>();
let activeCountRemaining = 1;

vi.mock("../src/config/database", () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    if (
      sql.includes("FROM conversation_participants cp") &&
      sql.includes("JOIN conversations c")
    ) {
      const key = `${params[0]}:${params[1]}`;
      return { rows: mockParticipantCheckRows.get(key) ?? [] };
    }
    return { rows: [], rowCount: 0 };
  }),
  withTransaction: vi.fn(
    async (
      cb: (client: {
        query: (
          sql: string,
          params?: unknown[]
        ) => Promise<{ rows: unknown[] }>;
      }) => Promise<unknown>
    ) => {
      const client = {
        query: async (sql: string, params: unknown[] = []) => {
          const normalized = sql.replace(/\s+/g, " ").trim();
          executedQueries.push({ sql: normalized, params });
          if (normalized.includes("AS active_count")) {
            return { rows: [{ active_count: activeCountRemaining }] };
          }
          if (normalized.startsWith("SELECT user_id FROM conversation_participants")) {
            return { rows: [{ user_id: "user-a" }, { user_id: "user-b" }] };
          }
          return { rows: [] };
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
    in: (room: string) => ({
      socketsLeave: (targetRoom: string) => {
        roomsLeft.push(`${room}->${targetRoom}`);
      },
    }),
  }),
}));

vi.mock("../src/sockets/presence", () => ({
  isUserOnline: () => false,
}));

const { mockDeleteCloudinaryAsset } = vi.hoisted(() => ({
  mockDeleteCloudinaryAsset: vi.fn(async () => {}),
}));

vi.mock("../src/modules/messages/cloudinary.service", () => ({
  deleteCloudinaryAsset: mockDeleteCloudinaryAsset,
}));

import {
  deleteConversationForUser,
  registerConversationCleanupHook,
} from "../src/modules/conversations/conversations.service";
import { messageBatcher } from "../src/modules/messages/message-batcher";

describe("deleteConversationForUser (per-user history & relationship preservation)", () => {
  beforeEach(() => {
    executedQueries.length = 0;
    emittedEvents.length = 0;
    roomsLeft.length = 0;
    mockParticipantCheckRows.clear();
    activeCountRemaining = 1;
    mockDeleteCloudinaryAsset.mockClear();
    messageBatcher.resetForTests();
  });

  it("rejects non-participants before executing any mutation queries", async () => {
    await expect(
      deleteConversationForUser("conv-1", "outsider")
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(executedQueries).toHaveLength(0);
  });

  it("permanently deletes 1-to-1 (private) conversation messages and records for both participants while preserving user_relationships", async () => {
    mockParticipantCheckRows.set("conv-target:user-a", [
      { role: "member", type: "private" },
    ]);

    const cleaned: string[] = [];
    registerConversationCleanupHook((id) => cleaned.push(id));

    await deleteConversationForUser("conv-target", "user-a");

    expect(
      executedQueries.some((q) => q.sql.includes("DELETE FROM user_relationships"))
    ).toBe(false);
    expect(
      executedQueries.some((q) => q.sql === "DELETE FROM messages WHERE conversation_id = $1")
    ).toBe(true);
    expect(
      executedQueries.some((q) => q.sql === "DELETE FROM calls WHERE conversation_id = $1")
    ).toBe(true);
    expect(
      executedQueries.some((q) => q.sql === "DELETE FROM conversation_participants WHERE conversation_id = $1")
    ).toBe(true);
    expect(
      executedQueries.some((q) => q.sql === "DELETE FROM conversations WHERE id = $1")
    ).toBe(true);
    expect(cleaned).toEqual(["conv-target"]);

    // Both participants are notified and leave the conversation room
    expect(emittedEvents).toEqual([
      {
        room: "user:user-a",
        event: "conversation:deleted",
        payload: { conversationId: "conv-target", deletedBy: "user-a" },
      },
      {
        room: "user:user-b",
        event: "conversation:deleted",
        payload: { conversationId: "conv-target", deletedBy: "user-a" },
      },
    ]);
    expect(roomsLeft).toEqual([
      "user:user-a->conversation:conv-target",
      "user:user-b->conversation:conv-target",
    ]);
  });

  it("for group conversations, /for-me deletes only the user's history/unread state without deleting other members' messages", async () => {
    mockParticipantCheckRows.set("conv-group:user-a", [
      { role: "member", type: "group" },
    ]);
    activeCountRemaining = 1; // other members still have conversation active

    await deleteConversationForUser("conv-group", "user-a");

    expect(
      executedQueries.some((q) => q.sql.includes("DELETE FROM user_relationships"))
    ).toBe(false);
    expect(
      executedQueries.some((q) => q.sql.includes("DELETE FROM messages"))
    ).toBe(false);
    expect(
      executedQueries.some((q) => q.sql.includes("DELETE FROM conversations"))
    ).toBe(false);

    expect(
      executedQueries.some(
        (q) =>
          q.sql.startsWith("DELETE FROM message_statuses") &&
          q.params[0] === "user-a" &&
          q.params[1] === "conv-group"
      )
    ).toBe(true);
    expect(
      executedQueries.some(
        (q) =>
          q.sql.includes("SET is_hidden = TRUE") &&
          q.sql.includes("history_cleared_at = NOW()") &&
          q.params[0] === "conv-group" &&
          q.params[1] === "user-a"
      )
    ).toBe(true);

    // Only user-a leaves the room; other members are untouched
    expect(emittedEvents).toEqual([]);
    expect(roomsLeft).toEqual(["user:user-a->conversation:conv-group"]);
  });

  it("cleans up group conversation records when all participants have deleted it", async () => {
    mockParticipantCheckRows.set("conv-target:user-b", [
      { role: "member", type: "group" },
    ]);
    activeCountRemaining = 0;

    const cleaned: string[] = [];
    registerConversationCleanupHook((id) => cleaned.push(id));

    await deleteConversationForUser("conv-target", "user-b");

    expect(
      executedQueries.some((q) => q.sql.includes("DELETE FROM user_relationships"))
    ).toBe(false);
    expect(
      executedQueries.some((q) => q.sql === "DELETE FROM messages WHERE conversation_id = $1")
    ).toBe(true);
    expect(
      executedQueries.some((q) => q.sql === "DELETE FROM calls WHERE conversation_id = $1")
    ).toBe(true);
    expect(
      executedQueries.some((q) => q.sql === "DELETE FROM conversations WHERE id = $1")
    ).toBe(true);
    expect(cleaned).toEqual(["conv-target"]);
  });

  it("destroys queued message attachment assets in messageBatcher when a 1-to-1 conversation is deleted", async () => {
    mockParticipantCheckRows.set("conv-queued:user-a", [
      { role: "member", type: "private" },
    ]);

    messageBatcher.enqueue({
      conversationId: "conv-queued",
      senderId: "user-a",
      replyToId: null,
      content: "[Encrypted attachment]",
      messageType: "image",
      expiresAt: null,
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 101,
      encryptedEnvelopes: [
        { recipientUserId: "user-b", recipientDeviceId: 201, type: 3, body: "enc" },
      ],
      clientMessageId: null,
      disappearingTtlSeconds: null,
      attachment: {
        id: "att-1",
        fileName: "photo.jpg",
        mimeType: "image/jpeg",
        byteSize: 1234,
        cloudinaryPublicId: "chat_attachments/conv-queued/att-1",
        cloudinaryUrl: "https://res.cloudinary.com/demo/image/authenticated/att-1",
        cloudinaryResourceType: "image",
      },
      recipientStatuses: [{ userId: "user-b", status: "sent" }],
    });

    await deleteConversationForUser("conv-queued", "user-a");

    expect(messageBatcher.getForConversation("conv-queued")).toHaveLength(0);
    expect(messageBatcher.isConversationDeleted("conv-queued")).toBe(true);
    expect(mockDeleteCloudinaryAsset).toHaveBeenCalledWith(
      "chat_attachments/conv-queued/att-1",
      "image",
      "authenticated"
    );
  });
});
