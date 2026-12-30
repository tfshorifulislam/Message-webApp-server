import type { PoolClient } from "pg";
import crypto from "crypto";
import { Readable } from "stream";
import config from "../../config";
import { query, withTransaction } from "../../config/database";
import {
  createAttachmentUploadToken,
  createSignedDirectAttachmentUploadAuth,
  deleteCloudinaryAsset,
  isCloudinaryConfigured,
  MAX_DIRECT_ATTACHMENT_BYTES,
  openAttachmentFromCloudinary,
  SignedDirectAttachmentUploadAuth,
  uploadAttachmentToCloudinary,
  verifyAttachmentUploadToken,
  verifySignedDirectAttachmentToken,
} from "./cloudinary.service";
import { getSocketIO } from "../../sockets/io";
import { isUserOnline } from "../../sockets/presence";
import { AppError } from "../../utils/app-error";
import {
  assertConversationParticipant,
  isPrivateConversationBlocked,
} from "../conversations/conversations.service";
import {
  cancelPendingMessagePushJobs,
  sendMessagePushNotification,
} from "../notifications/push.service";
import type {
  ConversationRole,
  MessageRequestStatus,
  RelationshipStatus,
} from "../conversations/conversations.types";
import {
  EncryptedEnvelope,
  isAllowedReactionEmoji,
  MessageAttachmentMetadata,
  MessageContentType,
  MessageReactionSummary,
  MessageReplyPreview,
  MessageResponse,
  MessageStatusType,
  normalizeReactionEmoji,
  PaginatedMessages,
  VoiceMessageMetadata,
} from "./messages.types";
import {
  computeAggregatedStatus,
  estimateQueuedMessageBytes,
  InFlightSendOperation,
  mapQueuedMessageToResponse,
  messageBatcher,
  QueueCapacityReservation,
  QueuedMessageInput,
  QueuedMessageRecord,
} from "./message-batcher";

function safeCancelPendingPushJobs(messageIds: string[]): void {
  if (messageIds.length === 0) return;
  if (typeof cancelPendingMessagePushJobs === "function") {
    void cancelPendingMessagePushJobs(messageIds);
  }
}

messageBatcher.setOnMessagesDiscarded(safeCancelPendingPushJobs);

export const MESSAGE_REQUEST_MAX_MESSAGES = 3;
export const MESSAGE_REQUEST_MAX_CHARS = 50;
export const MAX_VOICE_MESSAGE_BYTES = 10 * 1024 * 1024;
export const MAX_IMAGE_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_VIDEO_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_AUDIO_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const E2EE_FRAMING_OVERHEAD_BYTES = 4096;

export function assertAttachmentSizeWithinLimit(
  byteSize: number,
  normalizedMime: string,
  fileName?: string
): void {
  const isEncryptedOctet =
    normalizedMime === "application/octet-stream" &&
    Boolean(fileName?.toLowerCase().endsWith(".enc"));

  if (normalizedMime.startsWith("image/")) {
    if (byteSize > MAX_IMAGE_ATTACHMENT_BYTES) {
      throw new AppError(
        "Image exceeds maximum size of 10 MB",
        413,
        "ATTACHMENT_TOO_LARGE"
      );
    }
    return;
  }

  if (normalizedMime.startsWith("video/")) {
    if (byteSize > MAX_VIDEO_ATTACHMENT_BYTES) {
      throw new AppError(
        "Video exceeds maximum size of 25 MB",
        413,
        "ATTACHMENT_TOO_LARGE"
      );
    }
    return;
  }

  if (normalizedMime.startsWith("audio/")) {
    if (byteSize > MAX_AUDIO_ATTACHMENT_BYTES) {
      throw new AppError(
        "Audio exceeds maximum size of 10 MB",
        413,
        "ATTACHMENT_TOO_LARGE"
      );
    }
    return;
  }

  const maxAllowed = isEncryptedOctet
    ? MAX_ATTACHMENT_BYTES + E2EE_FRAMING_OVERHEAD_BYTES
    : MAX_ATTACHMENT_BYTES;
  if (byteSize > maxAllowed) {
    throw new AppError(
      "Attachment exceeds maximum size of 25 MB",
      413,
      "ATTACHMENT_TOO_LARGE"
    );
  }
}
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** Direct-to-Cloudinary raw uploads (E2EE ciphertext) — Cloudinary Free raw cap. */
export { MAX_DIRECT_ATTACHMENT_BYTES };

/**
 * Opt-in latency diagnostics for the send pipeline (set
 * MESSAGE_TIMING_LOGS=1). Logs per-stage elapsed ms from send start;
 * produces no output and does not affect behavior when disabled.
 */
function messageTimingEnabled(): boolean {
  return process.env.MESSAGE_TIMING_LOGS === "1";
}

function logMessageTiming(
  stage: string,
  startedAtMs: number,
  extra: Record<string, unknown> = {}
): void {
  if (!messageTimingEnabled()) return;
  console.log(`[msg-timing] ${stage}`, {
    elapsedMs: Date.now() - startedAtMs,
    ...extra,
  });
}

function sanitizeAttachmentFileName(fileName: string): string {
  return (
    fileName.replace(/[\r\n"\\/]+/g, "_").trim().slice(0, 200) || "attachment"
  );
}

const BLOCKED_ATTACHMENT_MIMES = new Set([
  "text/html",
  "application/javascript",
  "text/javascript",
  "application/x-msdownload",
  "application/x-executable",
  "application/x-sh",
  "application/x-bat",
  "image/svg+xml",
]);

export function normalizeAttachmentMimeType(rawContentType: string | undefined): string {
  const base =
    (rawContentType || "application/octet-stream")
      .split(";")[0]
      ?.trim()
      .toLowerCase() || "application/octet-stream";

  if (BLOCKED_ATTACHMENT_MIMES.has(base)) {
    throw new AppError(
      "This file type is not allowed for security reasons",
      400,
      "UNSUPPORTED_ATTACHMENT_TYPE"
    );
  }
  return base;
}

const ALLOWED_VOICE_BASE_MIMES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/aac",
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-m4a",
  "video/webm",
]);

export function normalizeVoiceMimeType(rawContentType: string | undefined): string {
  const base = (rawContentType || "").split(";")[0]?.trim().toLowerCase() || "";
  if (!ALLOWED_VOICE_BASE_MIMES.has(base)) {
    throw new AppError(
      "Unsupported voice audio format",
      400,
      "UNSUPPORTED_VOICE_FORMAT"
    );
  }
  return base === "video/webm" ? "audio/webm" : base;
}

export function normalizeVoiceWaveform(raw: unknown): number[] {
  let values: unknown[] = [];
  if (Array.isArray(raw)) {
    values = raw;
  } else if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        values = parsed;
      }
    } catch {
      values = [];
    }
  }

  return values
    .slice(0, 48)
    .map((val) => {
      const num = Number(val);
      if (!Number.isFinite(num)) return 0.15;
      return Math.min(1, Math.max(0.08, Math.round(num * 100) / 100));
    });
}

function countChars(value: string): number {
  return [...value].length;
}

interface ConversationAuthz {
  role: ConversationRole;
  type: "private" | "group";
  disappearingTtlSeconds: number | null;
  relationshipId: string | null;
  requestStatus: MessageRequestStatus;
  requestInitiatorId: string | null;
  effectiveStatus: RelationshipStatus;
}

/**
 * Single combined authorization + snapshot read. Verifies the caller is a
 * participant (throwing 403 otherwise) and returns everything the send/edit
 * path needs up front: conversation type, disappearing-TTL snapshot,
 * relationship linkage and effective relationship status. Replaces the
 * separate assertConversationParticipant lookup plus the quota precheck
 * SELECT, saving a round trip on the hot path while keeping the
 * participation-before-idempotency guarantee.
 */
async function authorizeConversation(
  client: PoolClient,
  conversationId: string,
  userId: string
): Promise<ConversationAuthz> {
  const res = await client.query<{
    role: ConversationRole;
    type: "private" | "group";
    disappearing_ttl_seconds: number | null;
    relationship_id: string | null;
    request_status: MessageRequestStatus;
    request_initiator_id: string | null;
    effective_status: RelationshipStatus;
  }>(
    `SELECT cp.role,
            c.type,
            c.disappearing_ttl_seconds,
            c.relationship_id,
            c.request_status,
            c.request_initiator_id,
            CASE WHEN r.id IS NOT NULL THEN r.status
                 WHEN c.request_status = 'rejected' THEN 'blocked'
                 ELSE c.request_status END AS effective_status
     FROM conversations c
     JOIN conversation_participants cp
       ON cp.conversation_id = c.id AND cp.user_id = $2
     LEFT JOIN user_relationships r ON r.id = c.relationship_id
     WHERE c.id = $1`,
    [conversationId, userId]
  );
  const row = res.rows[0];
  if (!row) {
    throw new AppError(
      "You do not have access to this conversation",
      403,
      "FORBIDDEN_CONVERSATION"
    );
  }
  return {
    role: row.role,
    type: row.type,
    disappearingTtlSeconds:
      row.disappearing_ttl_seconds && row.disappearing_ttl_seconds > 0
        ? row.disappearing_ttl_seconds
        : null,
    relationshipId: row.relationship_id,
    requestStatus: row.request_status,
    requestInitiatorId: row.request_initiator_id,
    effectiveStatus: row.effective_status,
  };
}

/**
 * Enforces message-request quota for pending private conversations and
 * returns the disappearing TTL to stamp on the message. Accepted/group
 * conversations need no locked bookkeeping, so this is a zero-round-trip
 * fast path returning the snapshot TTL. Pending/blocked fall through to the
 * original locked path (row locks held until commit) which preserves quota
 * race safety and now returns the TTL read from the locked row, eliminating
 * a separate disappearing-TTL query.
 */
async function enforceRequestQuota(
  client: PoolClient,
  conversationId: string,
  userId: string,
  authz: ConversationAuthz,
  input: { additionalMessages: number; charDelta: number }
): Promise<number | null> {
  if (authz.type === "group" || authz.effectiveStatus === "accepted") {
    return authz.disappearingTtlSeconds;
  }

  const convRes = await client.query<{
    id: string;
    type: "private" | "group";
    relationship_id: string | null;
    request_status: MessageRequestStatus;
    request_initiator_id: string | null;
    disappearing_ttl_seconds: number | null;
  }>(
    `SELECT id, type, relationship_id, request_status, request_initiator_id,
            disappearing_ttl_seconds
     FROM conversations
     WHERE id = $1
     FOR UPDATE`,
    [conversationId]
  );

  const conv = convRes.rows[0];
  if (!conv) {
    throw new AppError("Conversation not found", 404, "CONVERSATION_NOT_FOUND");
  }

  if (conv.type !== "private") {
    return conv.disappearing_ttl_seconds && conv.disappearing_ttl_seconds > 0
      ? conv.disappearing_ttl_seconds
      : null;
  }

  let relationshipId = conv.relationship_id;
  let status: RelationshipStatus =
    conv.request_status === "rejected" ? "blocked" : conv.request_status;
  let initiatorId = conv.request_initiator_id;
  let relMessageCount: number | null = null;
  let relCharCount: number | null = null;

  if (relationshipId) {
    const relRes = await client.query<{
      id: string;
      status: RelationshipStatus;
      initiator_id: string;
      pending_message_count: number;
      pending_char_count: number;
    }>(
      `SELECT id, status, initiator_id, pending_message_count, pending_char_count
       FROM user_relationships
       WHERE id = $1
       FOR UPDATE`,
      [relationshipId]
    );
    const rel = relRes.rows[0];
    if (rel) {
      status = rel.status;
      initiatorId = rel.initiator_id;
      relMessageCount = Number(rel.pending_message_count || 0);
      relCharCount = Number(rel.pending_char_count || 0);
    } else {
      relationshipId = null;
    }
  }

  if (status === "accepted") {
    return conv.disappearing_ttl_seconds && conv.disappearing_ttl_seconds > 0
      ? conv.disappearing_ttl_seconds
      : null;
  }

  if (status === "blocked") {
    throw new AppError(
      "Messaging is disabled because this conversation is blocked",
      403,
      "RELATIONSHIP_BLOCKED"
    );
  }

  if (initiatorId && initiatorId !== userId) {
    throw new AppError(
      "Accept this message request before replying",
      403,
      "MESSAGE_REQUEST_PENDING_ACCEPTANCE"
    );
  }

  let messageCount = relMessageCount ?? 0;
  let totalChars = relCharCount ?? 0;

  if (relMessageCount === null || relCharCount === null) {
    const statsRes = await client.query<{
      message_count: number;
      total_chars: number;
    }>(
      `SELECT
         COUNT(*)::int AS message_count,
         COALESCE(SUM(CHAR_LENGTH(content)), 0)::int AS total_chars
       FROM messages
       WHERE conversation_id = $1 AND sender_id = $2`,
      [conversationId, userId]
    );
    messageCount = Number(statsRes.rows[0]?.message_count || 0);
    totalChars = Number(statsRes.rows[0]?.total_chars || 0);
    for (const qm of messageBatcher.getForConversation(conversationId)) {
      if (qm.senderId === userId) {
        messageCount += 1;
        totalChars += countChars(qm.content);
      }
    }
  }

  if (
    input.additionalMessages > 0 &&
    messageCount + input.additionalMessages > MESSAGE_REQUEST_MAX_MESSAGES
  ) {
    throw new AppError(
      `Message request limit reached: maximum ${MESSAGE_REQUEST_MAX_MESSAGES} messages allowed before acceptance`,
      403,
      "MESSAGE_REQUEST_LIMIT_REACHED"
    );
  }

  if (
    input.charDelta > 0 &&
    totalChars + input.charDelta > MESSAGE_REQUEST_MAX_CHARS
  ) {
    throw new AppError(
      `Message request limit reached: combined messages cannot exceed ${MESSAGE_REQUEST_MAX_CHARS} characters before acceptance`,
      403,
      "MESSAGE_REQUEST_CHAR_LIMIT_REACHED"
    );
  }

  if (relationshipId && (input.additionalMessages !== 0 || input.charDelta !== 0)) {
    await client.query(
      `UPDATE user_relationships
       SET pending_message_count = GREATEST(0, pending_message_count + $1),
           pending_char_count = GREATEST(0, pending_char_count + $2),
           updated_at = NOW()
       WHERE id = $3`,
      [input.additionalMessages, input.charDelta, relationshipId]
    );
  }

  return conv.disappearing_ttl_seconds && conv.disappearing_ttl_seconds > 0
    ? conv.disappearing_ttl_seconds
    : null;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  sender_id: string;
  reply_to_id: string | null;
  content: string;
  message_type: MessageContentType;
  is_pinned?: boolean;
  pinned_by?: string | null;
  pinned_at?: Date | null;
  forwarded_from_id?: string | null;
  expires_at?: Date | null;
  client_message_id?: string | null;
  disappearing_ttl_seconds?: number | null;
  first_read_at?: Date | null;
  read_completed_at?: Date | null;
  is_encrypted?: boolean;
  encryption_version?: number | null;
  sender_device_id?: number | null;
  encrypted_envelopes?: unknown;
  is_starred?: boolean;
  reactions_json?: unknown;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
  aggregated_status: MessageStatusType | null;
  voice_id?: string | null;
  voice_mime_type?: string | null;
  voice_duration_ms?: number | string | null;
  voice_byte_size?: number | string | null;
  voice_waveform?: unknown;
  attachment_id?: string | null;
  attachment_file_name?: string | null;
  attachment_mime_type?: string | null;
  attachment_byte_size?: number | string | null;
}

