import crypto from "crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface StoredMessage {
  id: string;
  conversation_id: string;
  sender_id: string;
  reply_to_id: string | null;
  content: string;
  message_type: string;
  expires_at: Date | null;
  is_encrypted: boolean;
  encryption_version: number | null;
  sender_device_id: number | null;
  encrypted_envelopes: unknown;
  client_message_id: string | null;
  disappearing_ttl_seconds: number | null;
  first_read_at: Date | null;
  read_completed_at: Date | null;
  is_pinned?: boolean;
  pinned_at?: Date | null;
  created_at: Date;
  updated_at: Date;
  deleted_at?: Date | null;
}

interface StoredStatus {
  message_id: string;
  user_id: string;
  status: string;
}

interface StoredAttachment {
  id: string;
  message_id: string;
  file_name: string;
  mime_type: string;
  byte_size: number;
}

const mockState = {
  storedMessages: new Map<string, StoredMessage>(),
  storedStatuses: new Map<string, StoredStatus>(),
  storedAttachments: new Map<string, StoredAttachment>(),
  bulkInsertCalls: [] as Array<{ sql: string; params: unknown[]; rowCount: number }>,
  statusInsertCalls: 0,
  attachmentInsertCalls: 0,
  failNextInserts: 0,
  failAfterCommit: false,
  deferredInsertResolve: null as (() => void) | null,
  holdNextInsert: false,
  insertStartedPromiseResolve: null as (() => void) | null,
  emittedSocketEvents: [] as Array<{ room: string; event: string; payload: unknown }>,
  cancelledPushIds: [] as string[],
  activePoolTransactions: 0,
  maxPoolConnections: 15,
  poolWaiters: [] as Array<() => void>,
  disappearingTtl: null as number | null,
  pendingLegacyConversation: false,
  badReplyToId: null as string | null,
  badConversationId: null as string | null,
  onQueryHook: null as ((normalizedSql: string) => Promise<void> | void) | null,
  relationshipPendingConversation: false,
  pendingRelationshipMessages: 0,
  pendingRelationshipChars: 0,
  quotaUpdateAttempts: 0,
  committedQuotaUpdates: 0,
  rolledBackTransactions: 0,
  failOnQuotaUpdate: false,
  storedPosts: new Map<
    string,
    { id: string; user_id: string; text_content: string; created_at: Date; deleted_at: Date | null }
  >(),
  storedPostReactions: new Map<string, { status_id: string; user_id: string }>(),
  loveInsertCalls: 0,
  loveDeleteCalls: 0,
  failNextNotificationInserts: 0,
  storedNotifications: [] as Array<{
    id: string;
    recipient_id: string;
    actor_id: string;
    status_id: string;
  }>,
};

function resetMockState(): void {
  mockState.storedMessages.clear();
  mockState.storedStatuses.clear();
  mockState.storedAttachments.clear();
  mockState.bulkInsertCalls = [];
  mockState.statusInsertCalls = 0;
  mockState.attachmentInsertCalls = 0;
  mockState.failNextInserts = 0;
  mockState.failAfterCommit = false;
  mockState.deferredInsertResolve = null;
  mockState.holdNextInsert = false;
  mockState.insertStartedPromiseResolve = null;
  mockState.emittedSocketEvents = [];
  mockState.cancelledPushIds = [];
  mockState.activePoolTransactions = 0;
  mockState.maxPoolConnections = 15;
  mockState.poolWaiters = [];
  mockState.disappearingTtl = null;
  mockState.pendingLegacyConversation = false;
  mockState.badReplyToId = null;
  mockState.badConversationId = null;
  mockState.onQueryHook = null;
  mockState.relationshipPendingConversation = false;
  mockState.pendingRelationshipMessages = 0;
  mockState.pendingRelationshipChars = 0;
  mockState.quotaUpdateAttempts = 0;
  mockState.committedQuotaUpdates = 0;
  mockState.rolledBackTransactions = 0;
  mockState.failOnQuotaUpdate = false;
  mockState.storedPosts.clear();
  mockState.storedPostReactions.clear();
  mockState.loveInsertCalls = 0;
  mockState.loveDeleteCalls = 0;
  mockState.failNextNotificationInserts = 0;
  mockState.storedNotifications = [];
}

function makePgError(message: string, code: string, constraint?: string): Error {
  const err = new Error(message) as Error & { code?: string; constraint?: string };
  err.code = code;
  if (constraint) err.constraint = constraint;
  return err;
}

function handleBulkMessagesInsert(sql: string, params: unknown[]): { rows: unknown[]; rowCount: number } {
  const rowCount = params.length / 22;
  mockState.bulkInsertCalls.push({ sql, params: [...params], rowCount });

  if (mockState.failNextInserts > 0) {
    mockState.failNextInserts -= 1;
    throw new Error("Simulated PostgreSQL transient error");
  }

  // Validate FK constraints for all rows in batch before inserting (transaction atomicity)
  for (let i = 0; i < params.length; i += 22) {
    const conversationId = params[i + 1] as string;
    const replyToId = params[i + 3] as string | null;
    if (mockState.badConversationId && conversationId === mockState.badConversationId) {
      throw makePgError(
        "violates foreign key constraint \"messages_conversation_id_fkey\"",
        "23503",
        "messages_conversation_id_fkey"
      );
    }
    if (mockState.badReplyToId && replyToId === mockState.badReplyToId) {
      throw makePgError(
        "violates foreign key constraint \"messages_reply_to_id_fkey\"",
        "23503",
        "messages_reply_to_id_fkey"
      );
    }
  }

  let inserted = 0;
  for (let i = 0; i < params.length; i += 22) {
    const id = params[i] as string;
    const conversationId = params[i + 1] as string;
    const senderId = params[i + 2] as string;
    const clientMessageId = params[i + 11] as string | null;

    // Simulate PostgreSQL ON CONFLICT DO NOTHING for PK (id) and
    // partial unique index (conversation_id, sender_id, client_message_id).
    let conflict = mockState.storedMessages.has(id);
    if (!conflict && clientMessageId) {
      for (const existing of mockState.storedMessages.values()) {
        if (
          existing.conversation_id === conversationId &&
          existing.sender_id === senderId &&
          existing.client_message_id === clientMessageId
        ) {
          conflict = true;
          break;
        }
      }
    }
    if (conflict) continue;

    mockState.storedMessages.set(id, {
      id,
      conversation_id: conversationId,
      sender_id: senderId,
      reply_to_id: params[i + 3] as string | null,
      content: params[i + 4] as string,
      message_type: params[i + 5] as string,
      expires_at: params[i + 6] as Date | null,
      is_encrypted: Boolean(params[i + 7]),
      encryption_version: params[i + 8] as number | null,
      sender_device_id: params[i + 9] as number | null,
      encrypted_envelopes: params[i + 10]
        ? JSON.parse(params[i + 10] as string)
        : null,
      client_message_id: clientMessageId,
      disappearing_ttl_seconds: params[i + 12] as number | null,
      first_read_at: params[i + 13] as Date | null,
      read_completed_at: params[i + 14] as Date | null,
      is_pinned: Boolean(params[i + 15]),
      pinned_at: params[i + 17] as Date | null,
      created_at: params[i + 19] as Date,
      updated_at: params[i + 20] as Date,
      deleted_at: params[i + 21] as Date | null,
    });
    inserted += 1;
  }

  if (mockState.failAfterCommit) {
    mockState.failAfterCommit = false;
    throw new Error("Simulated network drop after DB commit");
  }

  return { rows: [], rowCount: inserted };
}

