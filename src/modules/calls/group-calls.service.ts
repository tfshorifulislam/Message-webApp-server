import { query } from "../../config/database";
import { AppError } from "../../utils/app-error";
import { assertConversationParticipant, getUserConversationIds, registerConversationCleanupHook,} from "../conversations/conversations.service";
import { getActiveCallForUser } from "./calls.service";
import { assertLiveKitConfig, buildGroupCallRoomName, createLiveKitRoomToken, deleteLiveKitRoom,} from "./livekit.service";
import { ActiveGroupCallSession, ActiveGroupCallSummary, CallRecord,CallStatus, CallType, GroupCallConnectionStatus, GroupCallParticipantInfo, GroupCallParticipantState, } from "./calls.types";

const activeGroupCallsById = new Map<string, ActiveGroupCallSession>();
const activeGroupCallByConversation = new Map<string, string>();
const activeGroupCallByUser = new Map<string, string>();

let groupCallMutationQueue: Promise<void> = Promise.resolve();

async function withGroupCallMutationLock<T>(
  operation: () => Promise<T>
): Promise<T> {
  const previous = groupCallMutationQueue;
  let release!: () => void;
  groupCallMutationQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await operation();
  } finally {
    release();
  }
}

interface GroupCallRow {
  id: string;
  conversation_id: string;
  caller_id: string;
  receiver_id: string | null;
  call_type: CallType;
  status: CallStatus;
  is_group: boolean;
  started_at: Date | null;
  ended_at: Date | null;
  duration_seconds: number;
  created_at: Date;
}

function mapGroupCallRow(row: GroupCallRow): CallRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    callerId: row.caller_id,
    receiverId: row.receiver_id ?? null,
    callType: row.call_type,
    status: row.status,
    isGroup: Boolean(row.is_group),
    startedAt: row.started_at ? row.started_at.toISOString() : null,
    endedAt: row.ended_at ? row.ended_at.toISOString() : null,
    durationSeconds: Number(row.duration_seconds || 0),
    createdAt: row.created_at.toISOString(),
  };
}

function toParticipantInfo(
  p: GroupCallParticipantState
): GroupCallParticipantInfo {
  return {
    userId: p.userId,
    name: p.name,
    username: p.username,
    avatarUrl: p.avatarUrl,
    isMuted: p.isMuted,
    isCameraOff: p.isCameraOff,
    isSpeaking: Boolean(p.isSpeaking),
    connectionStatus: p.connectionStatus,
    joinedAt: p.joinedAt,
  };
}

export function serializeGroupCallParticipants( session: ActiveGroupCallSession ): GroupCallParticipantInfo[] {
  return Array.from(session.participants.values()).map(toParticipantInfo);
}

export function toGroupCallSummary(
  session: ActiveGroupCallSession
): ActiveGroupCallSummary {
  const participants = serializeGroupCallParticipants(session);
  return {
    callId: session.id,
    conversationId: session.conversationId,
    conversationName: session.conversationName,
    roomName: session.roomName,
    callerId: session.callerId,
    callType: session.callType,
    startedAt: session.startedAt.toISOString(),
    participantCount: participants.length,
    participants,
  };
}

export function getActiveGroupCallById(
  callId: string
): ActiveGroupCallSession | undefined {
  const session = activeGroupCallsById.get(callId);
  if (!session) return undefined;
  if (session.participants.size === 0) {
    clearGroupCallSession(callId);
    return undefined;
  }
  return session;
}

export function getActiveGroupCallByConversation(
  conversationId: string
): ActiveGroupCallSession | undefined {
  const callId = activeGroupCallByConversation.get(conversationId);
  if (!callId) return undefined;
  const session = getActiveGroupCallById(callId);
  if (!session) {
    activeGroupCallByConversation.delete(conversationId);
    return undefined;
  }
  return session;
}

export function getActiveGroupCallForUser(
  userId: string
): ActiveGroupCallSession | undefined {
  const callId = activeGroupCallByUser.get(userId);
  if (!callId) return undefined;
  const session = getActiveGroupCallById(callId);
  if (!session || !session.participants.has(userId)) {
    activeGroupCallByUser.delete(userId);
    return undefined;
  }
  return session;
}