function parseReactionsJson(raw: unknown): MessageReactionSummary[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is MessageReactionSummary =>
      Boolean(item && typeof item === "object" && "emoji" in item)
    )
    .map((item) => ({
      emoji: String(item.emoji),
      count: Number(item.count || 0),
      userIds: Array.isArray(item.userIds) ? item.userIds.map(String) : [],
      reactedByMe: Boolean(item.reactedByMe),
    }));
}

/**
 * Snapshots the conversation's disappearing TTL for a newly sent
 * message. The snapshot is stored on the message, so later setting
 * changes apply only to newly sent messages. Null means the message
 * never expires. Expiry itself is read-triggered (see
 * applyDisappearingOnRead) — never computed at send time.
  */

/**
 * Un-hides the conversation for every other participant, lists the
 * recipients, and bumps the conversation's `updated_at` in a single
 * round trip (data-modifying CTEs). The unhide UPDATE runs first and its
 * RETURNING rows drive the recipient list, so callers learn both the
 * recipient ids and which of them were unhidden — while the conversation
 * ordering bump rides along in the same statement instead of a third
 * query. Delivery statuses are inserted separately by insertRecipientStatuses.
 */
async function unhideRecipientsAndTouchConversation(
  client: PoolClient,
  conversationId: string,
  senderId: string
): Promise<{ recipientIds: string[]; unhiddenRecipientIds: string[] }> {
  const res = await client.query<{
    recipient_ids: string[];
    unhidden_ids: string[];
  }>(
    `WITH unhidden AS (
       UPDATE conversation_participants
       SET is_hidden = FALSE
       WHERE conversation_id = $1 AND user_id != $2 AND is_hidden = TRUE
       RETURNING user_id
     ),
     recipients AS (
       SELECT p.user_id AS recipient_id
       FROM conversation_participants p
       WHERE p.conversation_id = $1 AND p.user_id != $2
     ),
     touched AS (
       UPDATE conversations SET updated_at = NOW() WHERE id = $1
       RETURNING id
     )
     SELECT
       COALESCE((SELECT array_agg(recipient_id) FROM recipients), '{}'::uuid[]) AS recipient_ids,
       COALESCE((SELECT array_agg(user_id) FROM unhidden), '{}'::uuid[]) AS unhidden_ids,
       EXISTS (SELECT 1 FROM touched) AS _touched`,
    [conversationId, senderId]
  );
  const row = res.rows[0];
  return {
    recipientIds: row?.recipient_ids ?? [],
    unhiddenRecipientIds: row?.unhidden_ids ?? [],
  };
}

/** Creates per-recipient delivery/read rows in one round trip. */
async function insertRecipientStatuses(
  client: PoolClient,
  messageId: string,
  recipientIds: string[]
): Promise<MessageStatusType> {
  if (recipientIds.length === 0) return "sent";
  const statuses = recipientIds.map((userId) =>
    isUserOnline(userId) ? "delivered" : "sent"
  );
  await client.query(
    `INSERT INTO message_statuses (message_id, user_id, status)
     SELECT $1, recipient_id, recipient_status
     FROM unnest($2::uuid[], $3::text[]) AS t(recipient_id, recipient_status)
     ON CONFLICT (message_id, user_id) DO NOTHING`,
    [messageId, recipientIds, statuses]
  );
  return statuses.includes("delivered") ? "delivered" : "sent";
}

/**
 * Advances a message's disappearing-message state after a recipient
 * read it (call inside the read transaction, after the reader's
 * message_statuses row is `read`):
 * - stamps first_read_at once (first non-sender read),
 * - when every eligible recipient has read (all message_statuses rows
 *   for this message — created at send time for every non-sender
 *   participant — are `read`), stamps read_completed_at and sets
 *   expires_at = read_completed_at + the message's snapshot TTL.
 * Unread or not-yet-fully-read messages never get an expiry. The
 * message row is locked FOR UPDATE so simultaneous reads by two
 * participants compute the expiry exactly once; later reads (and
 * repeats) are no-ops. Returns the newly set expires_at, if any.
 */
