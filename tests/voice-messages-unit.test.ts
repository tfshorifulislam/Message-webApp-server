import { beforeEach, describe, expect, it, vi } from "vitest";

type StoredMessage = {
  id: string;
  conversation_id: string;
  sender_id: string;
  reply_to_id: string | null;
  content: string;
  message_type: "text" | "image" | "file" | "voice" | "system";
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
};

type StoredVoice = {
  id: string;
  message_id: string;
  conversation_id: string;
  sender_id: string;
  mime_type: string;
  byte_size: number;
  duration_ms: number;
  waveform: number[];
  audio_data: Buffer;
};

const conversations = new Map<
  string,
  { id: string; type: "private" | "group"; relationship_id: string | null; request_status: "pending" | "accepted" | "rejected"; request_initiator_id: string | null }
>();
const relationships = new Map<
  string,
  { id: string; status: "pending" | "accepted" | "blocked"; initiator_id: string; pending_message_count: number; pending_char_count: number }
>();
const participants = new Map<
  string,
  Array<{ user_id: string; role: "admin" | "member"; is_hidden: boolean; history_cleared_at: Date | null }>
>();
const messages: StoredMessage[] = [];
const voiceRows: StoredVoice[] = [];
const emittedEvents: Array<{ room: string; event: string; payload: unknown }> = [];