export function clearGroupCallSession(callId: string): void {
  const session = activeGroupCallsById.get(callId);
  if (!session) return;

  for (const participant of session.participants.values()) {
    if (participant.disconnectTimer) {
      clearTimeout(participant.disconnectTimer);
      participant.disconnectTimer = null;
    }
    if (activeGroupCallByUser.get(participant.userId) === callId) {
      activeGroupCallByUser.delete(participant.userId);
    }
  }

  activeGroupCallsById.delete(callId);
  if (activeGroupCallByConversation.get(session.conversationId) === callId) {
    activeGroupCallByConversation.delete(session.conversationId);
  }
}

export function clearActiveGroupCallForConversation(
  conversationId: string
): void {
  const callId = activeGroupCallByConversation.get(conversationId);
  if (callId) {
    clearGroupCallSession(callId);
  }
}

export function clearAllActiveGroupCallSessions(): void {
  for (const session of activeGroupCallsById.values()) {
    for (const participant of session.participants.values()) {
      if (participant.disconnectTimer) {
        clearTimeout(participant.disconnectTimer);
        participant.disconnectTimer = null;
      }
    }
  }
  activeGroupCallsById.clear();
  activeGroupCallByConversation.clear();
  activeGroupCallByUser.clear();
}

registerConversationCleanupHook(clearActiveGroupCallForConversation);

async function getGroupMetaAndMemberIds(
  conversationId: string,
  userId: string
): Promise<{
  conversationName: string;
  memberIds: string[];
  actorProfile: {
    id: string;
    name: string;
    username: string;
    avatarUrl: string | null;
  };
}> {
  const membership = await assertConversationParticipant(conversationId, userId);

  if (membership.type !== "group") {
    throw new AppError(
      "Group calling is only supported in group conversations",
      400,
      "GROUP_CONVERSATION_REQUIRED"
    );
  }

  const convRes = await query<{ name: string | null }>(
    `SELECT name FROM conversations WHERE id = $1`,
    [conversationId]
  );

  const membersRes = await query<{
    id: string;
    name: string;
    username: string;
    avatar_url: string | null;
  }>(
    `SELECT u.id, u.name, u.username, u.avatar_url
     FROM conversation_participants cp
     JOIN users u ON u.id = cp.user_id
     WHERE cp.conversation_id = $1 AND u.is_active = TRUE`,
    [conversationId]
  );

  const actor = membersRes.rows.find((m) => m.id === userId);
  if (!actor) {
    throw new AppError("User is not an active member of this group", 403, "FORBIDDEN");
  }

  return {
    conversationName: convRes.rows[0]?.name || "Group Call",
    memberIds: membersRes.rows.map((m) => m.id),
    actorProfile: {
      id: actor.id,
      name: actor.name,
      username: actor.username,
      avatarUrl: actor.avatar_url,
    },
  };
}