async function applyDisappearingOnRead(
  client: PoolClient,
  messageId: string,
  readerId: string
): Promise<Date | null> {
  const lockRes = await client.query<{
    sender_id: string;
    disappearing_ttl_seconds: number | null;
    first_read_at: Date | null;
    read_completed_at: Date | null;
  }>(
    `SELECT sender_id, disappearing_ttl_seconds, first_read_at, read_completed_at
     FROM messages WHERE id = $1
     FOR UPDATE`,
    [messageId]
  );
  const message = lockRes.rows[0];
  if (!message || message.sender_id === readerId) return null;
  if (!message.disappearing_ttl_seconds) return null;

  let { first_read_at: firstReadAt, read_completed_at: readCompletedAt } =
    message;
  if (!firstReadAt) {
    const stamped = await client.query<{ first_read_at: Date }>(
      `UPDATE messages SET first_read_at = NOW()
       WHERE id = $1 AND first_read_at IS NULL
       RETURNING first_read_at`,
      [messageId]
    );
    firstReadAt = stamped.rows[0]?.first_read_at ?? null;
  }
  if (readCompletedAt) return null;

  const unreadRes = await client.query<{ has_unread: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM message_statuses
       WHERE message_id = $1 AND user_id <> $2 AND status <> 'read'
     ) AS has_unread`,
    [messageId, message.sender_id]
  );
  if (unreadRes.rows[0]?.has_unread) return null;

  const completed = await client.query<{ expires_at: Date | null }>(
    `UPDATE messages
     SET read_completed_at = NOW(),
         expires_at = NOW() + make_interval(secs => $2::double precision)
     WHERE id = $1 AND read_completed_at IS NULL
     RETURNING expires_at`,
    [messageId, message.disappearing_ttl_seconds]
  );
  return completed.rows[0]?.expires_at ?? null;
}

const CLIENT_MESSAGE_LOOKUP_SQL = `
  SELECT
    m.id, m.conversation_id, m.sender_id, m.reply_to_id, m.content,
    m.message_type, m.is_pinned, m.pinned_by, m.pinned_at,
    m.forwarded_from_id, m.expires_at, m.client_message_id,
    m.disappearing_ttl_seconds, m.first_read_at, m.read_completed_at,
    m.is_encrypted, m.encryption_version, m.sender_device_id,
    CASE
      WHEN m.is_encrypted AND m.encrypted_envelopes IS NOT NULL THEN (
        SELECT COALESCE(jsonb_agg(env), '[]'::jsonb)
        FROM jsonb_array_elements(m.encrypted_envelopes) AS env
        WHERE env->>'recipientUserId' = $2::text
      )
      ELSE NULL
    END AS encrypted_envelopes,
    m.created_at, m.updated_at, m.deleted_at,
    vm.id AS voice_id, vm.mime_type AS voice_mime_type,
    vm.duration_ms AS voice_duration_ms, vm.byte_size AS voice_byte_size,
    vm.waveform AS voice_waveform,
    ma.id AS attachment_id, ma.file_name AS attachment_file_name,
    ma.mime_type AS attachment_mime_type, ma.byte_size AS attachment_byte_size,
    COALESCE((
      SELECT CASE
        WHEN BOOL_AND(ms.status = 'read') THEN 'read'
        WHEN BOOL_OR(ms.status IN ('delivered', 'read')) THEN 'delivered'
        ELSE 'sent'
      END
      FROM message_statuses ms
      WHERE ms.message_id = m.id
    ), 'sent'::text) AS aggregated_status
  FROM messages m
  LEFT JOIN voice_messages vm ON vm.message_id = m.id
  LEFT JOIN message_attachments ma ON ma.message_id = m.id
  WHERE m.conversation_id = $1 AND m.sender_id = $2::uuid
    AND m.client_message_id = $3::uuid`;

/**
 * Optimistic-send idempotency: returns the already-persisted message
 * for (conversation, sender, clientMessageId) so a retry after a lost
 * response reconciles to the original instead of duplicating it.
 */
async function findMessageByClientId(
  client: PoolClient,
  conversationId: string,
  senderId: string,
  clientMessageId: string
): Promise<MessageRow | null> {
  const res = await client.query<MessageRow>(CLIENT_MESSAGE_LOOKUP_SQL, [
    conversationId,
    senderId,
    clientMessageId,
  ]);
  return res.rows[0] ?? null;
}

function buildAttachmentMetadata(row: MessageRow): MessageAttachmentMetadata | null {
  if (
    row.deleted_at ||
    !row.attachment_id ||
    !row.attachment_file_name ||
    !row.attachment_mime_type
  ) {
    return null;
  }
  return {
    id: row.attachment_id,
    fileName: row.attachment_file_name,
    mimeType: row.attachment_mime_type,
    byteSize: Math.max(0, Number(row.attachment_byte_size || 0)),
    url: `/messages/attachments/${row.attachment_id}`,
  };
}

function buildVoiceMetadata(row: MessageRow): VoiceMessageMetadata | null {
  if (row.deleted_at || !row.voice_id || !row.voice_mime_type) {
    return null;
  }
  return {
    id: row.voice_id,
    mimeType: row.voice_mime_type,
    durationMs: Math.max(0, Number(row.voice_duration_ms || 0)),
    byteSize: Math.max(0, Number(row.voice_byte_size || 0)),
    waveform: normalizeVoiceWaveform(row.voice_waveform),
    url: `/messages/voice/${row.voice_id}`,
  };
}

function mapMessageRow(row: MessageRow): MessageResponse {
  const voice = buildVoiceMetadata(row);
  const attachment = buildAttachmentMetadata(row);
  const reactions = parseReactionsJson(row.reactions_json);
  return {
    id: row.id,
    conversationId: row.conversation_id,
    senderId: row.sender_id,
    replyToId: row.reply_to_id,
    content: row.deleted_at ? "This message was deleted" : row.content,
    messageType: row.message_type,
    ...(voice ? { voice } : {}),
    ...(attachment ? { attachment } : {}),
    reactions,
    isPinned: Boolean(row.is_pinned),
    pinnedBy: row.pinned_by ?? null,
    pinnedAt: row.pinned_at ? row.pinned_at.toISOString() : null,
    isStarred: Boolean(row.is_starred),
    forwardedFromId: row.forwarded_from_id ?? null,
    isForwarded: Boolean(row.forwarded_from_id),
    clientMessageId: row.client_message_id ?? null,
    disappearingTtlSeconds: row.disappearing_ttl_seconds ?? null,
    firstReadAt: row.first_read_at ? row.first_read_at.toISOString() : null,
    readCompletedAt: row.read_completed_at
      ? row.read_completed_at.toISOString()
      : null,
    expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
    isEncrypted: Boolean(row.is_encrypted),
    encryptionVersion: row.encryption_version ?? null,
    senderDeviceId: row.sender_device_id ?? null,
    encryptedEnvelopes: Array.isArray(row.encrypted_envelopes)
      ? (row.encrypted_envelopes as EncryptedEnvelope[])
      : null,
    persisted: true,
    status: row.aggregated_status || "sent",
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    deletedAt: row.deleted_at ? row.deleted_at.toISOString() : null,
  };
}

/**
 * Hydrates `replyTo` quoted-preview metadata for any message in `items` that
 * carries `replyToId`. Fetches all referenced originals in one batched query
 * so initial loads, cursor/page pagination, and live sends resolve consistently.
 */
async function attachReplyPreviews(
  conversationId: string,
  userId: string,
  items: MessageResponse[]
): Promise<MessageResponse[]> {
  const replyIds = Array.from(
    new Set(
      items
        .map((item) => item.replyToId)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    )
  );
  if (replyIds.length === 0) return items;

  const previewById = new Map<string, MessageReplyPreview>();
  const dbReplyIds: string[] = [];
  const ramReplies: QueuedMessageRecord[] = [];

  for (const replyId of replyIds) {
    const queued = messageBatcher.getById(replyId);
    if (queued && queued.conversationId === conversationId) {
      ramReplies.push(queued);
    } else {
      dbReplyIds.push(replyId);
    }
  }

  if (ramReplies.length > 0) {
    const senderIds = Array.from(new Set(ramReplies.map((r) => r.senderId)));
    const metaRes = await query<{
      sender_id: string;
      sender_name: string | null;
      history_cleared_at: Date | null;
    }>(
      `SELECT u.id AS sender_id, u.name AS sender_name, cp.history_cleared_at
       FROM users u
       LEFT JOIN conversation_participants cp
         ON cp.conversation_id = $1 AND cp.user_id = $2
       WHERE u.id = ANY($3::uuid[])`,
      [conversationId, userId, senderIds]
    );
    const nameBySender = new Map<string, string | null>();
    let historyClearedAt: Date | null = null;
    for (const row of metaRes.rows) {
      nameBySender.set(row.sender_id, row.sender_name ?? null);
      if (row.history_cleared_at) {
        historyClearedAt = row.history_cleared_at;
      }
    }

    const nowMs = messageBatcher.nowAligned().getTime();
    for (const rm of ramReplies) {
      const isExpired = Boolean(rm.expiresAt && rm.expiresAt.getTime() <= nowMs);
      const beforeClear = Boolean(historyClearedAt && rm.createdAt <= historyClearedAt);
      const unavailable = Boolean(rm.deletedAt || isExpired || beforeClear);
      previewById.set(rm.id, {
        id: rm.id,
        senderId: rm.senderId,
        senderName: nameBySender.get(rm.senderId) ?? null,
        messageType: rm.messageType,
        content: unavailable ? "" : rm.content,
        isEncrypted: rm.isEncrypted,
        attachment:
          !unavailable && rm.attachment
            ? {
                id: rm.attachment.id,
                fileName: rm.attachment.fileName,
                mimeType: rm.attachment.mimeType,
                byteSize: Math.max(0, Number(rm.attachment.byteSize || 0)),
              }
            : null,
        voice: null,
        deletedAt: rm.deletedAt ? rm.deletedAt.toISOString() : null,
        isUnavailable: unavailable,
      });
    }
  }

  if (dbReplyIds.length > 0) {
    const res = await query<{
      id: string;
      sender_id: string;
      sender_name: string | null;
      message_type: MessageContentType;
      content: string;
      is_encrypted: boolean | null;
      deleted_at: Date | null;
      is_expired: boolean | null;
      before_clear: boolean | null;
      voice_id: string | null;
      voice_mime_type: string | null;
      voice_duration_ms: number | string | null;
      attachment_id: string | null;
      attachment_file_name: string | null;
      attachment_mime_type: string | null;
      attachment_byte_size: number | string | null;
    }>(
      `SELECT
         rm.id,
         rm.sender_id,
         ru.name AS sender_name,
         rm.message_type,
         rm.content,
         COALESCE(rm.is_encrypted, FALSE) AS is_encrypted,
         rm.deleted_at,
         (rm.expires_at IS NOT NULL AND rm.expires_at <= NOW()) AS is_expired,
         (cp.history_cleared_at IS NOT NULL AND rm.created_at <= cp.history_cleared_at) AS before_clear,
         vm.id AS voice_id,
         vm.mime_type AS voice_mime_type,
         vm.duration_ms AS voice_duration_ms,
         ma.id AS attachment_id,
         ma.file_name AS attachment_file_name,
         ma.mime_type AS attachment_mime_type,
         ma.byte_size AS attachment_byte_size
       FROM messages rm
       LEFT JOIN users ru ON ru.id = rm.sender_id
       LEFT JOIN conversation_participants cp
         ON cp.conversation_id = rm.conversation_id AND cp.user_id = $2
       LEFT JOIN voice_messages vm ON vm.message_id = rm.id
       LEFT JOIN message_attachments ma ON ma.message_id = rm.id
       WHERE rm.conversation_id = $1
         AND rm.id = ANY($3::uuid[])`,
      [conversationId, userId, dbReplyIds]
    );

    for (const r of res.rows) {
      const unavailable = Boolean(r.deleted_at || r.is_expired || r.before_clear);
      previewById.set(r.id, {
        id: r.id,
        senderId: r.sender_id,
        senderName: r.sender_name ?? null,
        messageType: r.message_type,
        content: unavailable ? "" : r.content,
        isEncrypted: Boolean(r.is_encrypted),
        attachment:
          !unavailable &&
          r.attachment_id &&
          r.attachment_file_name &&
          r.attachment_mime_type
            ? {
                id: r.attachment_id,
                fileName: r.attachment_file_name,
                mimeType: r.attachment_mime_type,
                byteSize: Math.max(0, Number(r.attachment_byte_size || 0)),
              }
            : null,
        voice:
          !unavailable && r.voice_id && r.voice_mime_type
            ? {
                id: r.voice_id,
                durationMs: Math.max(0, Number(r.voice_duration_ms || 0)),
                mimeType: r.voice_mime_type,
              }
            : null,
        deletedAt: r.deleted_at ? r.deleted_at.toISOString() : null,
        isUnavailable: unavailable,
      });
    }
  }

  return items.map((item) => {
    if (!item.replyToId) return item;
    const preview = previewById.get(item.replyToId);
    if (!preview) {
      return {
        ...item,
        replyTo: {
          id: item.replyToId,
          senderId: "",
          senderName: null,
          messageType: "text",
          content: "",
          deletedAt: null,
          isUnavailable: true,
        },
      };
    }
    return { ...item, replyTo: preview };
  });
}

export interface MessagePageCursor {
  createdAt: string;
  id: string;
}

export function encodeMessageCursor(cursor: MessagePageCursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeMessageCursor(raw: string): MessagePageCursor {
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8")
    ) as { createdAt?: unknown; id?: unknown };
    if (
      typeof parsed.createdAt !== "string" ||
      typeof parsed.id !== "string" ||
      Number.isNaN(Date.parse(parsed.createdAt))
    ) {
      throw new Error("malformed cursor");
    }
    return { createdAt: parsed.createdAt, id: parsed.id };
  } catch {
    throw new AppError("Invalid pagination cursor", 400, "INVALID_CURSOR");
  }
}

/**
 * Latest-first history. Two modes:
 * - Page mode (default, backward compatible): page/limit with a
 *   COUNT(*) total, exactly as before.
 * - Cursor mode (`before` cursor from a previous response's
 *   nextCursor): keyset pagination on (created_at, id) via the
 *   idx_messages_conversation_created_id index — no COUNT query and
 *   no OFFSET scan, so older pages stay O(limit) at any depth.
 * Items are always presented oldest→newest within the page.
 */
export async function getConversationMessages(
  conversationId: string,
  currentUserId: string,
  page: number,
  limit: number,
  beforeCursor?: string | null,
  viewerDeviceId?: number | null
): Promise<PaginatedMessages> {
  const participantAuth = await assertConversationParticipant(
    conversationId,
    currentUserId
  );

  const cursor = beforeCursor ? decodeMessageCursor(beforeCursor) : null;

  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await messageBatcher.waitForActiveFlush();
    }

    const epochBefore = messageBatcher.getFlushEpoch();
    const queuedForConv = messageBatcher.getForConversation(conversationId);
    const hasQueuedOverlay = queuedForConv.length > 0;

    let matchingQueued: QueuedMessageRecord[] = [];
    if (hasQueuedOverlay) {
      let metaRow:
        | { is_hidden: boolean; history_cleared_at: Date | null }
        | undefined;
      if (attempt === 0 && typeof participantAuth.is_hidden === "boolean") {
        metaRow = {
          is_hidden: participantAuth.is_hidden,
          history_cleared_at: participantAuth.history_cleared_at ?? null,
        };
      } else {
        const participantMeta = await query<{
          is_hidden: boolean;
          history_cleared_at: Date | null;
        }>(
          `SELECT is_hidden, history_cleared_at
           FROM conversation_participants
           WHERE conversation_id = $1 AND user_id = $2`,
          [conversationId, currentUserId]
        );
        metaRow = participantMeta.rows[0];
      }
      if (!metaRow || metaRow.is_hidden) {
        return {
          items: [],
          pagination: {
            page,
            limit,
            total: cursor ? null : 0,
            totalPages: cursor ? null : 1,
            hasMore: false,
            nextCursor: null,
          },
        };
      }

      const nowMs = messageBatcher.nowAligned().getTime();
      const clearedAtMs = metaRow.history_cleared_at
        ? metaRow.history_cleared_at.getTime()
        : null;
      const cursorMs = cursor ? Date.parse(cursor.createdAt) : null;

      matchingQueued = queuedForConv.filter((m) => {
        if (clearedAtMs !== null && m.createdAt.getTime() <= clearedAtMs) {
          return false;
        }
        if (m.expiresAt && m.expiresAt.getTime() <= nowMs) {
          return false;
        }
        if (cursor && cursorMs !== null) {
          const msgMs = m.createdAt.getTime();
          if (msgMs > cursorMs) return false;
          if (msgMs === cursorMs && m.id >= cursor.id) return false;
        }
        return true;
      });
    }

    let total: number | null = null;
    if (!cursor) {
      const countResult = await query<{ total: string }>(
        `SELECT COUNT(*) AS total
         FROM messages m
         JOIN conversation_participants cp_self
           ON cp_self.conversation_id = m.conversation_id AND cp_self.user_id = $2
         WHERE m.conversation_id = $1
           AND cp_self.is_hidden = FALSE
           AND (cp_self.history_cleared_at IS NULL OR m.created_at > cp_self.history_cleared_at)
           AND (m.expires_at IS NULL OR m.expires_at > NOW())`,
        [conversationId, currentUserId]
      );
      total = Number(countResult.rows[0]?.total || 0);
    }

    const pageOffset = cursor ? 0 : (page - 1) * limit;
    const offset = matchingQueued.length > 0 ? 0 : pageOffset;
    const fetchLimit =
      matchingQueued.length > 0
        ? cursor
          ? limit + 1
          : pageOffset + limit
        : cursor
          ? limit + 1
          : limit;
    const params: unknown[] = [conversationId, currentUserId, fetchLimit, offset];
    const cursorClause = cursor
      ? "AND (m.created_at, m.id) < ($5::timestamptz, $6::uuid)"
      : "";
    if (cursor) params.push(cursor.createdAt, cursor.id);

    const result = await query<MessageRow>(
      `SELECT *
       FROM (
         SELECT
           m.id,
           m.conversation_id,
           m.sender_id,
           m.reply_to_id,
           m.content,
           m.message_type,
           m.is_pinned,
           m.pinned_by,
           m.pinned_at,
            m.forwarded_from_id,
            m.expires_at,
            m.client_message_id,
            m.disappearing_ttl_seconds,
            m.first_read_at,
            m.read_completed_at,
            m.is_encrypted,
           m.encryption_version,
           m.sender_device_id,
           CASE
             WHEN m.is_encrypted AND m.encrypted_envelopes IS NOT NULL THEN (
               SELECT COALESCE(jsonb_agg(env), '[]'::jsonb)
               FROM jsonb_array_elements(m.encrypted_envelopes) AS env
          WHERE env->>'recipientUserId' = ($2::uuid)::text
             )
             ELSE NULL
           END AS encrypted_envelopes,
           m.created_at,
           m.updated_at,
           m.deleted_at,
           EXISTS (
             SELECT 1 FROM starred_messages sm
             WHERE sm.message_id = m.id AND sm.user_id = $2
           ) AS is_starred,
           COALESCE((
             SELECT json_agg(
               json_build_object(
                 'emoji', r_agg.emoji,
                 'count', r_agg.cnt,
                 'userIds', r_agg.user_ids,
                 'reactedByMe', ($2::uuid = ANY(r_agg.user_ids))
               )
               ORDER BY r_agg.first_at ASC
             )
             FROM (
               SELECT
                 mr.emoji,
                 COUNT(*)::int AS cnt,
                 ARRAY_AGG(mr.user_id ORDER BY mr.created_at ASC) AS user_ids,
                 MIN(mr.created_at) AS first_at
               FROM message_reactions mr
               WHERE mr.message_id = m.id
               GROUP BY mr.emoji
             ) r_agg
           ), '[]'::json) AS reactions_json,
           vm.id AS voice_id,
           vm.mime_type AS voice_mime_type,
           vm.duration_ms AS voice_duration_ms,
           vm.byte_size AS voice_byte_size,
           vm.waveform AS voice_waveform,
           ma.id AS attachment_id,
           ma.file_name AS attachment_file_name,
           ma.mime_type AS attachment_mime_type,
           ma.byte_size AS attachment_byte_size,
           CASE
             WHEN m.sender_id = $2 THEN (
               SELECT
                 CASE
                   WHEN BOOL_AND(ms.status = 'read') THEN 'read'
                   WHEN BOOL_OR(ms.status IN ('delivered', 'read')) THEN 'delivered'
                   ELSE 'sent'
                 END
               FROM message_statuses ms
               WHERE ms.message_id = m.id
             )
             ELSE (
               SELECT ms.status
               FROM message_statuses ms
               WHERE ms.message_id = m.id AND ms.user_id = $2
               LIMIT 1
             )
           END AS aggregated_status
         FROM messages m
         LEFT JOIN voice_messages vm ON vm.message_id = m.id
         LEFT JOIN message_attachments ma ON ma.message_id = m.id
         JOIN conversation_participants cp_self
           ON cp_self.conversation_id = m.conversation_id AND cp_self.user_id = $2
          WHERE m.conversation_id = $1
            AND cp_self.is_hidden = FALSE
            AND (cp_self.history_cleared_at IS NULL OR m.created_at > cp_self.history_cleared_at)
            AND (m.expires_at IS NULL OR m.expires_at > NOW())
            ${cursorClause}
          ORDER BY m.created_at DESC, m.id DESC
          LIMIT $3 OFFSET $4
        ) sub
        ORDER BY sub.created_at ASC, sub.id ASC`,
      params
    );

    if (attempt === 0 && messageBatcher.getFlushEpoch() !== epochBefore) {
      continue;
    }

    if (matchingQueued.length === 0) {
      // Rows come back oldest→newest within the page (outer ORDER BY ASC).
      // In cursor mode we fetched limit+1: the extra oldest row proves
      // hasMore and is dropped from the presented page.
      const hasMore = cursor
        ? result.rows.length > limit
        : total !== null && page * limit < total;
      const pageRows =
        cursor && result.rows.length > limit
          ? result.rows.slice(1)
          : result.rows;
      const mapped = pageRows.map((row) => {
        const item = mapMessageRow(row);
        if (
          viewerDeviceId &&
          item.isEncrypted &&
          Array.isArray(item.encryptedEnvelopes)
        ) {
          item.encryptedEnvelopes = item.encryptedEnvelopes.filter(
            (env) =>
              env.recipientUserId === currentUserId &&
              env.recipientDeviceId === viewerDeviceId
          );
        }
        return item;
      });
      const items = await attachReplyPreviews(
        conversationId,
        currentUserId,
        mapped
      );
      const nextCursor =
        hasMore && items.length > 0
          ? encodeMessageCursor({ createdAt: items[0].createdAt, id: items[0].id })
          : null;

      return {
        items,
        pagination: {
          page,
          limit,
          total,
          totalPages:
            total === null ? null : Math.max(1, Math.ceil(total / limit)),
          hasMore,
          nextCursor,
        },
      };
    }

    const byId = new Map<string, MessageResponse>();
    for (const row of result.rows) {
      const item = mapMessageRow(row);
      if (
        viewerDeviceId &&
        item.isEncrypted &&
        Array.isArray(item.encryptedEnvelopes)
      ) {
        item.encryptedEnvelopes = item.encryptedEnvelopes.filter(
          (env) =>
            env.recipientUserId === currentUserId &&
            env.recipientDeviceId === viewerDeviceId
        );
      }
      byId.set(item.id, item);
    }

    let unseenQueuedCount = 0;
    for (const qm of matchingQueued) {
      if (!byId.has(qm.id)) {
        unseenQueuedCount += 1;
        const item = mapQueuedMessageToResponse(qm, currentUserId);
        if (
          viewerDeviceId &&
          item.isEncrypted &&
          Array.isArray(item.encryptedEnvelopes)
        ) {
          item.encryptedEnvelopes = item.encryptedEnvelopes.filter(
            (env) =>
              env.recipientUserId === currentUserId &&
              env.recipientDeviceId === viewerDeviceId
          );
        }
        byId.set(item.id, item);
      }
    }

    const mergedDesc = Array.from(byId.values()).sort((a, b) => {
      const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
      if (diff !== 0) return diff;
      return b.id.localeCompare(a.id);
    });

    if (total !== null) {
      total += unseenQueuedCount;
    }

    const hasMore = cursor
      ? mergedDesc.length > limit
      : total !== null && page * limit < total;
    const pageDesc = cursor
      ? mergedDesc.slice(0, limit)
      : mergedDesc.slice(pageOffset, pageOffset + limit);
    const pageAsc = pageDesc.reverse();

    const items = await attachReplyPreviews(
      conversationId,
      currentUserId,
      pageAsc
    );
    const nextCursor =
      hasMore && items.length > 0
        ? encodeMessageCursor({ createdAt: items[0].createdAt, id: items[0].id })
        : null;

    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages:
          total === null ? null : Math.max(1, Math.ceil(total / limit)),
        hasMore,
        nextCursor,
      },
    };
  }

  throw new AppError("Failed to load conversation messages", 500, "MESSAGE_READ_FAILED");
}

async function emitMessageEventScoped(
  conversationId: string,
  eventName: "message:new" | "message:updated",
  message: MessageResponse,
  knownParticipantIds?: string[]
): Promise<void> {
  const io = getSocketIO();
  if (!io) return;

  // Collect sockets from both the conversation room and every active
  // participant's user:<id> room so newly connected sockets (or sockets
  // that have not yet completed async room joins) never miss message:new.
  let participantIds = knownParticipantIds;
  if (!participantIds) {
    const participantsRes = await query<{ user_id: string }>(
      `SELECT user_id
       FROM conversation_participants
       WHERE conversation_id = $1 AND is_hidden = FALSE`,
      [conversationId]
    );
    participantIds = participantsRes.rows.map((r) => r.user_id);
  }
  const rooms = [
    `conversation:${conversationId}`,
    ...participantIds.map((uid) => `user:${uid}`),
  ];
  const roomOperator = io.in(rooms) as {
    fetchSockets?: () => Promise<
      Array<{
        id: string;
        rooms: Set<string>;
        data?: Record<string, unknown>;
        join: (room: string) => unknown;
        emit: (event: string, payload: unknown) => unknown;
      }>
    >;
  };
  if (typeof roomOperator.fetchSockets !== "function") {
    io.to(`conversation:${conversationId}`).emit(eventName, message);
    return;
  }

  const sockets = await roomOperator.fetchSockets();
  const seenSocketIds = new Set<string>();

  for (const sock of sockets) {
    if (seenSocketIds.has(sock.id)) continue;
    seenSocketIds.add(sock.id);
    if (!sock.rooms.has(`conversation:${conversationId}`)) {
      void sock.join(`conversation:${conversationId}`);
    }

    if (message.isEncrypted && Array.isArray(message.encryptedEnvelopes)) {
      const sockUserId = (sock.data?.user as { id?: string } | undefined)?.id;
      if (!sockUserId) continue;
      const sockDeviceId =
        typeof sock.data?.deviceId === "number" ? sock.data.deviceId : null;
      const scopedEnvelopes = message.encryptedEnvelopes.filter(
        (env) =>
          env.recipientUserId === sockUserId &&
          (sockDeviceId === null || env.recipientDeviceId === sockDeviceId)
      );
      sock.emit(eventName, {
        ...message,
        encryptedEnvelopes: scopedEnvelopes,
      });
    } else {
      sock.emit(eventName, message);
    }
  }
}

export async function sendMessage(
  conversationId: string,
  senderId: string,
  input: {
    content: string;
    messageType?: MessageContentType;
    replyToId?: string;
    isEncrypted?: boolean;
    encryptionVersion?: number;
    senderDeviceId?: number;
    encryptedEnvelopes?: EncryptedEnvelope[];
    attachmentToken?: string;
    clientMessageId?: string;
  }
): Promise<MessageResponse> {
  if (messageBatcher.isShuttingDown()) {
    throw new AppError(
      "Server is shutting down; message cannot be queued",
      503,
      "SERVER_SHUTTING_DOWN"
    );
  }

  return messageBatcher.runWithClientMessageIdCoalescing(
    conversationId,
    senderId,
    input.clientMessageId,
    async () => sendMessageInternal(conversationId, senderId, input)
  );
}

async function sendMessageInternal(
  conversationId: string,
  senderId: string,
  input: {
    content: string;
    messageType?: MessageContentType;
    replyToId?: string;
    isEncrypted?: boolean;
    encryptionVersion?: number;
    senderDeviceId?: number;
    encryptedEnvelopes?: EncryptedEnvelope[];
    attachmentToken?: string;
    clientMessageId?: string;
  }
): Promise<MessageResponse> {
  const timingStartedAt = Date.now();

  if (
    !input.isEncrypted ||
    !input.senderDeviceId ||
    !Array.isArray(input.encryptedEnvelopes) ||
    input.encryptedEnvelopes.length === 0
  ) {
    throw new AppError(
      "End-to-end encryption is required for messages",
      400,
      "E2EE_REQUIRED"
    );
  }

  const verifiedAttachment = input.attachmentToken
    ? verifyAttachmentUploadToken(input.attachmentToken, conversationId, senderId)
    : null;

  const isEncrypted = Boolean(input.isEncrypted);
  const trimmedContent = isEncrypted
    ? verifiedAttachment
      ? "[Encrypted attachment]"
      : "[Encrypted message]"
    : input.content.trim();

  const preliminaryAttachment = verifiedAttachment
    ? {
        id: "00000000-0000-0000-0000-000000000000",
        fileName: verifiedAttachment.fileName,
        mimeType: verifiedAttachment.mimeType,
        byteSize: verifiedAttachment.byteSize,
        cloudinaryPublicId: verifiedAttachment.cloudinaryPublicId,
        cloudinaryUrl: verifiedAttachment.cloudinaryUrl,
        cloudinaryResourceType: verifiedAttachment.cloudinaryResourceType,
      }
    : null;

  const preliminaryBytes = estimateQueuedMessageBytes({
    conversationId,
    senderId,
    replyToId: input.replyToId || null,
    content: trimmedContent,
    messageType: input.messageType || "text",
    expiresAt: null,
    isEncrypted,
    encryptionVersion: isEncrypted ? (input.encryptionVersion ?? 1) : null,
    senderDeviceId: isEncrypted ? (input.senderDeviceId ?? null) : null,
    encryptedEnvelopes:
      isEncrypted && input.encryptedEnvelopes
        ? input.encryptedEnvelopes
        : null,
    clientMessageId: input.clientMessageId ?? null,
    disappearingTtlSeconds: null,
    attachment: preliminaryAttachment,
    recipientStatuses: [],
  });

  const sendOp: InFlightSendOperation = messageBatcher.beginSendOperation();
  let reservation: QueueCapacityReservation | null = null;
  let queuedRecord!: QueuedMessageRecord;
  let unhiddenRecipientIds: string[] = [];
  let recipientIds: string[] = [];

  try {
    // For sends without clientMessageId, reserve queue capacity before opening
    // a PostgreSQL pool connection so overloaded bursts fail immediately at 503.
    if (!input.clientMessageId) {
      reservation = messageBatcher.reserveCapacity(preliminaryBytes, {
        operation: sendOp,
      });
    }

    const txResult = await withTransaction(async (client) => {
      const authz = await authorizeConversation(client, conversationId, senderId);
      logMessageTiming("authz_done", timingStartedAt, {
        conversationId,
        clientMessageId: input.clientMessageId ?? null,
      });

      // Idempotent retry: participation is already verified by
      // authorizeConversation, so a retry reconciles to the original
      // without a duplicate or quota change.
      if (input.clientMessageId) {
        const queuedExisting = messageBatcher.findByClientMessageId(
          conversationId,
          senderId,
          input.clientMessageId
        );
        if (queuedExisting) {
          return {
            queuedInput: null as QueuedMessageInput | null,
            existingMessage: mapQueuedMessageToResponse(queuedExisting, senderId),
            unhiddenRecipientIds: [] as string[],
            recipientIds: [] as string[],
            deduped: true,
          };
        }

        const existing = await findMessageByClientId(
          client,
          conversationId,
          senderId,
          input.clientMessageId
        );
        if (existing) {
          return {
            queuedInput: null as QueuedMessageInput | null,
            existingMessage: mapMessageRow(existing),
            unhiddenRecipientIds: [] as string[],
            recipientIds: [] as string[],
            deduped: true,
          };
        }
      }

      if (!reservation) {
        reservation = messageBatcher.reserveCapacity(preliminaryBytes, {
          operation: sendOp,
        });
      }

      const disappearingTtlSeconds = await enforceRequestQuota(
        client,
        conversationId,
        senderId,
        authz,
        {
          additionalMessages: 1,
          charDelta: countChars(trimmedContent),
        }
      );
      logMessageTiming("quota_checked", timingStartedAt, { conversationId });

      if (
        input.replyToId &&
        !messageBatcher.hasMessageInConversation(input.replyToId, conversationId)
      ) {
        const replyCheck = await client.query<{ id: string }>(
          "SELECT id FROM messages WHERE id = $1 AND conversation_id = $2",
          [input.replyToId, conversationId]
        );
        if (!replyCheck.rowCount || replyCheck.rowCount === 0) {
          throw new AppError(
            "Replied message not found in this conversation",
            404,
            "REPLY_MESSAGE_NOT_FOUND"
          );
        }
      }

      const {
        recipientIds: sendRecipientIds,
        unhiddenRecipientIds: sendUnhiddenRecipientIds,
      } = await unhideRecipientsAndTouchConversation(client, conversationId, senderId);

      const recipientStatuses = sendRecipientIds.map((userId) => ({
        userId,
        status: (isUserOnline(userId) ? "delivered" : "sent") as MessageStatusType,
      }));

      const messageId = crypto.randomUUID();
      const createdAt = messageBatcher.nextMonotonicTimestamp();

      const attachment = verifiedAttachment
        ? {
            id: crypto.randomUUID(),
            fileName: verifiedAttachment.fileName,
            mimeType: verifiedAttachment.mimeType,
            byteSize: verifiedAttachment.byteSize,
            cloudinaryPublicId: verifiedAttachment.cloudinaryPublicId,
            cloudinaryUrl: verifiedAttachment.cloudinaryUrl,
            cloudinaryResourceType: verifiedAttachment.cloudinaryResourceType,
          }
        : null;

      const prepared: QueuedMessageInput = {
        id: messageId,
        conversationId,
        senderId,
        replyToId: input.replyToId || null,
        content: trimmedContent,
        messageType: input.messageType || "text",
        expiresAt: null,
        isEncrypted,
        encryptionVersion: isEncrypted ? (input.encryptionVersion ?? 1) : null,
        senderDeviceId: isEncrypted ? (input.senderDeviceId ?? null) : null,
        encryptedEnvelopes:
          isEncrypted && input.encryptedEnvelopes
            ? input.encryptedEnvelopes
            : null,
        clientMessageId: input.clientMessageId ?? null,
        disappearingTtlSeconds,
        createdAt,
        updatedAt: createdAt,
        attachment,
        recipientStatuses,
      };

      messageBatcher.adjustReservation(reservation, prepared);

      return {
        queuedInput: prepared,
        existingMessage: null as MessageResponse | null,
        unhiddenRecipientIds: sendUnhiddenRecipientIds,
        recipientIds: sendRecipientIds,
        deduped: false,
      };
    });

    if (txResult.deduped && txResult.existingMessage) {
      reservation?.release();
      logMessageTiming("persisted", timingStartedAt, {
        conversationId,
        messageId: txResult.existingMessage.id,
        clientMessageId: input.clientMessageId ?? null,
        deduped: true,
      });
      const hydratedDeduped = txResult.existingMessage.replyToId
        ? (
            await attachReplyPreviews(conversationId, senderId, [
              txResult.existingMessage,
            ])
          )[0]
        : txResult.existingMessage;
      return { ...hydratedDeduped, deduped: true };
    }

    queuedRecord = messageBatcher.enqueue(
      txResult.queuedInput!,
      reservation ?? undefined,
      { operation: sendOp }
    );
    unhiddenRecipientIds = txResult.unhiddenRecipientIds;
    recipientIds = txResult.recipientIds;
  } finally {
    reservation?.release();
    sendOp.finish();
  }

  const message = mapQueuedMessageToResponse(queuedRecord, senderId);
  // Keep full envelopes on the event payload so emitMessageEventScoped
  // can scope each connected socket to its own user/device envelopes.
  const eventBaseMessage: MessageResponse =
    queuedRecord.isEncrypted && Array.isArray(queuedRecord.encryptedEnvelopes)
      ? { ...message, encryptedEnvelopes: queuedRecord.encryptedEnvelopes }
      : message;

  logMessageTiming("queued", timingStartedAt, {
    conversationId,
    messageId: message.id,
    clientMessageId: input.clientMessageId ?? null,
    queueLength: messageBatcher.getQueueLength(),
  });

  const hydratedMessage = message.replyToId
    ? (await attachReplyPreviews(conversationId, senderId, [message]))[0]
    : message;

  const eventPayload =
    hydratedMessage.replyTo && eventBaseMessage !== message
      ? { ...eventBaseMessage, replyTo: hydratedMessage.replyTo }
      : eventBaseMessage === message
        ? hydratedMessage
        : eventBaseMessage;

  const io = getSocketIO();
  if (io) {
    for (const uid of unhiddenRecipientIds) {
      io.in(`user:${uid}`).socketsJoin(`conversation:${conversationId}`);
    }
    await emitMessageEventScoped(
      conversationId,
      "message:new",
      eventPayload,
      [senderId, ...recipientIds]
    );
  }
  logMessageTiming("socket_emitted", timingStartedAt, {
    conversationId,
    messageId: hydratedMessage.id,
  });

  void sendMessagePushNotification({
    conversationId,
    senderId,
    messageId: hydratedMessage.id,
    messageType: hydratedMessage.messageType,
    content: hydratedMessage.content,
    isEncrypted: hydratedMessage.isEncrypted,
    deferMessageFk: true,
  })
    .then(() => {
      logMessageTiming("push_done", timingStartedAt, { messageId: hydratedMessage.id });
    })
    .catch(() => {
      logMessageTiming("push_failed", timingStartedAt, { messageId: hydratedMessage.id });
    });

  return hydratedMessage;
}

export async function editMessage(
  messageId: string,
  userId: string,
  content: string,
  e2ee?: {
    isEncrypted?: boolean;
    encryptionVersion?: number;
    senderDeviceId?: number;
    encryptedEnvelopes?: EncryptedEnvelope[];
  }
): Promise<MessageResponse> {
  if (
    !e2ee?.isEncrypted ||
    !e2ee.senderDeviceId ||
    !Array.isArray(e2ee.encryptedEnvelopes) ||
    e2ee.encryptedEnvelopes.length === 0
  ) {
    throw new AppError(
      "End-to-end encryption is required for message edits",
      400,
      "E2EE_REQUIRED"
    );
  }

  if (messageBatcher.isFlushingMessage(messageId)) {
    await messageBatcher.waitForActiveFlush();
  }

  const queued = messageBatcher.getById(messageId);
  if (queued) {
    if (queued.senderId !== userId) {
      throw new AppError(
        "You can only edit your own messages",
        403,
        "FORBIDDEN_MESSAGE_EDIT"
      );
    }
    if (queued.deletedAt) {
      throw new AppError("Cannot edit a deleted message", 400, "MESSAGE_DELETED");
    }
    if (queued.messageType === "voice") {
      throw new AppError(
        "Voice messages cannot be edited",
        400,
        "VOICE_MESSAGE_NOT_EDITABLE"
      );
    }

    const isEncrypted = Boolean(e2ee?.isEncrypted);
    const trimmedContent = isEncrypted ? "[Encrypted message]" : content.trim();
    const charDelta = countChars(trimmedContent) - countChars(queued.content);

    const txResult = await withTransaction(async (client) => {
      const authz = await authorizeConversation(client, queued.conversationId, userId);
      await enforceRequestQuota(client, queued.conversationId, userId, authz, {
        additionalMessages: 0,
        charDelta,
      });

      // Mutate in RAM only if the message is not currently mid-flush;
      // never call waitForActiveFlush() while holding a pool transaction.
      if (!messageBatcher.isFlushingMessage(messageId)) {
        const stillQueued = messageBatcher.getById(messageId);
        if (stillQueued) {
          stillQueued.content = trimmedContent;
          if (isEncrypted) {
            stillQueued.isEncrypted = true;
            stillQueued.encryptionVersion = e2ee?.encryptionVersion ?? 1;
            stillQueued.senderDeviceId = e2ee?.senderDeviceId ?? null;
            stillQueued.encryptedEnvelopes = e2ee?.encryptedEnvelopes
              ? e2ee.encryptedEnvelopes.map((env) => ({ ...env }))
              : stillQueued.encryptedEnvelopes;
          }
          stillQueued.updatedAt = messageBatcher.nowAligned();
          messageBatcher.refreshMessageBytes(messageId);
          return {
            response: mapQueuedMessageToResponse(stillQueued, userId),
            needsDbFallback: false,
          };
        }
      }

      return { response: null as MessageResponse | null, needsDbFallback: true };
    });

    let updatedResult = txResult.response;
    if (txResult.needsDbFallback || !updatedResult) {
      if (messageBatcher.isFlushingMessage(messageId)) {
        await messageBatcher.waitForActiveFlush();
      }
      const postFlushQueued = messageBatcher.getById(messageId);
      if (postFlushQueued) {
        postFlushQueued.content = trimmedContent;
        if (isEncrypted) {
          postFlushQueued.isEncrypted = true;
          postFlushQueued.encryptionVersion = e2ee?.encryptionVersion ?? 1;
          postFlushQueued.senderDeviceId = e2ee?.senderDeviceId ?? null;
          postFlushQueued.encryptedEnvelopes = e2ee?.encryptedEnvelopes
            ? e2ee.encryptedEnvelopes.map((env) => ({ ...env }))
            : postFlushQueued.encryptedEnvelopes;
        }
        postFlushQueued.updatedAt = messageBatcher.nowAligned();
        messageBatcher.refreshMessageBytes(messageId);
        updatedResult = mapQueuedMessageToResponse(postFlushQueued, userId);
      } else {
        const updated = await query<MessageRow>(
          `UPDATE messages
           SET content = $1,
               is_encrypted = COALESCE($3, is_encrypted),
               encryption_version = COALESCE($4, encryption_version),
               sender_device_id = COALESCE($5, sender_device_id),
               encrypted_envelopes = COALESCE($6::jsonb, encrypted_envelopes),
               updated_at = NOW()
           WHERE id = $2
           RETURNING id, conversation_id, sender_id, reply_to_id, content, message_type,
                     is_encrypted, encryption_version, sender_device_id, encrypted_envelopes,
                     created_at, updated_at, deleted_at,
             (
               SELECT
                 CASE
                   WHEN BOOL_AND(ms.status = 'read') THEN 'read'
                   WHEN BOOL_OR(ms.status IN ('delivered', 'read')) THEN 'delivered'
                   ELSE 'sent'
                 END
               FROM message_statuses ms
               WHERE ms.message_id = messages.id
             ) AS aggregated_status`,
          [
            trimmedContent,
            messageId,
            isEncrypted ? true : null,
            isEncrypted ? (e2ee?.encryptionVersion ?? 1) : null,
            isEncrypted ? (e2ee?.senderDeviceId ?? null) : null,
            isEncrypted && e2ee?.encryptedEnvelopes
              ? JSON.stringify(e2ee.encryptedEnvelopes)
              : null,
          ]
        );
        if (!updated.rows[0]) {
          throw new AppError("Message not found", 404, "MESSAGE_NOT_FOUND");
        }
        updatedResult = mapMessageRow(updated.rows[0]);
      }
    }

    const hydrated = updatedResult.replyToId
      ? (await attachReplyPreviews(updatedResult.conversationId, userId, [updatedResult]))[0]
      : updatedResult;

    const latestQueued = messageBatcher.getById(messageId);
    const eventPayload =
      latestQueued && latestQueued.isEncrypted && Array.isArray(latestQueued.encryptedEnvelopes)
        ? { ...hydrated, encryptedEnvelopes: latestQueued.encryptedEnvelopes }
        : hydrated;

    await emitMessageEventScoped(
      hydrated.conversationId,
      "message:updated",
      eventPayload
    );

    return hydrated;
  }

  const existing = await query<{
    id: string;
    conversation_id: string;
    sender_id: string;
    content: string;
    message_type: MessageContentType;
    deleted_at: Date | null;
  }>(
    "SELECT id, conversation_id, sender_id, content, message_type, deleted_at FROM messages WHERE id = $1",
    [messageId]
  );

  const message = existing.rows[0];
  if (!message) {
    throw new AppError("Message not found", 404, "MESSAGE_NOT_FOUND");
  }

  if (message.sender_id !== userId) {
    throw new AppError(
      "You can only edit your own messages",
      403,
      "FORBIDDEN_MESSAGE_EDIT"
    );
  }

  if (message.deleted_at) {
    throw new AppError("Cannot edit a deleted message", 400, "MESSAGE_DELETED");
  }

  if (message.message_type === "voice") {
    throw new AppError(
      "Voice messages cannot be edited",
      400,
      "VOICE_MESSAGE_NOT_EDITABLE"
    );
  }

  const isEncrypted = Boolean(e2ee?.isEncrypted);
  const trimmedContent = isEncrypted ? "[Encrypted message]" : content.trim();
  const charDelta = countChars(trimmedContent) - countChars(message.content);

  const mapped = await withTransaction(async (client) => {
    const authz = await authorizeConversation(client, message.conversation_id, userId);
    await enforceRequestQuota(client, message.conversation_id, userId, authz, {
      additionalMessages: 0,
      charDelta,
    });

    const updated = await client.query<MessageRow>(
      `UPDATE messages
       SET content = $1,
           is_encrypted = COALESCE($3, is_encrypted),
           encryption_version = COALESCE($4, encryption_version),
           sender_device_id = COALESCE($5, sender_device_id),
           encrypted_envelopes = COALESCE($6::jsonb, encrypted_envelopes),
           updated_at = NOW()
       WHERE id = $2
       RETURNING id, conversation_id, sender_id, reply_to_id, content, message_type,
                 is_encrypted, encryption_version, sender_device_id, encrypted_envelopes,
                 created_at, updated_at, deleted_at,
         (
           SELECT
             CASE
               WHEN BOOL_AND(ms.status = 'read') THEN 'read'
               WHEN BOOL_OR(ms.status IN ('delivered', 'read')) THEN 'delivered'
               ELSE 'sent'
             END
           FROM message_statuses ms
           WHERE ms.message_id = messages.id
         ) AS aggregated_status`,
      [
        trimmedContent,
        messageId,
        isEncrypted ? true : null,
        isEncrypted ? (e2ee?.encryptionVersion ?? 1) : null,
        isEncrypted ? (e2ee?.senderDeviceId ?? null) : null,
        isEncrypted && e2ee?.encryptedEnvelopes
          ? JSON.stringify(e2ee.encryptedEnvelopes)
          : null,
      ]
    );

    return mapMessageRow(updated.rows[0]);
  });

  const hydrated = mapped.replyToId
    ? (await attachReplyPreviews(mapped.conversationId, userId, [mapped]))[0]
    : mapped;

  await emitMessageEventScoped(
    hydrated.conversationId,
    "message:updated",
    hydrated
  );

  return hydrated;
}

export async function deleteMessage(
  messageId: string,
  userId: string
): Promise<MessageResponse> {
  if (messageBatcher.isFlushingMessage(messageId)) {
    await messageBatcher.waitForActiveFlush();
  }

  const queued = messageBatcher.getById(messageId);
  if (queued) {
    await assertConversationParticipant(queued.conversationId, userId);

    if (queued.senderId !== userId) {
      throw new AppError(
        "You can only delete your own messages",
        403,
        "FORBIDDEN_MESSAGE_DELETE"
      );
    }

    if (messageBatcher.isFlushingMessage(messageId)) {
      await messageBatcher.waitForActiveFlush();
    }
    const stillQueued = messageBatcher.getById(messageId);
    if (stillQueued) {
      const now = messageBatcher.nowAligned();
      stillQueued.deletedAt = stillQueued.deletedAt ?? now;
      stillQueued.updatedAt = now;
      messageBatcher.refreshMessageBytes(messageId);
      const mapped = mapQueuedMessageToResponse(stillQueued, userId);

      safeCancelPendingPushJobs([messageId]);

      const io = getSocketIO();
      if (io) {
        io.to(`conversation:${mapped.conversationId}`).emit("message:deleted", {
          id: mapped.id,
          conversationId: mapped.conversationId,
          deletedAt: mapped.deletedAt,
        });
      }

      return mapped;
    }
  }

  const existing = await query<{
    id: string;
    conversation_id: string;
    sender_id: string;
    deleted_at: Date | null;
  }>(
    "SELECT id, conversation_id, sender_id, deleted_at FROM messages WHERE id = $1",
    [messageId]
  );

  const message = existing.rows[0];
  if (!message) {
    throw new AppError("Message not found", 404, "MESSAGE_NOT_FOUND");
  }

  await assertConversationParticipant(message.conversation_id, userId);

  if (message.sender_id !== userId) {
    throw new AppError(
      "You can only delete your own messages",
      403,
      "FORBIDDEN_MESSAGE_DELETE"
    );
  }

  const updated = await query<MessageRow>(
    `UPDATE messages
     SET deleted_at = COALESCE(deleted_at, NOW()), updated_at = NOW()
     WHERE id = $1
     RETURNING id, conversation_id, sender_id, reply_to_id, content, message_type, created_at, updated_at, deleted_at, 'read'::text AS aggregated_status`,
    [messageId]
  );

  const mapped = mapMessageRow(updated.rows[0]);
  safeCancelPendingPushJobs([messageId]);

  const io = getSocketIO();
  if (io) {
    io.to(`conversation:${mapped.conversationId}`).emit("message:deleted", {
      id: mapped.id,
      conversationId: mapped.conversationId,
      deletedAt: mapped.deletedAt,
    });
  }

  return mapped;
}

export async function markMessageAsRead(
  messageId: string,
  userId: string
): Promise<{
  messageId: string;
  conversationId: string;
  status: MessageStatusType;
  expiresAt: string | null;
}> {
  if (messageBatcher.isFlushingMessage(messageId)) {
    await messageBatcher.waitForActiveFlush();
  }

  const queued = messageBatcher.getById(messageId);
  if (queued) {
    await assertConversationParticipant(queued.conversationId, userId);

    if (messageBatcher.isFlushingMessage(messageId)) {
      await messageBatcher.waitForActiveFlush();
    }
    const stillQueued = messageBatcher.getById(messageId);
    if (stillQueued) {
      let expiresAt: Date | null = null;
      if (stillQueued.senderId !== userId) {
        const now = messageBatcher.nowAligned();
        stillQueued.recipientStatuses.set(userId, "read");
        stillQueued.statusUpdatedAt = now;

        if (stillQueued.disappearingTtlSeconds) {
          if (!stillQueued.firstReadAt) {
            stillQueued.firstReadAt = now;
          }
          if (!stillQueued.readCompletedAt) {
            const aggCheck = computeAggregatedStatus(stillQueued.recipientStatuses);
            if (aggCheck === "read") {
              stillQueued.readCompletedAt = now;
              stillQueued.expiresAt = new Date(
                now.getTime() + stillQueued.disappearingTtlSeconds * 1000
              );
              expiresAt = stillQueued.expiresAt;
            }
          }
        }

        const aggregatedStatus = computeAggregatedStatus(stillQueued.recipientStatuses);

        await query(
          `UPDATE conversation_participants
           SET last_read_at = NOW()
           WHERE conversation_id = $1 AND user_id = $2`,
          [stillQueued.conversationId, userId]
        );

        const io = getSocketIO();
        if (io) {
          io.to(`conversation:${stillQueued.conversationId}`).emit("message:status", {
            messageId,
            conversationId: stillQueued.conversationId,
            userId,
            status: aggregatedStatus,
            expiresAt: expiresAt ? expiresAt.toISOString() : null,
          });
        }
      }

      return {
        messageId,
        conversationId: stillQueued.conversationId,
        status: "read",
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
      };
    }
  }

  const existing = await query<{
    id: string;
    conversation_id: string;
    sender_id: string;
    disappearing_ttl_seconds: number | null;
    participant_id: string | null;
  }>(
    `SELECT m.id, m.conversation_id, m.sender_id, m.disappearing_ttl_seconds,
            cp.user_id AS participant_id
     FROM messages m
     LEFT JOIN conversation_participants cp
       ON cp.conversation_id = m.conversation_id AND cp.user_id = $2
     WHERE m.id = $1`,
    [messageId, userId]
  );

  const message = existing.rows[0];
  if (!message) {
    throw new AppError("Message not found", 404, "MESSAGE_NOT_FOUND");
  }
  if (!message.participant_id) {
    throw new AppError(
      "You do not have access to this conversation",
      403,
      "FORBIDDEN_CONVERSATION"
    );
  }

  const expiryRef: { value: Date | null } = { value: null };

  if (message.sender_id !== userId) {
    const aggregatedStatus = await withTransaction(async (client) => {
      await client.query(
        `UPDATE message_statuses
         SET status = 'read', updated_at = NOW()
         WHERE message_id = $1 AND user_id = $2 AND status != 'read'`,
        [messageId, userId]
      );

      await client.query(
        `UPDATE conversation_participants
         SET last_read_at = NOW()
         WHERE conversation_id = $1 AND user_id = $2`,
        [message.conversation_id, userId]
      );

      // Read-triggered disappearing expiry (idempotent, race-safe);
      // only when the conversation has a TTL configured.
      if (message.disappearing_ttl_seconds) {
        expiryRef.value = await applyDisappearingOnRead(client, messageId, userId);
      }

      const aggRes = await client.query<{ aggregated_status: MessageStatusType }>(
        `SELECT
           CASE
             WHEN BOOL_AND(status = 'read') THEN 'read'
             WHEN BOOL_OR(status IN ('delivered', 'read')) THEN 'delivered'
             ELSE 'sent'
           END AS aggregated_status
         FROM message_statuses
         WHERE message_id = $1`,
        [messageId]
      );

      return aggRes.rows[0]?.aggregated_status ?? "read";
    });

    const io = getSocketIO();
    if (io) {
      io.to(`conversation:${message.conversation_id}`).emit("message:status", {
        messageId,
        conversationId: message.conversation_id,
        userId,
        status: aggregatedStatus,
        expiresAt: expiryRef.value ? expiryRef.value.toISOString() : null,
      });
    }
  }

  return {
    messageId,
    conversationId: message.conversation_id,
    status: "read",
    expiresAt: expiryRef.value ? expiryRef.value.toISOString() : null,
  };
}

export async function markConversationAsRead(
  conversationId: string,
  userId: string
): Promise<{
  conversationId: string;
  updatedMessageIds: string[];
  expirations: Array<{ messageId: string; expiresAt: string | null }>;
}> {
  await assertConversationParticipant(conversationId, userId);

  if (messageBatcher.isFlushingConversation(conversationId)) {
    await messageBatcher.waitForActiveFlush();
  }

  const preFlushRamIds = messageBatcher.getQueuedMessageIdsForConversation(conversationId);

  const { updatedIds, expirations } = await withTransaction(async (client) => {
    const result = await client.query<{ message_id: string }>(
      `UPDATE message_statuses ms
       SET status = 'read', updated_at = NOW()
       FROM messages m
       WHERE ms.message_id = m.id
         AND m.conversation_id = $1
         AND ms.user_id = $2
         AND ms.status != 'read'
       RETURNING ms.message_id`,
      [conversationId, userId]
    );

    await client.query(
      `UPDATE conversation_participants
       SET last_read_at = NOW()
       WHERE conversation_id = $1 AND user_id = $2`,
      [conversationId, userId]
    );

    const ids = result.rows.map((row) => row.message_id);
    const completedExpirations: Array<{ messageId: string; expiresAt: string | null }> = [];
    if (ids.length > 0) {
      await client.query(
        `UPDATE messages
         SET first_read_at = COALESCE(first_read_at, NOW())
         WHERE id = ANY($1::uuid[]) AND sender_id <> $2
           AND disappearing_ttl_seconds IS NOT NULL`,
        [ids, userId]
      );
      const completed = await client.query<{ id: string; expires_at: Date | null }>(
        `UPDATE messages m
         SET read_completed_at = NOW(),
             expires_at = NOW() + make_interval(secs => m.disappearing_ttl_seconds::double precision)
         WHERE m.id = ANY($1::uuid[])
           AND m.read_completed_at IS NULL
           AND m.disappearing_ttl_seconds IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM message_statuses ms
             WHERE ms.message_id = m.id
               AND ms.user_id <> m.sender_id
               AND ms.status <> 'read'
           )
         RETURNING m.id, m.expires_at`,
        [ids]
      );
      for (const row of completed.rows) {
        completedExpirations.push({
          messageId: row.id,
          expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
        });
      }
    }

    return { updatedIds: ids, expirations: completedExpirations };
  });

  if (messageBatcher.isFlushingConversation(conversationId)) {
    await messageBatcher.waitForActiveFlush();
  }

  const ramRead = messageBatcher.markConversationRead(conversationId, userId);

  const updatedIdSet = new Set(updatedIds);
  const transitionedToDbIds = preFlushRamIds.filter(
    (id) => !updatedIdSet.has(id) && !messageBatcher.getById(id)
  );
  if (transitionedToDbIds.length > 0) {
    const catchUp = await withTransaction(async (client) => {
      const res = await client.query<{ message_id: string }>(
        `UPDATE message_statuses ms
         SET status = 'read', updated_at = NOW()
         FROM messages m
         WHERE ms.message_id = m.id
           AND m.id = ANY($1::uuid[])
           AND ms.user_id = $2
           AND ms.status != 'read'
         RETURNING ms.message_id`,
        [transitionedToDbIds, userId]
      );
      const catchUpIds = res.rows.map((r) => r.message_id);
      const catchUpExpirations: Array<{ messageId: string; expiresAt: string | null }> = [];
      if (catchUpIds.length > 0) {
        await client.query(
          `UPDATE messages
           SET first_read_at = COALESCE(first_read_at, NOW())
           WHERE id = ANY($1::uuid[]) AND sender_id <> $2
             AND disappearing_ttl_seconds IS NOT NULL`,
          [catchUpIds, userId]
        );
        const completed = await client.query<{ id: string; expires_at: Date | null }>(
          `UPDATE messages m
           SET read_completed_at = NOW(),
               expires_at = NOW() + make_interval(secs => m.disappearing_ttl_seconds::double precision)
           WHERE m.id = ANY($1::uuid[])
             AND m.read_completed_at IS NULL
             AND m.disappearing_ttl_seconds IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM message_statuses ms
               WHERE ms.message_id = m.id
                 AND ms.user_id <> m.sender_id
                 AND ms.status <> 'read'
             )
           RETURNING m.id, m.expires_at`,
          [catchUpIds]
        );
        for (const row of completed.rows) {
          catchUpExpirations.push({
            messageId: row.id,
            expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
          });
        }
      }
      return { catchUpIds, catchUpExpirations };
    });
    updatedIds.push(...catchUp.catchUpIds);
    expirations.push(...catchUp.catchUpExpirations);
  }

  const allUpdatedIds = [...updatedIds, ...ramRead.updatedIds];
  const allExpirations = [...expirations, ...ramRead.expirations];

  if (allUpdatedIds.length > 0) {
    const fullyReadIds: string[] = [...ramRead.fullyReadIds];
    const deliveredIds: string[] = [...ramRead.deliveredIds];

    if (updatedIds.length > 0) {
      const aggRes = await query<{
        message_id: string;
        aggregated_status: MessageStatusType;
      }>(
        `SELECT
           message_id,
           CASE
             WHEN BOOL_AND(status = 'read') THEN 'read'
             WHEN BOOL_OR(status IN ('delivered', 'read')) THEN 'delivered'
             ELSE 'sent'
           END AS aggregated_status
         FROM message_statuses
         WHERE message_id = ANY($1::uuid[])
         GROUP BY message_id`,
        [updatedIds]
      );

      for (const row of aggRes.rows) {
        if (row.aggregated_status === "read") {
          fullyReadIds.push(row.message_id);
        } else if (row.aggregated_status === "delivered") {
          deliveredIds.push(row.message_id);
        }
      }
    }

    const io = getSocketIO();
    if (io) {
      if (fullyReadIds.length > 0) {
        io.to(`conversation:${conversationId}`).emit("conversation:read", {
          conversationId,
          userId,
          messageIds: fullyReadIds,
          status: "read",
          expirations: allExpirations,
        });
      }
      for (const msgId of deliveredIds) {
        io.to(`conversation:${conversationId}`).emit("message:status", {
          messageId: msgId,
          conversationId,
          userId,
          status: "delivered",
        });
      }
    }
  }

  return {
    conversationId,
    updatedMessageIds: allUpdatedIds,
    expirations: allExpirations,
  };
}

export async function markPendingMessagesDelivered(userId: string): Promise<void> {
  if (messageBatcher.isFlushInProgress()) {
    await messageBatcher.waitForActiveFlush();
  }

  const preFlushSentIds = messageBatcher.getQueuedPendingDeliveryIds(userId);

  const result = await query<{ message_id: string; conversation_id: string }>(
    `UPDATE message_statuses ms
     SET status = 'delivered', updated_at = NOW()
     FROM messages m
     WHERE ms.message_id = m.id
       AND ms.user_id = $1
       AND ms.status = 'sent'
     RETURNING ms.message_id, m.conversation_id`,
    [userId]
  );

  if (messageBatcher.isFlushInProgress()) {
    await messageBatcher.waitForActiveFlush();
  }

  const ramDelivered = messageBatcher.markPendingDelivered(userId);

  const dbDeliveredSet = new Set(result.rows.map((r) => r.message_id));
  const transitionedToDbIds = preFlushSentIds.filter(
    (id) => !dbDeliveredSet.has(id) && !messageBatcher.getById(id)
  );
  if (transitionedToDbIds.length > 0) {
    const catchUp = await query<{ message_id: string; conversation_id: string }>(
      `UPDATE message_statuses ms
       SET status = 'delivered', updated_at = NOW()
       FROM messages m
       WHERE ms.message_id = m.id
         AND m.id = ANY($1::uuid[])
         AND ms.user_id = $2
         AND ms.status = 'sent'
       RETURNING ms.message_id, m.conversation_id`,
      [transitionedToDbIds, userId]
    );
    result.rows.push(...catchUp.rows);
  }

  const io = getSocketIO();
  if (io) {
    for (const row of result.rows) {
      io.to(`conversation:${row.conversation_id}`).emit("message:status", {
        messageId: row.message_id,
        conversationId: row.conversation_id,
        userId,
        status: "delivered",
      });
    }
    for (const item of ramDelivered) {
      io.to(`conversation:${item.conversationId}`).emit("message:status", {
        messageId: item.messageId,
        conversationId: item.conversationId,
        userId,
        status: "delivered",
      });
    }
  }
}

export async function sendVoiceMessage(
  conversationId: string,
  senderId: string,
  input: {
    audioBuffer: Buffer;
    mimeType: string;
    durationMs: number;
    waveform?: number[];
    replyToId?: string;
    clientMessageId?: string;
  }
): Promise<MessageResponse> {
  const legacyUnencryptedVoiceDisabled = true;
  if (legacyUnencryptedVoiceDisabled) {
    throw new AppError(
      "Unencrypted voice messages are disabled. Use end-to-end encrypted attachments.",
      410,
      "E2EE_REQUIRED"
    );
  }

  if (!Buffer.isBuffer(input.audioBuffer) || input.audioBuffer.length === 0) {
    throw new AppError("Voice recording cannot be empty", 400, "EMPTY_VOICE_AUDIO");
  }

  if (input.audioBuffer.length > MAX_VOICE_MESSAGE_BYTES) {
    throw new AppError(
      "Voice recording exceeds maximum size of 10 MB",
      413,
      "VOICE_TOO_LARGE"
    );
  }

  const normalizedMime = normalizeVoiceMimeType(input.mimeType);
  const waveform = normalizeVoiceWaveform(input.waveform ?? []);
  const durationMs = Math.max(0, Math.min(600_000, Math.round(input.durationMs)));

  const { message, unhiddenRecipientIds, recipientIds, deduped } =
    await withTransaction(async (client) => {
      const authz = await authorizeConversation(client, conversationId, senderId);

      if (input.clientMessageId) {
        const existing = await findMessageByClientId(
          client,
          conversationId,
          senderId,
          input.clientMessageId
        );
        if (existing) {
          return {
            message: mapMessageRow(existing),
            unhiddenRecipientIds: [] as string[],
            recipientIds: [] as string[],
            deduped: true,
          };
        }
      }

      const disappearingTtlSeconds = await enforceRequestQuota(
        client,
        conversationId,
        senderId,
        authz,
        {
          additionalMessages: 1,
          charDelta: 0,
        }
      );

    if (input.replyToId) {
      const replyCheck = await client.query<{ id: string }>(
        "SELECT id FROM messages WHERE id = $1 AND conversation_id = $2",
        [input.replyToId, conversationId]
      );
      if (!replyCheck.rowCount || replyCheck.rowCount === 0) {
        throw new AppError(
          "Replied message not found in this conversation",
          404,
          "REPLY_MESSAGE_NOT_FOUND"
        );
      }
    }

    const inserted = await client.query<MessageRow>(
      `INSERT INTO messages (conversation_id, sender_id, reply_to_id, content, message_type, expires_at, disappearing_ttl_seconds, client_message_id)
       VALUES ($1, $2, $3, $4, 'voice', NULL, $5, $6)
       RETURNING id, conversation_id, sender_id, reply_to_id, content, message_type, expires_at, disappearing_ttl_seconds, client_message_id, first_read_at, read_completed_at, created_at, updated_at, deleted_at, 'sent'::text AS aggregated_status`,
      [
        conversationId,
        senderId,
        input.replyToId || null,
        "Voice message",
        disappearingTtlSeconds,
        input.clientMessageId ?? null,
      ]
    );

    const createdMessage = inserted.rows[0];

    const voiceInserted = await client.query<{
      id: string;
      mime_type: string;
      duration_ms: number;
      byte_size: number;
      waveform: unknown;
    }>(
      `INSERT INTO voice_messages (
         message_id, conversation_id, sender_id, mime_type, byte_size, duration_ms, waveform, audio_data
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
       RETURNING id, mime_type, duration_ms, byte_size, waveform`,
      [
        createdMessage.id,
        conversationId,
        senderId,
        normalizedMime,
        input.audioBuffer.length,
        durationMs,
        JSON.stringify(waveform),
        input.audioBuffer,
      ]
    );

    const voiceRow = voiceInserted.rows[0];
    createdMessage.voice_id = voiceRow.id;
    createdMessage.voice_mime_type = voiceRow.mime_type;
    createdMessage.voice_duration_ms = voiceRow.duration_ms;
    createdMessage.voice_byte_size = voiceRow.byte_size;
    createdMessage.voice_waveform = voiceRow.waveform;

    const {
      recipientIds: sendRecipientIds,
      unhiddenRecipientIds: sendUnhiddenRecipientIds,
    } = await unhideRecipientsAndTouchConversation(client, conversationId, senderId);

    const overallStatus = await insertRecipientStatuses(
      client,
      createdMessage.id,
      sendRecipientIds
    );

    createdMessage.aggregated_status = overallStatus;
    return {
      message: mapMessageRow(createdMessage),
      unhiddenRecipientIds: sendUnhiddenRecipientIds,
      recipientIds: sendRecipientIds,
      deduped: false,
    };
  });

  const hydratedVoice = message.replyToId
    ? (await attachReplyPreviews(conversationId, senderId, [message]))[0]
    : message;

  if (deduped) {
    return hydratedVoice;
  }

  const io = getSocketIO();
  if (io) {
    for (const uid of unhiddenRecipientIds) {
      io.in(`user:${uid}`).socketsJoin(`conversation:${conversationId}`);
    }
    await emitMessageEventScoped(conversationId, "message:new", hydratedVoice);
  }

  void sendMessagePushNotification({
    conversationId,
    senderId,
    messageId: hydratedVoice.id,
    messageType: "voice",
    content: "",
    isEncrypted: hydratedVoice.isEncrypted,
  });

  return hydratedVoice;
}

export async function getVoiceRecordingForUser(
  voiceId: string,
  userId: string
): Promise<{
  id: string;
  mimeType: string;
  byteSize: number;
  durationMs: number;
  audioData: Buffer;
}> {
  const result = await query<{
    id: string;
    mime_type: string;
    byte_size: number;
    duration_ms: number;
    audio_data: Buffer;
    deleted_at: Date | null;
    is_hidden: boolean;
    history_cleared_at: Date | null;
    message_created_at: Date;
  }>(
    `SELECT
       vm.id,
       vm.mime_type,
       vm.byte_size,
       vm.duration_ms,
       vm.audio_data,
       m.deleted_at,
       cp.is_hidden,
       cp.history_cleared_at,
       m.created_at AS message_created_at
     FROM voice_messages vm
     JOIN messages m ON m.id = vm.message_id
     JOIN conversation_participants cp
       ON cp.conversation_id = vm.conversation_id AND cp.user_id = $2
     WHERE vm.id = $1`,
    [voiceId, userId]
  );

  const row = result.rows[0];
  if (
    !row ||
    row.deleted_at ||
    row.is_hidden ||
    (row.history_cleared_at && row.message_created_at <= row.history_cleared_at)
  ) {
    throw new AppError("Voice message not found", 404, "VOICE_NOT_FOUND");
  }

  return {
    id: row.id,
    mimeType: row.mime_type,
    byteSize: Number(row.byte_size),
    durationMs: Number(row.duration_ms),
    audioData: Buffer.isBuffer(row.audio_data)
      ? row.audio_data
      : Buffer.from(row.audio_data),
  };
}

export async function uploadAttachmentForMessage(
  conversationId: string,
  senderId: string,
  input: {
    fileBuffer: Buffer;
    fileName: string;
    mimeType: string;
  }
): Promise<{
  attachmentToken: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
}> {
  await assertConversationParticipant(conversationId, senderId);
  if (await isPrivateConversationBlocked(conversationId)) {
    throw new AppError(
      "Messaging is disabled because this conversation is blocked",
      403,
      "RELATIONSHIP_BLOCKED"
    );
  }

  if (!Buffer.isBuffer(input.fileBuffer) || input.fileBuffer.length === 0) {
    throw new AppError("Attachment file cannot be empty", 400, "EMPTY_ATTACHMENT");
  }

  if (input.fileBuffer.length > MAX_ATTACHMENT_BYTES + E2EE_FRAMING_OVERHEAD_BYTES) {
    throw new AppError(
      "Attachment exceeds maximum size of 25 MB",
      413,
      "ATTACHMENT_TOO_LARGE"
    );
  }

  const normalizedMime = normalizeAttachmentMimeType(input.mimeType);
  assertAttachmentSizeWithinLimit(
    input.fileBuffer.length,
    normalizedMime,
    input.fileName
  );
  const safeFileName =
    input.fileName.replace(/[\r\n"\\/]+/g, "_").trim().slice(0, 200) ||
    "attachment";

  const uploaded = await uploadAttachmentToCloudinary({
    buffer: input.fileBuffer,
    fileName: safeFileName,
    mimeType: normalizedMime,
    conversationId,
    attachmentKey: crypto.randomUUID(),
  });

  const attachmentToken = createAttachmentUploadToken({
    conversationId,
    senderId,
    fileName: safeFileName,
    mimeType: normalizedMime,
    byteSize: uploaded.bytes,
    cloudinaryPublicId: uploaded.publicId,
    cloudinaryUrl: uploaded.secureUrl,
    cloudinaryResourceType: uploaded.resourceType,
  });

  return {
    attachmentToken,
    fileName: safeFileName,
    mimeType: normalizedMime,
    byteSize: uploaded.bytes,
  };
}

export async function authorizeDirectAttachmentUpload(
  conversationId: string,
  senderId: string,
  input: {
    fileName: string;
    mimeType: string;
    byteSize: number;
  }
): Promise<SignedDirectAttachmentUploadAuth> {
  await assertConversationParticipant(conversationId, senderId);
  if (await isPrivateConversationBlocked(conversationId)) {
    throw new AppError(
      "Messaging is disabled because this conversation is blocked",
      403,
      "RELATIONSHIP_BLOCKED"
    );
  }

  if (input.byteSize <= 0 || input.byteSize > MAX_DIRECT_ATTACHMENT_BYTES) {
    throw new AppError(
      "Attachment exceeds maximum size of 10 MB",
      413,
      "ATTACHMENT_TOO_LARGE"
    );
  }

  const normalizedMime = normalizeAttachmentMimeType(input.mimeType);

  assertAttachmentSizeWithinLimit(
    input.byteSize,
    normalizedMime,
    input.fileName
  );
  return createSignedDirectAttachmentUploadAuth({
    conversationId,
    senderId,
    fileName: sanitizeAttachmentFileName(input.fileName),
    mimeType: normalizedMime,
    maxBytes: input.byteSize,
  });
}

export async function finalizeDirectAttachmentUpload(
  conversationId: string,
  senderId: string,
  input: {
    uploadToken: string;
    publicId: string;
    secureUrl: string;
    bytes: number;
    fileName: string;
    mimeType: string;
  }
): Promise<{
  attachmentToken: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
}> {
  await assertConversationParticipant(conversationId, senderId);
  if (await isPrivateConversationBlocked(conversationId)) {
    throw new AppError(
      "Messaging is disabled because this conversation is blocked",
      403,
      "RELATIONSHIP_BLOCKED"
    );
  }

  const token = verifySignedDirectAttachmentToken(
    input.uploadToken,
    conversationId,
    senderId
  );

  const expectedFullPublicId = `${token.folder}/${token.publicId}`;
  if (
    input.publicId !== expectedFullPublicId &&
    input.publicId !== token.publicId
  ) {
    throw new AppError(
      "Uploaded attachment public ID does not match authorization",
      400,
      "INVALID_ATTACHMENT_UPLOAD_TOKEN"
    );
  }

  // Authenticated delivery URLs do not use a fixed `/upload/` segment
  // (unlike the public status-video URLs), so validate account +
  // resource type and that the URL addresses this upload's public ID.
  const expectedCloudPrefix = config.cloudinary.cloudName
    ? `https://res.cloudinary.com/${config.cloudinary.cloudName}/raw/`
    : "https://res.cloudinary.com/";
  if (
    !input.secureUrl.startsWith(expectedCloudPrefix) ||
    !input.secureUrl.includes(token.publicId)
  ) {
    throw new AppError(
      "Attachment URL does not match configured Cloudinary account",
      400,
      "INVALID_ATTACHMENT_URL"
    );
  }

  const normalizedMime = normalizeAttachmentMimeType(input.mimeType);
  if (normalizedMime !== token.mimeType) {
    throw new AppError(
      "Attachment MIME type does not match authorization",
      400,
      "INVALID_ATTACHMENT_UPLOAD_TOKEN"
    );
  }

  if (sanitizeAttachmentFileName(input.fileName) !== token.fileName) {
    throw new AppError(
      "Attachment file name does not match authorization",
      400,
      "INVALID_ATTACHMENT_UPLOAD_TOKEN"
    );
  }

  if (input.bytes <= 0 || input.bytes > MAX_DIRECT_ATTACHMENT_BYTES) {
    throw new AppError(
      "Attachment exceeds maximum size of 10 MB",
      413,
      "ATTACHMENT_TOO_LARGE"
    );
  }

  if (input.bytes > token.maxBytes) {
    throw new AppError(
      "Uploaded attachment exceeds the authorized size",
      400,
      "INVALID_ATTACHMENT_UPLOAD_TOKEN"
    );
  }

  const attachmentToken = createAttachmentUploadToken({
    conversationId,
    senderId,
    fileName: token.fileName,
    mimeType: token.mimeType,
    byteSize: input.bytes,
    cloudinaryPublicId: expectedFullPublicId,
    cloudinaryUrl: input.secureUrl,
    cloudinaryResourceType: "raw",
  });

  return {
    attachmentToken,
    fileName: token.fileName,
    mimeType: token.mimeType,
    byteSize: input.bytes,
  };
}