vi.mock("../src/config/database", () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (
      normalized.includes("FROM conversation_participants cp") &&
      normalized.includes("JOIN conversations c")
    ) {
      const [convId, userId] = params as [string, string];
      const conv = conversations.get(convId);
      const member = (participants.get(convId) ?? []).find((p) => p.user_id === userId);
      return { rows: conv && member ? [{ role: member.role, type: conv.type }] : [] };
    }

    if (normalized.includes("FROM voice_messages vm")) {
      const [voiceId, userId] = params as [string, string];
      const v = voiceRows.find((row) => row.id === voiceId);
      if (!v) return { rows: [] };
      const msg = messages.find((m) => m.id === v.message_id);
      const member = (participants.get(v.conversation_id) ?? []).find(
        (p) => p.user_id === userId
      );
      if (!msg || !member) return { rows: [] };
      return {
        rows: [
          {
            id: v.id,
            mime_type: v.mime_type,
            byte_size: v.byte_size,
            duration_ms: v.duration_ms,
            audio_data: v.audio_data,
            deleted_at: msg.deleted_at,
            is_hidden: member.is_hidden,
            history_cleared_at: member.history_cleared_at,
            message_created_at: msg.created_at,
          },
        ],
      };
    }

    if (normalized.startsWith("SELECT COUNT(*) AS total FROM messages m")) {
      const [convId] = params as [string];
      const count = messages.filter((m) => m.conversation_id === convId).length;
      return { rows: [{ total: String(count) }] };
    }

    if (normalized.includes("LEFT JOIN voice_messages vm ON vm.message_id = m.id")) {
      const [convId] = params as [string];
      const list = messages
        .filter((m) => m.conversation_id === convId)
        .map((m) => {
          const v = voiceRows.find((row) => row.message_id === m.id);
          return {
            ...m,
            voice_id: v?.id ?? null,
            voice_mime_type: v?.mime_type ?? null,
            voice_duration_ms: v?.duration_ms ?? null,
            voice_byte_size: v?.byte_size ?? null,
            voice_waveform: v?.waveform ?? null,
            aggregated_status: "sent",
          };
        });
      return { rows: list };
    }

    if (normalized.includes("FROM messages") && normalized.includes("WHERE id = $1")) {
      const msg = messages.find((m) => m.id === params[0]);
      return { rows: msg ? [{ ...msg }] : [] };
    }

    if (normalized.startsWith("SELECT message_type FROM messages WHERE id = $1")) {
      const msg = messages.find((m) => m.id === params[0]);
      return { rows: msg ? [{ message_type: msg.message_type }] : [] };
    }

    return { rows: [], rowCount: 0 };
  }),
  withTransaction: vi.fn(
    async (
      cb: (client: {
        query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount?: number }>;
      }) => Promise<unknown>
    ) => {
      const client = {
        query: async (sql: string, params: unknown[] = []) => {
          const normalized = sql.replace(/\s+/g, " ").trim();

          // authorizeConversation (combined authz + snapshot)
          if (normalized.includes("effective_status") && normalized.includes("JOIN conversation_participants cp")) {
            const [convId, userId] = params as [string, string];
            const conv = conversations.get(convId);
            const member = (participants.get(convId) ?? []).find((p) => p.user_id === userId);
            if (!conv || !member) return { rows: [] };
            const rel = conv.relationship_id ? relationships.get(conv.relationship_id) : undefined;
            const effectiveStatus = rel
              ? rel.status
              : conv.request_status === "rejected"
                ? "blocked"
                : conv.request_status;
            return {
              rows: [{
                role: member.role,
                type: conv.type,
                disappearing_ttl_seconds: (conv as any).disappearing_ttl_seconds ?? null,
                relationship_id: conv.relationship_id,
                request_status: conv.request_status,
                request_initiator_id: conv.request_initiator_id,
                effective_status: effectiveStatus,
              }],
            };
          }

          // merged unhide + recipients + conversation updated_at
          if (normalized.includes("recipient_ids") && normalized.includes("WITH unhidden")) {
            const [convId, senderId] = params as [string, string];
            return {
              rows: [{
                recipient_ids: (participants.get(convId) ?? [])
                  .filter((p) => p.user_id !== senderId)
                  .map((p) => p.user_id),
                unhidden_ids: [],
                _touched: true,
              }],
            };
          }

          if (normalized.includes("FROM conversations") && normalized.includes("FOR UPDATE")) {
            const conv = conversations.get(String(params[0]));
            return { rows: conv ? [conv] : [] };
          }
          if (normalized.includes("FROM user_relationships") && normalized.includes("FOR UPDATE")) {
            const rel = relationships.get(String(params[0]));
            return { rows: rel ? [rel] : [] };
          }
          if (normalized.startsWith("INSERT INTO messages")) {
            const id = `msg-${messages.length + 1}`;
            const now = new Date();
            const isVoice = normalized.includes("'voice'");
            const msg: StoredMessage = {
              id,
              conversation_id: String(params[0]),
              sender_id: String(params[1]),
              reply_to_id: (params[2] as string | null) ?? null,
              content: String(params[3]),
              message_type: isVoice ? "voice" : "text",
              created_at: now,
              updated_at: now,
              deleted_at: null,
            };
            messages.push(msg);
            return { rows: [{ ...msg, aggregated_status: "sent" }] };
          }
          if (normalized.startsWith("INSERT INTO voice_messages")) {
            const [messageId, conversationId, senderId, mimeType, byteSize, durationMs, waveformJson, audioData] = params as [
              string,
              string,
              string,
              string,
              number,
              number,
              string,
              Buffer,
            ];
            const id = `voice-${voiceRows.length + 1}`;
            const waveform = JSON.parse(waveformJson) as number[];
            voiceRows.push({
              id,
              message_id: messageId,
              conversation_id: conversationId,
              sender_id: senderId,
              mime_type: mimeType,
              byte_size: byteSize,
              duration_ms: durationMs,
              waveform,
              audio_data: audioData,
            });
            return {
              rows: [
                {
                  id,
                  mime_type: mimeType,
                  duration_ms: durationMs,
                  byte_size: byteSize,
                  waveform,
                },
              ],
            };
          }
          if (normalized.includes("WHERE conversation_id = $1 AND user_id != $2 AND is_hidden = TRUE")) {
            return { rows: [] };
          }
          if (normalized.includes("WHERE conversation_id = $1 AND user_id != $2")) {
            const [convId, senderId] = params as [string, string];
            return {
              rows: (participants.get(convId) ?? [])
                .filter((p) => p.user_id !== senderId)
                .map((p) => ({ user_id: p.user_id })),
            };
          }
          return { rows: [], rowCount: 1 };
        },
      };
      return cb(client);
    }
  ),
}));

vi.mock("../src/sockets/io", () => ({
  getSocketIO: () => ({
    to: (room: string) => ({
      emit: (event: string, payload: unknown) => {
        emittedEvents.push({ room, event, payload });
      },
    }),
    in: () => ({
      socketsJoin: () => {},
    }),
  }),
}));

vi.mock("../src/sockets/presence", () => ({
  isUserOnline: () => false,
}));

import {
  editMessage,
  getConversationMessages,
  getVoiceRecordingForUser,
  MAX_VOICE_MESSAGE_BYTES,
  normalizeVoiceMimeType,
  sendVoiceMessage,
} from "../src/modules/messages/messages.service";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const USER_OUTSIDER = "33333333-3333-4333-8333-333333333333";