export async function startGroupCall(input: {
  conversationId: string;
  callerId: string;
  callerSocketId: string;
  callType: CallType;
}): Promise<{
  session: ActiveGroupCallSession;
  call: CallRecord;
  summary: ActiveGroupCallSummary;
  memberIds: string[];
  caller: GroupCallParticipantInfo;
  token: string;
  livekitUrl: string;
  roomName: string;
}> {
  assertLiveKitConfig();

  return withGroupCallMutationLock(async () => {
    if (
      getActiveCallForUser(input.callerId) ||
      getActiveGroupCallForUser(input.callerId)
    ) {
      throw new AppError(
        "You are already in an active call",
        409,
        "CALLER_ALREADY_IN_CALL"
      );
    }

    if (getActiveGroupCallByConversation(input.conversationId)) {
      throw new AppError(
        "A group call is already active in this conversation",
        409,
        "GROUP_CALL_ALREADY_ACTIVE"
      );
    }

    const { conversationName, memberIds, actorProfile } =
      await getGroupMetaAndMemberIds(input.conversationId, input.callerId);

    if (
      getActiveCallForUser(input.callerId) ||
      getActiveGroupCallForUser(input.callerId)
    ) {
      throw new AppError(
        "You are already in an active call",
        409,
        "CALLER_ALREADY_IN_CALL"
      );
    }

    if (getActiveGroupCallByConversation(input.conversationId)) {
      throw new AppError(
        "A group call is already active in this conversation",
        409,
        "GROUP_CALL_ALREADY_ACTIVE"
      );
    }

    const now = new Date();
    const inserted = await query<GroupCallRow>(
      `INSERT INTO calls (
         conversation_id,
         caller_id,
         receiver_id,
         call_type,
         status,
         is_group,
         started_at
       )
       VALUES ($1, $2, NULL, $3, 'accepted', TRUE, $4)
       RETURNING *`,
      [input.conversationId, input.callerId, input.callType, now]
    );

    const row = inserted.rows[0];
    const roomName = buildGroupCallRoomName(input.conversationId, row.id);
    let token: string;
    let livekitUrl: string;

    try {
      ({ token, livekitUrl } = await createLiveKitRoomToken({
        roomName,
        userId: actorProfile.id,
        name: actorProfile.name,
        username: actorProfile.username,
        avatarUrl: actorProfile.avatarUrl,
      }));

      await query(
        `INSERT INTO call_participants (call_id, user_id, joined_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (call_id, user_id) DO UPDATE SET joined_at = EXCLUDED.joined_at, left_at = NULL`,
        [row.id, input.callerId, now]
      );
    } catch (error) {
      await query(
        `UPDATE calls
         SET status = 'failed', ended_at = COALESCE(ended_at, NOW()), updated_at = NOW()
         WHERE id = $1 AND status = 'accepted'`,
        [row.id]
      ).catch(() => {});
      throw error;
    }

    const callerState: GroupCallParticipantState = {
      userId: actorProfile.id,
      name: actorProfile.name,
      username: actorProfile.username,
      avatarUrl: actorProfile.avatarUrl,
      socketId: input.callerSocketId,
      isMuted: false,
      isCameraOff: input.callType === "audio",
      isSpeaking: false,
      connectionStatus: "connected",
      joinedAt: now.toISOString(),
      disconnectTimer: null,
    };

    const session: ActiveGroupCallSession = {
      id: row.id,
      conversationId: input.conversationId,
      conversationName,
      roomName,
      callerId: input.callerId,
      callType: input.callType,
      startedAt: now,
      participants: new Map([[actorProfile.id, callerState]]),
    };

    activeGroupCallsById.set(row.id, session);
    activeGroupCallByConversation.set(input.conversationId, row.id);
    activeGroupCallByUser.set(input.callerId, row.id);

    return {
      session,
      call: mapGroupCallRow(row),
      summary: toGroupCallSummary(session),
      memberIds,
      caller: toParticipantInfo(callerState),
      token,
      livekitUrl,
      roomName,
    };
  });
}

