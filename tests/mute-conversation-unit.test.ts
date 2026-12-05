import { beforeEach, describe, expect, it, vi } from "vitest";

type ParticipantRow = {
  conversation_id: string;
  user_id: string;
  role: "admin" | "member";
  is_pinned: boolean;
  is_muted: boolean;
  is_hidden: boolean;
  history_cleared_at: Date | null;
};

type ConversationRecord = {
  id: string;
  type: "private" | "group";
  name: string | null;
  description: string | null;
  avatar_url: string | null;
  created_by: string | null;
  request_status: "pending" | "accepted" | "rejected";
  request_initiator_id: string | null;
  created_at: Date;
  updated_at: Date;
};

const conversations = new Map<string, ConversationRecord>();
const participantRows: ParticipantRow[] = [];
const emittedEvents: Array<{ room: string; event: string; payload: unknown }> = [];

vi.mock("../src/config/database", () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (
      normalized.includes("FROM conversation_participants cp") &&
      normalized.includes("JOIN conversations c")
    ) {
      const [convId, userId] = params as [string, string];
      const conv = conversations.get(convId);
      const member = participantRows.find(
        (p) => p.conversation_id === convId && p.user_id === userId
      );
      return {
        rows: conv && member ? [{ role: member.role, type: conv.type }] : [],
      };
    }

    if (normalized.startsWith("UPDATE conversation_participants SET is_muted = $1")) {
      const [muted, convId, userId] = params as [boolean, string, string];
      for (const row of participantRows) {
        if (row.conversation_id === convId && row.user_id === userId) {
          row.is_muted = muted;
        }
      }
      return { rows: [], rowCount: 1 };
    }

    if (normalized.includes("WHERE c.id = $1 AND cp_self.is_hidden = FALSE")) {
      const [convId, userId] = params as [string, string];
      const conv = conversations.get(convId);
      const self = participantRows.find(
        (p) => p.conversation_id === convId && p.user_id === userId && !p.is_hidden
      );
      if (!conv || !self) return { rows: [] };
      const other = participantRows.find(
        (p) => p.conversation_id === convId && p.user_id !== userId
      );
      return {
        rows: [
          {
            id: conv.id,
            type: conv.type,
            name: conv.name,
            description: conv.description,
            group_avatar_url: conv.avatar_url,
            created_by: conv.created_by,
            current_user_role: self.role,
            relationship_status: "accepted",
            blocked_by: null,
            request_status: conv.request_status,
            request_initiator_id: conv.request_initiator_id,
            request_message_count: 0,
            request_char_count: 0,
            member_count: String(
              participantRows.filter((p) => p.conversation_id === convId).length
            ),
            is_pinned: self.is_pinned,
            is_muted: self.is_muted,
            created_at: conv.created_at,
            updated_at: conv.updated_at,
            other_user_id: conv.type === "private" ? (other?.user_id ?? null) : null,
            other_user_name: conv.type === "private" ? "Peer User" : null,
            other_user_username: conv.type === "private" ? "peer" : null,
            other_user_avatar: null,
            other_user_last_seen: conv.created_at,
            last_message_content: null,
            last_message_deleted_at: null,
            last_message_created_at: null,
            unread_count: "0",
          },
        ],
      };
    }

    return { rows: [], rowCount: 0 };
  }),
  withTransaction: vi.fn(),
}));

vi.mock("../src/sockets/io", () => ({
  getSocketIO: () => ({
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => {
        emittedEvents.push({ room, event, payload });
      },
    }),
  }),
}));

vi.mock("../src/sockets/presence", () => ({
  isUserOnline: () => false,
}));

import {
  getConversationById,
  setConversationMuted,
} from "../src/modules/conversations/conversations.service";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const USER_OUTSIDER = "33333333-3333-4333-8333-333333333333";

describe("Per-conversation Mute/Unmute (unit)", () => {
  beforeEach(() => {
    conversations.clear();
    participantRows.length = 0;
    emittedEvents.length = 0;

    const now = new Date("2026-12-05T12:00:00.000Z");
    conversations.set("conv-1", {
      id: "conv-1",
      type: "private",
      name: null,
      description: null,
      avatar_url: null,
      created_by: null,
      request_status: "accepted",
      request_initiator_id: USER_A,
      created_at: now,
      updated_at: now,
    });
    conversations.set("conv-2", {
      id: "conv-2",
      type: "group",
      name: "Team",
      description: "",
      avatar_url: null,
      created_by: USER_A,
      request_status: "accepted",
      request_initiator_id: null,
      created_at: now,
      updated_at: now,
    });

    participantRows.push(
      {
        conversation_id: "conv-1",
        user_id: USER_A,
        role: "member",
        is_pinned: false,
        is_muted: false,
        is_hidden: false,
        history_cleared_at: null,
      },
      {
        conversation_id: "conv-1",
        user_id: USER_B,
        role: "member",
        is_pinned: false,
        is_muted: false,
        is_hidden: false,
        history_cleared_at: null,
      },
      {
        conversation_id: "conv-2",
        user_id: USER_A,
        role: "admin",
        is_pinned: false,
        is_muted: false,
        is_hidden: false,
        history_cleared_at: null,
      }
    );
  });

  it("persists mute preference per user & conversation, leaves other users and conversations unaffected, and syncs via Socket.IO", async () => {
    await setConversationMuted("conv-1", USER_A, true);

    const aConv1 = await getConversationById("conv-1", USER_A);
    const bConv1 = await getConversationById("conv-1", USER_B);
    const aConv2 = await getConversationById("conv-2", USER_A);

    expect(aConv1.muted).toBe(true);
    expect(bConv1.muted).toBe(false);
    expect(aConv2.muted).toBe(false);

    expect(emittedEvents).toEqual([
      {
        room: `user:${USER_A}`,
        event: "conversation:mute_updated",
        payload: { conversationId: "conv-1", muted: true },
      },
    ]);

    await setConversationMuted("conv-1", USER_A, false);
    expect((await getConversationById("conv-1", USER_A)).muted).toBe(false);
    expect(emittedEvents[1]).toEqual({
      room: `user:${USER_A}`,
      event: "conversation:mute_updated",
      payload: { conversationId: "conv-1", muted: false },
    });
  });

  it("rejects mute requests from non-participants", async () => {
    await expect(
      setConversationMuted("conv-1", USER_OUTSIDER, true)
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "FORBIDDEN_CONVERSATION",
    });
  });
});