export async function getAttachmentForUser(
  attachmentId: string,
  userId: string
): Promise<{
  id: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  body: Readable;
  contentLength: number | null;
}> {
  const queuedMsg = messageBatcher.getByAttachmentId(attachmentId);
  if (queuedMsg && queuedMsg.attachment) {
    const accessRes = await query<{
      is_hidden: boolean;
      history_cleared_at: Date | null;
    }>(
      `SELECT is_hidden, history_cleared_at
       FROM conversation_participants
       WHERE conversation_id = $1 AND user_id = $2`,
      [queuedMsg.conversationId, userId]
    );
    const cpRow = accessRes.rows[0];
    if (
      !cpRow ||
      queuedMsg.deletedAt ||
      cpRow.is_hidden ||
      (cpRow.history_cleared_at && queuedMsg.createdAt <= cpRow.history_cleared_at)
    ) {
      throw new AppError("Attachment not found", 404, "ATTACHMENT_NOT_FOUND");
    }

    const att = queuedMsg.attachment;
    const upstream = await openAttachmentFromCloudinary({
      publicId: att.cloudinaryPublicId,
      resourceType: att.cloudinaryResourceType,
    });
    if (!upstream.body) {
      throw new AppError(
        "Attachment data unavailable",
        502,
        "CLOUDINARY_DOWNLOAD_FAILED"
      );
    }
    const body = Readable.fromWeb(
      upstream.body as Parameters<typeof Readable.fromWeb>[0]
    );
    const upstreamLength = Number(upstream.headers.get("content-length"));
    const contentLength =
      Number.isFinite(upstreamLength) && upstreamLength > 0
        ? upstreamLength
        : Number(att.byteSize) > 0
          ? Number(att.byteSize)
          : null;

    return {
      id: att.id,
      fileName: att.fileName,
      mimeType: att.mimeType,
      byteSize: Number(att.byteSize),
      body,
      contentLength,
    };
  }

  const result = await query<{
    id: string;
    file_name: string;
    mime_type: string;
    byte_size: number;
    attachment_data: Buffer | null;
    cloudinary_public_id: string | null;
    cloudinary_resource_type: string | null;
    deleted_at: Date | null;
    is_hidden: boolean;
    history_cleared_at: Date | null;
    message_created_at: Date;
  }>(
    `SELECT
       ma.id,
       ma.file_name,
       ma.mime_type,
       ma.byte_size,
       ma.attachment_data,
       ma.cloudinary_public_id,
       ma.cloudinary_resource_type,
       m.deleted_at,
       cp.is_hidden,
       cp.history_cleared_at,
       m.created_at AS message_created_at
     FROM message_attachments ma
     JOIN messages m ON m.id = ma.message_id
     JOIN conversation_participants cp
       ON cp.conversation_id = ma.conversation_id AND cp.user_id = $2
     WHERE ma.id = $1`,
    [attachmentId, userId]
  );

  const row = result.rows[0];
  if (
    !row ||
    row.deleted_at ||
    row.is_hidden ||
    (row.history_cleared_at && row.message_created_at <= row.history_cleared_at)
  ) {
    throw new AppError("Attachment not found", 404, "ATTACHMENT_NOT_FOUND");
  }

  let body: Readable;
  let contentLength: number | null = null;
  if (row.cloudinary_public_id) {
    // Stream the Cloudinary download through instead of buffering the whole
    // file in memory (also avoids Vercel's buffered-response size limit).
    const upstream = await openAttachmentFromCloudinary({
      publicId: row.cloudinary_public_id,
      resourceType: row.cloudinary_resource_type,
    });
    if (!upstream.body) {
      throw new AppError(
        "Attachment data unavailable",
        502,
        "CLOUDINARY_DOWNLOAD_FAILED"
      );
    }
    body = Readable.fromWeb(
      upstream.body as Parameters<typeof Readable.fromWeb>[0]
    );
    const upstreamLength = Number(upstream.headers.get("content-length"));
    contentLength =
      Number.isFinite(upstreamLength) && upstreamLength > 0
        ? upstreamLength
        : Number(row.byte_size) > 0
          ? Number(row.byte_size)
          : null;
  } else if (row.attachment_data) {
    const data = Buffer.isBuffer(row.attachment_data)
      ? row.attachment_data
      : Buffer.from(row.attachment_data);
    body = Readable.from([data]);
    contentLength = data.length;
  } else {
    throw new AppError("Attachment data unavailable", 404, "ATTACHMENT_NOT_FOUND");
  }

  return {
    id: row.id,
    fileName: row.file_name,
    mimeType: row.mime_type,
    byteSize: Number(row.byte_size),
    body,
    contentLength,
  };
}


