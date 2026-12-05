import { beforeEach, describe, expect, it, vi } from "vitest";

const executedQueries: Array<{ sql: string; params: unknown[] }> = [];
const emittedEvents: Array<{ room: string; event: string; payload: unknown }> = [];
const roomsLeft: string[] = [];

const mockParticipantCheckRows = new Map<string, Array<{ role: string; type: string }>>();
const mockParticipantsByConv = new Map<string, string[]>();

vi.mock("../src/config/database", () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("FROM conversation_participants cp") && sql.includes("JOIN conversations c")) {
      const key = `${params[0]}:${params[1]}`;
      return { rows: mockParticipantCheckRows.get(key) ?? [] };
    }
    return { rows: [], rowCount: 0 };
  }),
  withTransaction: vi.fn(async (cb: (client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }) => Promise<unknown>) => {
    const client = {
      query: async (sql: string, params: unknown[] = []) => {
        executedQueries.push({ sql: sql.replace(/\s+/g, " ").trim(), params });
        if (sql.startsWith("SELECT user_id FROM conversation_participants")) {
          const ids = mockParticipantsByConv.get(String(params[0])) ?? [];
          return { rows: ids.map((user_id) => ({ user_id })) };
        }
        return { rows: [] };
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

import {
  deleteConversationForUser,
  registerConversationCleanupHook,
} from "../src/modules/conversations/conversations.service";

describe("deleteConversationForUser (unit)", () => {
  beforeEach(() => {
    executedQueries.length = 0;
    emittedEvents.length = 0;
    roomsLeft.length = 0;
    mockParticipantCheckRows.clear();
    mockParticipantsByConv.clear();
  });

  it("rejects non-participants before executing any delete queries", async () => {
    await expect(
      deleteConversationForUser("conv-1", "outsider")
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(executedQueries).toHaveLength(0);
  });

  it("deletes calls, call_participants, message_statuses, messages, participants, and conversation scoped strictly to conversationId", async () => {
    mockParticipantCheckRows.set("conv-target:user-a", [
      { role: "member", type: "private" },
    ]);
    mockParticipantsByConv.set("conv-target", ["user-a", "user-b"]);

    const cleanedConversations: string[] = [];
    registerConversationCleanupHook((id) => cleanedConversations.push(id));

    await deleteConversationForUser("conv-target", "user-a");

    const deleteQueries = executedQueries.filter(
      (q) => q.sql.startsWith("DELETE") || q.sql.startsWith("UPDATE")
    );
    expect(deleteQueries.map((q) => q.sql)).toEqual([
      "DELETE FROM call_participants WHERE call_id IN ( SELECT id FROM calls WHERE conversation_id = $1 )",
      "DELETE FROM calls WHERE conversation_id = $1",
      "DELETE FROM message_statuses WHERE message_id IN ( SELECT id FROM messages WHERE conversation_id = $1 )",
      "UPDATE messages SET reply_to_id = NULL WHERE conversation_id = $1 AND reply_to_id IS NOT NULL",
      "DELETE FROM messages WHERE conversation_id = $1",
      "DELETE FROM conversation_participants WHERE conversation_id = $1",
      "DELETE FROM conversations WHERE id = $1",
    ]);
    expect(deleteQueries.every((q) => q.params.length === 1 && q.params[0] === "conv-target")).toBe(true);

    expect(cleanedConversations).toEqual(["conv-target"]);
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
      "conversation:conv-target->conversation:conv-target",
    ]);
  });
});
