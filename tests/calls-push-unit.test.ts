import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  sendCallEndedPushToUsers,
  sendPushToUsers,
} from "../src/modules/notifications/push.service";
import { rejectCallHandler } from "../src/modules/calls/calls.controller";

type TokenRow = {
  token: string;
  user_id: string;
  platform: "android" | "ios" | "web";
};

type CapturedJob = {
  userId: string;
  token: string;
  payload: Record<string, unknown>;
  dedupeKey: string | null;
};

let tokenRows: TokenRow[] = [];
let insertedJobs: CapturedJob[] = [];
let insertedKeys = new Set<string>();
const emittedSocketEvents: Array<{ room: string; event: string; payload: unknown }> = [];
const mockFinalizeCall = vi.fn();
const mockGetCallRecordForParticipant = vi.fn();

vi.mock("../src/config/database", () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();
    if (normalized.includes("FROM device_push_tokens")) {
      return { rows: tokenRows };
    }
    if (normalized.startsWith("INSERT INTO push_delivery_jobs")) {
      let count = 0;
      for (let i = 0; i < params.length; i += 5) {
        const [userId, token, payloadJson, messageId, dedupeKey] = params.slice(
          i,
          i + 5
        ) as [string, string, string, string | null, string | null];
        const key = `${userId}|${token}|${dedupeKey ?? messageId ?? Math.random()}`;
        if (insertedKeys.has(key)) continue;
        insertedKeys.add(key);
        insertedJobs.push({
          userId,
          token,
          payload: JSON.parse(payloadJson) as Record<string, unknown>,
          dedupeKey,
        });
        count += 1;
      }
      return { rows: [], rowCount: count };
    }
    return { rows: [], rowCount: 0 };
  }),
}));

vi.mock("../src/modules/calls/calls.service", () => ({
  finalizeCall: (...args: unknown[]) => mockFinalizeCall(...args),
  getCallRecordForParticipant: (...args: unknown[]) =>
    mockGetCallRecordForParticipant(...args),
  getActiveCallForUser: vi.fn(),
  getConversationCalls: vi.fn(),
  getIceServers: vi.fn(),
}));

vi.mock("../src/sockets/io", () => ({
  getSocketIO: () => ({
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => {
        emittedSocketEvents.push({ room, event, payload });
      },
    }),
  }),
}));