async function getMessageAccessRow(messageId: string, userId: string) {
  if (messageBatcher.isFlushingMessage(messageId)) {
    await messageBatcher.waitForActiveFlush();
  }

  const queued = messageBatcher.getById(messageId);
  if (queued) {
    const cpRes = await query<{
      is_hidden: boolean;
      history_cleared_at: Date | null;
    }>(
      `SELECT is_hidden, history_cleared_at
       FROM conversation_participants
       WHERE conversation_id = $1 AND user_id = $2`,
      [queued.conversationId, userId]
    );
    const cp = cpRes.rows[0];
    const isExpired = Boolean(
      queued.expiresAt && queued.expiresAt.getTime() <= messageBatcher.nowAligned().getTime()
    );
    const beforeClear = Boolean(
      cp?.history_cleared_at && queued.createdAt <= cp.history_cleared_at
    );
    if (!cp || cp.is_hidden || beforeClear || isExpired) {
      throw new AppError("Message not found", 404, "MESSAGE_NOT_FOUND");
    }
    return {
      id: queued.id,
      conversation_id: queued.conversationId,
      sender_id: queued.senderId,
      content: queued.content,
      message_type: queued.messageType,
      deleted_at: queued.deletedAt,
      expires_at: queued.expiresAt,
    };
  }

  const res = await query<{
    id: string;
    conversation_id: string;
    sender_id: string;
    content: string;
    message_type: MessageContentType;
    deleted_at: Date | null;
    expires_at: Date | null;
  }>(
    `SELECT m.id, m.conversation_id, m.sender_id, m.content, m.message_type, m.deleted_at, m.expires_at
     FROM messages m
     JOIN conversation_participants cp
       ON cp.conversation_id = m.conversation_id AND cp.user_id = $2
     WHERE m.id = $1
       AND cp.is_hidden = FALSE
       AND (cp.history_cleared_at IS NULL OR m.created_at > cp.history_cleared_at)
       AND (m.expires_at IS NULL OR m.expires_at > NOW())`,
    [messageId, userId]
  );

  const row = res.rows[0];
  if (!row) {
    throw new AppError("Message not found", 404, "MESSAGE_NOT_FOUND");
  }
  return row;
}