async function dispatchSql(sql: string, params: unknown[] = []) {
  const n = sql.replace(/\s+/g, " ").trim();

  if (mockState.onQueryHook) {
    await mockState.onQueryHook(n);
  }

  if (n.includes("effective_status") && n.includes("JOIN conversation_participants cp")) {
    const isPendingRel = mockState.relationshipPendingConversation;
    const isPending = isPendingRel || mockState.pendingLegacyConversation;
    return {
      rows: [
        {
          role: "member",
          type: "private",
          disappearing_ttl_seconds: mockState.disappearingTtl,
          relationship_id: isPendingRel ? "00000000-0000-4000-8000-0000000000r1" : null,
          request_status: isPending ? "pending" : "accepted",
          request_initiator_id: isPending ? "user-1" : null,
          effective_status: isPending ? "pending" : "accepted",
        },
      ],
    };
  }

  if (n.includes("FROM conversations WHERE id = $1 FOR UPDATE")) {
    const isPendingRel = mockState.relationshipPendingConversation;
    const isPending = isPendingRel || mockState.pendingLegacyConversation;
    return {
      rows: [
        {
          id: String(params[0]),
          type: "private",
          relationship_id: isPendingRel ? "00000000-0000-4000-8000-0000000000r1" : null,
          request_status: isPending ? "pending" : "accepted",
          request_initiator_id: isPending ? "user-1" : null,
          disappearing_ttl_seconds: mockState.disappearingTtl,
        },
      ],
    };
  }

  if (n.includes("FROM user_relationships WHERE id = $1 FOR UPDATE")) {
    return {
      rows: [
        {
          id: String(params[0]),
          status: "pending",
          initiator_id: "user-1",
          pending_message_count: mockState.pendingRelationshipMessages,
          pending_char_count: mockState.pendingRelationshipChars,
        },
      ],
    };
  }

  if (n.startsWith("UPDATE user_relationships SET pending_message_count")) {
    mockState.quotaUpdateAttempts += 1;
    if (mockState.failOnQuotaUpdate) {
      throw new Error("Simulated DB error during quota update");
    }
    const addMsgs = Number(params[0] || 0);
    const addChars = Number(params[1] || 0);
    mockState.pendingRelationshipMessages = Math.max(
      0,
      mockState.pendingRelationshipMessages + addMsgs
    );
    mockState.pendingRelationshipChars = Math.max(
      0,
      mockState.pendingRelationshipChars + addChars
    );
    return { rows: [], rowCount: 1 };
  }

  if (n.includes("FROM conversation_participants cp") && n.includes("JOIN conversations c")) {
    return { rows: [{ role: "member", type: "private" }] };
  }

  if (n.includes("SELECT is_hidden, history_cleared_at FROM conversation_participants")) {
    return { rows: [{ is_hidden: false, history_cleared_at: null }] };
  }

  if (n.includes("WITH unhidden") && n.includes("recipient_ids")) {
    const senderId = String(params[1]);
    const peerId = senderId === "user-1" ? "user-2" : "user-1";
    return { rows: [{ recipient_ids: [peerId], unhidden_ids: [], _touched: true }] };
  }

  if (n.includes("client_message_id = $3")) {
    const [convId, senderId, cmId] = params as [string, string, string];
    for (const m of mockState.storedMessages.values()) {
      if (m.conversation_id === convId && m.sender_id === senderId && m.client_message_id === cmId) {
        return { rows: [{ ...m, aggregated_status: "sent" }] };
      }
    }
    return { rows: [] };
  }

  if (n.startsWith("INSERT INTO messages (")) {
    if (mockState.holdNextInsert) {
      mockState.holdNextInsert = false;
      mockState.insertStartedPromiseResolve?.();
      mockState.insertStartedPromiseResolve = null;
      await new Promise<void>((resolve) => {
        mockState.deferredInsertResolve = resolve;
      });
    }
    return handleBulkMessagesInsert(sql, params);
  }

  if (n.startsWith("INSERT INTO message_attachments")) {
    const hasExistsGuard = n.includes("WHERE EXISTS (SELECT 1 FROM messages");
    mockState.attachmentInsertCalls += 1;
    let inserted = 0;
    for (let i = 0; i < params.length; i += 11) {
      const id = params[i] as string;
      const messageId = params[i + 1] as string;
      if (!mockState.storedMessages.has(messageId)) {
        if (!hasExistsGuard) {
          throw makePgError("violates foreign key constraint \"message_attachments_message_id_fkey\"", "23503");
        }
        continue;
      }
      mockState.storedAttachments.set(messageId, {
        id,
        message_id: messageId,
        file_name: params[i + 4] as string,
        mime_type: params[i + 5] as string,
        byte_size: Number(params[i + 6]),
      });
      inserted += 1;
    }
    return { rows: [], rowCount: inserted };
  }

  if (n.startsWith("INSERT INTO message_statuses")) {
    const hasExistsGuard = n.includes("WHERE EXISTS (SELECT 1 FROM messages");
    mockState.statusInsertCalls += 1;
    const msgIds = params[0] as string[];
    const userIds = params[1] as string[];
    const statuses = params[2] as string[];
    let inserted = 0;
    for (let i = 0; i < msgIds.length; i++) {
      if (!mockState.storedMessages.has(msgIds[i])) {
        if (!hasExistsGuard) {
          throw makePgError("violates foreign key constraint \"message_statuses_message_id_fkey\"", "23503");
        }
        continue;
      }
      const key = `${msgIds[i]}:${userIds[i]}`;
      mockState.storedStatuses.set(key, {
        message_id: msgIds[i],
        user_id: userIds[i],
        status: statuses[i],
      });
      inserted += 1;
    }
    return { rows: [], rowCount: inserted };
  }

  if (n.startsWith("SELECT id, conversation_id, sender_id, content, message_type, deleted_at FROM messages WHERE id = $1")) {
    const msg = mockState.storedMessages.get(String(params[0]));
    return { rows: msg ? [msg] : [] };
  }

  if (n.startsWith("UPDATE messages SET content = $1")) {
    const content = params[0] as string;
    const msgId = params[1] as string;
    const msg = mockState.storedMessages.get(msgId);
    if (!msg) return { rows: [] };
    msg.content = content;
    msg.updated_at = new Date();
    return { rows: [{ ...msg, aggregated_status: "sent" }] };
  }

  if (n.startsWith("UPDATE message_statuses ms SET status = 'read'")) {
    const isIdList = n.includes("m.id = ANY($1::uuid[])");
    const userId = String(params[1]);
    const updated: Array<{ message_id: string }> = [];
    for (const st of mockState.storedStatuses.values()) {
      const msg = mockState.storedMessages.get(st.message_id);
      if (!msg) continue;
      const matches = isIdList
        ? (params[0] as string[]).includes(msg.id)
        : msg.conversation_id === String(params[0]);
      if (matches && st.user_id === userId && st.status !== "read") {
        st.status = "read";
        updated.push({ message_id: st.message_id });
      }
    }
    return { rows: updated };
  }

  if (n.startsWith("UPDATE message_statuses ms SET status = 'delivered'")) {
    const isIdList = n.includes("m.id = ANY($1::uuid[])");
    const userId = isIdList ? String(params[1]) : String(params[0]);
    const updated: Array<{ message_id: string; conversation_id: string }> = [];
    for (const st of mockState.storedStatuses.values()) {
      const msg = mockState.storedMessages.get(st.message_id);
      if (!msg) continue;
      const matches = !isIdList || (params[0] as string[]).includes(msg.id);
      if (matches && st.user_id === userId && st.status === "sent") {
        st.status = "delivered";
        updated.push({ message_id: st.message_id, conversation_id: msg.conversation_id });
      }
    }
    return { rows: updated };
  }

  if (n.startsWith("SELECT COUNT(*) AS total FROM messages m")) {
    const convId = String(params[0]);
    let count = 0;
    for (const msg of mockState.storedMessages.values()) {
      if (msg.conversation_id === convId) count += 1;
    }
    return { rows: [{ total: String(count) }] };
  }

  if (n.startsWith("SELECT COUNT(*)::int AS message_count")) {
    const [convId, senderId] = params as [string, string];
    let count = 0;
    let chars = 0;
    for (const msg of mockState.storedMessages.values()) {
      if (msg.conversation_id === convId && msg.sender_id === senderId) {
        count += 1;
        chars += msg.content.length;
      }
    }
    return { rows: [{ message_count: count, total_chars: chars }] };
  }

  if (n.includes("FROM messages m") && n.includes("ORDER BY m.created_at DESC, m.id DESC")) {
    const convId = String(params[0]);
    const rows = Array.from(mockState.storedMessages.values())
      .filter((m) => m.conversation_id === convId)
      .sort((a, b) => a.created_at.getTime() - b.created_at.getTime())
      .map((m) => ({
        ...m,
        aggregated_status: "sent",
      }));
    return { rows };
  }

  if (n.includes("SELECT COUNT(DISTINCT c.id) AS total FROM conversations c")) {
    return { rows: [{ total: "1" }] };
  }

  if (n.includes("AS unread_count FROM conversations c")) {
    const userId = String(params[0]);
    const convId = "00000000-0000-4000-8000-000000000077";
    let unread = 0;
    let latest: StoredMessage | null = null;
    for (const m of mockState.storedMessages.values()) {
      if (m.conversation_id !== convId) continue;
      if (!latest || m.created_at.getTime() > latest.created_at.getTime()) {
        latest = m;
      }
      const st = mockState.storedStatuses.get(`${m.id}:${userId}`);
      if (st && st.status !== "read" && !m.deleted_at) {
        unread += 1;
      }
    }
    return {
      rows: [
        {
          id: convId,
          type: "private",
          name: null,
          description: "",
          group_avatar_url: null,
          created_by: null,
          current_user_role: "member",
          relationship_status: "accepted",
          blocked_by: null,
          request_status: "accepted",
          request_initiator_id: null,
          request_message_count: 0,
          request_char_count: 0,
          member_count: "2",
          is_pinned: false,
          is_muted: false,
          is_archived: false,
          history_cleared_at: null,
          disappearing_ttl_seconds: null,
          created_at: new Date("2026-12-29T00:00:00.000Z"),
          updated_at: new Date("2026-12-29T00:00:00.000Z"),
          other_user_id: "user-1",
          other_user_name: "Alice",
          other_user_username: "alice",
          other_user_avatar: null,
          other_user_last_seen: new Date("2026-12-29T00:00:00.000Z"),
          last_message_content: latest?.content ?? null,
          last_message_deleted_at: latest?.deleted_at ?? null,
          last_message_created_at: latest?.created_at ?? null,
          unread_count: String(unread),
        },
      ],
    };
  }

  if (n.includes("FROM user_statuses s JOIN users u ON u.id = s.user_id") && n.includes("WHERE s.id = $1")) {
    const statusId = String(params[0]);
    const viewerId = params.length >= 2 ? String(params[1]) : undefined;
    const post = mockState.storedPosts.get(statusId);
    if (!post || post.deleted_at) return { rows: [] };
    let reactionCount = 0;
    let reactedByMe = false;
    for (const r of mockState.storedPostReactions.values()) {
      if (r.status_id === statusId) {
        reactionCount += 1;
        if (viewerId && r.user_id === viewerId) reactedByMe = true;
      }
    }
    return {
      rows: [
        {
          id: post.id,
          user_id: post.user_id,
          type: "text",
          text_content: post.text_content,
          background_color: "#000000",
          image_public_id: null,
          image_url: null,
          image_mime_type: null,
          image_byte_size: null,
          video_public_id: null,
          video_preview_public_id: null,
          video_url: null,
          video_mime_type: null,
          video_byte_size: null,
          video_duration_seconds: null,
          video_width: null,
          video_height: null,
          audio_public_id: null,
          audio_url: null,
          audio_mime_type: null,
          audio_byte_size: null,
          audio_duration_seconds: null,
          audio_waveform: null,
          visibility: "public",
          expires_at: null,
          created_at: post.created_at,
          author_name: "Author",
          author_username: "author",
          author_avatar_url: null,
          author_is_verified: false,
          author_verified_until: null,
          reaction_count: reactionCount,
          comment_count: 0,
          view_count: 0,
          reacted_by_me: reactedByMe,
        },
      ],
    };
  }

  if (n.includes("FROM user_statuses s JOIN users u ON u.id = s.user_id") && n.includes("ORDER BY s.created_at DESC")) {
    const viewerId = params.length >= 3 ? String(params[2]) : undefined;
    const rows = Array.from(mockState.storedPosts.values())
      .filter((p) => !p.deleted_at)
      .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
      .map((post) => {
        let reactionCount = 0;
        let reactedByMe = false;
        for (const r of mockState.storedPostReactions.values()) {
          if (r.status_id === post.id) {
            reactionCount += 1;
            if (viewerId && r.user_id === viewerId) reactedByMe = true;
          }
        }
        return {
          id: post.id,
          user_id: post.user_id,
          type: "text",
          text_content: post.text_content,
          background_color: "#000000",
          image_public_id: null,
          image_url: null,
          image_mime_type: null,
          image_byte_size: null,
          video_public_id: null,
          video_preview_public_id: null,
          video_url: null,
          video_mime_type: null,
          video_byte_size: null,
          video_duration_seconds: null,
          video_width: null,
          video_height: null,
          audio_public_id: null,
          audio_url: null,
          audio_mime_type: null,
          audio_byte_size: null,
          audio_duration_seconds: null,
          audio_waveform: null,
          visibility: "public",
          expires_at: null,
          created_at: post.created_at,
          author_name: "Author",
          author_username: "author",
          author_avatar_url: null,
          author_is_verified: false,
          author_verified_until: null,
          reaction_count: reactionCount,
          comment_count: 0,
          view_count: 0,
          reacted_by_me: reactedByMe,
        };
      });
    return { rows };
  }

  if (n.startsWith("SELECT COUNT(*)::text AS total FROM user_statuses")) {
    return {
      rows: [
        {
          total: String(
            Array.from(mockState.storedPosts.values()).filter((p) => !p.deleted_at)
              .length
          ),
        },
      ],
    };
  }

  if (n.startsWith("SELECT status_id, user_id FROM status_reactions WHERE status_id = ANY")) {
    const sIds = new Set((params[0] as string[]) ?? []);
    const uIds = new Set((params[1] as string[]) ?? []);
    const rows = Array.from(mockState.storedPostReactions.values()).filter(
      (r) => sIds.has(r.status_id) && uIds.has(r.user_id)
    );
    return { rows };
  }

  if (n.startsWith("INSERT INTO status_reactions")) {
    if (mockState.holdNextInsert) {
      mockState.holdNextInsert = false;
      mockState.insertStartedPromiseResolve?.();
      mockState.insertStartedPromiseResolve = null;
      await new Promise<void>((resolve) => {
        mockState.deferredInsertResolve = resolve;
      });
    }
    mockState.loveInsertCalls += 1;
    if (mockState.failNextInserts > 0) {
      mockState.failNextInserts -= 1;
      throw new Error("Simulated PostgreSQL love insert error");
    }
    const statusIds = (params[0] as string[]) ?? [];
    const userIds = (params[1] as string[]) ?? [];
    let inserted = 0;
    for (let i = 0; i < statusIds.length; i++) {
      const sid = statusIds[i];
      const uid = userIds[i];
      const post = mockState.storedPosts.get(sid);
      if (!post || post.deleted_at) continue;
      const key = `${sid}:${uid}`;
      if (!mockState.storedPostReactions.has(key)) {
        mockState.storedPostReactions.set(key, { status_id: sid, user_id: uid });
        inserted += 1;
      }
    }
    return { rows: [], rowCount: inserted };
  }

  if (n.startsWith("DELETE FROM status_reactions sr USING")) {
    if (mockState.holdNextInsert) {
      mockState.holdNextInsert = false;
      mockState.insertStartedPromiseResolve?.();
      mockState.insertStartedPromiseResolve = null;
      await new Promise<void>((resolve) => {
        mockState.deferredInsertResolve = resolve;
      });
    }
    mockState.loveDeleteCalls += 1;
    if (mockState.failNextInserts > 0) {
      mockState.failNextInserts -= 1;
      throw new Error("Simulated PostgreSQL love delete error");
    }
    const statusIds = (params[0] as string[]) ?? [];
    const userIds = (params[1] as string[]) ?? [];
    let removed = 0;
    for (let i = 0; i < statusIds.length; i++) {
      if (mockState.storedPostReactions.delete(`${statusIds[i]}:${userIds[i]}`)) {
        removed += 1;
      }
    }
    return { rows: [], rowCount: removed };
  }

  if (n.startsWith("SELECT id, user_id, image_public_id") && n.includes("FROM user_statuses WHERE id = $1")) {
    const p = mockState.storedPosts.get(String(params[0]));
    return { rows: p ? [p] : [] };
  }

  if (
    n.startsWith("UPDATE user_statuses SET deleted_at = NOW() WHERE id = $1") ||
    n.startsWith("DELETE FROM user_statuses WHERE id = $1")
  ) {
    const id = String(params[0]);
    const p = mockState.storedPosts.get(id);
    if (p && p.user_id === String(params[1])) {
      mockState.storedPosts.delete(id);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }

  if (n.startsWith("INSERT INTO notifications")) {
    if (mockState.failNextNotificationInserts > 0) {
      mockState.failNextNotificationInserts -= 1;
      throw new Error("Simulated notification DB error");
    }
    const recipientId = String(params[0]);
    const actorId = String(params[1]);
    const statusId = String(params[2]);
    const post = mockState.storedPosts.get(statusId);
    if (!post || post.deleted_at) {
      return { rows: [] };
    }
    const duplicateUnread = mockState.storedNotifications.some(
      (nt) =>
        nt.recipient_id === recipientId &&
        nt.actor_id === actorId &&
        nt.status_id === statusId
    );
    if (duplicateUnread) return { rows: [] };
    const id = crypto.randomUUID();
    mockState.storedNotifications.push({
      id,
      recipient_id: recipientId,
      actor_id: actorId,
      status_id: statusId,
    });
    return { rows: [{ id, created_at: new Date() }] };
  }

  return { rows: [], rowCount: 0 };
}

vi.mock("../src/config/database", () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => dispatchSql(sql, params)),
  withTransaction: vi.fn(async (cb: (client: { query: typeof dispatchSql }) => Promise<unknown>) => {
    if (mockState.activePoolTransactions >= mockState.maxPoolConnections) {
      await new Promise<void>((resolve) => {
        mockState.poolWaiters.push(resolve);
      });
    }
    mockState.activePoolTransactions += 1;
    const snapMsgCount = mockState.pendingRelationshipMessages;
    const snapCharCount = mockState.pendingRelationshipChars;
    const snapAttempts = mockState.quotaUpdateAttempts;
    try {
      const client = {
        query: vi.fn(async (sql: string, params: unknown[] = []) => dispatchSql(sql, params)),
      };
      const res = await cb(client);
      if (mockState.quotaUpdateAttempts > snapAttempts) {
        mockState.committedQuotaUpdates +=
          mockState.quotaUpdateAttempts - snapAttempts;
      }
      return res;
    } catch (err) {
      mockState.pendingRelationshipMessages = snapMsgCount;
      mockState.pendingRelationshipChars = snapCharCount;
      mockState.rolledBackTransactions += 1;
      throw err;
    } finally {
      mockState.activePoolTransactions -= 1;
      const next = mockState.poolWaiters.shift();
      next?.();
    }
  }),
  pool: {},
}));

