import { beforeEach, describe, expect, it, vi } from "vitest";

type MockUser = {
  id: string;
  name: string;
  email: string;
  username: string;
  avatar_url: string | null;
  bio: string;
  last_seen: Date;
  created_at: Date;
  is_active: boolean;
};

type MockRelationship = {
  id: string;
  pair_key: string;
  user_one_id: string;
  user_two_id: string;
  status: "pending" | "accepted" | "blocked";
  initiator_id: string;
  blocked_by: string | null;
  pending_message_count: number;
  pending_char_count: number;
  accepted_at: Date | null;
};

type MockConversation = {
  id: string;
  type: "private" | "group";
  relationship_id: string | null;
  request_status: "pending" | "accepted" | "rejected";
  request_initiator_id: string | null;
};

const users = new Map<string, MockUser>();
const relationships = new Map<string, MockRelationship>();
const conversations = new Map<string, MockConversation>();
const participants = new Map<string, Array<{ user_id: string; role: "admin" | "member" }>>();
const onlineUserIds = new Set<string>();
const emittedEvents: Array<{ room: string; event: string; payload: unknown }> = [];

function findRelByPairKey(pairKey: string): MockRelationship | undefined {
  for (const rel of relationships.values()) {
    if (rel.pair_key === pairKey) return rel;
  }
  return undefined;
}