async function getAggregatedReactionsForMessage(
  messageId: string,
  currentUserId: string
): Promise<MessageReactionSummary[]> {
  const res = await query<{
    emoji: string;
    count: number;
    user_ids: string[];
  }>(
    `SELECT
       emoji,
       COUNT(*)::int AS count,
       ARRAY_AGG(user_id ORDER BY created_at ASC) AS user_ids
     FROM message_reactions
     WHERE message_id = $1
     GROUP BY emoji
     ORDER BY MIN(created_at) ASC`,
    [messageId]
  );

  return res.rows.map((r) => ({
    emoji: r.emoji,
    count: Number(r.count || 0),
    userIds: Array.isArray(r.user_ids) ? r.user_ids : [],
    reactedByMe: Array.isArray(r.user_ids) && r.user_ids.includes(currentUserId),
  }));
}

export async function toggleMessageReaction(
  messageId: string,
  userId: string,
  rawEmoji: string
): Promise<{
  messageId: string;
  conversationId: string;
  reactions: MessageReactionSummary[];
}> {
  const emoji = normalizeReactionEmoji(rawEmoji);
  if (!isAllowedReactionEmoji(emoji)) {
    throw new AppError(
      "Unsupported reaction emoji",
      400,
      "INVALID_REACTION_EMOJI"
    );
  }

  const msg = await getMessageAccessRow(messageId, userId);
  if (msg.deleted_at) {
    throw new AppError("Cannot react to a deleted message", 400, "MESSAGE_DELETED");
  }

  if (messageBatcher.isFlushingMessage(messageId)) {
    await messageBatcher.waitForActiveFlush();
  }
  const queued = messageBatcher.getById(messageId);
  if (queued) {
    const current = queued.reactions.get(userId);
    if (current && normalizeReactionEmoji(current) === emoji) {
      queued.reactions.delete(userId);
    } else {
      queued.reactions.set(userId, emoji);
    }
    messageBatcher.refreshMessageBytes(messageId);
    const reactions = mapQueuedMessageToResponse(queued, userId).reactions ?? [];
    const io = getSocketIO();
    if (io) {
      io.to(`conversation:${msg.conversation_id}`).emit("message:reaction:updated", {
        messageId,
        conversationId: msg.conversation_id,
        reactions: reactions.map(({ emoji: e, count, userIds }) => ({
          emoji: e,
          count,
          userIds,
        })),
      });
    }
    return { messageId, conversationId: msg.conversation_id, reactions };
  }

  await withTransaction(async (client) => {
    // Serialize this participant's toggles so concurrent taps on different
    // emojis never insert duplicate rows for the same (message_id, user_id).
    await client.query(
      `SELECT id
       FROM conversation_participants
       WHERE conversation_id = $1 AND user_id = $2
       FOR UPDATE`,
      [msg.conversation_id, userId]
    );

    const existing = await client.query<{ id: string; emoji: string }>(
      `SELECT id, emoji
       FROM message_reactions
       WHERE message_id = $1 AND user_id = $2
       ORDER BY created_at ASC
       FOR UPDATE`,
      [messageId, userId]
    );

    const sameAlreadyActive = existing.rows.some(
      (row) => normalizeReactionEmoji(row.emoji) === emoji
    );

    await client.query(
      `DELETE FROM message_reactions
       WHERE message_id = $1 AND user_id = $2`,
      [messageId, userId]
    );

    if (!sameAlreadyActive) {
      await client.query(
        `INSERT INTO message_reactions (message_id, user_id, emoji)
         VALUES ($1, $2, $3)
         ON CONFLICT (message_id, user_id, emoji) DO NOTHING`,
        [messageId, userId, emoji]
      );
    }
  });

  const reactions = await getAggregatedReactionsForMessage(messageId, userId);

  const io = getSocketIO();
  if (io) {
    io.to(`conversation:${msg.conversation_id}`).emit("message:reaction:updated", {
      messageId,
      conversationId: msg.conversation_id,
      reactions: reactions.map(({ emoji: e, count, userIds }) => ({
        emoji: e,
        count,
        userIds,
      })),
    });
  }

  return { messageId, conversationId: msg.conversation_id, reactions };
}