describe("incoming call push payloads and HTTP call rejection", () => {
  beforeEach(() => {
    tokenRows = [];
    insertedJobs = [];
    insertedKeys = new Set();
    emittedSocketEvents.length = 0;
    mockFinalizeCall.mockReset();
    mockGetCallRecordForParticipant.mockReset();
  });

  it("sends high-priority data-only payloads to Android and notification+data payloads to iOS for incoming calls", async () => {
    tokenRows = [
      {
        token: "ExponentPushToken[android-1]",
        user_id: "receiver-1",
        platform: "android",
      },
      {
        token: "ExponentPushToken[ios-1]",
        user_id: "receiver-1",
        platform: "ios",
      },
    ];

    await sendPushToUsers(
      ["receiver-1"],
      {
        title: "Incoming video call",
        body: "Alice is calling you on QMeet",
        data: {
          type: "incoming_call",
          callId: "call-1",
          conversationId: "conv-1",
          callType: "video",
          callerId: "caller-1",
          callerName: "Alice",
          callerUsername: "alice",
          callerAvatarUrl: "https://cdn.example.com/a.jpg",
        },
        channelId: "calls_v2",
        priority: "high",
        categoryId: "incoming_call",
        imageUrl: "https://cdn.example.com/a.jpg",
        ttl: 45,
      },
      {
        dedupeKey: "call:call-1:incoming",
        androidDataOnly: true,
      }
    );

    expect(insertedJobs).toHaveLength(2);
    const androidJob = insertedJobs.find(
      (j) => j.token === "ExponentPushToken[android-1]"
    );
    const iosJob = insertedJobs.find(
      (j) => j.token === "ExponentPushToken[ios-1]"
    );

    expect(androidJob?.payload).toEqual({
      data: {
        type: "incoming_call",
        callId: "call-1",
        conversationId: "conv-1",
        callType: "video",
        callerId: "caller-1",
        callerName: "Alice",
        callerUsername: "alice",
        callerAvatarUrl: "https://cdn.example.com/a.jpg",
      },
      priority: "high",
      ttl: 45,
    });
    expect(androidJob?.payload).not.toHaveProperty("title");
    expect(androidJob?.payload).not.toHaveProperty("body");
    expect(androidJob?.payload).not.toHaveProperty("sound");
    expect(androidJob?.payload).not.toHaveProperty("channelId");

    expect(iosJob?.payload).toMatchObject({
      title: "Incoming video call",
      body: "Alice is calling you on QMeet",
      sound: "default",
      categoryId: "incoming_call",
      priority: "high",
      ttl: 45,
    });
  });

  it("sends silent call_ended data-only pushes exclusively to Android tokens", async () => {
    tokenRows = [
      {
        token: "ExponentPushToken[android-1]",
        user_id: "receiver-1",
        platform: "android",
      },
      {
        token: "ExponentPushToken[ios-1]",
        user_id: "receiver-1",
        platform: "ios",
      },
    ];

    await sendCallEndedPushToUsers(["receiver-1"], {
      callId: "call-2",
      conversationId: "conv-1",
      reason: "cancelled",
    });

    expect(insertedJobs).toHaveLength(1);
    expect(insertedJobs[0].token).toBe("ExponentPushToken[android-1]");
    expect(insertedJobs[0].payload).toEqual({
      data: {
        type: "call_ended",
        callId: "call-2",
        conversationId: "conv-1",
        reason: "cancelled",
      },
      priority: "high",
      ttl: 30,
    });
    expect(insertedJobs[0].dedupeKey).toBe("call:call-2:ended");
  });

  it("rejectCallHandler finalizes active ringing call, emits call:rejected, and dismisses Android call notifications", async () => {
    tokenRows = [
      {
        token: "ExponentPushToken[android-1]",
        user_id: "receiver-1",
        platform: "android",
      },
    ];

    const callRecord = {
      id: "11111111-1111-4111-8111-111111111111",
      conversationId: "conv-1",
      callerId: "caller-1",
      receiverId: "receiver-1",
      callType: "audio",
      status: "rejected",
    };

    mockFinalizeCall.mockResolvedValueOnce({
      session: {
        id: callRecord.id,
        conversationId: "conv-1",
        callerId: "caller-1",
        receiverId: "receiver-1",
      },
      call: callRecord,
    });

    const json = vi.fn();
    const status = vi.fn(() => ({ json }));
    const req = {
      params: { callId: callRecord.id },
      user: { id: "receiver-1", email: "b@example.com", role: "member" },
    } as never;
    const res = { status, json } as never;

    await new Promise<void>((resolve) => {
      rejectCallHandler(req, res, () => resolve());
      setImmediate(resolve);
    });

    expect(mockFinalizeCall).toHaveBeenCalledWith(
      callRecord.id,
      "receiver-1",
      "rejected"
    );
    expect(emittedSocketEvents).toEqual([
      {
        room: "user:caller-1",
        event: "call:rejected",
        payload: {
          callId: callRecord.id,
          conversationId: "conv-1",
          call: callRecord,
          rejectedBy: "receiver-1",
        },
      },
      {
        room: "user:receiver-1",
        event: "call:rejected",
        payload: {
          callId: callRecord.id,
          conversationId: "conv-1",
          call: callRecord,
          rejectedBy: "receiver-1",
        },
      },
    ]);
    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith({
      success: true,
      data: callRecord,
      alreadyEnded: false,
    });
  });

  it("rejectCallHandler safely handles calls already cancelled before reject arrives", async () => {
    const callId = "22222222-2222-4222-8222-222222222222";
    mockFinalizeCall.mockResolvedValueOnce(null);
    mockGetCallRecordForParticipant.mockResolvedValueOnce({
      id: callId,
      status: "cancelled",
    });

    const json = vi.fn();
    const status = vi.fn(() => ({ json }));
    const req = {
      params: { callId },
      user: { id: "receiver-1", email: "b@example.com", role: "member" },
    } as never;
    const res = { status, json } as never;

    await new Promise<void>((resolve) => {
      rejectCallHandler(req, res, () => resolve());
      setImmediate(resolve);
    });

    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith({
      success: true,
      data: { id: callId, status: "cancelled" },
      alreadyEnded: true,
    });
  });
});
