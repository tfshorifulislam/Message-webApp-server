export type MessageStatusType = "sent" | "delivered" | "read";
export type MessageContentType = "text" | "image" | "file" | "voice" | "system";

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