vi.mock("../src/sockets/io", () => ({
  getSocketIO: () => ({
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => {
        mockState.emittedSocketEvents.push({ room, event, payload });
      },
    }),
    in: () => ({
      socketsJoin: () => {},
      socketsLeave: () => {},
    }),
  }),
}));

vi.mock("../src/sockets/presence", () => ({
  isUserOnline: (userId: string) => userId === "user-2",
}));

vi.mock("../src/modules/notifications/push.service", () => ({
  sendMessagePushNotification: vi.fn(async () => undefined),
  cancelPendingMessagePushJobs: vi.fn(async (messageIds: string[]) => {
    mockState.cancelledPushIds.push(...messageIds);
  }),
}));

import {
  beginMessageBatchShutdown,
  estimateQueuedLoveBytes,
  estimateQueuedMessageBytes,
  flushMessageBatch,
  flushMessageBatchOnShutdown,
  GlobalMessageBatcher,
  MESSAGE_BATCH_MAX_QUEUE_BYTES,
  MESSAGE_BATCH_SIZE,
  MESSAGE_BATCH_TIMEOUT_MS,
  messageBatcher,
} from "../src/modules/messages/message-batcher";
import {
  deleteExpiredMessages,
  deleteMessage,
  editMessage,
  getConversationMessages,
  markConversationAsRead,
  markMessageAsRead,
  markPendingMessagesDelivered,
  sendMessage,
  setMessagePinned,
  starMessage,
  toggleMessageReaction,
} from "../src/modules/messages/messages.service";
import {
  deleteOwnStatus,
  getStatusById,
  listPublicStatuses,
  toggleStatusLoveReaction,
} from "../src/modules/statuses/statuses.service";
import { listUserConversations } from "../src/modules/conversations/conversations.service";
import { createAttachmentUploadToken } from "../src/modules/messages/cloudinary.service";
import { buildSocketErrorAck } from "../src/sockets/socket.events";
import { AppError } from "../src/utils/app-error";
import { ZodError } from "zod";

function makeQueuedInput(index: number, overrides: Partial<Parameters<GlobalMessageBatcher["enqueue"]>[0]> = {}) {
  return {
    conversationId: overrides.conversationId ?? "00000000-0000-4000-8000-000000000001",
    senderId: overrides.senderId ?? "user-1",
    replyToId: null,
    content: `msg-${index}`,
    messageType: "text" as const,
    expiresAt: null,
    isEncrypted: false,
    encryptionVersion: null,
    senderDeviceId: null,
    encryptedEnvelopes: null,
    clientMessageId: null,
    disappearingTtlSeconds: null,
    recipientStatuses: [{ userId: "user-2", status: "sent" as const }],
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  await messageBatcher.waitForActiveFlush();
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
  }
}