export async function removeMessageReaction(
  messageId: string,
  userId: string,
  rawEmoji: string
): Promise<{
  messageId: string;
  conversationId: string;
  reactions: MessageReactionSummary[];
}> {
  const emoji = normalizeReactionEmoji(rawEmoji);
  if (!isAllowedReactionEmoji(emoji)) {
    throw new AppError(
      "Unsupported reaction emoji",
      400,
      "INVALID_REACTION_EMOJI"
    );
  }
  const msg = await getMessageAccessRow(messageId, userId);
  if (messageBatcher.isFlushingMessage(messageId)) {
    await messageBatcher.waitForActiveFlush();
  }
  const queued = messageBatcher.getById(messageId);
  if (queued) {
    const current = queued.reactions.get(userId);
    if (current && normalizeReactionEmoji(current) === emoji) {
      queued.reactions.delete(userId);
      messageBatcher.refreshMessageBytes(messageId);
    }
    const reactions = mapQueuedMessageToResponse(queued, userId).reactions ?? [];
    const io = getSocketIO();
    if (io) {
      io.to(`conversation:${msg.conversation_id}`).emit("message:reaction:updated", {
        messageId,
        conversationId: msg.conversation_id,
        reactions: reactions.map(({ emoji: e, count, userIds }) => ({
          emoji: e,
          count,
          userIds,
        })),
      });
    }
    return { messageId, conversationId: msg.conversation_id, reactions };
  }

  await query(
    `DELETE FROM message_reactions
     WHERE message_id = $1 AND user_id = $2 AND emoji = $3`,
    [messageId, userId, emoji]
  );
  const reactions = await getAggregatedReactionsForMessage(messageId, userId);

  const io = getSocketIO();
  if (io) {
    io.to(`conversation:${msg.conversation_id}`).emit("message:reaction:updated", {
      messageId,
      conversationId: msg.conversation_id,
      reactions: reactions.map(({ emoji: e, count, userIds }) => ({
        emoji: e,
        count,
        userIds,
      })),
    });
  }

  return { messageId, conversationId: msg.conversation_id, reactions };
}

