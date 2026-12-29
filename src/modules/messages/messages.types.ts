export type MessageStatusType = "sent" | "delivered" | "read";
export type MessageContentType = "text" | "image" | "file" | "voice" | "system";

export const ALLOWED_MESSAGE_REACTIONS = [
  "❤️",
  "😂",
  "😮",
  "😢",
  "😡",
  "👍",
  "👎",
] as const;

export type AllowedMessageReaction = (typeof ALLOWED_MESSAGE_REACTIONS)[number];

const ALLOWED_REACTION_SET = new Set<string>(ALLOWED_MESSAGE_REACTIONS);

export function normalizeReactionEmoji(raw: string): string {
  const trimmed = raw.trim();
  return trimmed === "\u2764" ? "❤️" : trimmed;
}

export function isAllowedReactionEmoji(raw: string): boolean {
  return ALLOWED_REACTION_SET.has(normalizeReactionEmoji(raw));
}

export interface MessageReplyPreview {
  id: string;
  senderId: string;
  senderName: string | null;
  messageType: MessageContentType;
  content: string;
  isEncrypted?: boolean;
  attachment?: {
    id: string;
    fileName: string;
    mimeType: string;
    byteSize: number;
  } | null;
  voice?: {
    id: string;
    durationMs: number;
    mimeType: string;
  } | null;
  deletedAt: string | null;
  isUnavailable?: boolean;
}

export interface VoiceMessageMetadata {
  id: string;
  mimeType: string;
  durationMs: number;
  byteSize: number;
  waveform: number[];
  url: string;
}

export interface MessageAttachmentMetadata {
  id: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  url: string;
}

export interface MessageReactionSummary {
  emoji: string;
  count: number;
  userIds: string[];
  reactedByMe: boolean;
}

export interface EncryptedEnvelope {
  recipientUserId: string;
  recipientDeviceId: number;
  type: number;
  body: string;
}

export interface MessageResponse {
  id: string;
  conversationId: string;
  senderId: string;
  replyToId: string | null;
  replyTo?: MessageReplyPreview | null;
  content: string;
  messageType: MessageContentType;
  isEncrypted?: boolean;
  encryptionVersion?: number | null;
  senderDeviceId?: number | null;
  encryptedEnvelopes?: EncryptedEnvelope[] | null;
  voice?: VoiceMessageMetadata | null;
  attachment?: MessageAttachmentMetadata | null;
  reactions?: MessageReactionSummary[];
  isPinned?: boolean;
  pinnedBy?: string | null;
  pinnedAt?: string | null;
  isStarred?: boolean;
  forwardedFromId?: string | null;
  isForwarded?: boolean;
  /** Client-generated idempotency key echoed back for optimistic reconciliation. */
  clientMessageId?: string | null;
  /** True when this send was an idempotent retry (no new message inserted). */
  deduped?: boolean;
  /**
   * False when the message has been accepted into the in-memory batch queue and
   * delivered via Socket.IO, and true once confirmed persisted in PostgreSQL.
   */
  persisted?: boolean;
  /** Conversation TTL snapshot taken at send time (null = never expires). */
  disappearingTtlSeconds?: number | null;
  /** Server timestamp of the first recipient read, when known. */
  firstReadAt?: string | null;
  /** Server timestamp when all eligible recipients had read, when known. */
  readCompletedAt?: string | null;
  expiresAt?: string | null;
  status: MessageStatusType;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface PaginatedMessages {
  items: MessageResponse[];
  pagination: {
    page: number;
    limit: number;
    /** Null in cursor mode, where no COUNT(*) query is issued. */
    total: number | null;
    totalPages: number | null;
    /** True when older messages remain beyond this page. */
    hasMore: boolean;
    /** Opaque keyset cursor for the next older page (pass as `before`). */
    nextCursor: string | null;
  };
}
