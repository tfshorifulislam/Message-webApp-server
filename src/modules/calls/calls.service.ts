import { createHmac } from "crypto";
import config from "../../config";
import { query } from "../../config/database";
import { isUserOnline } from "../../sockets/presence";
import { AppError } from "../../utils/app-error";
import {
  assertConversationParticipant,
  registerConversationCleanupHook,
} from "../conversations/conversations.service";
import {
  buildDirectCallRoomName,
  createLiveKitRoomToken,
  deleteLiveKitRoom,
} from "./livekit.service";
import {
  ActiveCallSession,
  CallParticipantProfile,
  CallRecord,
  CallStatus,
  CallType,
  IceServerConfig,
  PaginatedCalls,
} from "./calls.types";

/**
 * In-memory active call session store.
 *
 * Single-instance limitation: active 1:1 call signaling state lives in
 * process memory (no Redis). On server restart, `cleanupStaleCallsOnStartup`
 * marks any orphaned DB rows from the previous process as `failed`.
 */
const activeCallsById = new Map<string, ActiveCallSession>();
const activeCallByUser = new Map<string, string>();

interface CallRow {
  id: string;
  conversation_id: string;
  caller_id: string;
  receiver_id: string | null;
  call_type: CallType;
  status: CallStatus;
  is_group?: boolean;
  started_at: Date | null;
  ended_at: Date | null;
  duration_seconds: number;
  created_at: Date;
  caller_name?: string;
  caller_username?: string;
  caller_avatar_url?: string | null;
  receiver_name?: string | null;
  receiver_username?: string | null;
  receiver_avatar_url?: string | null;
}

function mapCallRow(row: CallRow): CallRecord {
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
    caller: row.caller_name
      ? {
          id: row.caller_id,
          name: row.caller_name,
          username: row.caller_username || "",
          avatarUrl: row.caller_avatar_url ?? null,
        }
      : undefined,
    receiver:
      row.receiver_id && row.receiver_name
        ? {
            id: row.receiver_id,
            name: row.receiver_name,
            username: row.receiver_username || "",
            avatarUrl: row.receiver_avatar_url ?? null,
          }
        : undefined,
  };
}

function expandTurnUrls(url: string): string[] {
  const trimmed = url.trim();
  if (!trimmed) return [];

  const hasTransport = /[?&]transport=/i.test(trimmed);

  if (/^turns:/i.test(trimmed)) {
    if (hasTransport) return [trimmed];
    const separator = trimmed.includes("?") ? "&" : "?";
    return [`${trimmed}${separator}transport=tcp`];
  }

  if (!/^turn:/i.test(trimmed)) {
    return [trimmed];
  }

  if (hasTransport) return [trimmed];

  const base = trimmed.replace(/\?+$/, "");
  const separator = base.includes("?") ? "&" : "?";
  const tlsBase = base.replace(/^turn:/i, "turns:");
  const tlsVariants = [`${tlsBase}${separator}transport=tcp`];

  // Standard TURN TLS port is 5349. Include it alongside the configured port
  // so deployments that follow the convention still get a TLS fallback.
  if (/:3478(?=$|[?&])/.test(tlsBase)) {
    tlsVariants.push(
      `${tlsBase.replace(/:3478(?=$|[?&])/, ":5349")}${separator}transport=tcp`
    );
  }

  return [
    `${base}${separator}transport=udp`,
    `${base}${separator}transport=tcp`,
    ...tlsVariants,
  ];
}

function getTurnCredentials(): {
  username?: string;
  credential?: string;
} {
  const { turnSecret, turnCredentialTtlSeconds, turnUsername, turnCredential } =
    config.webrtc;

  // coturn / Metered support time-limited credentials derived from a shared
  // secret (the TURN REST API). Prefer this over static credentials when set.
  if (turnSecret) {
    const ttl = Math.min(
      Math.max(Number(turnCredentialTtlSeconds) || 3600, 60),
      86400
    );
    const username = `${Math.floor(Date.now() / 1000) + ttl}:callink`;
    const credential = createHmac("sha1", turnSecret)
      .update(username)
      .digest("base64");
    return { username, credential };
  }

  return {
    ...(turnUsername ? { username: turnUsername } : {}),
    ...(turnCredential ? { credential: turnCredential } : {}),
  };
}

