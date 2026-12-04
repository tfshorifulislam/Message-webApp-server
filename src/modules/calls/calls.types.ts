export type CallType = "audio" | "video";

export type CallStatus =
  | "ringing"
  | "accepted"
  | "completed"
  | "missed"
  | "rejected"
  | "cancelled"
  | "failed"
  | "busy";

export interface CallParticipantProfile {
  id: string;
  name: string;
  username: string;
  avatarUrl: string | null;
}

export interface CallRecord {
  id: string;
  conversationId: string;
  callerId: string;
  receiverId: string;
  callType: CallType;
  status: CallStatus;
  startedAt: string | null;
  endedAt: string | null;
  durationSeconds: number;
  createdAt: string;
  caller?: CallParticipantProfile;
  receiver?: CallParticipantProfile;
}

export interface PaginatedCalls {
  items: CallRecord[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface ActiveCallSession {
  id: string;
  conversationId: string;
  callerId: string;
  receiverId: string;
  callType: CallType;
  status: "ringing" | "accepted";
  callerSocketId: string;
  receiverSocketId: string | null;
  startedAt: Date | null;
  disconnectTimer?: NodeJS.Timeout | null;
}
