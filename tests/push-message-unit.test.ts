import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cancelPendingMessagePushJobs,
  processPushDeliveryJobs,
  resolvePushPreferences,
  sendMessagePushNotification,
} from "../src/modules/notifications/push.service";

/**
 * Regression tests for the production push failures:
 *  1. sendMessagePushNotification queried a nonexistent `user_settings`
 *     table, threw, was swallowed, and never enqueued a job. Settings
 *     actually live in `users.privacy_settings` JSONB.
 *  2. Channel IDs must be the versioned sound-enabled channels.
 *  3. Worker ticket handling: DeviceNotRegistered cleanup, permanent
 *     dead-letter, transient retry with backoff.
 *
 * The database module is mocked (house style: SQL-shape dispatch).
 * The mock simulates the push_delivery_jobs unique indexes so
 * duplicate-enqueue behavior is exercised honestly.
 */

type RecipientRow = {
  token: string;
  user_id: string;
  privacy_settings: unknown;
};

type CapturedJob = {
  userId: string;
  token: string;
  payload: Record<string, unknown>;
  messageId: string | null;
  dedupeKey: string | null;
};

let recipientRows: RecipientRow[] = [];
let conversationRow = { type: "private", name: "" };
let insertedJobs: CapturedJob[] = [];
let insertedKeys = new Set<string>();
let deletedTokens: string[] = [];
let jobUpdates: Array<{ sql: string; params: unknown[] }> = [];
let claimBatches: Array<Array<Record<string, unknown>>> = [];
let uniqueCounter = 0;

function resetState(): void {
  recipientRows = [];
  conversationRow = { type: "private", name: "" };
  insertedJobs = [];
  insertedKeys = new Set();
  deletedTokens = [];
  jobUpdates = [];
  claimBatches = [];
}

vi.mock("../src/config/database", () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized.startsWith("INSERT INTO push_delivery_jobs")) {
      let inserted = 0;
      for (let i = 0; i < params.length; i += 5) {
        const [userId, token, payloadJson, messageId, dedupeKey] =
          params.slice(i, i + 5) as [
            string,
            string,
            string,
            string | null,
            string | null,
          ];
        const key = messageId
          ? `${userId}|${token}|msg|${messageId}`
          : dedupeKey
            ? `${userId}|${token}|key|${dedupeKey}`
            : `unique|${(uniqueCounter += 1)}`;
        if (insertedKeys.has(key)) continue; // ON CONFLICT DO NOTHING
        insertedKeys.add(key);
        insertedJobs.push({
          userId,
          token,
          payload: JSON.parse(payloadJson) as Record<string, unknown>,
          messageId,
          dedupeKey,
        });
        inserted += 1;
      }
      return { rows: [], rowCount: inserted };
    }

    if (
      normalized.includes("privacy_settings") &&
      normalized.includes("device_push_tokens")
    ) {
      return { rows: recipientRows };
    }

    if (normalized.includes("SELECT name, avatar_url FROM users")) {
      return { rows: [{ name: "Sender", avatar_url: null }] };
    }

    if (normalized.includes("SELECT type, name FROM conversations")) {
      return { rows: [conversationRow] };
    }

    if (
      normalized.includes("FROM device_push_tokens") &&
      normalized.includes("user_id = ANY")
    ) {
      return {
        rows: recipientRows.map((r) => ({ token: r.token, user_id: r.user_id })),
      };
    }

    if (normalized.includes("WITH claimed")) {
      return { rows: claimBatches.shift() ?? [] };
    }

    if (normalized.startsWith("DELETE FROM device_push_tokens")) {
      deletedTokens.push(String(params[0]));
      return { rows: [], rowCount: 1 };
    }

    if (normalized.startsWith("UPDATE push_delivery_jobs")) {
      jobUpdates.push({ sql: normalized, params });
      return { rows: [], rowCount: 1 };
    }

    if (normalized.startsWith("DELETE FROM push_delivery_jobs")) {
      jobUpdates.push({ sql: normalized, params });
      return { rows: [], rowCount: 0 };
    }

    return { rows: [], rowCount: 0 };
  }),
}));

const SENDER = "11111111-1111-1111-1111-111111111111";
const CONV = "22222222-2222-2222-2222-222222222222";
const MSG = "33333333-3333-3333-3333-333333333333";

function sendText(overrides: Partial<Parameters<typeof sendMessagePushNotification>[0]> = {}) {
  return sendMessagePushNotification({
    conversationId: CONV,
    senderId: SENDER,
    messageId: MSG,
    messageType: "text",
    content: "hello there",
    isEncrypted: false,
    ...overrides,
  });
}