export function getIceServers(): IceServerConfig[] {
  const servers: IceServerConfig[] = [];

  const stunUrls = Array.from(new Set(config.webrtc.stunServerUrls));
  if (stunUrls.length > 0) {
    servers.push({ urls: stunUrls });
  }

  const turnUrls = Array.from(
    new Set(config.webrtc.turnServerUrls.flatMap(expandTurnUrls))
  );

  if (turnUrls.length > 0) {
    servers.push({
      urls: turnUrls,
      ...getTurnCredentials(),
    });
  }

  return servers;
}

export function getActiveCallById(callId: string): ActiveCallSession | undefined {
  return activeCallsById.get(callId);
}

export function getActiveCallForUser(userId: string): ActiveCallSession | undefined {
  const callId = activeCallByUser.get(userId);
  if (!callId) return undefined;
  return activeCallsById.get(callId);
}

export const CALL_RING_TIMEOUT_MS = Math.max(
  15_000,
  Number(process.env.CALL_RING_TIMEOUT_MS) || 45_000
);

export function clearActiveCallSession(callId: string): void {
  const session = activeCallsById.get(callId);
  if (!session) return;
  if (session.ringTimeoutTimer) {
    clearTimeout(session.ringTimeoutTimer);
    session.ringTimeoutTimer = null;
  }
  if (session.disconnectTimer) {
    clearTimeout(session.disconnectTimer);
    session.disconnectTimer = null;
  }
  activeCallsById.delete(callId);
  if (activeCallByUser.get(session.callerId) === callId) {
    activeCallByUser.delete(session.callerId);
  }
  if (activeCallByUser.get(session.receiverId) === callId) {
    activeCallByUser.delete(session.receiverId);
  }
}

export function clearActiveCallsForConversation(conversationId: string): void {
  for (const [callId, session] of activeCallsById.entries()) {
    if (session.conversationId === conversationId) {
      clearActiveCallSession(callId);
  if (session.roomName) {
    void deleteLiveKitRoom(session.roomName, "direct");
  }
    }
  }
}

export function clearAllActiveCallSessions(): void {
  for (const session of activeCallsById.values()) {
    if (session.ringTimeoutTimer) clearTimeout(session.ringTimeoutTimer);
    if (session.disconnectTimer) clearTimeout(session.disconnectTimer);
  }
  activeCallsById.clear();
  activeCallByUser.clear();
}

/**
 * Marks any calls left in `ringing` or `accepted` from a prior server process
 * as `failed` so users are not permanently stuck in stale active calls after
 * a crash or restart.
 */
export async function cleanupStaleCallsOnStartup(): Promise<number> {
  clearAllActiveCallSessions();
  const res = await query<{ id: string }>(
    `UPDATE calls
     SET status = 'failed',
         ended_at = COALESCE(ended_at, NOW()),
         duration_seconds = CASE
           WHEN started_at IS NOT NULL
             THEN GREATEST(0, EXTRACT(EPOCH FROM (NOW() - started_at))::int)
           ELSE 0
         END
     WHERE status IN ('ringing', 'accepted')
     RETURNING id`
  );

  const staleIds = res.rows.map((r) => r.id);
  if (staleIds.length > 0) {
    await query(
      `UPDATE call_participants
       SET left_at = COALESCE(left_at, NOW())
       WHERE call_id = ANY($1::uuid[])
         AND left_at IS NULL`,
      [staleIds]
    ).catch(() => {});
  }

  return staleIds.length;
}

registerConversationCleanupHook(clearActiveCallsForConversation);

async function assertCallRelationshipAccepted(
  conversationId: string,
  userA: string,
  userB: string
): Promise<void> {
  const pairKey = [userA, userB].sort().join(":");
  const res = await query<{
    request_status: string | null;
    relationship_status: string | null;
  }>(
    `SELECT
       c.request_status,
       COALESCE(ur_conv.status, ur_pair.status) AS relationship_status
     FROM conversations c
     LEFT JOIN user_relationships ur_conv ON ur_conv.id = c.relationship_id
     LEFT JOIN user_relationships ur_pair ON ur_pair.pair_key = $2
     WHERE c.id = $1`,
    [conversationId, pairKey]
  );

  const row = res.rows[0];
  const effectiveStatus =
    row?.relationship_status ??
    (row?.request_status === "rejected"
      ? "blocked"
      : (row?.request_status ?? "accepted"));

  if (effectiveStatus === "blocked") {
    throw new AppError(
      "Calls are disabled because this conversation is blocked",
      403,
      "RELATIONSHIP_BLOCKED"
    );
  }

  if (effectiveStatus === "pending") {
    throw new AppError(
      "Accept the message request before starting a call",
      403,
      "MESSAGE_REQUEST_NOT_ACCEPTED"
    );
  }
}