export async function setMessagePinned(
  messageId: string,
  userId: string,
  pinned: boolean
): Promise<{
  messageId: string;
  conversationId: string;
  isPinned: boolean;
  pinnedBy: string | null;
  pinnedAt: string | null;
}> {
  const msg = await getMessageAccessRow(messageId, userId);
  if (msg.deleted_at) {
    throw new AppError("Cannot pin a deleted message", 400, "MESSAGE_DELETED");
  }

  if (messageBatcher.isFlushingMessage(messageId)) {
    await messageBatcher.waitForActiveFlush();
  }
  const queued = messageBatcher.getById(messageId);
  if (queued) {
    const now = messageBatcher.nowAligned();
    queued.isPinned = pinned;
    queued.pinnedBy = pinned ? userId : null;
    queued.pinnedAt = pinned ? now : null;
    messageBatcher.refreshMessageBytes(messageId);
    const payload = {
      messageId,
      conversationId: msg.conversation_id,
      isPinned: queued.isPinned,
      pinnedBy: queued.pinnedBy,
      pinnedAt: queued.pinnedAt ? queued.pinnedAt.toISOString() : null,
    };
    const io = getSocketIO();
    if (io) {
      io.to(`conversation:${msg.conversation_id}`).emit("message:pin:updated", payload);
    }
    return payload;
  }

  const updated = await query<{
    is_pinned: boolean;
    pinned_by: string | null;
    pinned_at: Date | null;
  }>(
    `UPDATE messages
     SET is_pinned = $2,
         pinned_by = CASE WHEN $2 THEN $3::uuid ELSE NULL END,
         pinned_at = CASE WHEN $2 THEN NOW() ELSE NULL END
     WHERE id = $1
     RETURNING is_pinned, pinned_by, pinned_at`,
    [messageId, pinned, userId]
  );

  const row = updated.rows[0];
  const payload = {
    messageId,
    conversationId: msg.conversation_id,
    isPinned: Boolean(row?.is_pinned),
    pinnedBy: row?.pinned_by ?? null,
    pinnedAt: row?.pinned_at ? row.pinned_at.toISOString() : null,
  };

  const io = getSocketIO();
  if (io) {
    io.to(`conversation:${msg.conversation_id}`).emit("message:pin:updated", payload);
  }

  return payload;
}

export async function starMessage(
  messageId: string,
  userId: string,
  starred: boolean
): Promise<{ messageId: string; isStarred: boolean }> {
  await getMessageAccessRow(messageId, userId);
  if (messageBatcher.isFlushingMessage(messageId)) {
    await messageBatcher.waitForActiveFlush();
  }
  const queued = messageBatcher.getById(messageId);
  if (queued) {
    if (starred) {
      queued.starredBy.add(userId);
    } else {
      queued.starredBy.delete(userId);
    }
    messageBatcher.refreshMessageBytes(messageId);
    return { messageId, isStarred: starred };
  }

  if (starred) {
    await query(
      `INSERT INTO starred_messages (user_id, message_id)
       VALUES ($1, $2)
       ON CONFLICT (user_id, message_id) DO NOTHING`,
      [userId, messageId]
    );
  } else {
    await query(
      `DELETE FROM starred_messages WHERE user_id = $1 AND message_id = $2`,
      [userId, messageId]
    );
  }
  return { messageId, isStarred: starred };
}

export async function listStarredMessages(userId: string): Promise<MessageResponse[]> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await messageBatcher.waitForActiveFlush();
    }

    const epochBefore = messageBatcher.getFlushEpoch();
    const queuedStarred = messageBatcher.getStarredForUser(userId);

    const result = await query<MessageRow>(
      `SELECT
         m.id,
         m.conversation_id,
         m.sender_id,
         m.reply_to_id,
         m.content,
         m.message_type,
         m.is_pinned,
         m.pinned_by,
         m.pinned_at,
         m.forwarded_from_id,
         m.expires_at,
         m.created_at,
         m.updated_at,
         m.deleted_at,
         TRUE AS is_starred,
         '[]'::json AS reactions_json,
         vm.id AS voice_id,
         vm.mime_type AS voice_mime_type,
         vm.duration_ms AS voice_duration_ms,
         vm.byte_size AS voice_byte_size,
         vm.waveform AS voice_waveform,
         ma.id AS attachment_id,
         ma.file_name AS attachment_file_name,
         ma.mime_type AS attachment_mime_type,
         ma.byte_size AS attachment_byte_size,
         'read'::text AS aggregated_status
       FROM starred_messages sm
       JOIN messages m ON m.id = sm.message_id
       JOIN conversation_participants cp
         ON cp.conversation_id = m.conversation_id AND cp.user_id = $1
       LEFT JOIN voice_messages vm ON vm.message_id = m.id
       LEFT JOIN message_attachments ma ON ma.message_id = m.id
       WHERE sm.user_id = $1
         AND m.deleted_at IS NULL
         AND cp.is_hidden = FALSE
         AND (cp.history_cleared_at IS NULL OR m.created_at > cp.history_cleared_at)
         AND (m.expires_at IS NULL OR m.expires_at > NOW())
       ORDER BY sm.created_at DESC
       LIMIT 100`,
      [userId]
    );

    if (attempt === 0 && messageBatcher.getFlushEpoch() !== epochBefore) {
      continue;
    }

    if (queuedStarred.length === 0) {
      return result.rows.map(mapMessageRow);
    }

    const byId = new Map<string, MessageResponse>();
    for (const row of result.rows) {
      const mapped = mapMessageRow(row);
      byId.set(mapped.id, mapped);
    }
    for (const qm of queuedStarred) {
      if (!byId.has(qm.id)) {
        byId.set(qm.id, mapQueuedMessageToResponse(qm, userId));
      }
    }
    return Array.from(byId.values())
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, 100);
  }

  return [];
}

export async function forwardMessage(
  sourceMessageId: string,
  senderId: string,
  targetConversationIds: string[]
): Promise<MessageResponse[]> {
  const serverForwardDisabled = true;
  if (serverForwardDisabled) {
    throw new AppError(
      "Server-side forwarding is disabled for end-to-end encrypted messages. Forward via client-side re-encryption.",
      410,
      "E2EE_FORWARD_CLIENT_REQUIRED"
    );
  }
  const source = await getMessageAccessRow(sourceMessageId, senderId);
  if (source.deleted_at) {
    throw new AppError("Cannot forward a deleted message", 400, "MESSAGE_DELETED");
  }

  const voiceSource =
    source.message_type === "voice"
      ? await query<{
          mime_type: string;
          duration_ms: number;
          byte_size: number;
          waveform: unknown;
          audio_data: Buffer;
        }>(
          `SELECT mime_type, duration_ms, byte_size, waveform, audio_data
           FROM voice_messages WHERE message_id = $1`,
          [sourceMessageId]
        )
      : null;

  const queuedSource = messageBatcher.getById(sourceMessageId);
  const queuedAttachmentRow =
    queuedSource?.attachment &&
    (source.message_type === "image" || source.message_type === "file")
      ? {
          file_name: queuedSource.attachment.fileName,
          mime_type: queuedSource.attachment.mimeType,
          byte_size: queuedSource.attachment.byteSize,
          attachment_data: null as Buffer | null,
          cloudinary_public_id: queuedSource.attachment.cloudinaryPublicId,
          cloudinary_url: queuedSource.attachment.cloudinaryUrl,
          cloudinary_resource_type: queuedSource.attachment.cloudinaryResourceType,
        }
      : null;

  const attachmentSource =
    queuedAttachmentRow
      ? { rows: [queuedAttachmentRow] }
      : source.message_type === "image" || source.message_type === "file"
        ? await query<{
            file_name: string;
            mime_type: string;
            byte_size: number;
            attachment_data: Buffer | null;
            cloudinary_public_id: string | null;
            cloudinary_url: string | null;
            cloudinary_resource_type: string | null;
          }>(
            `SELECT file_name, mime_type, byte_size, attachment_data, cloudinary_public_id, cloudinary_url, cloudinary_resource_type
             FROM message_attachments WHERE message_id = $1`,
            [sourceMessageId]
          )
        : null;

  const uniqueTargets = Array.from(new Set(targetConversationIds));
  const createdMessages: MessageResponse[] = [];

  for (const targetConvId of uniqueTargets) {
    const { message, unhiddenRecipientIds } = await withTransaction(
      async (client) => {
        const authz = await authorizeConversation(client, targetConvId, senderId);

        const disappearingTtlSeconds = await enforceRequestQuota(
          client,
          targetConvId,
          senderId,
          authz,
          {
            additionalMessages: 1,
            charDelta: countChars(source.content),
          }
        );
        const inserted = await client.query<MessageRow>(
          `INSERT INTO messages (
             conversation_id, sender_id, content, message_type, forwarded_from_id, expires_at, disappearing_ttl_seconds
           )
           VALUES ($1, $2, $3, $4, $5, NULL, $6)
           RETURNING id, conversation_id, sender_id, reply_to_id, content, message_type, forwarded_from_id, expires_at, disappearing_ttl_seconds, first_read_at, read_completed_at, created_at, updated_at, deleted_at, 'sent'::text AS aggregated_status`,
          [
            targetConvId,
            senderId,
            source.content,
            source.message_type,
            source.id,
            disappearingTtlSeconds,
          ]
        );
        const created = inserted.rows[0];

        if (voiceSource?.rows[0]) {
          const vs = voiceSource.rows[0];
          const vIns = await client.query<{
            id: string;
            mime_type: string;
            duration_ms: number;
            byte_size: number;
            waveform: unknown;
          }>(
            `INSERT INTO voice_messages (
               message_id, conversation_id, sender_id, mime_type, byte_size, duration_ms, waveform, audio_data
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
             RETURNING id, mime_type, duration_ms, byte_size, waveform`,
            [
              created.id,
              targetConvId,
              senderId,
              vs.mime_type,
              vs.byte_size,
              vs.duration_ms,
              JSON.stringify(vs.waveform),
              vs.audio_data,
            ]
          );
          const vr = vIns.rows[0];
          created.voice_id = vr.id;
          created.voice_mime_type = vr.mime_type;
          created.voice_duration_ms = vr.duration_ms;
          created.voice_byte_size = vr.byte_size;
          created.voice_waveform = vr.waveform;
        }

        if (attachmentSource?.rows[0]) {
          const att = attachmentSource.rows[0];
          const aIns = await client.query<{
            id: string;
            file_name: string;
            mime_type: string;
            byte_size: number;
          }>(
            `INSERT INTO message_attachments (
               message_id,
               conversation_id,
               sender_id,
               file_name,
               mime_type,
               byte_size,
               attachment_data,
               cloudinary_public_id,
               cloudinary_url,
               cloudinary_resource_type
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             RETURNING id, file_name, mime_type, byte_size`,
            [
              created.id,
              targetConvId,
              senderId,
              att.file_name,
              att.mime_type,
              att.byte_size,
              att.attachment_data,
              att.cloudinary_public_id,
              att.cloudinary_url,
              att.cloudinary_resource_type,
            ]
          );
          const ar = aIns.rows[0];
          created.attachment_id = ar.id;
          created.attachment_file_name = ar.file_name;
          created.attachment_mime_type = ar.mime_type;
          created.attachment_byte_size = ar.byte_size;
        }

        const { recipientIds: sendRecipientIds, unhiddenRecipientIds: sendUnhiddenRecipientIds } =
          await unhideRecipientsAndTouchConversation(client, targetConvId, senderId);

        const overallStatus = await insertRecipientStatuses(
          client,
          created.id,
          sendRecipientIds
        );

        created.aggregated_status = overallStatus;
        return {
          message: mapMessageRow(created),
          unhiddenRecipientIds: sendUnhiddenRecipientIds,
        };
      }
    );

    const io = getSocketIO();
    if (io) {
      for (const uid of unhiddenRecipientIds) {
        io.in(`user:${uid}`).socketsJoin(`conversation:${targetConvId}`);
      }
      io.to(`conversation:${targetConvId}`).emit("message:new", message);
    }

    createdMessages.push(message);
  }

  return createdMessages;
}

/**
 * Hard-deletes one batch of expired disappearing messages (oldest
 * expiry first) and returns what was removed so the caller can notify
 * participants. Idempotent and safe to run concurrently from multiple
 * processes: candidates are locked FOR UPDATE SKIP LOCKED and the
 * `expires_at <= NOW()` guard is re-checked in the DELETE, so a
 * message can never be removed before its expiry timestamp.
 * Child rows (statuses, reactions, starred, voice, attachments)
 * cascade; Cloudinary objects are destroyed best-effort afterwards.
 * No message content is included in the result or emitted anywhere.
 */
export async function deleteExpiredMessages(
  limit = 200
): Promise<
  Array<{
    messageId: string;
    conversationId: string;
    cloudinaryPublicId: string | null;
    cloudinaryResourceType: string | null;
  }>
> {
  const batch = Math.max(1, Math.min(1000, Math.floor(limit) || 200));
  const ramExpired = messageBatcher.deleteExpiredMessages(batch);
  if (ramExpired.length > 0) {
    safeCancelPendingPushJobs(ramExpired.map((e) => e.messageId));
  }
  const remainingLimit = Math.max(0, batch - ramExpired.length);
  if (remainingLimit === 0) {
    return ramExpired;
  }

  const dbExpired = await withTransaction(async (client) => {
    const res = await client.query<{
      id: string;
      conversation_id: string;
      cloudinary_public_id: string | null;
      cloudinary_resource_type: string | null;
    }>(
      `WITH expired AS (
         SELECT m.id
         FROM messages m
         WHERE m.expires_at IS NOT NULL
           AND m.expires_at <= NOW()
           AND m.deleted_at IS NULL
         ORDER BY m.expires_at
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       ), assets AS (
         SELECT ma.message_id, ma.cloudinary_public_id,
                ma.cloudinary_resource_type
         FROM message_attachments ma
         JOIN expired e ON e.id = ma.message_id
       ), deleted AS (
         DELETE FROM messages m
         USING expired e
         WHERE m.id = e.id
           AND m.expires_at IS NOT NULL
           AND m.expires_at <= NOW()
         RETURNING m.id, m.conversation_id
       )
       SELECT d.id, d.conversation_id,
              a.cloudinary_public_id, a.cloudinary_resource_type
       FROM deleted d
       LEFT JOIN assets a ON a.message_id = d.id`,
      [remainingLimit]
    );

    return res.rows.map((row) => ({
      messageId: row.id,
      conversationId: row.conversation_id,
      cloudinaryPublicId: row.cloudinary_public_id,
      cloudinaryResourceType: row.cloudinary_resource_type,
    }));
  });

  if (dbExpired.length > 0) {
    messageBatcher.clearReplyToReferences(dbExpired.map((e) => e.messageId));
  }

  return [...ramExpired, ...dbExpired];
}

/** Best-effort Cloudinary cleanup for hard-deleted expired messages. */
export async function destroyExpiredMessageAssets(
  expired: Array<{
    cloudinaryPublicId: string | null;
    cloudinaryResourceType: string | null;
  }>
): Promise<void> {
  for (const item of expired) {
    if (!item.cloudinaryPublicId) continue;
    const resourceType =
      item.cloudinaryResourceType === "video" ||
      item.cloudinaryResourceType === "image" ||
      item.cloudinaryResourceType === "raw"
        ? item.cloudinaryResourceType
        : "raw";
    await deleteCloudinaryAsset(item.cloudinaryPublicId, resourceType).catch(
      () => undefined
    );
  }
}