beforeEach(() => {
  resetState();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("resolvePushPreferences", () => {
  it("defaults to enabled for missing/null/malformed settings", () => {
    for (const raw of [null, undefined, "garbage", 42, [], {}]) {
      expect(resolvePushPreferences(raw)).toEqual({
        soundsEnabled: true,
        previewText: true,
      });
    }
  });

  it("respects explicit false values and ignores non-boolean junk", () => {
    expect(
      resolvePushPreferences({ soundsEnabled: false, previewText: false })
    ).toEqual({ soundsEnabled: false, previewText: false });
    expect(
      resolvePushPreferences({ soundsEnabled: "no", previewText: 0 })
    ).toEqual({ soundsEnabled: true, previewText: true });
  });
});

describe("sendMessagePushNotification enqueue (privacy_settings regression)", () => {
  it("inserts a job for a valid recipient token with sound-enabled v2 channel", async () => {
    recipientRows = [
      {
        token: "ExponentPushToken[abc]",
        user_id: "user-a",
        privacy_settings: { soundsEnabled: true, previewText: true },
      },
    ];

    await sendText();

    expect(insertedJobs).toHaveLength(1);
    expect(insertedJobs[0].userId).toBe("user-a");
    expect(insertedJobs[0].messageId).toBe(MSG);
    expect(insertedJobs[0].payload.channelId).toBe("messages_v2");
    expect(insertedJobs[0].payload.sound).toBe("default");
    expect(insertedJobs[0].payload.body).toBe("New encrypted message");
    expect(insertedJobs[0].payload.ttl).toBe(86400);
  });

  it("defers message_id FK using dedupe_key when deferMessageFk=true and cancels pending jobs cleanly", async () => {
    recipientRows = [
      {
        token: "ExponentPushToken[abc]",
        user_id: "user-a",
        privacy_settings: null,
      },
    ];

    await sendText({ deferMessageFk: true });
    expect(insertedJobs).toHaveLength(1);
    expect(insertedJobs[0].messageId).toBeNull();
    expect(insertedJobs[0].dedupeKey).toBe(`message:${MSG}`);

    await cancelPendingMessagePushJobs([MSG]);
    expect(
      jobUpdates.some(
        (u) =>
          u.sql.includes("DELETE FROM push_delivery_jobs") &&
          Array.isArray(u.params[0]) &&
          u.params[0].includes(`message:${MSG}`)
      )
    ).toBe(true);
  });

  it("missing/null privacy_settings does not crash and keeps defaults", async () => {
    recipientRows = [
      { token: "ExponentPushToken[a]", user_id: "user-a", privacy_settings: null },
      { token: "ExponentPushToken[b]", user_id: "user-b", privacy_settings: undefined },
    ];

    await sendText();

    expect(insertedJobs).toHaveLength(2);
    for (const job of insertedJobs) {
      expect(job.payload.sound).toBe("default");
      expect(job.payload.body).toBe("New encrypted message");
    }
  });

  it("respects disabled sound and preview preferences per recipient", async () => {
    recipientRows = [
      {
        token: "ExponentPushToken[a]",
        user_id: "user-a",
        privacy_settings: { soundsEnabled: false, previewText: false },
      },
    ];

    await sendText();

    expect(insertedJobs).toHaveLength(1);
    expect(insertedJobs[0].payload).not.toHaveProperty("sound");
    expect(insertedJobs[0].payload.channelId).toBe("messages_v2_silent");
    expect(insertedJobs[0].payload.body).toBe("New message");
  });

  it("handles multiple recipients independently, including malformed settings", async () => {
    recipientRows = [
      {
        token: "ExponentPushToken[a]",
        user_id: "user-a",
        privacy_settings: { soundsEnabled: false, previewText: false },
      },
      { token: "ExponentPushToken[b]", user_id: "user-b", privacy_settings: null },
      { token: "ExponentPushToken[c]", user_id: "user-c", privacy_settings: "junk" },
    ];

    await sendText();

    expect(insertedJobs).toHaveLength(3);
    const byUser = new Map(insertedJobs.map((j) => [j.userId, j]));
    expect(byUser.get("user-a")?.payload).not.toHaveProperty("sound");
    expect(byUser.get("user-a")?.payload.channelId).toBe("messages_v2_silent");
    expect(byUser.get("user-a")?.payload.body).toBe("New message");
    expect(byUser.get("user-b")?.payload.sound).toBe("default");
    expect(byUser.get("user-b")?.payload.body).toBe("New encrypted message");
    expect(byUser.get("user-c")?.payload.sound).toBe("default");
    expect(byUser.get("user-c")?.payload.body).toBe("New encrypted message");
  });

  it("does not create duplicate jobs for a duplicate message send", async () => {
    recipientRows = [
      { token: "ExponentPushToken[a]", user_id: "user-a", privacy_settings: null },
    ];

    await sendText();
    await sendText();

    expect(insertedJobs).toHaveLength(1);
  });

  it("uses privacy-preserving fallback for encrypted messages", async () => {
    recipientRows = [
      { token: "ExponentPushToken[a]", user_id: "user-a", privacy_settings: null },
    ];

    await sendText({ isEncrypted: true, content: "ciphertext-blob" });

    expect(insertedJobs).toHaveLength(1);
    expect(insertedJobs[0].payload.body).toBe("New encrypted message");
  });

  it("uses group title and sender prefix for group conversations", async () => {
    conversationRow = { type: "group", name: "Team Chat" };
    recipientRows = [
      { token: "ExponentPushToken[a]", user_id: "user-a", privacy_settings: null },
    ];

    await sendText();

    expect(insertedJobs[0].payload.title).toBe("Team Chat");
    expect(insertedJobs[0].payload.body).toBe("Sender: New encrypted message");
  });

  it("logs a structured error instead of silently swallowing enqueue failures", async () => {
    const { query } = await import("../src/config/database");
    vi.mocked(query).mockImplementationOnce(async () => {
      throw new Error('relation "push_delivery_jobs" does not exist');
    });

    recipientRows = [
      { token: "ExponentPushToken[a]", user_id: "user-a", privacy_settings: null },
    ];

    await expect(sendText()).resolves.toBeUndefined();

    const logged = vi
      .mocked(console.error)
      .mock.calls.map((c) => String(c[0]))
      .join("\n");
    expect(logged).toContain('"event":"push_delivery_failed"');
    expect(logged).toContain(MSG);
    // No token material in logs.
    expect(logged).not.toContain("ExponentPushToken");
  });
});

describe("push worker ticket handling", () => {
  const jobRow = (overrides: Record<string, unknown> = {}) => ({
    id: "job-1",
    user_id: "user-a",
    token: "ExponentPushToken[x]",
    payload: { title: "t", body: "b", channelId: "messages_v2" },
    attempts: 1,
    created_at: new Date().toISOString(),
    ...overrides,
  });

  it("deletes the token and dead-letters on DeviceNotRegistered", async () => {
    claimBatches = [[jobRow()]];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          data: [
            {
              status: "error",
              message: "gone",
              details: { error: "DeviceNotRegistered" },
            },
          ],
        }),
      }))
    );

    await processPushDeliveryJobs();

    expect(deletedTokens).toEqual(["ExponentPushToken[x]"]);
    expect(
      jobUpdates.some(
        (u) => u.sql.includes("status = 'dead'") && u.params.includes("DeviceNotRegistered")
      )
    ).toBe(true);
  });

  it("dead-letters InvalidCredentials without deleting the token or retrying", async () => {
    claimBatches = [[jobRow()]];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          data: [
            {
              status: "error",
              message: "bad credentials",
              details: { error: "InvalidCredentials" },
            },
          ],
        }),
      }))
    );

    await processPushDeliveryJobs();

    expect(deletedTokens).toEqual([]);
    expect(
      jobUpdates.some(
        (u) => u.sql.includes("status = 'dead'") && u.params.includes("InvalidCredentials")
      )
    ).toBe(true);
    // No retry scheduled for this job (the stale-claim recovery update
    // also sets status='pending' but has no make_interval backoff).
    expect(
      jobUpdates.some(
        (u) =>
          u.sql.includes("make_interval(secs") && u.params.includes("job-1")
      )
    ).toBe(false);
  });

  it("schedules exponential-backoff retry on transient provider failure", async () => {
    claimBatches = [[jobRow()]];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network unreachable");
      })
    );

    await processPushDeliveryJobs();

    // The retry update carries the backoff via make_interval(secs => $3)
    // (distinct from the stale-claim recovery update).
    const retry = jobUpdates.find(
      (u) =>
        u.sql.includes("status = 'pending'") &&
        u.sql.includes("make_interval(secs => $3)")
    );
    expect(retry).toBeDefined();
    // attempts=1 -> 30s first backoff.
    expect(retry?.params).toContain(30);
  });

  it("marks the job sent with the provider ticket id on ticket ok", async () => {
    claimBatches = [[jobRow()]];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ data: [{ status: "ok", id: "ticket-123" }] }),
      }))
    );

    await processPushDeliveryJobs();

    expect(
      jobUpdates.some(
        (u) =>
          u.sql.includes("status = 'sent'") && u.params.includes("ticket-123")
      )
    ).toBe(true);
  });
});
