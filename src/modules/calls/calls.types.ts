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
  receiverId: string | null;
  callType: CallType;
  status: CallStatus;
  isGroup?: boolean;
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
  roomName?: string;
  recipientDelivered: boolean;
  callerSocketId: string;
  receiverSocketId: string | null;
  startedAt: Date | null;
  callerProfile?: CallParticipantProfile;
  receiverProfile?: CallParticipantProfile;
  ringTimeoutTimer?: NodeJS.Timeout | null;
  disconnectTimer?: NodeJS.Timeout | null;
}

export type GroupCallConnectionStatus =
  | "connecting"
  | "connected"
  | "reconnecting"
  | "disconnected";

export interface GroupCallParticipantInfo {
  userId: string;
  name: string;
  username: string;
  avatarUrl: string | null;
  isMuted: boolean;
  isCameraOff: boolean;
  isSpeaking?: boolean;
  connectionStatus: GroupCallConnectionStatus;
  joinedAt: string;
}

export interface GroupCallParticipantState extends GroupCallParticipantInfo {
  socketId: string;
  disconnectTimer?: NodeJS.Timeout | null;
}

export interface ActiveGroupCallSession {
  id: string;
  conversationId: string;
  conversationName: string;
  roomName: string;
  callerId: string;
  callType: CallType;
  startedAt: Date;
  participants: Map<string, GroupCallParticipantState>;
}

export interface ActiveGroupCallSummary {
  callId: string;
  conversationId: string;
  conversationName: string;
  roomName: string;
  callerId: string;
  callType: CallType;
  startedAt: string;
  participantCount: number;
  participants: GroupCallParticipantInfo[];
}
