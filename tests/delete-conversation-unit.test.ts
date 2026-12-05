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

import {
  deleteConversationForUser,
  registerConversationCleanupHook,
} from "../src/modules/conversations/conversations.service";

describe("deleteConversationForUser (per-user history & relationship preservation)", () => {
  beforeEach(() => {
    executedQueries.length = 0;
    emittedEvents.length = 0;
    roomsLeft.length = 0;
    mockParticipantCheckRows.clear();
    activeCountRemaining = 1;
  });

  it("rejects non-participants before executing any mutation queries", async () => {
    await expect(
      deleteConversationForUser("conv-1", "outsider")
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(executedQueries).toHaveLength(0);
  });

  it("deletes only the user's history/unread state without deleting relationship or other user's messages", async () => {
    mockParticipantCheckRows.set("conv-target:user-a", [
      { role: "member", type: "private" },
    ]);
    activeCountRemaining = 1; // user-b still has conversation active

    await deleteConversationForUser("conv-target", "user-a");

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
          q.params[1] === "conv-target"
      )
    ).toBe(true);
    expect(
      executedQueries.some(
        (q) =>
          q.sql.includes("SET is_hidden = TRUE") &&
          q.sql.includes("history_cleared_at = NOW()") &&
          q.params[0] === "conv-target" &&
          q.params[1] === "user-a"
      )
    ).toBe(true);

    // Only user-a leaves the room; user-b is untouched
    expect(emittedEvents).toEqual([]);
    expect(roomsLeft).toEqual(["user:user-a->conversation:conv-target"]);
  });

  it("cleans up conversation records when all participants have deleted it, while still preserving user_relationships", async () => {
    mockParticipantCheckRows.set("conv-target:user-b", [
      { role: "member", type: "private" },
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
});