vi.mock("../src/config/database", () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized.startsWith("SELECT id, is_active FROM users WHERE id = $1")) {
      const user = users.get(String(params[0]));
      return { rows: user ? [{ id: user.id, is_active: user.is_active }] : [] };
    }

    if (normalized.startsWith("SELECT DISTINCT cp_other.user_id FROM conversation_participants")) {
      const me = String(params[0]);
      const peerIds = new Set<string>();
      for (const members of participants.values()) {
        if (!members.some((m) => m.user_id === me)) continue;
        for (const m of members) {
          if (m.user_id === me) continue;
          const pairKey = [me, m.user_id].sort().join(":");
          const rel = findRelByPairKey(pairKey);
          if (rel?.status === "blocked") continue;
          peerIds.add(m.user_id);
        }
      }
      return { rows: Array.from(peerIds).map((user_id) => ({ user_id })) };
    }

    if (
      normalized.includes("FROM user_relationships ur") &&
      normalized.includes("JOIN users u")
    ) {
      const me = String(params[0]);
      const rows: Array<{
        id: string;
        name: string;
        username: string;
        avatar_url: string | null;
        bio: string;
      }> = [];
      for (const rel of relationships.values()) {
        if (rel.status === "blocked" && rel.blocked_by === me) {
          const otherId = rel.user_one_id === me ? rel.user_two_id : rel.user_one_id;
          const u = users.get(otherId);
          if (u && u.is_active) {
            rows.push({
              id: u.id,
              name: u.name,
              username: u.username,
              avatar_url: u.avatar_url,
              bio: u.bio,
            });
          }
        }
      }
      return { rows };
    }

    if (
      normalized.startsWith("SELECT CASE WHEN user_one_id = $1 THEN user_two_id")
    ) {
      const me = String(params[0]);
      const rows: Array<{ other_user_id: string; blocked_by: string | null }> = [];
      for (const rel of relationships.values()) {
        if (
          rel.status === "blocked" &&
          (rel.user_one_id === me || rel.user_two_id === me)
        ) {
          rows.push({
            other_user_id: rel.user_one_id === me ? rel.user_two_id : rel.user_one_id,
            blocked_by: rel.blocked_by,
          });
        }
      }
      return { rows };
    }

    if (normalized.includes("FROM user_relationships WHERE pair_key = $1")) {
      const rel = findRelByPairKey(String(params[0]));
      return { rows: rel ? [rel] : [] };
    }

    if (
      normalized.includes("FROM users WHERE LOWER(username) = LOWER($1)") ||
      normalized.includes("FROM users WHERE LOWER(username) IN (LOWER($1), LOWER($2))")
    ) {
      const candidates = [String(params[0]).toLowerCase()];
      if (params[1] !== undefined) {
        candidates.push(String(params[1]).toLowerCase());
      }
      const found = Array.from(users.values()).find(
        (u) => candidates.includes(u.username.toLowerCase()) && u.is_active
      );
      return { rows: found ? [found] : [] };
    }

    if (normalized.includes("FROM users WHERE id != $1")) {
      const me = String(params[0]);
      const list = Array.from(users.values()).filter((u) => u.id !== me && u.is_active);
      return { rows: list };
    }

    if (
      normalized.includes("FROM conversation_participants cp") &&
      normalized.includes("JOIN conversations c")
    ) {
      const [convId, userId] = params as [string, string];
      const conv = conversations.get(convId);
      const member = (participants.get(convId) ?? []).find((p) => p.user_id === userId);
      return { rows: conv && member ? [{ role: member.role, type: conv.type }] : [] };
    }

    if (
      normalized.includes("SELECT u.id, u.name, u.username, u.avatar_url FROM conversation_participants cp")
    ) {
      const convId = String(params[0]);
      const members = (participants.get(convId) ?? [])
        .map((m) => users.get(m.user_id))
        .filter((u): u is MockUser => Boolean(u && u.is_active));
      return { rows: members };
    }

    if (normalized.startsWith("SELECT c.request_status, COALESCE(ur_conv.status, ur_pair.status) AS relationship_status")) {
      const [convId, pairKey] = params as [string, string];
      const conv = conversations.get(convId);
      const rel =
        (conv?.relationship_id ? relationships.get(conv.relationship_id) : undefined) ??
        findRelByPairKey(pairKey);
      return {
        rows: conv
          ? [
              {
                request_status: conv.request_status,
                relationship_status: rel?.status ?? null,
              },
            ]
          : [],
      };
    }

    if (normalized.startsWith("INSERT INTO calls")) {
      const [conversationId, callerId, receiverId, callType] = params as [
        string,
        string,
        string,
        "audio" | "video",
      ];
      const now = new Date();
      return {
        rows: [
          {
            id: `call-${Date.now()}`,
            conversation_id: conversationId,
            caller_id: callerId,
            receiver_id: receiverId,
            call_type: callType,
            status: "ringing",
            started_at: null,
            ended_at: null,
            duration_seconds: 0,
            created_at: now,
            updated_at: now,
          },
        ],
      };
    }

    if (normalized.startsWith("UPDATE calls SET status = 'accepted'")) {
      const [callId] = params as [string];
      const now = new Date();
      return {
        rows: [
          {
            id: callId,
            conversation_id: "conv-ab",
            caller_id: USER_A,
            receiver_id: USER_B,
            call_type: "audio",
            status: "accepted",
            started_at: null,
            ended_at: null,
            duration_seconds: 0,
            created_at: now,
            updated_at: now,
          },
        ],
      };
    }

    if (normalized.includes("FROM conversations c") && normalized.includes("ur.status AS relationship_status")) {
      const conv = conversations.get(String(params[0]));
      if (!conv) return { rows: [] };
      const rel = conv.relationship_id ? relationships.get(conv.relationship_id) : undefined;
      return {
        rows: [
          {
            type: conv.type,
            relationship_status: rel?.status ?? null,
            request_status: conv.request_status,
          },
        ],
      };
    }

    if (
      normalized.startsWith("SELECT c.type, ur.status AS relationship_status, c.request_status FROM conversations c")
    ) {
      const conv = conversations.get(String(params[0]));
      if (!conv) return { rows: [] };
      const rel = conv.relationship_id ? relationships.get(conv.relationship_id) : undefined;
      return {
        rows: [{
          type: conv.type,
          relationship_status: rel?.status ?? null,
          request_status: conv.request_status,
        }],
      };
    }

    if (
      normalized.startsWith("SELECT id FROM user_relationships WHERE user_one_id = $1 AND user_two_id = $2 AND status = 'blocked'")
    ) {
      const pairKey = `${String(params[0])}:${String(params[1])}`;
      const rel = findRelByPairKey(pairKey);
      return { rows: rel && rel.status === "blocked" ? [{ id: rel.id }] : [] };
    }

    return { rows: [], rowCount: 0 };
  }),
  withTransaction: vi.fn(
    async (
      cb: (client: {
        query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount?: number }>;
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
                disappearing_ttl_seconds: null,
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

          if (normalized.startsWith("INSERT INTO user_relationships")) {
            const [pairKey, userOneId, userTwoId, blockedBy] = params as [
              string,
              string,
              string,
              string,
            ];
            let rel = findRelByPairKey(pairKey);
            if (!rel) {
              rel = {
                id: `rel-${relationships.size + 1}`,
                pair_key: pairKey,
                user_one_id: userOneId,
                user_two_id: userTwoId,
                status: "blocked",
                initiator_id: blockedBy,
                blocked_by: blockedBy,
                pending_message_count: 0,
                pending_char_count: 0,
                accepted_at: null,
              };
              relationships.set(rel.id, rel);
            } else {
              rel.status = "blocked";
              rel.blocked_by = blockedBy;
            }
            return { rows: [{ id: rel.id }] };
          }

          if (normalized.includes("FROM user_relationships") && normalized.includes("FOR UPDATE")) {
            const keyOrId = String(params[0]);
            const rel = relationships.get(keyOrId) ?? findRelByPairKey(keyOrId);
            return { rows: rel ? [rel] : [] };
          }

          if (normalized.startsWith("UPDATE user_relationships SET status = $2")) {
            const [relId, nextStatus] = params as [string, "pending" | "accepted"];
            const rel = relationships.get(relId);
            if (rel) {
              rel.status = nextStatus;
              rel.blocked_by = null;
            }
            return { rows: [] };
          }

          if (normalized.startsWith("UPDATE conversations c SET relationship_id")) {
            const relationshipId = String(params[0]);
            const updatedIds: Array<{ id: string }> = [];
            for (const conv of conversations.values()) {
              if (conv.type !== "private") continue;
              const members = participants.get(conv.id) ?? [];
              const targetA = String(params[params.length - 2]);
              const targetB = String(params[params.length - 1]);
              if (
                members.some((m) => m.user_id === targetA) &&
                members.some((m) => m.user_id === targetB)
              ) {
                conv.relationship_id = conv.relationship_id ?? relationshipId;
                conv.request_status = normalized.includes("'rejected'")
                  ? "rejected"
                  : (String(params[1]) as "pending" | "accepted");
                updatedIds.push({ id: conv.id });
              }
            }
            return { rows: updatedIds };
          }

          if (normalized.includes("FROM conversations") && normalized.includes("FOR UPDATE")) {
            const conv = conversations.get(String(params[0]));
            return { rows: conv ? [conv] : [] };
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
  }),
}));