export async function assertDirectCallAccess(
  conversationId: string,
  callerId: string
): Promise<{
  receiverId: string;
  caller: CallParticipantProfile;
  receiver: CallParticipantProfile;
}> {
  const membership = await assertConversationParticipant(conversationId, callerId);

  if (membership.type !== "private") {
    throw new AppError(
      "Calling is only supported in 1-to-1 direct conversations",
      400,
      "DIRECT_CONVERSATION_REQUIRED"
    );
  }

  const participantsRes = await query<{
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

  const caller = participantsRes.rows.find((p) => p.id === callerId);
  const receiver = participantsRes.rows.find((p) => p.id !== callerId);

  if (!caller || !receiver) {
    throw new AppError(
      "Call recipient not found in this conversation",
      404,
      "PARTICIPANT_NOT_FOUND"
    );
  }

  await assertCallRelationshipAccepted(conversationId, caller.id, receiver.id);

  return {
    receiverId: receiver.id,
    caller: {
      id: caller.id,
      name: caller.name,
      username: caller.username,
      avatarUrl: caller.avatar_url,
    },
    receiver: {
      id: receiver.id,
      name: receiver.name,
      username: receiver.username,
      avatarUrl: receiver.avatar_url,
    },
  };
}

export async function initiateCall(input: {
  conversationId: string;
  callerId: string;
  callerSocketId: string;
  callType: CallType;
}): Promise<
  | {
      outcome: "ringing";
      recipientOnline: boolean;
      call: CallRecord;
      session: ActiveCallSession;
      caller: CallParticipantProfile;
      receiver: CallParticipantProfile;
    }
  | {
      outcome: "busy";
      call: CallRecord;
      receiverId: string;
    }
> {
  if (activeCallByUser.has(input.callerId)) {
    throw new AppError(
      "You are already in an active call",
      409,
      "CALLER_ALREADY_IN_CALL"
    );
  }

  const { receiverId, caller, receiver } = await assertDirectCallAccess(
    input.conversationId,
    input.callerId
  );

  if (activeCallByUser.has(receiverId)) {
    const busyRes = await query<CallRow>(
      `INSERT INTO calls (conversation_id, caller_id, receiver_id, call_type, status, ended_at)
       VALUES ($1, $2, $3, $4, 'busy', NOW())
       RETURNING *`,
      [input.conversationId, input.callerId, receiverId, input.callType]
    );
    return {
      outcome: "busy",
      call: mapCallRow(busyRes.rows[0]),
      receiverId,
    };
  }

  const recipientOnline = isUserOnline(receiverId);

  const inserted = await query<CallRow>(
    `INSERT INTO calls (conversation_id, caller_id, receiver_id, call_type, status)
     VALUES ($1, $2, $3, $4, 'ringing')
     RETURNING *`,
    [input.conversationId, input.callerId, receiverId, input.callType]
  );

  const row = inserted.rows[0];
  const roomName = buildDirectCallRoomName(input.conversationId, row.id);
  const session: ActiveCallSession = {
    id: row.id,
    conversationId: input.conversationId,
    callerId: input.callerId,
    receiverId,
    callType: input.callType,
    status: "ringing",
    roomName,
    recipientDelivered: false,
    callerSocketId: input.callerSocketId,
    receiverSocketId: null,
    startedAt: null,
    callerProfile: caller,
    receiverProfile: receiver,
    ringTimeoutTimer: null,
    disconnectTimer: null,
  };

  activeCallsById.set(row.id, session);
  activeCallByUser.set(input.callerId, row.id);
  activeCallByUser.set(receiverId, row.id);

  const call = mapCallRow(row);
  call.caller = caller;
  call.receiver = receiver;

  return {
    outcome: "ringing",
    recipientOnline,
    call,
    session,
    caller,
    receiver,
  };
}

export async function acceptCall(
  callId: string,
  userId: string,
  socketId: string
): Promise<{
  session: ActiveCallSession;
  call: CallRecord;
  roomName: string;
  callerToken: string;
  receiverToken: string;
  livekitUrl: string;
}> {
  const session = activeCallsById.get(callId);
  if (!session) {
    throw new AppError("Call not found or already ended", 404, "CALL_NOT_FOUND");
  }

  if (session.receiverId !== userId) {
    throw new AppError(
      "Only the call recipient can accept this call",
      403,
      "FORBIDDEN_CALL_ACTION"
    );
  }

  if (session.status !== "ringing") {
    throw new AppError("Call is no longer ringing", 409, "INVALID_CALL_STATE");
  }

  await assertCallRelationshipAccepted(
    session.conversationId,
    session.callerId,
    session.receiverId
  );

  const roomName =
    session.roomName || buildDirectCallRoomName(session.conversationId, session.id);
  session.roomName = roomName;

  const callerProfile = session.callerProfile ?? {
    id: session.callerId,
    name: "Caller",
    username: session.callerId.slice(0, 8),
    avatarUrl: null,
  };
  const receiverProfile = session.receiverProfile ?? {
    id: session.receiverId,
    name: "Recipient",
    username: session.receiverId.slice(0, 8),
    avatarUrl: null,
  };

  const [callerLk, receiverLk] = await Promise.all([
    createLiveKitRoomToken(
      {
        roomName,
        userId: callerProfile.id,
        name: callerProfile.name,
        username: callerProfile.username,
        avatarUrl: callerProfile.avatarUrl,
      },
      "direct"
    ),
    createLiveKitRoomToken(
      {
        roomName,
        userId: receiverProfile.id,
        name: receiverProfile.name,
        username: receiverProfile.username,
        avatarUrl: receiverProfile.avatarUrl,
      },
      "direct"
    ),
  ]);

  if (session.ringTimeoutTimer) {
    clearTimeout(session.ringTimeoutTimer);
    session.ringTimeoutTimer = null;
  }
  session.status = "accepted";
  session.recipientDelivered = true;
  session.receiverSocketId = socketId;
  // Duration starts once the LiveKit room connection is established.
  session.startedAt = null;

  const updated = await query<CallRow>(
    `UPDATE calls
     SET status = 'accepted', updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [callId]
  );

  return {
    session,
    call: mapCallRow(updated.rows[0]),
    roomName,
    callerToken: callerLk.token,
    receiverToken: receiverLk.token,
    livekitUrl: receiverLk.livekitUrl,
  };
}

/**
 * Records the moment the peer connection is actually established. The call
 * duration is measured from this timestamp, so a call that is accepted but
 * never connects is persisted with a duration of zero.
 */
export async function markCallConnected(
  callId: string,
  userId: string
): Promise<CallRecord | null> {
  const session = activeCallsById.get(callId);
  if (!session) {
    throw new AppError("Call not found or already ended", 404, "CALL_NOT_FOUND");
  }

  if (session.callerId !== userId && session.receiverId !== userId) {
    throw new AppError(
      "You are not a participant of this call",
      403,
      "FORBIDDEN_CALL_ACTION"
    );
  }

  if (session.status !== "accepted") {
    throw new AppError(
      "Call connection cannot be established before it is accepted",
      409,
      "INVALID_CALL_STATE"
    );
  }

  const startedAt = session.startedAt ?? new Date();
  session.startedAt = startedAt;

  const updated = await query<CallRow>(
    `UPDATE calls
     SET started_at = COALESCE(started_at, $1), updated_at = NOW()
     WHERE id = $2
     RETURNING *`,
    [startedAt, callId]
  );

  return updated.rows[0] ? mapCallRow(updated.rows[0]) : null;
}

export async function finalizeCall(
  callId: string,
  actorUserId: string | null,
  nextStatus: Exclude<CallStatus, "ringing" | "accepted">
): Promise<{ session: ActiveCallSession; call: CallRecord } | null> {
  const session = activeCallsById.get(callId);
  if (!session) {
    return null;
  }

  if (
    actorUserId &&
    session.callerId !== actorUserId &&
    session.receiverId !== actorUserId
  ) {
    throw new AppError(
      "You are not a participant of this call",
      403,
      "FORBIDDEN_CALL_ACTION"
    );
  }

  const endedAt = new Date();
  const durationSeconds = session.startedAt
    ? Math.max(0, Math.floor((endedAt.getTime() - session.startedAt.getTime()) / 1000))
    : 0;

  clearActiveCallSession(callId);
  if (session.roomName) {
    void deleteLiveKitRoom(session.roomName, "direct");
  }

  const updated = await query<CallRow>(
    `UPDATE calls
     SET status = $1, ended_at = $2, duration_seconds = $3, updated_at = NOW()
     WHERE id = $4
     RETURNING *`,
    [nextStatus, endedAt, durationSeconds, callId]
  );

  if (!updated.rows[0]) {
    return null;
  }

  return {
    session,
    call: mapCallRow(updated.rows[0]),
  };
}

export function assertCallParticipant(callId: string, userId: string): ActiveCallSession {
  const session = activeCallsById.get(callId);
  if (!session) {
    throw new AppError("Active call not found", 404, "CALL_NOT_FOUND");
  }

  if (session.callerId !== userId && session.receiverId !== userId) {
    throw new AppError(
      "You are not authorized for this call",
      403,
      "FORBIDDEN_CALL_ACTION"
    );
  }

  return session;
}

export async function getConversationCalls(
  conversationId: string,
  currentUserId: string,
  page: number,
  limit: number
): Promise<PaginatedCalls> {
  await assertConversationParticipant(conversationId, currentUserId);

  const countResult = await query<{ total: string }>(
    `SELECT COUNT(*) AS total
     FROM calls c
     JOIN conversation_participants cp_self
       ON cp_self.conversation_id = c.conversation_id AND cp_self.user_id = $2
     WHERE c.conversation_id = $1
       AND cp_self.is_hidden = FALSE
       AND (cp_self.history_cleared_at IS NULL OR c.created_at > cp_self.history_cleared_at)`,
    [conversationId, currentUserId]
  );

  const total = Number(countResult.rows[0]?.total || 0);
  const offset = (page - 1) * limit;

  const result = await query<CallRow>(
    `SELECT
       c.*,
       uc.name AS caller_name,
       uc.username AS caller_username,
       uc.avatar_url AS caller_avatar_url,
       ur.name AS receiver_name,
       ur.username AS receiver_username,
       ur.avatar_url AS receiver_avatar_url
     FROM calls c
     JOIN conversation_participants cp_self
       ON cp_self.conversation_id = c.conversation_id AND cp_self.user_id = $2
     JOIN users uc ON uc.id = c.caller_id
     LEFT JOIN users ur ON ur.id = c.receiver_id
     WHERE c.conversation_id = $1
       AND cp_self.is_hidden = FALSE
       AND (cp_self.history_cleared_at IS NULL OR c.created_at > cp_self.history_cleared_at)
     ORDER BY c.created_at DESC
     LIMIT $3 OFFSET $4`,
    [conversationId, currentUserId, limit, offset]
  );

  return {
    items: result.rows.map(mapCallRow),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function terminateActiveCallBetweenUsers(
  userA: string,
  userB: string
): Promise<CallRecord | null> {
  const callId = activeCallByUser.get(userA);
  if (!callId) {
    return null;
  }

  const session = activeCallsById.get(callId);
  if (
    !session ||
    !((session.callerId === userA && session.receiverId === userB) ||
      (session.callerId === userB && session.receiverId === userA))
  ) {
    return null;
  }

  const nextStatus = session.status === "accepted" ? "completed" : "cancelled";
  const result = await finalizeCall(callId, null, nextStatus);
  return result?.call ?? null;
}


export function markCallDeliveredToRecipient(
  callId: string,
  userId: string,
  socketId: string
): { session: ActiveCallSession; newlyDelivered: boolean } | null {
  const session = activeCallsById.get(callId);
  if (!session || session.receiverId !== userId || session.status !== "ringing") {
    return null;
  }
  const newlyDelivered = !session.recipientDelivered;
  session.recipientDelivered = true;
  session.receiverSocketId = socketId;
  return { session, newlyDelivered };
}

export async function getPendingIncomingCallForUser(userId: string): Promise<{
  session: ActiveCallSession;
  call: CallRecord;
  caller: CallParticipantProfile;
} | null> {
  const session = getActiveCallForUser(userId);
  if (!session || session.receiverId !== userId || session.status !== "ringing") {
    return null;
  }

  const res = await query<CallRow>(`SELECT * FROM calls WHERE id = $1`, [
    session.id,
  ]);
  const row = res.rows[0];
  if (!row || row.status !== "ringing") {
    return null;
  }

  const caller: CallParticipantProfile = session.callerProfile ?? {
    id: session.callerId,
    name: "Callink User",
    username: "",
    avatarUrl: null,
  };
  const call = mapCallRow(row);
  call.caller = caller;
  call.receiver = session.receiverProfile;

  return { session, call, caller };
}

export async function getCallRecordForParticipant(
  callId: string,
  userId: string
): Promise<CallRecord | null> {
  const res = await query<CallRow>(`SELECT * FROM calls WHERE id = $1`, [callId]);
  const row = res.rows[0];
  if (!row) {
    return null;
  }
  if (row.caller_id !== userId && row.receiver_id !== userId) {
    throw new AppError(
      "You are not a participant of this call",
      403,
      "FORBIDDEN_CALL_ACTION"
    );
  }
  return mapCallRow(row);
}