describe("Global In-Memory Message Batcher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-30T00:00:00.000Z"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    resetMockState();
    messageBatcher.resetForTests();
  });

  afterEach(() => {
    messageBatcher.resetForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("1. 99 messages do not immediately trigger an INSERT", async () => {
    for (let i = 0; i < 99; i++) {
      messageBatcher.enqueue(makeQueuedInput(i));
    }

    await flushMicrotasks();

    expect(MESSAGE_BATCH_SIZE).toBe(100);
    expect(messageBatcher.getQueueLength()).toBe(99);
    expect(mockState.bulkInsertCalls).toHaveLength(0);
    expect(mockState.storedMessages.size).toBe(0);
  });

  it("2. 100 messages trigger exactly one bulk INSERT", async () => {
    for (let i = 0; i < 100; i++) {
      messageBatcher.enqueue(makeQueuedInput(i));
    }

    await flushMicrotasks();

    expect(mockState.bulkInsertCalls).toHaveLength(1);
    expect(mockState.bulkInsertCalls[0].rowCount).toBe(100);
    expect(mockState.storedMessages.size).toBe(100);
    expect(mockState.statusInsertCalls).toBe(1);
    expect(mockState.storedStatuses.size).toBe(100);
    expect(messageBatcher.getQueueLength()).toBe(0);

    // Advancing past 5 minutes after batch flush must not trigger another INSERT
    await vi.advanceTimersByTimeAsync(MESSAGE_BATCH_TIMEOUT_MS);
    expect(mockState.bulkInsertCalls).toHaveLength(1);
  });

  it("3. 5-minute timeout flushes fewer than 100 messages", async () => {
    for (let i = 0; i < 7; i++) {
      messageBatcher.enqueue(makeQueuedInput(i));
    }

    await vi.advanceTimersByTimeAsync(MESSAGE_BATCH_TIMEOUT_MS - 1);
    expect(mockState.bulkInsertCalls).toHaveLength(0);
    expect(messageBatcher.getQueueLength()).toBe(7);

    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();

    expect(mockState.bulkInsertCalls).toHaveLength(1);
    expect(mockState.bulkInsertCalls[0].rowCount).toBe(7);
    expect(mockState.storedMessages.size).toBe(7);
    expect(messageBatcher.getQueueLength()).toBe(0);
  });

  it("4. Additional messages do not reset the original 5-minute timer", async () => {
    messageBatcher.enqueue(makeQueuedInput(1));

    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    messageBatcher.enqueue(makeQueuedInput(2));

    await vi.advanceTimersByTimeAsync(2 * 60 * 1000);
    messageBatcher.enqueue(makeQueuedInput(3));

    // 4 minutes elapsed since M1: still not flushed
    expect(mockState.bulkInsertCalls).toHaveLength(0);

    // 1 more minute -> 5 minutes from M1 (only 1 minute from M3): must flush all 3
    await vi.advanceTimersByTimeAsync(60 * 1000);
    await flushMicrotasks();

    expect(mockState.bulkInsertCalls).toHaveLength(1);
    expect(mockState.bulkInsertCalls[0].rowCount).toBe(3);
    expect(mockState.storedMessages.size).toBe(3);
    expect(messageBatcher.getQueueLength()).toBe(0);
  });

  it("5. Successful INSERT removes only the flushed messages", async () => {
    const batcher = new GlobalMessageBatcher({ batchSize: 100 });
    // Hold the first flush in flight while a 101st message arrives
    mockState.holdNextInsert = true;
    const insertStarted = new Promise<void>((resolve) => {
      mockState.insertStartedPromiseResolve = resolve;
    });

    for (let i = 0; i < 100; i++) {
      batcher.enqueue(makeQueuedInput(i));
    }

    await insertStarted;
    expect(batcher.isFlushInProgress()).toBe(true);

    const lateMsg = batcher.enqueue(makeQueuedInput(100));
    expect(batcher.getQueueLength()).toBe(101);

    mockState.deferredInsertResolve?.();
    await batcher.waitForActiveFlush();

    expect(mockState.bulkInsertCalls).toHaveLength(1);
    expect(mockState.bulkInsertCalls[0].rowCount).toBe(100);
    expect(mockState.storedMessages.size).toBe(100);
    expect(mockState.storedMessages.has(lateMsg.id)).toBe(false);
    expect(batcher.getQueueLength()).toBe(1);
    expect(batcher.getById(lateMsg.id)).not.toBeNull();

    batcher.resetForTests();
  });

  it("6. Failed INSERT retains all messages in RAM and retries with controlled backoff", async () => {
    mockState.failNextInserts = 2;

    for (let i = 0; i < 100; i++) {
      messageBatcher.enqueue(makeQueuedInput(i));
    }

    await flushMicrotasks();

    // Attempt 1 failed -> all 100 messages retained in queue
    expect(mockState.bulkInsertCalls).toHaveLength(1);
    expect(mockState.storedMessages.size).toBe(0);
    expect(messageBatcher.getQueueLength()).toBe(100);

    // Backoff 1: 1000ms
    await vi.advanceTimersByTimeAsync(999);
    expect(mockState.bulkInsertCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();

    // Attempt 2 failed -> all 100 messages still retained
    expect(mockState.bulkInsertCalls).toHaveLength(2);
    expect(mockState.storedMessages.size).toBe(0);
    expect(messageBatcher.getQueueLength()).toBe(100);

    // Backoff 2: 2000ms
    await vi.advanceTimersByTimeAsync(1999);
    expect(mockState.bulkInsertCalls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await flushMicrotasks();

    // Attempt 3 succeeds
    expect(mockState.bulkInsertCalls).toHaveLength(3);
    expect(mockState.storedMessages.size).toBe(100);
    expect(messageBatcher.getQueueLength()).toBe(0);
  });

  it("7. Messages arriving during an active flush are preserved and flushed on next cycle", async () => {
    mockState.holdNextInsert = true;
    const insertStarted = new Promise<void>((resolve) => {
      mockState.insertStartedPromiseResolve = resolve;
    });

    for (let i = 0; i < 5; i++) {
      messageBatcher.enqueue(makeQueuedInput(i));
    }

    const flushPromise = flushMessageBatch();
    await insertStarted;

    // Arrive during active flush
    const msgDuringFlush1 = messageBatcher.enqueue(makeQueuedInput(900));
    const msgDuringFlush2 = messageBatcher.enqueue(makeQueuedInput(901));

    mockState.deferredInsertResolve?.();
    expect(await flushPromise).toBe(true);

    expect(mockState.storedMessages.size).toBe(5);
    expect(messageBatcher.getQueueLength()).toBe(2);
    expect(messageBatcher.getById(msgDuringFlush1.id)).not.toBeNull();
    expect(messageBatcher.getById(msgDuringFlush2.id)).not.toBeNull();

    // Advancing 5 minutes flushes the preserved messages
    await vi.advanceTimersByTimeAsync(MESSAGE_BATCH_TIMEOUT_MS);
    await flushMicrotasks();

    expect(mockState.storedMessages.size).toBe(7);
    expect(mockState.storedMessages.has(msgDuringFlush1.id)).toBe(true);
    expect(mockState.storedMessages.has(msgDuringFlush2.id)).toBe(true);
    expect(messageBatcher.getQueueLength()).toBe(0);
  });

  it("8. Concurrent flush attempts do not create duplicate processing", async () => {
    mockState.holdNextInsert = true;
    const insertStarted = new Promise<void>((resolve) => {
      mockState.insertStartedPromiseResolve = resolve;
    });

    for (let i = 0; i < 10; i++) {
      messageBatcher.enqueue(makeQueuedInput(i));
    }

    const p1 = flushMessageBatch();
    await insertStarted;

    const p2 = flushMessageBatch();
    const p3 = flushMessageBatch();

    mockState.deferredInsertResolve?.();
    const results = await Promise.all([p1, p2, p3]);

    expect(results).toEqual([true, true, true]);
    expect(mockState.bulkInsertCalls).toHaveLength(1);
    expect(mockState.storedMessages.size).toBe(10);
    expect(messageBatcher.getQueueLength()).toBe(0);
  });

  it("9. Retry does not create duplicate database records when first attempt committed before network drop", async () => {
    mockState.failAfterCommit = true;

    const clientMessageId = crypto.randomUUID();
    const queued = messageBatcher.enqueue(
      makeQueuedInput(1, { clientMessageId })
    );
    messageBatcher.enqueue(makeQueuedInput(2));

    const firstResult = await flushMessageBatch();
    expect(firstResult).toBe(false);
    // Rows actually committed on DB before network error
    expect(mockState.storedMessages.size).toBe(2);
    // Batcher retained them because error was thrown
    expect(messageBatcher.getQueueLength()).toBe(2);

    // Retry fires after 1000ms backoff -> ON CONFLICT DO NOTHING prevents duplicates
    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();

    expect(mockState.bulkInsertCalls).toHaveLength(2);
    expect(mockState.storedMessages.size).toBe(2);
    expect(mockState.storedMessages.get(queued.id)?.client_message_id).toBe(
      clientMessageId
    );
    expect(messageBatcher.getQueueLength()).toBe(0);
  });

  it("10. Multiple users and conversations share the same global queue", async () => {
    const convA = "00000000-0000-4000-8000-00000000000a";
    const convB = "00000000-0000-4000-8000-00000000000b";
    const convC = "00000000-0000-4000-8000-00000000000c";

    for (let i = 0; i < 40; i++) {
      messageBatcher.enqueue(makeQueuedInput(i, { senderId: "user-1", conversationId: convA }));
    }
    for (let i = 0; i < 35; i++) {
      messageBatcher.enqueue(makeQueuedInput(i, { senderId: "user-2", conversationId: convB }));
    }
    expect(mockState.bulkInsertCalls).toHaveLength(0);
    expect(messageBatcher.getQueueLength()).toBe(75);

    for (let i = 0; i < 25; i++) {
      messageBatcher.enqueue(makeQueuedInput(i, { senderId: "user-3", conversationId: convC }));
    }
    await flushMicrotasks();

    expect(mockState.bulkInsertCalls).toHaveLength(1);
    expect(mockState.bulkInsertCalls[0].rowCount).toBe(100);
    expect(mockState.storedMessages.size).toBe(100);
    expect(messageBatcher.getQueueLength()).toBe(0);

    const distinctConvs = new Set(
      Array.from(mockState.storedMessages.values()).map((m) => m.conversation_id)
    );
    const distinctSenders = new Set(
      Array.from(mockState.storedMessages.values()).map((m) => m.sender_id)
    );
    expect(distinctConvs).toEqual(new Set([convA, convB, convC]));
    expect(distinctSenders).toEqual(new Set(["user-1", "user-2", "user-3"]));
  });

  it("delivers Socket.IO message:new immediately without waiting for DB batch flush, and preserves all fields on flush", async () => {
    const convId = "00000000-0000-4000-8000-000000000099";
    const replyToId = crypto.randomUUID();
    const first = await sendMessage(convId, "user-1", {
      content: "[Encrypted message]",
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: "PARENT" },
      ],
      clientMessageId: crypto.randomUUID(),
    });
    expect(first.id).toBeTruthy();

    const attachmentToken = createAttachmentUploadToken({
      conversationId: convId,
      senderId: "user-1",
      fileName: "photo.png",
      mimeType: "image/png",
      byteSize: 4096,
      cloudinaryPublicId: "qmeet/att/photo",
      cloudinaryUrl: "https://res.cloudinary.com/demo/raw/upload/photo.png",
      cloudinaryResourceType: "raw",
    });

    const clientMessageId = crypto.randomUUID();
    const sent = await sendMessage(convId, "user-1", {
      content: "[Encrypted message]",
      messageType: "image",
      replyToId: first.id,
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: "CIPHER" },
      ],
      attachmentToken,
      clientMessageId,
    });

    // Socket.IO delivered immediately while DB has 0 INSERTs yet
    expect(mockState.bulkInsertCalls).toHaveLength(0);
    expect(mockState.emittedSocketEvents).toHaveLength(2);
    expect(mockState.emittedSocketEvents[1].event).toBe("message:new");
    expect((mockState.emittedSocketEvents[1].payload as { id: string }).id).toBe(sent.id);
    expect(sent.status).toBe("delivered"); // user-2 is mocked online
    expect(sent.attachment?.fileName).toBe("photo.png");

    // Offline sync / history and read receipts work before DB flush
    const history = await getConversationMessages(convId, "user-2", 1, 15, null, 202);
    expect(history.items).toHaveLength(2);
    expect(history.items[1].id).toBe(sent.id);
    expect(history.items[1].encryptedEnvelopes).toHaveLength(1);
    expect(history.items[1].replyTo?.id).toBe(first.id);

    await markMessageAsRead(sent.id, "user-2");

    // Flush via graceful shutdown -> single bulk INSERT preserves all fields
    const ok = await flushMessageBatchOnShutdown();
    expect(ok).toBe(true);
    expect(mockState.bulkInsertCalls).toHaveLength(1);
    expect(mockState.bulkInsertCalls[0].rowCount).toBe(2);
    expect(mockState.attachmentInsertCalls).toBe(1);
    expect(mockState.statusInsertCalls).toBe(1);

    const persisted = mockState.storedMessages.get(sent.id)!;
    expect(persisted.conversation_id).toBe(convId);
    expect(persisted.sender_id).toBe("user-1");
    expect(persisted.reply_to_id).toBe(first.id);
    expect(persisted.is_encrypted).toBe(true);
    expect(persisted.encryption_version).toBe(1);
    expect(persisted.sender_device_id).toBe(11);
    expect(persisted.client_message_id).toBe(clientMessageId);
    expect(mockState.storedAttachments.get(sent.id)?.file_name).toBe("photo.png");
    expect(mockState.storedStatuses.get(`${sent.id}:user-2`)?.status).toBe("read");

    // Also verify replyToId helper doesn't fail unused import check
    expect(replyToId).toBeTruthy();
  });

  it("coalesces concurrent clientMessageId sends so only one UUID enters RAM and DB", async () => {
    const convId = "00000000-0000-4000-8000-000000000010";
    const clientMessageId = crypto.randomUUID();

    const [m1, m2] = await Promise.all([
      sendMessage(convId, "user-1", {
        content: "[Encrypted message]",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 11,
        encryptedEnvelopes: [
          { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: "HELLO" },
        ],
        clientMessageId,
      }),
      sendMessage(convId, "user-1", {
        content: "[Encrypted message]",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 11,
        encryptedEnvelopes: [
          { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: "HELLO" },
        ],
        clientMessageId,
      }),
    ]);

    expect(m1.id).toBe(m2.id);
    expect(m1.persisted).toBe(false);
    expect(m2.deduped).toBe(true);
    expect(messageBatcher.getQueueLength()).toBe(1);

    await flushMessageBatch();
    expect(mockState.storedMessages.size).toBe(1);
    expect(mockState.storedStatuses.size).toBe(1);
  });

  it("prevents ON CONFLICT DO NOTHING child FK errors and isolates permanent poison records without blocking valid messages", async () => {
    const convId = "00000000-0000-4000-8000-000000000011";
    const badConvId = "00000000-0000-4000-8000-000000000bad";
    const existingCmId = crypto.randomUUID();
    const existingId = crypto.randomUUID();

    // Pre-existing row in DB with same clientMessageId
    mockState.storedMessages.set(existingId, {
      id: existingId,
      conversation_id: convId,
      sender_id: "user-1",
      reply_to_id: null,
      content: "already committed",
      message_type: "text",
      expires_at: null,
      is_encrypted: false,
      encryption_version: null,
      sender_device_id: null,
      encrypted_envelopes: null,
      client_message_id: existingCmId,
      disappearing_ttl_seconds: null,
      first_read_at: null,
      read_completed_at: null,
      created_at: new Date(),
      updated_at: new Date(),
    });

    // Simulate a duplicate UUID + existing clientMessageId alongside a valid message
    // and an unpersistable deleted-conversation message
    mockState.badConversationId = badConvId;
    const validMsg = messageBatcher.enqueue(
      makeQueuedInput(1, { conversationId: convId })
    );
    const dupMsg = messageBatcher.enqueue(
      makeQueuedInput(2, {
        conversationId: convId,
        clientMessageId: existingCmId,
        attachment: {
          id: crypto.randomUUID(),
          fileName: "dup.png",
          mimeType: "image/png",
          byteSize: 100,
          cloudinaryPublicId: "p",
          cloudinaryUrl: "https://res.cloudinary.com/demo/raw/upload/dup.png",
          cloudinaryResourceType: "raw",
        },
      })
    );
    const poisonMsg = messageBatcher.enqueue(
      makeQueuedInput(3, { conversationId: badConvId })
    );

    const flushed = await flushMessageBatch();
    expect(flushed).toBe(true);
    expect(messageBatcher.getQueueLength()).toBe(0);
    // Valid message persisted; duplicate skipped cleanly without 23503 FK crash; poison message discarded
    expect(mockState.storedMessages.has(validMsg.id)).toBe(true);
    expect(mockState.storedMessages.has(dupMsg.id)).toBe(false);
    expect(mockState.storedMessages.has(poisonMsg.id)).toBe(false);
    expect(mockState.cancelledPushIds).toContain(poisonMsg.id);
  });

  it("handles disappearing parent expiration before queued reply flushes without poisoning batch", async () => {
    const convId = "00000000-0000-4000-8000-000000000012";
    mockState.disappearingTtl = 30;

    const parent = await sendMessage(convId, "user-1", {
      content: "[Encrypted message]",
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: "EPHEMERAL" },
      ],
    });
    const reply = await sendMessage(convId, "user-2", {
      content: "[Encrypted message]",
      replyToId: parent.id,
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 22,
      encryptedEnvelopes: [
        { recipientUserId: "user-1", recipientDeviceId: 101, type: 3, body: "REPLY" },
      ],
    });

    // Read parent so it gets an expiry, then force-expire it in RAM
    await markMessageAsRead(parent.id, "user-2");
    const queuedParent = messageBatcher.getById(parent.id)!;
    queuedParent.expiresAt = new Date(Date.now() - 1000);

    const swept = await deleteExpiredMessages(100);
    expect(swept.map((s) => s.messageId)).toContain(parent.id);
    expect(mockState.cancelledPushIds).toContain(parent.id);

    // Reply had its dangling replyToId cleared and flushes cleanly
    await flushMessageBatch();
    expect(mockState.storedMessages.has(reply.id)).toBe(true);
    expect(mockState.storedMessages.get(reply.id)?.reply_to_id).toBeNull();

    // Also test layer-2 fallback when a DB parent disappeared after reply was queued
    const deletedDbParentId = crypto.randomUUID();
    mockState.badReplyToId = deletedDbParentId;
    const orphanReply = messageBatcher.enqueue(
      makeQueuedInput(99, { conversationId: convId, replyToId: deletedDbParentId })
    );
    expect(await flushMessageBatch()).toBe(true);
    expect(mockState.storedMessages.has(orphanReply.id)).toBe(true);
    expect(mockState.storedMessages.get(orphanReply.id)?.reply_to_id).toBeNull();
  });

  it("avoids pool deadlock in editMessage when a flush is active with pool max = 1", async () => {
    const convId = "00000000-0000-4000-8000-000000000013";
    mockState.maxPoolConnections = 1;

    const sent = await sendMessage(convId, "user-1", {
      content: "[Encrypted message]",
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: "before-edit" },
      ],
    });

    // Hold persistBatch (using the 1 available pool connection)
    mockState.holdNextInsert = true;
    const insertStarted = new Promise<void>((resolve) => {
      mockState.insertStartedPromiseResolve = resolve;
    });
    const flushPromise = flushMessageBatch();
    await insertStarted;

    // editMessage waits outside any transaction so it never deadlocks the 1-connection pool
    const editPromise = editMessage(sent.id, "user-1", "[Encrypted message]", {
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: "after-edit" },
      ],
    });

    mockState.deferredInsertResolve?.();
    const [flushedOk, edited] = await Promise.all([flushPromise, editPromise]);

    expect(flushedOk).toBe(true);
    expect(edited.content).toBe("[Encrypted message]");
    expect(mockState.storedMessages.get(sent.id)?.content).toBe("[Encrypted message]");

    // Also verify when flush starts DURING editMessage's authorizeConversation transaction
    const sent2 = await sendMessage(convId, "user-1", {
      content: "[Encrypted message]",
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: "before-edit-2" },
      ],
    });
    let startedFlushMidAuthz = false;
    const insert2Started = new Promise<void>((resolve) => {
      mockState.insertStartedPromiseResolve = resolve;
    });
    mockState.onQueryHook = (sql) => {
      if (!startedFlushMidAuthz && sql.includes("effective_status")) {
        startedFlushMidAuthz = true;
        mockState.holdNextInsert = true;
        void flushMessageBatch();
      }
    };
    const editPromise2 = editMessage(sent2.id, "user-1", "[Encrypted message]", {
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: "after-edit-2" },
      ],
    });
    await insert2Started;
    mockState.deferredInsertResolve?.();
    const edited2 = await editPromise2;
    await messageBatcher.waitForActiveFlush();
    expect(edited2.content).toBe("[Encrypted message]");
    expect(mockState.storedMessages.get(sent2.id)?.content).toBe("[Encrypted message]");
  });

  it("enforces hard RAM queue capacity limit with 503 MESSAGE_QUEUE_OVERLOADED without dropping existing messages", async () => {
    const bounded = new GlobalMessageBatcher({ batchSize: 100, maxQueueSize: 105 });
    mockState.failNextInserts = 1;

    for (let i = 0; i < 105; i++) {
      bounded.enqueue(makeQueuedInput(i));
    }
    await bounded.waitForActiveFlush();
    expect(bounded.getQueueLength()).toBe(105);

    expect(() => bounded.enqueue(makeQueuedInput(106))).toThrowError(
      expect.objectContaining({
        statusCode: 503,
        code: "MESSAGE_QUEUE_OVERLOADED",
      })
    );
    expect(bounded.getQueueLength()).toBe(105);
    bounded.resetForTests();
  });

  it("keeps read, conversation-read, and delivery receipts consistent across concurrent flushes", async () => {
    const convId = "00000000-0000-4000-8000-000000000014";
    mockState.disappearingTtl = 30;

    // 1. markMessageAsRead sets disappearing expiry BEFORE awaiting DB last_read_at
    const m1 = await sendMessage(convId, "user-1", {
      content: "[Encrypted message]",
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: "disappearing" },
      ],
    });
    let triggeredFlushDuringLastRead = false;
    mockState.onQueryHook = (sql) => {
      if (!triggeredFlushDuringLastRead && sql.includes("UPDATE conversation_participants SET last_read_at")) {
        triggeredFlushDuringLastRead = true;
        void flushMessageBatch();
      }
    };
    const readRes = await markMessageAsRead(m1.id, "user-2");
    await messageBatcher.waitForActiveFlush();
    expect(readRes.expiresAt).toBeTruthy();
    expect(mockState.storedMessages.get(m1.id)?.read_completed_at).toBeTruthy();
    expect(mockState.storedMessages.get(m1.id)?.expires_at).toBeTruthy();
    mockState.onQueryHook = null;

    // 2. markConversationAsRead catches messages that flush mid-transaction
    const m2 = await sendMessage(convId, "user-1", {
      content: "[Encrypted message]",
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: "mid-tx read" },
      ],
    });
    let flushedMidConvRead = false;
    mockState.onQueryHook = async (sql) => {
      if (!flushedMidConvRead && sql.includes("UPDATE message_statuses ms SET status = 'read'")) {
        flushedMidConvRead = true;
        await flushMessageBatch();
      }
    };
    const convRead = await markConversationAsRead(convId, "user-2");
    expect(convRead.updatedMessageIds).toContain(m2.id);
    expect(mockState.storedStatuses.get(`${m2.id}:user-2`)?.status).toBe("read");
    mockState.onQueryHook = null;

    // 3. markPendingMessagesDelivered catches messages that flush mid-query
    const m3 = messageBatcher.enqueue(
      makeQueuedInput(3, {
        conversationId: convId,
        senderId: "user-1",
        recipientStatuses: [{ userId: "user-3", status: "sent" }],
      })
    );
    let flushedMidDelivery = false;
    mockState.onQueryHook = async (sql) => {
      if (!flushedMidDelivery && sql.includes("UPDATE message_statuses ms SET status = 'delivered'")) {
        flushedMidDelivery = true;
        await flushMessageBatch();
      }
    };
    await markPendingMessagesDelivered("user-3");
    expect(mockState.storedStatuses.get(`${m3.id}:user-3`)?.status).toBe("delivered");
  });

  it("prevents unreadCount double-counting and pagination total drift when flush completes mid-query", async () => {
    const convId = "00000000-0000-4000-8000-000000000077";
    const enc77 = (body: string) => ({
      content: "[Encrypted message]",
      isEncrypted: true as const,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body },
      ],
    });
    await sendMessage(convId, "user-1", enc77("unread 1"));
    await sendMessage(convId, "user-1", enc77("unread 2"));

    let flushedMidList = false;
    mockState.onQueryHook = async (sql) => {
      if (!flushedMidList && sql.includes("AS unread_count FROM conversations c")) {
        flushedMidList = true;
        await flushMessageBatch();
      }
    };

    const convs = await listUserConversations("user-2", "", 1, 20);
    expect(convs.items[0].unreadCount).toBe(2);
    mockState.onQueryHook = null;

    await sendMessage(convId, "user-1", enc77("unread 3"));
    let flushedMidHistory = false;
    mockState.onQueryHook = async (sql) => {
      if (!flushedMidHistory && sql.includes("SELECT COUNT(*) AS total FROM messages m")) {
        flushedMidHistory = true;
        await flushMessageBatch();
      }
    };
    const history = await getConversationMessages(convId, "user-2", 1, 15);
    expect(history.pagination.total).toBe(3);
    expect(history.items).toHaveLength(3);
    expect(history.items.every((i) => i.persisted === true)).toBe(true);
  });

  it("rejects enqueues after shutdown begins and enforces shutdown timeout shorter than 10s", async () => {
    const convId = "00000000-0000-4000-8000-000000000015";
    const enc15 = (body: string) => ({
      content: "[Encrypted message]",
      isEncrypted: true as const,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body },
      ],
    });
    await sendMessage(convId, "user-1", enc15("queued before shutdown"));

    // Hold DB insert so shutdown flush hits its shorter 250ms timeout
    mockState.holdNextInsert = true;
    const shutdownPromise = flushMessageBatchOnShutdown(250);
    await vi.advanceTimersByTimeAsync(250);
    expect(await shutdownPromise).toBe(false);

    mockState.deferredInsertResolve?.();
    await messageBatcher.waitForActiveFlush();

    // Shutdown flag stays active: late enqueues / sends must be rejected with 503
    beginMessageBatchShutdown();
    await expect(
      sendMessage(convId, "user-1", enc15("too late"))
    ).rejects.toMatchObject({
      statusCode: 503,
      code: "SERVER_SHUTTING_DOWN",
    });
  });

  it("cleans up pending push jobs on queued message delete, enforces legacy quota, and uses DB-aligned timestamps", async () => {
    const convId = "00000000-0000-4000-8000-000000000016";
    messageBatcher.setDbClockOffsetMs(10_000);
    mockState.pendingLegacyConversation = true;
    const enc16 = (body: string) => ({
      content: "[Encrypted message]",
      isEncrypted: true as const,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body },
      ],
    });

    const m1 = await sendMessage(convId, "user-1", enc16("1"));
    expect(m1.persisted).toBe(false);
    expect(Date.parse(m1.createdAt)).toBeGreaterThanOrEqual(Date.now() + 10_000);

    const pinned = await setMessagePinned(m1.id, "user-1", true);
    expect(Date.parse(pinned.pinnedAt!)).toBeGreaterThanOrEqual(Date.now() + 10_000);

    const deleted = await deleteMessage(m1.id, "user-1");
    expect(Date.parse(deleted.deletedAt!)).toBeGreaterThanOrEqual(Date.now() + 10_000);
    expect(messageBatcher.getById(m1.id)).toBeNull();
    expect(mockState.cancelledPushIds).toContain(m1.id);

    await sendMessage(convId, "user-1", enc16("2"));
    await sendMessage(convId, "user-1", enc16("3"));
    await expect(
      sendMessage(convId, "user-1", enc16("4th exceeds 50-char request quota"))
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "MESSAGE_REQUEST_CHAR_LIMIT_REACHED",
    });
  });

  it("enforces RAM byte limit on large E2EE payloads and rejects with 503 before DB quota changes", async () => {
    expect(MESSAGE_BATCH_MAX_QUEUE_BYTES).toBe(32 * 1024 * 1024);
    const convId = "00000000-0000-4000-8000-000000000081";
    mockState.relationshipPendingConversation = true;

    // Hold inserts so the queue retains the large E2EE payloads during the burst
    mockState.failNextInserts = 5;

    const largeBody = "x".repeat(65_536);
    const largeEnvelopes = Array.from({ length: 180 }, (_, idx) => ({
      recipientUserId: "user-2",
      recipientDeviceId: idx + 1,
      type: 1,
      body: largeBody,
    })); // ~11.8 MB per message

    const m1 = await sendMessage(convId, "user-1", {
      content: "[Encrypted message]",
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 1,
      encryptedEnvelopes: largeEnvelopes,
    });
    const m2 = await sendMessage(convId, "user-1", {
      content: "[Encrypted message]",
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 1,
      encryptedEnvelopes: largeEnvelopes,
    });

    expect(m1.persisted).toBe(false);
    expect(m2.persisted).toBe(false);
    expect(mockState.committedQuotaUpdates).toBe(2);
    expect(messageBatcher.getQueueBytes()).toBeLessThanOrEqual(
      MESSAGE_BATCH_MAX_QUEUE_BYTES
    );

    // 3rd ~11.8 MB message pushes total > 32 MB and must reject with 503 BEFORE quota TX commit
    await expect(
      sendMessage(convId, "user-1", {
        content: "[Encrypted message]",
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 1,
        encryptedEnvelopes: largeEnvelopes,
      })
    ).rejects.toMatchObject({
      statusCode: 503,
      code: "MESSAGE_QUEUE_OVERLOADED",
    });

    expect(mockState.committedQuotaUpdates).toBe(2);
    expect(mockState.pendingRelationshipMessages).toBe(2);
    expect(messageBatcher.getReservedCount()).toBe(0);
    expect(messageBatcher.getReservedBytes()).toBe(0);
  });

  it("accurately tracks byte weight across mutations, flush, failure/retry, deletion, and quarantine", async () => {
    const convId = "00000000-0000-4000-8000-000000000082";
    const attachmentToken = createAttachmentUploadToken({
      conversationId: convId,
      senderId: "user-1",
      fileName: "encrypted-payload.bin",
      mimeType: "application/octet-stream",
      byteSize: 2048,
      cloudinaryPublicId: "callink/test/encrypted-payload",
      cloudinaryUrl: "https://res.cloudinary.com/demo/raw/upload/encrypted-payload.bin",
      cloudinaryResourceType: "raw",
    });

    const msg = await sendMessage(convId, "user-1", {
      content: "[Encrypted attachment]",
      messageType: "file",
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: "att-env" },
      ],
      attachmentToken,
    });
    const record = messageBatcher.getById(msg.id)!;
    const initialBytes = estimateQueuedMessageBytes(record);
    expect(messageBatcher.getQueueBytes()).toBe(initialBytes);
    expect(initialBytes).toBeGreaterThan(256);

    // Mutate queued record (edit, reaction, star, pin, soft delete) and verify recalculation
    await editMessage(msg.id, "user-1", "[Encrypted message]", {
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: "a".repeat(200) },
      ],
    });
    const afterEditBytes = messageBatcher.getQueueBytes();
    expect(afterEditBytes).toBe(
      estimateQueuedMessageBytes(messageBatcher.getById(msg.id)!)
    );
    expect(afterEditBytes).toBeGreaterThan(initialBytes);

    await toggleMessageReaction(msg.id, "user-2", "❤️");
    await starMessage(msg.id, "user-2", true);
    await setMessagePinned(msg.id, "user-1", true);
    expect(messageBatcher.getQueueBytes()).toBe(
      estimateQueuedMessageBytes(messageBatcher.getById(msg.id)!)
    );

    await deleteMessage(msg.id, "user-1");
    expect(messageBatcher.getById(msg.id)).toBeNull();
    expect(messageBatcher.getQueueBytes()).toBe(0);

    // Failed flush retains queue bytes; retry flush drops queue bytes to 0
    const msg2 = await sendMessage(convId, "user-1", {
      content: "[Encrypted message]",
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: "b".repeat(40) },
      ],
    });
    mockState.failNextInserts = 1;
    expect(await flushMessageBatch()).toBe(false);
    expect(messageBatcher.getQueueBytes()).toBe(
      estimateQueuedMessageBytes(messageBatcher.getById(msg2.id)!)
    );

    expect(await flushMessageBatch()).toBe(true);
    expect(messageBatcher.getQueueLength()).toBe(0);
    expect(messageBatcher.getQueueBytes()).toBe(0);

    // Deletion (expired & conversation removal) and quarantine decrement byte count to 0
    const exp = messageBatcher.enqueue(
      makeQueuedInput(1, {
        conversationId: convId,
        expiresAt: new Date(Date.now() - 1000),
      })
    );
    expect(messageBatcher.getQueueBytes()).toBe(exp.estimatedBytes);
    const expiredRemoved = await deleteExpiredMessages(10);
    expect(expiredRemoved.map((e) => e.messageId)).toContain(exp.id);
    expect(messageBatcher.getQueueBytes()).toBe(0);

    const convMsg = messageBatcher.enqueue(
      makeQueuedInput(2, { conversationId: convId })
    );
    expect(messageBatcher.getQueueBytes()).toBe(convMsg.estimatedBytes);
    messageBatcher.removeConversationMessages(convId);
    expect(messageBatcher.getQueueBytes()).toBe(0);

    const badConvId = "00000000-0000-4000-8000-000000000bad";
    mockState.badConversationId = badConvId;
    const bad = messageBatcher.enqueue(
      makeQueuedInput(3, { conversationId: badConvId })
    );
    const good = messageBatcher.enqueue(makeQueuedInput(4, { conversationId: convId }));
    expect(messageBatcher.getQueueBytes()).toBe(
      bad.estimatedBytes + good.estimatedBytes
    );
    expect(await flushMessageBatch()).toBe(true);
    expect(messageBatcher.getQueueLength()).toBe(0);
    expect(messageBatcher.getQueueBytes()).toBe(0);
    expect(mockState.storedMessages.has(good.id)).toBe(true);
    expect(mockState.storedMessages.has(bad.id)).toBe(false);
  });

  it("enforces concurrent queue reservations, releases on rollback, and never waits for flush inside a DB TX", async () => {
    const convId = "00000000-0000-4000-8000-000000000083";

    // Fill queue until only room for 2 concurrent reservations remains
    const probeEnvelope = [
      { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: "probe" },
    ];
    const probeSendOpts = {
      content: "[Encrypted message]",
      isEncrypted: true as const,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: probeEnvelope,
    };
    const headBytes = estimateQueuedMessageBytes({
      conversationId: convId,
      senderId: "user-1",
      replyToId: null,
      content: "[Encrypted message]",
      messageType: "text",
      expiresAt: null,
      isEncrypted: true,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: probeEnvelope,
      clientMessageId: null,
      disappearingTtlSeconds: null,
      recipientStatuses: [{ userId: "user-2", status: "sent" }],
    });

    const hold = messageBatcher.reserveCapacity(
      MESSAGE_BATCH_MAX_QUEUE_BYTES - headBytes * 2
    );

    // Pause concurrent TXs mid-flight right before unhide/touch
    let releaseTxGate!: () => void;
    const txGate = new Promise<void>((resolve) => {
      releaseTxGate = resolve;
    });
    let gatedCount = 0;
    let activeFlushCalledDuringTx = false;
    const waitSpy = vi.spyOn(messageBatcher, "waitForActiveFlush");

    mockState.onQueryHook = async (sql) => {
      if (sql.includes("WITH unhidden")) {
        gatedCount += 1;
        if (mockState.activePoolTransactions > 0 && waitSpy.mock.calls.length > 0) {
          activeFlushCalledDuringTx = true;
        }
        await txGate;
      }
    };

    const p1 = sendMessage(convId, "user-1", probeSendOpts);
    const p2 = sendMessage(convId, "user-1", probeSendOpts);
    // Wait until p1 and p2 are inside TX holding reservations
    for (let i = 0; i < 10 && gatedCount < 2; i++) {
      await Promise.resolve();
    }
    expect(messageBatcher.getReservedCount()).toBe(3);

    // 3rd concurrent send sees reserved capacity and immediately rejects with 503
    await expect(
      sendMessage(convId, "user-1", probeSendOpts)
    ).rejects.toMatchObject({
      statusCode: 503,
      code: "MESSAGE_QUEUE_OVERLOADED",
    });

    releaseTxGate();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.persisted).toBe(false);
    expect(r2.persisted).toBe(false);
    expect(activeFlushCalledDuringTx).toBe(false);
    expect(messageBatcher.getReservedCount()).toBe(1);
    hold.release();
    expect(messageBatcher.getReservedCount()).toBe(0);
    expect(messageBatcher.getReservedBytes()).toBe(0);

    // Transaction rollback (replyCheck 404 or quota failure) must release reservation
    mockState.onQueryHook = null;
    waitSpy.mockRestore();
    mockState.relationshipPendingConversation = true;
    await expect(
      sendMessage(convId, "user-1", {
        ...probeSendOpts,
        replyToId: "00000000-0000-4000-8000-000000009999",
        clientMessageId: crypto.randomUUID(),
      })
    ).rejects.toMatchObject({
      statusCode: 404,
      code: "REPLY_MESSAGE_NOT_FOUND",
    });

    expect(messageBatcher.getReservedCount()).toBe(0);
    expect(messageBatcher.getReservedBytes()).toBe(0);
    expect(mockState.rolledBackTransactions).toBeGreaterThanOrEqual(1);
    expect(mockState.pendingRelationshipMessages).toBe(0);

    // Subsequent send succeeds cleanly after rollback released reservation
    const okMsg = await sendMessage(convId, "user-1", probeSendOpts);
    expect(okMsg.persisted).toBe(false);
  });

  it("prevents duplicate quota increments on concurrent and sequential clientMessageId retries", async () => {
    const convId = "00000000-0000-4000-8000-000000000084";
    mockState.relationshipPendingConversation = true;
    const cmId = crypto.randomUUID();
    const retryOpts = {
      content: "[Encrypted message]",
      isEncrypted: true as const,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: "hi" },
      ],
      clientMessageId: cmId,
    };

    // Concurrent duplicate clientMessageId sends must increment quota only once
    const [first, second] = await Promise.all([
      sendMessage(convId, "user-1", retryOpts),
      sendMessage(convId, "user-1", retryOpts),
    ]);

    expect(second.id).toBe(first.id);
    expect(second.deduped).toBe(true);
    expect(mockState.committedQuotaUpdates).toBe(1);
    expect(mockState.pendingRelationshipMessages).toBe(1);

    // Sequential retry while queued in RAM must not increment quota
    const retryInRam = await sendMessage(convId, "user-1", retryOpts);
    expect(retryInRam.id).toBe(first.id);
    expect(retryInRam.deduped).toBe(true);
    expect(retryInRam.persisted).toBe(false);
    expect(mockState.committedQuotaUpdates).toBe(1);

    // Flush to DB and retry again -> must reconcile to DB row with persisted=true & no extra quota
    expect(await flushMessageBatch()).toBe(true);
    const retryInDb = await sendMessage(convId, "user-1", retryOpts);
    expect(retryInDb.id).toBe(first.id);
    expect(retryInDb.deduped).toBe(true);
    expect(retryInDb.persisted).toBe(true);
    expect(mockState.committedQuotaUpdates).toBe(1);
    expect(mockState.pendingRelationshipMessages).toBe(1);
  });

  it("triggers early flush at 80% byte threshold without breaking 100-message or 5-minute rules", async () => {
    const convId = "00000000-0000-4000-8000-000000000085";
    const byteBatcher = new GlobalMessageBatcher({
      batchSize: 100,
      flushTimeoutMs: MESSAGE_BATCH_TIMEOUT_MS,
      maxQueueSize: 2_000,
      maxQueueBytes: 5_000, // 80% threshold = 4,000 bytes
    });

    expect(byteBatcher.getEarlyFlushByteThreshold()).toBe(4_000);

    // Enqueue messages under 80% byte threshold (< 4,000 bytes) & < 100 count -> no immediate flush
    const smallPayload = "b".repeat(1_200); // ~1,504 bytes/msg
    byteBatcher.enqueue(
      makeQueuedInput(1, { conversationId: convId, content: smallPayload })
    );
    byteBatcher.enqueue(
      makeQueuedInput(2, { conversationId: convId, content: smallPayload })
    );
    await flushMicrotasks();
    expect(byteBatcher.getQueueLength()).toBe(2);
    expect(mockState.bulkInsertCalls).toHaveLength(0);

    // 3rd message crosses >= 4,000 bytes (80%) with only 3 messages -> early flush triggers!
    byteBatcher.enqueue(
      makeQueuedInput(3, { conversationId: convId, content: smallPayload })
    );
    await flushMicrotasks();
    await byteBatcher.waitForActiveFlush();

    expect(mockState.bulkInsertCalls).toHaveLength(1);
    expect(mockState.bulkInsertCalls[0].rowCount).toBe(3);
    expect(byteBatcher.getQueueLength()).toBe(0);
    expect(byteBatcher.getQueueBytes()).toBe(0);

    // Below 80% byte threshold and below 100 messages still flushes on the 5-minute timer
    byteBatcher.enqueue(
      makeQueuedInput(4, { conversationId: convId, content: "under threshold" })
    );
    expect(mockState.bulkInsertCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(MESSAGE_BATCH_TIMEOUT_MS);
    await flushMicrotasks();
    expect(mockState.bulkInsertCalls).toHaveLength(2);
    expect(byteBatcher.getQueueLength()).toBe(0);

    byteBatcher.resetForTests();
  });

  it("includes AppError code/statusCode and ZodError 400 in Socket.IO error ACKs", () => {
    const overloadAck = buildSocketErrorAck(
      new AppError(
        "Messaging queue is temporarily at capacity; please retry shortly",
        503,
        "MESSAGE_QUEUE_OVERLOADED"
      ),
      "Failed to send message"
    );
    expect(overloadAck).toEqual({
      ok: false,
      error: "Messaging queue is temporarily at capacity; please retry shortly",
      code: "MESSAGE_QUEUE_OVERLOADED",
      statusCode: 503,
    });

    const validationAck = buildSocketErrorAck(
      new ZodError([]),
      "Validation failed"
    );
    expect(validationAck).toEqual({
      ok: false,
      error: "Validation failed",
      code: "VALIDATION_ERROR",
      statusCode: 400,
    });

    const genericAck = buildSocketErrorAck(new Error("Boom"), "Fallback");
    expect(genericAck).toEqual({ ok: false, error: "Boom" });
  });

  it("tracks in-flight sends across shutdown: waits before 5s timer, allows registered enqueue, rejects new sends, and handles concurrent shutdown & failures cleanly", async () => {
    const convId = "00000000-0000-4000-8000-000000000086";

    // Pause an already-registered send operation inside its DB transaction
    let txEntered = false;
    let releaseInFlightTx!: () => void;
    const inFlightTxGate = new Promise<void>((resolve) => {
      releaseInFlightTx = resolve;
    });
    mockState.onQueryHook = async (sql) => {
      if (sql.includes("WITH unhidden")) {
        txEntered = true;
        await inFlightTxGate;
      }
    };

    const enc86 = (body: string, clientMessageId?: string) => ({
      content: "[Encrypted message]",
      isEncrypted: true as const,
      encryptionVersion: 1,
      senderDeviceId: 11,
      encryptedEnvelopes: [
        { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body },
      ],
      ...(clientMessageId ? { clientMessageId } : {}),
    });

    const inFlightPromise = sendMessage(
      convId,
      "user-1",
      enc86("registered before shutdown", crypto.randomUUID())
    );
    for (let i = 0; i < 15 && !txEntered; i++) {
      await Promise.resolve();
    }
    expect(txEntered).toBe(true);
    expect(messageBatcher.getInFlightSendCount()).toBe(1);

    // Begin shutdown & run concurrent flushMessageBatchOnShutdown calls
    let shutdownSettled = false;
    const shutdownP1 = flushMessageBatchOnShutdown(5_000).then((res) => {
      shutdownSettled = true;
      return res;
    });
    const shutdownP2 = flushMessageBatchOnShutdown(5_000);

    // New sends after shutdown begins must immediately reject with 503 SERVER_SHUTTING_DOWN
    await expect(
      sendMessage(convId, "user-1", enc86("new send during shutdown"))
    ).rejects.toMatchObject({
      statusCode: 503,
      code: "SERVER_SHUTTING_DOWN",
    });

    // Advancing timers by 5,000ms while in-flight op is still running must NOT start/expire the flush timer yet
    await vi.advanceTimersByTimeAsync(5_000);
    await Promise.resolve();
    expect(shutdownSettled).toBe(false);
    expect(mockState.bulkInsertCalls).toHaveLength(0);

    // Let the already-registered send finish its TX, enqueue despite shutDown=true, and unregister
    mockState.onQueryHook = null;
    releaseInFlightTx();
    const sentMsg = await inFlightPromise;
    expect(sentMsg.persisted).toBe(false);
    expect(messageBatcher.getInFlightSendCount()).toBe(0);

    // Concurrent shutdown calls wait for drain and succeed cleanly without duplicate inserts
    const [ok1, ok2] = await Promise.all([shutdownP1, shutdownP2]);
    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    expect(mockState.storedMessages.has(sentMsg.id)).toBe(true);
    expect(mockState.bulkInsertCalls).toHaveLength(1);
    expect(messageBatcher.getQueueLength()).toBe(0);

    // Failed transactions release reservations and unregister so no op remains in-flight
    messageBatcher.resetForTests();
    mockState.relationshipPendingConversation = true;
    mockState.failOnQuotaUpdate = true;
    await expect(
      sendMessage(convId, "user-1", enc86("quota fails mid-tx"))
    ).rejects.toThrow("Simulated DB error during quota update");
    expect(messageBatcher.getInFlightSendCount()).toBe(0);
    expect(messageBatcher.getReservedCount()).toBe(0);
    expect(messageBatcher.getReservedBytes()).toBe(0);

    mockState.failOnQuotaUpdate = false;
    await expect(
      sendMessage(convId, "user-1", {
        ...enc86("missing reply", crypto.randomUUID()),
        replyToId: "00000000-0000-4000-8000-000000009999",
      })
    ).rejects.toMatchObject({
      statusCode: 404,
      code: "REPLY_MESSAGE_NOT_FOUND",
    });
    expect(messageBatcher.getInFlightSendCount()).toBe(0);
    expect(messageBatcher.getReservedCount()).toBe(0);
    expect(messageBatcher.getReservedBytes()).toBe(0);

    // Shutdown completes immediately since zero operations remain in-flight
    expect(await flushMessageBatchOnShutdown(5_000)).toBe(true);
  });

  describe("Shared Love (Like/Unlike) Batching & Coalescing", () => {
    it("batches Like and Unlike, preserves immediate Socket.IO/read counts before flush, and flushes accurately", async () => {
      const statusId = "00000000-0000-4000-8000-000000000a01";
      mockState.storedPosts.set(statusId, {
        id: statusId,
        user_id: "author-1",
        text_content: "Love batch post",
        created_at: new Date(),
        deleted_at: null,
      });

      const likeRes = await toggleStatusLoveReaction(statusId, "user-1", true);
      expect(likeRes).toEqual({ statusId, reactionCount: 1, reactedByMe: true });
      // No status_reactions DB write occurred yet
      expect(mockState.loveInsertCalls).toBe(0);
      expect(mockState.storedPostReactions.size).toBe(0);
      expect(messageBatcher.getLoveQueueLength()).toBe(1);

      // Socket.IO event delivered immediately
      const sockEv = mockState.emittedSocketEvents.find(
        (e) => e.event === "status:reaction:updated"
      );
      expect(sockEv?.payload).toMatchObject({
        statusId,
        reactionCount: 1,
        userId: "user-1",
        reacted: true,
      });

      // API reads before PostgreSQL flush see exact pending count & state
      const readBeforeFlush = await getStatusById(statusId, "user-1");
      expect(readBeforeFlush.reactionCount).toBe(1);
      expect(readBeforeFlush.reactedByMe).toBe(true);

      const listBeforeFlush = await listPublicStatuses({}, "user-2");
      expect(listBeforeFlush.items[0].reactionCount).toBe(1);
      expect(listBeforeFlush.items[0].reactedByMe).toBe(false);

      // Flush persists the Like to DB
      expect(await flushMessageBatch()).toBe(true);
      expect(mockState.loveInsertCalls).toBe(1);
      expect(mockState.storedPostReactions.has(`${statusId}:user-1`)).toBe(true);
      expect(messageBatcher.getLoveQueueLength()).toBe(0);

      // Unlike queues deletion, reflects 0 immediately in API reads, and deletes on flush
      const unlikeRes = await toggleStatusLoveReaction(statusId, "user-1", false);
      expect(unlikeRes).toEqual({ statusId, reactionCount: 0, reactedByMe: false });
      expect((await getStatusById(statusId, "user-1")).reactionCount).toBe(0);
      expect(mockState.storedPostReactions.has(`${statusId}:user-1`)).toBe(true);

      expect(await flushMessageBatch()).toBe(true);
      expect(mockState.loveDeleteCalls).toBe(1);
      expect(mockState.storedPostReactions.has(`${statusId}:user-1`)).toBe(false);
    });

    it("coalesces Like -> Unlike -> Like into one entry, persists only final Like, and preserves 5-minute timer", async () => {
      const statusId = "00000000-0000-4000-8000-000000000a02";
      mockState.storedPosts.set(statusId, {
        id: statusId,
        user_id: "author-1",
        text_content: "Coalesce post",
        created_at: new Date(),
        deleted_at: null,
      });

      const r1 = await toggleStatusLoveReaction(statusId, "user-1", true);
      expect(r1).toEqual({ statusId, reactionCount: 1, reactedByMe: true });

      // Advance 2 minutes, then Unlike -> Like
      await vi.advanceTimersByTimeAsync(120_000);
      const r2 = await toggleStatusLoveReaction(statusId, "user-1", false);
      expect(r2).toEqual({ statusId, reactionCount: 0, reactedByMe: false });
      const r3 = await toggleStatusLoveReaction(statusId, "user-1", true);
      expect(r3).toEqual({ statusId, reactionCount: 1, reactedByMe: true });

      // Repeated Like remains idempotent
      const r4 = await toggleStatusLoveReaction(statusId, "user-1", true);
      expect(r4).toEqual({ statusId, reactionCount: 1, reactedByMe: true });

      expect(messageBatcher.getLoveQueueLength()).toBe(1);
      expect(mockState.loveInsertCalls).toBe(0);
      expect(mockState.loveDeleteCalls).toBe(0);

      // Original 5-minute timer finishes at 300s total (180s left) and persists only the final Like
      await vi.advanceTimersByTimeAsync(MESSAGE_BATCH_TIMEOUT_MS - 120_000);
      await flushMicrotasks();

      expect(mockState.loveInsertCalls).toBe(1);
      expect(mockState.loveDeleteCalls).toBe(0);
      expect(mockState.storedPostReactions.has(`${statusId}:user-1`)).toBe(true);
      expect(messageBatcher.getTotalPendingCount()).toBe(0);
    });

    it("handles multiple users liking the same post, concurrent requests, and changes during active flush", async () => {
      const statusId = "00000000-0000-4000-8000-000000000a03";
      mockState.storedPosts.set(statusId, {
        id: statusId,
        user_id: "author-1",
        text_content: "Multi user post",
        created_at: new Date(),
        deleted_at: null,
      });

      // Concurrent likes from 5 users + repeated concurrent toggles on user-1
      await Promise.all([
        toggleStatusLoveReaction(statusId, "user-1"), // -> true
        toggleStatusLoveReaction(statusId, "user-1"), // -> false
        toggleStatusLoveReaction(statusId, "user-1"), // -> true
        toggleStatusLoveReaction(statusId, "user-2", true),
        toggleStatusLoveReaction(statusId, "user-3", true),
        toggleStatusLoveReaction(statusId, "user-4", true),
        toggleStatusLoveReaction(statusId, "user-5", true),
      ]);

      expect(messageBatcher.getLoveQueueLength()).toBe(5);
      const readMid = await getStatusById(statusId, "user-1");
      expect(readMid.reactionCount).toBe(5);
      expect(readMid.reactedByMe).toBe(true);

      // Hold flush of the 5 Likes while user-2 concurrently Unlikes
      mockState.holdNextInsert = true;
      let notifyStarted!: () => void;
      const insertStarted = new Promise<void>((resolve) => {
        notifyStarted = resolve;
      });
      mockState.insertStartedPromiseResolve = notifyStarted;

      const flushPromise = flushMessageBatch();
      await insertStarted;

      const midFlushUnlike = await toggleStatusLoveReaction(statusId, "user-2", false);
      expect(midFlushUnlike).toEqual({ statusId, reactionCount: 4, reactedByMe: false });

      mockState.deferredInsertResolve?.();
      expect(await flushPromise).toBe(true);

      // The newer user-2 Unlike must NOT be lost when the first flush finished
      expect(messageBatcher.getLoveQueueLength()).toBe(1);
      expect((await getStatusById(statusId, "user-2")).reactionCount).toBe(4);
      expect((await getStatusById(statusId, "user-2")).reactedByMe).toBe(false);

      expect(await flushMessageBatch()).toBe(true);
      expect(messageBatcher.getLoveQueueLength()).toBe(0);
      expect((await getStatusById(statusId, "user-2")).reactionCount).toBe(4);
      expect((await getStatusById(statusId, "user-1")).reactionCount).toBe(4);
      expect((await getStatusById(statusId, "user-1")).reactedByMe).toBe(true);
    });

    it("shares 100 combined pending threshold across Messages and Love with separate DB persistence", async () => {
      const convId = "00000000-0000-4000-8000-000000000a04";
      const statusId = "00000000-0000-4000-8000-000000000a05";
      mockState.storedPosts.set(statusId, {
        id: statusId,
        user_id: "author-1",
        text_content: "Shared 100 threshold",
        created_at: new Date(),
        deleted_at: null,
      });

      // 60 messages + 39 loves = 99 total -> must NOT immediately flush
      for (let i = 0; i < 60; i++) {
        await sendMessage(convId, "user-1", {
          content: "[Encrypted message]",
          isEncrypted: true,
          encryptionVersion: 1,
          senderDeviceId: 11,
          encryptedEnvelopes: [
            { recipientUserId: "user-2", recipientDeviceId: 202, type: 3, body: `msg-${i}` },
          ],
        });
      }
      for (let i = 0; i < 39; i++) {
        await toggleStatusLoveReaction(statusId, `liker-${i}`, true);
      }

      expect(messageBatcher.getQueueLength()).toBe(60);
      expect(messageBatcher.getLoveQueueLength()).toBe(39);
      expect(messageBatcher.getTotalPendingCount()).toBe(99);
      expect(mockState.bulkInsertCalls).toHaveLength(0);
      expect(mockState.loveInsertCalls).toBe(0);

      // 100th combined item (a Love) triggers one flush persisting both separately
      await toggleStatusLoveReaction(statusId, "liker-39", true);
      await flushMicrotasks();

      expect(mockState.bulkInsertCalls).toHaveLength(1);
      expect(mockState.bulkInsertCalls[0].rowCount).toBe(60);
      expect(mockState.loveInsertCalls).toBe(1);
      expect(messageBatcher.getTotalPendingCount()).toBe(0);
      expect((await getStatusById(statusId, "liker-39")).reactionCount).toBe(40);
    });

    it("enforces shared byte capacity, 80% early flush, DB retry backoff, and safe shutdown for Love ops", async () => {
      const sampleLoveBytes = estimateQueuedLoveBytes({
        statusId: "00000000-0000-4000-8000-000000000a06",
        userId: "u-00",
        reacted: true,
      });
      expect(sampleLoveBytes).toBeGreaterThan(256);

      // 1. Byte capacity & 80% early flush threshold with Love items
      const smallByteBatcher = new GlobalMessageBatcher({
        batchSize: MESSAGE_BATCH_SIZE,
        flushTimeoutMs: MESSAGE_BATCH_TIMEOUT_MS,
        maxQueueSize: 2_000,
        maxQueueBytes: sampleLoveBytes * 5, // 80% = 4 items
      });
      for (let i = 0; i < 3; i++) {
        smallByteBatcher.enqueueLove({
          statusId: "00000000-0000-4000-8000-000000000a06",
          userId: `u-0${i}`,
          reacted: true,
        });
      }
      await flushMicrotasks();
      expect(mockState.loveInsertCalls).toBe(0);
      expect(smallByteBatcher.getLoveQueueLength()).toBe(3);

      // 4th Love reaches 80% byte threshold -> triggers early flush
      smallByteBatcher.enqueueLove({
        statusId: "00000000-0000-4000-8000-000000000a06",
        userId: "u-03",
        reacted: true,
      });
      await smallByteBatcher.waitForActiveFlush();
      expect(mockState.loveInsertCalls).toBe(1);
      expect(smallByteBatcher.getLoveQueueLength()).toBe(0);
      expect(smallByteBatcher.getQueueBytes()).toBe(0);

      // Overload test: failed flush retains items; 6th unique Love throws 503 while existing key coalesces
      mockState.failNextInserts = 1;
      for (let i = 0; i < 5; i++) {
        smallByteBatcher.enqueueLove({
          statusId: "00000000-0000-4000-8000-000000000a06",
          userId: `ov-${i}`,
          reacted: true,
        });
      }
      await smallByteBatcher.waitForActiveFlush();
      expect(smallByteBatcher.getLoveQueueLength()).toBe(5);
      expect(smallByteBatcher.getQueueBytes()).toBe(sampleLoveBytes * 5);

      expect(() =>
        smallByteBatcher.enqueueLove({
          statusId: "00000000-0000-4000-8000-000000000a06",
          userId: "ov-new",
          reacted: true,
        })
      ).toThrowError(
        expect.objectContaining({
          statusCode: 503,
          code: "MESSAGE_QUEUE_OVERLOADED",
        })
      );

      // Coalescing existing key succeeds even at cap
      const coalesced = smallByteBatcher.enqueueLove({
        statusId: "00000000-0000-4000-8000-000000000a06",
        userId: "ov-0",
        reacted: false,
      });
      expect(coalesced.reacted).toBe(false);

      // Retry timer flushes retained items after backoff
      await vi.advanceTimersByTimeAsync(1_000);
      await smallByteBatcher.waitForActiveFlush();
      expect(smallByteBatcher.getLoveQueueLength()).toBe(0);
      expect(smallByteBatcher.getQueueBytes()).toBe(0);
      smallByteBatcher.resetForTests();

      // 2. Shutdown waits for in-flight Love op and rejects new Love requests
      const statusId = "00000000-0000-4000-8000-000000000a07";
      mockState.storedPosts.set(statusId, {
        id: statusId,
        user_id: "author-1",
        text_content: "Shutdown love post",
        created_at: new Date(),
        deleted_at: null,
      });

      let enteredLookup = false;
      let releaseLookup!: () => void;
      const lookupGate = new Promise<void>((resolve) => {
        releaseLookup = resolve;
      });
      mockState.onQueryHook = async (sql) => {
        if (sql.includes("FROM user_statuses s") && !enteredLookup) {
          enteredLookup = true;
          await lookupGate;
        }
      };

      const inFlightLove = toggleStatusLoveReaction(statusId, "user-1", true);
      for (let i = 0; i < 15 && !enteredLookup; i++) {
        await Promise.resolve();
      }
      expect(enteredLookup).toBe(true);
      expect(messageBatcher.getInFlightSendCount()).toBe(1);

      const shutdownPromise = flushMessageBatchOnShutdown(5_000);

      // New Love requests during shutdown reject with 503 SERVER_SHUTTING_DOWN
      await expect(
        toggleStatusLoveReaction(statusId, "user-2", true)
      ).rejects.toMatchObject({
        statusCode: 503,
        code: "SERVER_SHUTTING_DOWN",
      });

      mockState.onQueryHook = null;
      releaseLookup();
      const completedLove = await inFlightLove;
      expect(completedLove).toEqual({
        statusId,
        reactionCount: 1,
        reactedByMe: true,
      });
      expect(await shutdownPromise).toBe(true);
      expect(mockState.storedPostReactions.has(`${statusId}:user-1`)).toBe(true);
      expect(messageBatcher.getLoveQueueLength()).toBe(0);
    });

    it("keeps RAM and notifications consistent on notification DB failure and retries cleanly without duplicates", async () => {
      const statusId = "00000000-0000-4000-8000-000000000a08";
      mockState.storedPosts.set(statusId, {
        id: statusId,
        user_id: "author-1",
        text_content: "Notification retry post",
        created_at: new Date(),
        deleted_at: null,
      });

      // Simulated notification insert failure must NOT leave Like queued in RAM
      mockState.failNextNotificationInserts = 1;
      await expect(
        toggleStatusLoveReaction(statusId, "user-1", true)
      ).rejects.toThrow("Simulated notification DB error");

      expect(messageBatcher.getLoveQueueLength()).toBe(0);
      expect(messageBatcher.getReservedCount()).toBe(0);
      expect(messageBatcher.getReservedBytes()).toBe(0);
      expect(messageBatcher.getInFlightSendCount()).toBe(0);
      expect(mockState.storedNotifications).toHaveLength(0);
      expect((await getStatusById(statusId, "user-1")).reactedByMe).toBe(false);

      // Client retry succeeds and creates the notification once
      const retryRes = await toggleStatusLoveReaction(statusId, "user-1", true);
      expect(retryRes).toEqual({ statusId, reactionCount: 1, reactedByMe: true });
      expect(mockState.storedNotifications).toHaveLength(1);
      expect(messageBatcher.getLoveQueueLength()).toBe(1);

      // Unlike -> Like while unread must not create a duplicate notification
      await toggleStatusLoveReaction(statusId, "user-1", false);
      const relike = await toggleStatusLoveReaction(statusId, "user-1", true);
      expect(relike).toEqual({ statusId, reactionCount: 1, reactedByMe: true });
      expect(mockState.storedNotifications).toHaveLength(1);

      expect(await flushMessageBatch()).toBe(true);
      expect(mockState.storedPostReactions.has(`${statusId}:user-1`)).toBe(true);
    });

    it("prevents orphan notifications and reactions during concurrent Like and status deletion", async () => {
      const statusId = "00000000-0000-4000-8000-000000000a09";
      mockState.storedPosts.set(statusId, {
        id: statusId,
        user_id: "author-1",
        text_content: "Concurrent delete race post",
        created_at: new Date(),
        deleted_at: null,
      });

      // Pause an in-flight Like right as it attempts notification INSERT
      let notifEntered = false;
      let releaseNotifGate!: () => void;
      const notifGate = new Promise<void>((resolve) => {
        releaseNotifGate = resolve;
      });
      mockState.onQueryHook = async (sql) => {
        if (sql.startsWith("INSERT INTO notifications") && !notifEntered) {
          notifEntered = true;
          await notifGate;
        }
      };

      const likePromise = toggleStatusLoveReaction(statusId, "user-2", true);
      for (let i = 0; i < 50 && !notifEntered; i++) {
        await Promise.resolve();
      }
      expect(notifEntered).toBe(true);

      // Author deletes the status concurrently while Like is paused mid-flight
      await deleteOwnStatus(statusId, "author-1");

      // Resume in-flight Like -> must see deleted status, reject 404, leave 0 notifications & 0 reactions
      mockState.onQueryHook = null;
      releaseNotifGate();
      await expect(likePromise).rejects.toMatchObject({
        statusCode: 404,
        code: "STATUS_NOT_FOUND",
      });

      expect(mockState.storedNotifications).toHaveLength(0);
      expect(messageBatcher.getLoveQueueLength()).toBe(0);
      expect(messageBatcher.getReservedCount()).toBe(0);
      expect(messageBatcher.getInFlightSendCount()).toBe(0);
      expect(await flushMessageBatch()).toBe(true);
      expect(mockState.storedPostReactions.size).toBe(0);
    });
  });
});