vi.mock("../src/sockets/presence", () => ({
  isUserOnline: (userId: string) => onlineUserIds.has(userId),
}));

import {
  acceptCall,
  assertDirectCallAccess,
  clearActiveCallSession,
  initiateCall,
} from "../src/modules/calls/calls.service";
import {
  getPresenceAudienceUserIds,
  isPrivateConversationBlocked,
} from "../src/modules/conversations/conversations.service";
import {
  authorizeDirectAttachmentUpload,
  sendMessage,
} from "../src/modules/messages/messages.service";
import { getRelationshipBetweenUsers } from "../src/modules/relationships/relationships.queries";
import {
  blockUser,
  listBlockedUsers,
  unblockUser,
} from "../src/modules/relationships/relationships.service";
import { getUserByUsername, searchUsers } from "../src/modules/users/users.service";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const USER_C = "33333333-3333-4333-8333-333333333333";

describe("Bidirectional User Blocking System (unit)", () => {
  beforeEach(() => {
    users.clear();
    relationships.clear();
    conversations.clear();
    participants.clear();
    onlineUserIds.clear();
    emittedEvents.length = 0;

    const now = new Date("2026-12-05T10:00:00.000Z");
    users.set(USER_A, {
      id: USER_A,
      name: "Alice",
      email: "alice@example.com",
      username: "alice",
      avatar_url: null,
      bio: "",
      last_seen: now,
      created_at: now,
      is_active: true,
    });
    users.set(USER_B, {
      id: USER_B,
      name: "Bob",
      email: "bob@example.com",
      username: "bob",
      avatar_url: null,
      bio: "",
      last_seen: now,
      created_at: now,
      is_active: true,
    });
    users.set(USER_C, {
      id: USER_C,
      name: "Charlie",
      email: "charlie@example.com",
      username: "charlie",
      avatar_url: null,
      bio: "",
      last_seen: now,
      created_at: now,
      is_active: true,
    });

    onlineUserIds.add(USER_A);
    onlineUserIds.add(USER_B);
    onlineUserIds.add(USER_C);

    relationships.set("rel-ab", {
      id: "rel-ab",
      pair_key: `${USER_A}:${USER_B}`,
      user_one_id: USER_A,
      user_two_id: USER_B,
      status: "accepted",
      initiator_id: USER_A,
      blocked_by: null,
      pending_message_count: 1,
      pending_char_count: 5,
      accepted_at: now,
    });

    conversations.set("conv-ab", {
      id: "conv-ab",
      type: "private",
      relationship_id: "rel-ab",
      request_status: "accepted",
      request_initiator_id: USER_A,
    });
    participants.set("conv-ab", [
      { user_id: USER_A, role: "member" },
      { user_id: USER_B, role: "member" },
    ]);

    conversations.set("group-abc", {
      id: "group-abc",
      type: "group",
      relationship_id: null,
      request_status: "accepted",
      request_initiator_id: null,
    });
    participants.set("group-abc", [
      { user_id: USER_A, role: "admin" },
      { user_id: USER_B, role: "member" },
      { user_id: USER_C, role: "member" },
    ]);
  });

  it("blocks messaging, calling, typing, and presence bidirectionally while keeping groups intact", async () => {
    const result = await blockUser(USER_A, USER_B);
    expect(result.relationshipStatus).toBe("blocked");
    expect(result.blockedBy).toBe(USER_A);

    // 1:1 messaging blocked both ways (with valid E2EE envelopes)
    await expect(
      sendMessage("conv-ab", USER_B, {
        content: "[Encrypted message]",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 201,
        encryptedEnvelopes: [
          { recipientUserId: USER_A, recipientDeviceId: 101, type: 3, body: "enc" },
        ],
      })
    ).rejects.toMatchObject({ statusCode: 403, code: "RELATIONSHIP_BLOCKED" });
    await expect(
      sendMessage("conv-ab", USER_A, {
        content: "[Encrypted message]",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 101,
        encryptedEnvelopes: [
          { recipientUserId: USER_B, recipientDeviceId: 201, type: 3, body: "enc" },
        ],
      })
    ).rejects.toMatchObject({ statusCode: 403, code: "RELATIONSHIP_BLOCKED" });

    // 1:1 calling blocked both ways
    await expect(assertDirectCallAccess("conv-ab", USER_B)).rejects.toMatchObject({
      statusCode: 403,
      code: "RELATIONSHIP_BLOCKED",
    });
    await expect(assertDirectCallAccess("conv-ab", USER_A)).rejects.toMatchObject({
      statusCode: 403,
      code: "RELATIONSHIP_BLOCKED",
    });

    // Private typing blocked, group chat untouched
    expect(await isPrivateConversationBlocked("conv-ab")).toBe(true);
    expect(await isPrivateConversationBlocked("group-abc")).toBe(false);

    // Blocked user profiles are not returned in either direction
    await expect(
      getUserByUsername("alice", USER_B)
    ).rejects.toMatchObject({
      statusCode: 404,
      code: "USER_NOT_FOUND",
    });
    await expect(
      getUserByUsername("bob", USER_A)
    ).rejects.toMatchObject({
      statusCode: 404,
      code: "USER_NOT_FOUND",
    });

    const aSearch = await searchUsers(USER_A, "", 20);
    const bobFromA = aSearch.find((u) => u.id === USER_B)!;
    const charlieFromA = aSearch.find((u) => u.id === USER_C)!;
    expect(bobFromA.online).toBe(false);
    expect(bobFromA.lastSeen).toBeNull();
    expect(bobFromA.blockedByMe).toBe(true);
    expect(charlieFromA.online).toBe(true);
    expect(charlieFromA.lastSeen).not.toBeNull();

    // Presence broadcast audience excludes blocked peer even when sharing a group
    const audienceForA = await getPresenceAudienceUserIds(USER_A);
    expect(audienceForA).toEqual([USER_C]);
    const audienceForB = await getPresenceAudienceUserIds(USER_B);
    expect(audienceForB).toEqual([USER_C]);

    // Blocked list shows only Bob for Alice
    expect((await listBlockedUsers(USER_A)).map((u) => u.id)).toEqual([USER_B]);
    expect(await listBlockedUsers(USER_B)).toEqual([]);
  });

  it("allows only the blocker to unblock and restores prior accepted relationship and presence", async () => {
    await blockUser(USER_A, USER_B);

    await expect(unblockUser(USER_B, USER_A)).rejects.toMatchObject({
      statusCode: 403,
      code: "FORBIDDEN_UNBLOCK",
    });

    const unblocked = await unblockUser(USER_A, USER_B);
    expect(unblocked.relationshipStatus).toBe("accepted");
    expect(unblocked.blockedBy).toBeNull();

    await expect(assertDirectCallAccess("conv-ab", USER_B)).resolves.toMatchObject({
      receiverId: USER_A,
    });

    const bViewOfA = await getUserByUsername("alice", USER_B);
    expect(bViewOfA.online).toBe(true);
    expect(bViewOfA.lastSeen).not.toBeNull();
    expect(bViewOfA.isBlocked).toBeUndefined();

    const audienceForA = await getPresenceAudienceUserIds(USER_A);
    expect(audienceForA.sort()).toEqual([USER_B, USER_C].sort());
  });

  it("blocks audio and video calling from either side while a message request is pending and allows calls after acceptance", async () => {
    const rel = relationships.get("rel-ab")!;
    rel.status = "pending";
    rel.accepted_at = null;
    conversations.get("conv-ab")!.request_status = "pending";

    for (const callType of ["audio", "video"] as const) {
      await expect(
        initiateCall({
          conversationId: "conv-ab",
          callerId: USER_A,
          callerSocketId: "sock-a",
          callType,
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: "MESSAGE_REQUEST_NOT_ACCEPTED",
      });

      await expect(
        initiateCall({
          conversationId: "conv-ab",
          callerId: USER_B,
          callerSocketId: "sock-b",
          callType,
        })
      ).rejects.toMatchObject({
        statusCode: 403,
        code: "MESSAGE_REQUEST_NOT_ACCEPTED",
      });
    }

    rel.status = "accepted";
    rel.accepted_at = new Date();
    conversations.get("conv-ab")!.request_status = "accepted";

    const initiated = await initiateCall({
      conversationId: "conv-ab",
      callerId: USER_A,
      callerSocketId: "sock-a",
      callType: "video",
    });
    expect(initiated.outcome).toBe("ringing");
    expect(initiated.call.callType).toBe("video");

    const accepted = await acceptCall(initiated.call.id, USER_B, "sock-b");
    expect(accepted.call.status).toBe("accepted");

    clearActiveCallSession(initiated.call.id);
  });

  it("enforces mutual profile, friendship, chat, and attachment restrictions regardless of blocker and lifts them on unblock", async () => {
    // Reverse direction: User B blocks User A
    const blockResult = await blockUser(USER_B, USER_A);
    expect(blockResult.relationshipStatus).toBe("blocked");
    expect(blockResult.blockedBy).toBe(USER_B);
    expect(blockResult.conversationIds).toEqual(["conv-ab"]);

    // Both users cannot view each other's profiles and relationship status is blocked in both directions
    await expect(getUserByUsername("alice", USER_B)).rejects.toMatchObject({
      statusCode: 404,
      code: "USER_NOT_FOUND",
    });
    await expect(getUserByUsername("bob", USER_A)).rejects.toMatchObject({
      statusCode: 404,
      code: "USER_NOT_FOUND",
    });
    expect(await getRelationshipBetweenUsers(USER_A, USER_B)).toMatchObject({
      status: "blocked",
      blocked_by: USER_B,
    });
    expect(await getRelationshipBetweenUsers(USER_B, USER_A)).toMatchObject({
      status: "blocked",
      blocked_by: USER_B,
    });

    // Existing conversation remains present, but both users are prevented from sending messages or attachments
    expect(conversations.has("conv-ab")).toBe(true);
    await expect(
      sendMessage("conv-ab", USER_A, {
        content: "[Encrypted message]",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 101,
        encryptedEnvelopes: [
          { recipientUserId: USER_B, recipientDeviceId: 201, type: 3, body: "enc" },
        ],
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "RELATIONSHIP_BLOCKED",
    });
    await expect(
      sendMessage("conv-ab", USER_B, {
        content: "[Encrypted message]",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 201,
        encryptedEnvelopes: [
          { recipientUserId: USER_A, recipientDeviceId: 101, type: 3, body: "enc" },
        ],
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "RELATIONSHIP_BLOCKED",
    });
    await expect(
      authorizeDirectAttachmentUpload("conv-ab", USER_A, {
        fileName: "photo.jpg",
        mimeType: "image/jpeg",
        byteSize: 1024,
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "RELATIONSHIP_BLOCKED",
    });
    await expect(
      authorizeDirectAttachmentUpload("conv-ab", USER_B, {
        fileName: "audio.mp3",
        mimeType: "audio/mpeg",
        byteSize: 1024,
      })
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "RELATIONSHIP_BLOCKED",
    });

    // Only User B can unblock; once lifted, profile & friendship access are restored
    await expect(unblockUser(USER_A, USER_B)).rejects.toMatchObject({
      statusCode: 403,
      code: "FORBIDDEN_UNBLOCK",
    });
    const unblockResult = await unblockUser(USER_B, USER_A);
    expect(unblockResult.relationshipStatus).toBe("accepted");
    expect(unblockResult.blockedBy).toBeNull();

    const aliceFromB = await getUserByUsername("alice", USER_B);
    expect(aliceFromB.id).toBe(USER_A);
    const bobFromA = await getUserByUsername("bob", USER_A);
    expect(bobFromA.id).toBe(USER_B);
    const relFromA = await getRelationshipBetweenUsers(USER_A, USER_B);
    expect(relFromA?.status).toBe("accepted");
    expect(relFromA?.blocked_by).toBeNull();
  });
});