export async function joinGroupCall(input: {
  callId?: string;
  conversationId?: string;
  userId: string;
  socketId: string;
}): Promise<{
  session: ActiveGroupCallSession;
  joinedParticipant: GroupCallParticipantInfo;
  existingParticipants: GroupCallParticipantInfo[];
  summary: ActiveGroupCallSummary;
  alreadyInCall: boolean;
  token: string;
  livekitUrl: string;
  roomName: string;
}> {
  return withGroupCallMutationLock(async () => {
    if (getActiveCallForUser(input.userId)) {
      throw new AppError("You are already in a 1-to-1 call", 409, "ALREADY_IN_CALL");
    }

    const existingUserCall = getActiveGroupCallForUser(input.userId);
    let session: ActiveGroupCallSession | undefined;
    if (input.callId) {
      session = getActiveGroupCallById(input.callId);
    } else if (input.conversationId) {
      session = getActiveGroupCallByConversation(input.conversationId);
    }

    if (!session) {
      throw new AppError(
        "Active group call not found",
        404,
        "GROUP_CALL_NOT_FOUND"
      );
    }

    if (existingUserCall && existingUserCall.id !== session.id) {
      throw new AppError(
        "You are already participating in another call",
        409,
        "ALREADY_IN_CALL"
      );
    }

    const callId = session.id;
    const { actorProfile } = await getGroupMetaAndMemberIds(
      session.conversationId,
      input.userId
    );

    session = getActiveGroupCallById(callId);
    if (!session) {
      throw new AppError(
        "Active group call not found",
        404,
        "GROUP_CALL_NOT_FOUND"
      );
    }
    if (getActiveCallForUser(input.userId)) {
      throw new AppError("You are already in a 1-to-1 call", 409, "ALREADY_IN_CALL");
    }

    const { token, livekitUrl } = await createLiveKitRoomToken({
      roomName: session.roomName,
      userId: actorProfile.id,
      name: actorProfile.name,
      username: actorProfile.username,
      avatarUrl: actorProfile.avatarUrl,
    });

    session = getActiveGroupCallById(callId);
    if (!session) {
      throw new AppError(
        "Active group call not found",
        404,
        "GROUP_CALL_NOT_FOUND"
      );
    }
    if (getActiveCallForUser(input.userId)) {
      throw new AppError("You are already in a 1-to-1 call", 409, "ALREADY_IN_CALL");
    }

    const existingParticipants = serializeGroupCallParticipants(session).filter(
      (p) => p.userId !== input.userId
    );

    const existingSelf = session.participants.get(input.userId);
    if (existingSelf) {
      if (existingSelf.disconnectTimer) {
        clearTimeout(existingSelf.disconnectTimer);
        existingSelf.disconnectTimer = null;
      }
      existingSelf.socketId = input.socketId;
      existingSelf.connectionStatus = "connected";

      return {
        session,
        joinedParticipant: toParticipantInfo(existingSelf),
        existingParticipants,
        summary: toGroupCallSummary(session),
        alreadyInCall: true,
        token,
        livekitUrl,
        roomName: session.roomName,
      };
    }

    const now = new Date();
    await query(
      `INSERT INTO call_participants (call_id, user_id, joined_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (call_id, user_id) DO UPDATE SET joined_at = EXCLUDED.joined_at, left_at = NULL`,
      [callId, input.userId, now]
    );

    session = getActiveGroupCallById(callId);
    if (!session) {
      await query(
        `UPDATE call_participants
         SET left_at = COALESCE(left_at, NOW())
         WHERE call_id = $1 AND user_id = $2`,
        [callId, input.userId]
      ).catch(() => {});
      throw new AppError(
        "Active group call not found",
        404,
        "GROUP_CALL_NOT_FOUND"
      );
    }

    const participantState: GroupCallParticipantState = {
      userId: actorProfile.id,
      name: actorProfile.name,
      username: actorProfile.username,
      avatarUrl: actorProfile.avatarUrl,
      socketId: input.socketId,
      isMuted: false,
      isCameraOff: session.callType === "audio",
      isSpeaking: false,
      connectionStatus: "connecting",
      joinedAt: now.toISOString(),
      disconnectTimer: null,
    };

    session.participants.set(input.userId, participantState);
    activeGroupCallByUser.set(input.userId, session.id);

    return {
      session,
      joinedParticipant: toParticipantInfo(participantState),
      existingParticipants,
      summary: toGroupCallSummary(session),
      alreadyInCall: false,
      token,
      livekitUrl,
      roomName: session.roomName,
    };
  });
}

export function assertGroupCallParticipant(
  callId: string,
  userId: string
): ActiveGroupCallSession {
  const session = activeGroupCallsById.get(callId);
  if (!session) {
    throw new AppError("Active group call not found", 404, "GROUP_CALL_NOT_FOUND");
  }
  if (!session.participants.has(userId)) {
    throw new AppError(
      "You are not a participant of this group call",
      403,
      "FORBIDDEN_CALL_ACTION"
    );
  }
  return session;
}

export function updateGroupCallMute(
  callId: string,
  userId: string,
  isMuted: boolean
): {
  session: ActiveGroupCallSession;
  participant: GroupCallParticipantInfo;
} {
  const session = assertGroupCallParticipant(callId, userId);
  const participant = session.participants.get(userId)!;
  participant.isMuted = isMuted;
  return {
    session,
    participant: toParticipantInfo(participant),
  };
}

export function updateGroupCallCamera(
  callId: string,
  userId: string,
  isCameraOff: boolean
): {
  session: ActiveGroupCallSession;
  participant: GroupCallParticipantInfo;
} {
  const session = assertGroupCallParticipant(callId, userId);
  const participant = session.participants.get(userId)!;
  participant.isCameraOff = isCameraOff;
  return {
    session,
    participant: toParticipantInfo(participant),
  };
}

export function updateGroupCallParticipantStatus(
  callId: string,
  userId: string,
  patch: {
    connectionStatus?: GroupCallConnectionStatus;
    isSpeaking?: boolean;
  }
): {
  session: ActiveGroupCallSession;
  participant: GroupCallParticipantInfo;
} {
  const session = assertGroupCallParticipant(callId, userId);
  const participant = session.participants.get(userId)!;
  if (patch.connectionStatus) {
    participant.connectionStatus = patch.connectionStatus;
  }
  if (typeof patch.isSpeaking === "boolean") {
    participant.isSpeaking = patch.isSpeaking;
  }
  return {
    session,
    participant: toParticipantInfo(participant),
  };
}

