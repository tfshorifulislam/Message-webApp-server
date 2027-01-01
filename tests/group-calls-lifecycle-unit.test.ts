import { beforeEach, describe, expect, it, vi } from "vitest";

const mockQuery = vi.fn();
const mockGetActiveCallForUser = vi.fn();
const mockAssertConversationParticipant = vi.fn();
const mockGetUserConversationIds = vi.fn();
const mockCreateLiveKitRoomToken = vi.fn();
const mockDeleteLiveKitRoom = vi.fn();

vi.mock("../src/config/database", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
}));

vi.mock("../src/modules/calls/calls.service", () => ({
  getActiveCallForUser: (...args: unknown[]) =>
    mockGetActiveCallForUser(...args),
}));

vi.mock("../src/modules/conversations/conversations.service", () => ({
  assertConversationParticipant: (...args: unknown[]) =>
    mockAssertConversationParticipant(...args),
  getUserConversationIds: (...args: unknown[]) =>
    mockGetUserConversationIds(...args),
  registerConversationCleanupHook: vi.fn(),
}));

vi.mock("../src/modules/calls/livekit.service", () => ({
  assertLiveKitConfig: vi.fn(),
  buildGroupCallRoomName: (conversationId: string, callId: string) =>
    `room-${conversationId}-${callId}`,
  createLiveKitRoomToken: (...args: unknown[]) =>
    mockCreateLiveKitRoomToken(...args),
  deleteLiveKitRoom: (...args: unknown[]) => mockDeleteLiveKitRoom(...args),
}));

import {
  clearAllActiveGroupCallSessions,
  finalizeGroupCall,
  getActiveGroupCallById,
  getActiveGroupCallByConversation,
  getActiveGroupCallForUser,
  joinGroupCall,
  leaveGroupCall,
  startGroupCall,
} from "../src/modules/calls/group-calls.service";
import { AppError } from "../src/utils/app-error";

let callSequence = 0;

beforeEach(() => {
  vi.clearAllMocks();
  clearAllActiveGroupCallSessions();
  callSequence = 0;
  mockGetActiveCallForUser.mockReturnValue(undefined);
  mockAssertConversationParticipant.mockResolvedValue({ type: "group" });
  mockGetUserConversationIds.mockResolvedValue(["conv-1"]);
  mockDeleteLiveKitRoom.mockResolvedValue(undefined);
  mockCreateLiveKitRoomToken.mockImplementation(
    async (input: { userId: string }) => ({
      token: `token-${input.userId}`,
      livekitUrl: "wss://livekit.test",
    })
  );

  mockQuery.mockImplementation(
    async (sql: string, params: unknown[] = []) => {
      const text = sql.replace(/\s+/g, " ").trim();

      if (text.startsWith("SELECT name FROM conversations")) {
        return { rows: [{ name: "Engineering" }] };
      }
      if (text.includes("FROM conversation_participants cp")) {
        return {
          rows: [
            {
              id: "user-a",
              name: "User A",
              username: "usera",
              avatar_url: null,
            },
            {
              id: "user-b",
              name: "User B",
              username: "userb",
              avatar_url: null,
            },
          ],
        };
      }
      if (text.startsWith("INSERT INTO calls")) {
        callSequence += 1;
        const [conversationId, callerId, callType, startedAt] = params as [
          string,
          string,
          "audio" | "video",
          Date,
        ];
        return {
          rows: [
            {
              id: `call-${callSequence}`,
              conversation_id: conversationId,
              caller_id: callerId,
              receiver_id: null,
              call_type: callType,
              status: "accepted",
              is_group: true,
              started_at: startedAt,
              ended_at: null,
              duration_seconds: 0,
              created_at: startedAt,
            },
          ],
        };
      }
      if (text.startsWith("INSERT INTO call_participants")) {
        return { rows: [] };
      }
      if (text.startsWith("UPDATE call_participants")) {
        return { rows: [] };
      }
      if (text.startsWith("UPDATE calls SET status = 'failed'")) {
        return { rows: [] };
      }
      if (text.startsWith("UPDATE calls")) {
        const [status, endedAt, durationSeconds, id] = params as [
          string,
          Date,
          number,
          string,
        ];
        return {
          rows: [
            {
              id,
              conversation_id: "conv-1",
              caller_id: "user-a",
              receiver_id: null,
              call_type: "audio",
              status,
              is_group: true,
              started_at: new Date("2027-01-02T10:00:00.000Z"),
              ended_at: endedAt,
              duration_seconds: durationSeconds,
              created_at: new Date("2027-01-02T10:00:00.000Z"),
            },
          ],
        };
      }

      throw new Error(`Unexpected query in group call test: ${text}`);
    }
  );
});

