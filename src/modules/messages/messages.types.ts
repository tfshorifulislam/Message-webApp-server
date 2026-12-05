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

export interface MessageResponse {
  id: string;
  conversationId: string;
  senderId: string;
  replyToId: string | null;
  content: string;
  messageType: MessageContentType;
  voice?: VoiceMessageMetadata | null;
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
    total: number;
    totalPages: number;
  };
}