export async function leaveGroupCall(
  callId: string,
  userId: string
): Promise<{
  conversationId: string;
  remainingParticipants: GroupCallParticipantInfo[];
  summary: ActiveGroupCallSummary | null;
  endedCall: CallRecord | null;
} | null> {
  return withGroupCallMutationLock(async () => {
    const session = getActiveGroupCallById(callId);
    if (!session) return null;

    const participant = session.participants.get(userId);
    if (!participant) return null;

    const conversationId = session.conversationId;

    if (session.participants.size === 1) {
      const finalized = await finalizeGroupCallUnlocked(
        callId,
        null,
        "completed"
      );
      return {
        conversationId,
        remainingParticipants: [],
        summary: null,
        endedCall: finalized?.call ?? null,
      };
    }

    await query(
      `UPDATE call_participants
       SET left_at = COALESCE(left_at, NOW())
       WHERE call_id = $1 AND user_id = $2`,
      [callId, userId]
    );

    const currentSession = getActiveGroupCallById(callId);
    if (!currentSession || currentSession !== session) {
      return null;
    }

    if (participant.disconnectTimer) {
      clearTimeout(participant.disconnectTimer);
      participant.disconnectTimer = null;
    }

    session.participants.delete(userId);
    if (activeGroupCallByUser.get(userId) === callId) {
      activeGroupCallByUser.delete(userId);
    }

    return {
      conversationId: session.conversationId,
      remainingParticipants: serializeGroupCallParticipants(session),
      summary: toGroupCallSummary(session),
      endedCall: null,
    };
  });
}

async function finalizeGroupCallUnlocked(
  callId: string,
  actorUserId: string | null,
  nextStatus: "completed" | "failed" = "completed"
): Promise<{
  conversationId: string;
  participantUserIds: string[];
  call: CallRecord;
} | null> {
  const session = getActiveGroupCallById(callId);
  if (!session) return null;

  if (actorUserId && session.callerId !== actorUserId && !session.participants.has(actorUserId)) {
    throw new AppError(
      "You are not authorized to end this group call",
      403,
      "FORBIDDEN_CALL_ACTION"
    );
  }

  if (actorUserId && session.callerId !== actorUserId && session.participants.size > 1) {
    throw new AppError(
      "Only the call host can end the call for everyone",
      403,
      "HOST_ONLY_END_CALL"
    );
  }

  const endedAt = new Date();
  const durationSeconds = Math.max(
    0,
    Math.floor((endedAt.getTime() - session.startedAt.getTime()) / 1000)
  );
  const participantUserIds = Array.from(session.participants.keys());
  const conversationId = session.conversationId;
  const roomName = session.roomName;

  await query(
    `UPDATE call_participants
     SET left_at = $1
     WHERE call_id = $2 AND left_at IS NULL`,
    [endedAt, callId]
  );

  const updated = await query<GroupCallRow>(
    `UPDATE calls
     SET status = $1, ended_at = $2, duration_seconds = $3, updated_at = NOW()
     WHERE id = $4
     RETURNING *`,
    [nextStatus, endedAt, durationSeconds, callId]
  );

  clearGroupCallSession(callId);
  void deleteLiveKitRoom(roomName);

  if (!updated.rows[0]) {
    return null;
  }

  return {
    conversationId,
    participantUserIds,
    call: mapGroupCallRow(updated.rows[0]),
  };
}

export async function finalizeGroupCall(
  callId: string,
  actorUserId: string | null,
  nextStatus: "completed" | "failed" = "completed"
): Promise<{
  conversationId: string;
  participantUserIds: string[];
  call: CallRecord;
} | null> {
  return withGroupCallMutationLock(() =>
    finalizeGroupCallUnlocked(callId, actorUserId, nextStatus)
  );
}

export async function getActiveGroupCallsForUser(
  userId: string
): Promise<ActiveGroupCallSummary[]> {
  const conversationIds = await getUserConversationIds(userId);
  const summaries: ActiveGroupCallSummary[] = [];

  for (const conversationId of conversationIds) {
    const session = getActiveGroupCallByConversation(conversationId);
    if (session) {
      summaries.push(toGroupCallSummary(session));
    }
  }

  return summaries;
}