describe("Group call lifecycle concurrency and cleanup", () => {
  it("allows only one concurrent start per conversation", async () => {
    const results = await Promise.allSettled([
      startGroupCall({
        conversationId: "conv-1",
        callerId: "user-a",
        callerSocketId: "socket-a",
        callType: "audio",
      }),
      startGroupCall({
        conversationId: "conv-1",
        callerId: "user-b",
        callerSocketId: "socket-b",
        callType: "audio",
      }),
    ]);

    const fulfilled = results.filter(
      (result) => result.status === "fulfilled"
    );
    const rejected = results.filter(
      (result) => result.status === "rejected"
    );

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      AppError
    );
    expect(getActiveGroupCallByConversation("conv-1")).toBeDefined();
  });

  it("keeps the session active when the final leave query fails so it can retry and finalize", async () => {
    const started = await startGroupCall({
      conversationId: "conv-1",
      callerId: "user-a",
      callerSocketId: "socket-a",
      callType: "audio",
    });
    const callId = started.session.id;

    mockQuery.mockImplementationOnce(async () => {
      throw new Error("database unavailable");
    });

    await expect(leaveGroupCall(callId, "user-a")).rejects.toThrow(
      "database unavailable"
    );

    const stillActive = getActiveGroupCallById(callId);
    expect(stillActive).toBeDefined();
    expect(stillActive?.participants.size).toBe(1);

    const retried = await leaveGroupCall(callId, "user-a");
    expect(retried?.endedCall?.status).toBe("completed");
    expect(getActiveGroupCallById(callId)).toBeUndefined();
    expect(getActiveGroupCallForUser("user-a")).toBeUndefined();
  });

  it("serializes join against host end so no stale participant association survives", async () => {
    const started = await startGroupCall({
      conversationId: "conv-1",
      callerId: "user-a",
      callerSocketId: "socket-a",
      callType: "audio",
    });
    const callId = started.session.id;

    let resolveToken!: (value: {
      token: string;
      livekitUrl: string;
    }) => void;
    let markTokenRequested!: () => void;
    const tokenRequested = new Promise<void>((resolve) => {
      markTokenRequested = resolve;
    });
    const tokenPending = new Promise<{ token: string; livekitUrl: string }>(
      (resolve) => {
        resolveToken = resolve;
      }
    );

    mockCreateLiveKitRoomToken.mockImplementation(
      async (input: { userId: string }) => {
        if (input.userId === "user-b") {
          markTokenRequested();
          return tokenPending;
        }
        return { token: `token-${input.userId}`, livekitUrl: "wss://livekit.test" };
      }
    );

    const joinPromise = joinGroupCall({
      callId,
      userId: "user-b",
      socketId: "socket-b",
    });
    await tokenRequested;

    const finalizePromise = finalizeGroupCall(callId, "user-a", "completed");
    resolveToken({ token: "token-user-b", livekitUrl: "wss://livekit.test" });

    const [joined, finalized] = await Promise.all([
      joinPromise,
      finalizePromise,
    ]);

    expect(joined.joinedParticipant.userId).toBe("user-b");
    expect(finalized?.call.status).toBe("completed");
    expect(getActiveGroupCallById(callId)).toBeUndefined();
    expect(getActiveGroupCallForUser("user-b")).toBeUndefined();

    const nextCall = await startGroupCall({
      conversationId: "conv-1",
      callerId: "user-b",
      callerSocketId: "socket-b2",
      callType: "audio",
    });
    expect(nextCall.session.callerId).toBe("user-b");
  });
});