describe("Voice Messaging Service (unit)", () => {
  beforeEach(() => {
    conversations.clear();
    relationships.clear();
    participants.clear();
    messages.length = 0;
    voiceRows.length = 0;
    emittedEvents.length = 0;

    relationships.set("rel-ab", {
      id: "rel-ab",
      status: "accepted",
      initiator_id: USER_A,
      pending_message_count: 0,
      pending_char_count: 0,
    });
    conversations.set("conv-ab", {
      id: "conv-ab",
      type: "private",
      relationship_id: "rel-ab",
      request_status: "accepted",
      request_initiator_id: USER_A,
    });
    participants.set("conv-ab", [
      { user_id: USER_A, role: "member", is_hidden: false, history_cleared_at: null },
      { user_id: USER_B, role: "member", is_hidden: false, history_cleared_at: null },
    ]);
  });

  it("normalizes desktop & mobile audio MIME types and rejects unsupported formats", () => {
    expect(normalizeVoiceMimeType("audio/webm;codecs=opus")).toBe("audio/webm");
    expect(normalizeVoiceMimeType("audio/mp4;codecs=mp4a.40.2")).toBe("audio/mp4");
    expect(normalizeVoiceMimeType("video/webm;codecs=vp8,opus")).toBe("audio/webm");
    expect(() => normalizeVoiceMimeType("application/javascript")).toThrowError();
  });

  it("rejects legacy unencrypted sendVoiceMessage while preserving historical voice playback and edit restrictions", async () => {
    const audioPayload = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    await expect(
      sendVoiceMessage("conv-ab", USER_A, {
        audioBuffer: audioPayload,
        mimeType: "audio/webm;codecs=opus",
        durationMs: 4200,
        waveform: [0.2, 0.7, 0.5],
      })
    ).rejects.toMatchObject({ statusCode: 410, code: "E2EE_REQUIRED" });

    // Seed historical voice message & verify backward-compatible participant playback
    const now = new Date();
    messages.push({
      id: "msg-voice-1",
      conversation_id: "conv-ab",
      sender_id: USER_A,
      reply_to_id: null,
      content: "Voice message",
      message_type: "voice",
      created_at: now,
      updated_at: now,
      deleted_at: null,
    });
    voiceRows.push({
      id: "voice-1",
      message_id: "msg-voice-1",
      conversation_id: "conv-ab",
      sender_id: USER_A,
      mime_type: "audio/webm",
      byte_size: 8,
      duration_ms: 4200,
      waveform: [0.2, 0.7, 0.5],
      audio_data: audioPayload,
    });

    const history = await getConversationMessages("conv-ab", USER_B, 1, 20);
    expect(history.items[0].voice?.id).toBe("voice-1");

    const fetchedByPeer = await getVoiceRecordingForUser("voice-1", USER_B);
    expect(fetchedByPeer.audioData.equals(audioPayload)).toBe(true);

    await expect(
      getVoiceRecordingForUser("voice-1", USER_OUTSIDER)
    ).rejects.toMatchObject({
      statusCode: 404,
      code: "VOICE_NOT_FOUND",
    });

    await expect(
      editMessage("msg-voice-1", USER_A, "[Encrypted message]", {
        isEncrypted: true,
        encryptionVersion: 1,
        senderDeviceId: 101,
        encryptedEnvelopes: [
          { recipientUserId: USER_B, recipientDeviceId: 201, type: 3, body: "enc" },
        ],
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: "VOICE_MESSAGE_NOT_EDITABLE",
    });

    messages[0].deleted_at = new Date();
    await expect(
      getVoiceRecordingForUser("voice-1", USER_B)
    ).rejects.toMatchObject({
      statusCode: 404,
      code: "VOICE_NOT_FOUND",
    });
  });

  it("rejects all unencrypted voice upload inputs with 410 E2EE_REQUIRED", async () => {
    await expect(
      sendVoiceMessage("conv-ab", USER_A, {
        audioBuffer: Buffer.alloc(0),
        mimeType: "audio/webm",
        durationMs: 1000,
      })
    ).rejects.toMatchObject({ statusCode: 410, code: "E2EE_REQUIRED" });

    await expect(
      sendVoiceMessage("conv-ab", USER_A, {
        audioBuffer: Buffer.alloc(MAX_VOICE_MESSAGE_BYTES + 1),
        mimeType: "audio/webm",
        durationMs: 1000,
      })
    ).rejects.toMatchObject({ statusCode: 410, code: "E2EE_REQUIRED" });

    relationships.get("rel-ab")!.status = "blocked";
    await expect(
      sendVoiceMessage("conv-ab", USER_B, {
        audioBuffer: Buffer.from([1, 2, 3]),
        mimeType: "audio/mp4",
        durationMs: 1500,
      })
    ).rejects.toMatchObject({ statusCode: 410, code: "E2EE_REQUIRED" });
  });
});
