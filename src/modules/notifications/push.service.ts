import { query } from "../../config/database";

export type PushPlatform = "android" | "ios" | "web";

export interface PushNotificationMessage {
  title: string;
  body: string;
  data?: Record<string, unknown>;
  channelId?: string;
  priority?: "default" | "normal" | "high";
  categoryId?: string;
  imageUrl?: string;
  ttl?: number;
}

/**
 * Durable push delivery.
 *
 * Sends are never attempted inline from the request/socket path.
 * Instead, one row per (user, device token, message/dedupe-key) is
 * inserted into `push_delivery_jobs` (migration
 * 028_push_delivery_jobs.sql) and the in-process worker hands them to
 * the Expo push service. Provider/network failures keep the job
 * pending with exponential backoff, so a transient Expo/FCM outage
 * cannot lose a notification, and retries never duplicate: the unique
 * indexes make re-enqueue a no-op and a job leaves `pending` exactly
 * once per attempt.
 *
 * "sent" means the provider accepted the payload (Expo ticket ok),
 * not confirmed device delivery. Devices that are offline are covered
 * by FCM retention under the payload TTL; the queue covers failures
 * before provider acceptance.
 */

const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const EXPO_CHUNK_SIZE = 100;
const MAX_ATTEMPTS = 8;
const MAX_JOB_AGE_MS = 48 * 60 * 60 * 1000;
const CLAIM_STALE_MINUTES = 5;
const TERMINAL_RETENTION_DAYS = 7;

const PERMANENT_TICKET_ERRORS = new Set([
  "MessageTooBig",
  "InvalidCredentials",
  "MismatchedSenderId",
]);

type PushJobRow = {
  id: string;
  user_id: string;
  token: string;
  payload: Record<string, unknown>;
  attempts: number;
  created_at: string | Date;
};

type ExpoTicket =
  | { status: "ok"; id: string }
  | { status: "error"; message?: string; details?: { error?: string } };

export async function upsertDevicePushToken(
  userId: string,
  token: string,
  platform: PushPlatform
): Promise<void> {
  await query(
    `INSERT INTO device_push_tokens (user_id, token, platform, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (user_id, token) DO UPDATE
     SET platform = EXCLUDED.platform,
         updated_at = NOW()`,
    [userId, token, platform]
  );
}

export async function removeDevicePushToken(
  userId: string,
  token: string
): Promise<void> {
  await query(
    `DELETE FROM device_push_tokens
     WHERE user_id = $1 AND token = $2`,
    [userId, token]
  );
}

function isExpoPushToken(token: string): boolean {
  return (
    token.startsWith("ExponentPushToken[") || token.startsWith("ExpoPushToken[")
  );
}

/**
 * Resolve a recipient's push-relevant preferences from
 * `users.privacy_settings` (JSONB). Mirrors `normalizeUserSettings`
 * defaults in users.service.ts: anything absent/malformed defaults to
 * enabled, so missing settings never disable notifications. Pure and
 * per-recipient: one user's malformed settings cannot affect others.
 * Exported for regression tests.
 */
export function resolvePushPreferences(raw: unknown): {
  soundsEnabled: boolean;
  previewText: boolean;
} {
  const obj =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  return {
    soundsEnabled:
      typeof obj.soundsEnabled === "boolean" ? obj.soundsEnabled : true,
    previewText:
      typeof obj.previewText === "boolean" ? obj.previewText : true,
  };
}

/**
 * Structured, privacy-safe error logging for push failures. Context
 * must never contain device tokens, message content, or secrets —
 * ids and error names/messages only.
 */
function logPushFailure(
  scope: string,
  context: Record<string, unknown>,
  error: unknown
): void {
  const message = error instanceof Error ? error.message : String(error);
  console.error(
    JSON.stringify({ event: "push_delivery_failed", scope, ...context, error: message })
  );
}

function backoffSeconds(attempts: number): number {
  // attempts >= 1 (incremented at claim): 30s, 60s, 120s ... capped 1h.
  return Math.min(30 * 2 ** Math.max(0, attempts - 1), 3600);
}

function isJobExhausted(job: PushJobRow): boolean {
  if (job.attempts >= MAX_ATTEMPTS) return true;
  const created = new Date(job.created_at).getTime();
  return Number.isFinite(created) && Date.now() - created > MAX_JOB_AGE_MS;
}

type EnqueueJob = {
  userId: string;
  token: string;
  payload: Record<string, unknown>;
  messageId?: string | null;
  dedupeKey?: string | null;
};

/**
 * Persist delivery jobs. Idempotent: conflicting (user, token,
 * message/key) rows are skipped, so callers may safely re-enqueue.
 * Kicks the worker so delivery starts immediately in the common case.
 */
export async function enqueuePushJobs(jobs: EnqueueJob[]): Promise<number> {
  const valid = jobs.filter(
    (j) => j.userId && j.token && isExpoPushToken(j.token)
  );
  if (valid.length === 0) return 0;

  const values: unknown[] = [];
  const tuples: string[] = valid.map((job, i) => {
    const base = i * 5;
    values.push(
      job.userId,
      job.token,
      JSON.stringify(job.payload),
      job.messageId ?? null,
      job.dedupeKey ?? null
    );
    return `($${base + 1}, $${base + 2}, $${base + 3}::jsonb, $${base + 4}, $${base + 5})`;
  });

  const res = await query(
    `INSERT INTO push_delivery_jobs (user_id, token, payload, message_id, dedupe_key)
     VALUES ${tuples.join(", ")}
     ON CONFLICT DO NOTHING`,
    values
  );

  kickPushWorker();
  return res.rowCount ?? 0;
}

/**
 * Removes still-pending push delivery jobs for batched messages that were
 * deleted, expired, or discarded before being persisted to PostgreSQL.
 */
export async function cancelPendingMessagePushJobs(
  messageIds: string[]
): Promise<void> {
  if (messageIds.length === 0) return;
  const dedupeKeys = messageIds.map((id) => `message:${id}`);
  await query(
    `DELETE FROM push_delivery_jobs
     WHERE status = 'pending'
       AND dedupe_key = ANY($1::text[])`,
    [dedupeKeys]
  ).catch(() => {});
}

async function claimDueJobs(limit: number): Promise<PushJobRow[]> {
  // Recover claims orphaned by a crashed worker process.
  await query(
    `UPDATE push_delivery_jobs
     SET status = 'pending', next_attempt_at = NOW(), updated_at = NOW()
     WHERE status = 'sending'
       AND updated_at < NOW() - make_interval(mins => $1)`,
    [CLAIM_STALE_MINUTES]
  );

  const res = await query<PushJobRow>(
    `WITH claimed AS (
       SELECT id
       FROM push_delivery_jobs
       WHERE status = 'pending' AND next_attempt_at <= NOW()
       ORDER BY created_at ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     )
     UPDATE push_delivery_jobs j
     SET status = 'sending', attempts = j.attempts + 1, updated_at = NOW()
     FROM claimed
     WHERE j.id = claimed.id
     RETURNING j.id, j.user_id, j.token, j.payload, j.attempts, j.created_at`,
    [limit]
  );
  return res.rows;
}

async function markJobSent(jobId: string, ticketId: string): Promise<void> {
  await query(
    `UPDATE push_delivery_jobs
     SET status = 'sent', provider_ticket_id = $2, last_error = NULL, updated_at = NOW()
     WHERE id = $1`,
    [jobId, ticketId]
  ).catch(() => {});
}

async function markJobDead(jobId: string, error: string): Promise<void> {
  await query(
    `UPDATE push_delivery_jobs
     SET status = 'dead', last_error = $2, updated_at = NOW()
     WHERE id = $1`,
    [jobId, error.slice(0, 255)]
  ).catch(() => {});
}

async function scheduleJobRetry(job: PushJobRow, error: string): Promise<void> {
  if (isJobExhausted(job)) {
    await markJobDead(job.id, error);
    return;
  }
  const delaySeconds = backoffSeconds(job.attempts);
  await query(
    `UPDATE push_delivery_jobs
     SET status = 'pending', last_error = $2,
         next_attempt_at = NOW() + make_interval(secs => $3),
         updated_at = NOW()
     WHERE id = $1`,
    [job.id, error.slice(0, 255), delaySeconds]
  ).catch(() => {});
  scheduleRetryWakeup(Date.now() + delaySeconds * 1000);
}

export const EXPO_PUSH_TIMEOUT_MS = 10_000;

async function sendChunkToExpo(
  jobs: PushJobRow[]
): Promise<{ tickets: ExpoTicket[] | null; errorReason?: string }> {
  const payloads = jobs.map((job) => ({ to: job.token, ...job.payload }));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), EXPO_PUSH_TIMEOUT_MS);

  try {
    const response = await fetch(EXPO_PUSH_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payloads),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errorReason = `Expo push HTTP ${response.status}`;
      console.error("[Push] Expo push request returned non-OK status", {
        status: response.status,
        jobCount: jobs.length,
      });
      return { tickets: null, errorReason };
    }

    const result = (await response.json().catch(() => null)) as {
      data?: ExpoTicket[];
    } | null;
    if (!Array.isArray(result?.data)) {
      return { tickets: null, errorReason: "Expo push returned invalid JSON" };
    }
    return { tickets: result.data };
  } catch (error) {
    const isAbort =
      error instanceof Error && error.name === "AbortError";
    const errorReason = isAbort
      ? `Expo push request timed out after ${EXPO_PUSH_TIMEOUT_MS}ms`
      : error instanceof Error
        ? `Expo push network error: ${error.message}`
        : "Expo push network error";
    console.error("[Push] Expo push request failed", {
      timedOut: isAbort,
      jobCount: jobs.length,
      error: error instanceof Error ? error.message : String(error),
    });
    return { tickets: null, errorReason };
  } finally {
    clearTimeout(timeout);
  }
}

async function processClaimedJobs(jobs: PushJobRow[]): Promise<void> {
  const { tickets, errorReason } = await sendChunkToExpo(jobs);

  if (!tickets) {
    // Provider/network failure before acceptance: retry everything with
    // backoff (or dead-letter if exhausted). Nothing is lost.
    for (const job of jobs) {
      await scheduleJobRetry(job, errorReason || "Expo push request failed");
    }
    return;
  }

  for (let i = 0; i < jobs.length; i += 1) {
    const job = jobs[i];
    const ticket = tickets[i];

    if (ticket?.status === "ok") {
      await markJobSent(job.id, ticket.id);
      continue;
    }

    const code = ticket?.details?.error ?? "UnknownError";
    if (code === "DeviceNotRegistered") {
      // Provider-confirmed invalid token: remove it so it is never
      // targeted again, and dead-letter this job.
      await query("DELETE FROM device_push_tokens WHERE token = $1", [
        job.token,
      ]).catch(() => {});
      await markJobDead(job.id, code);
      continue;
    }

    if (PERMANENT_TICKET_ERRORS.has(code)) {
      await markJobDead(job.id, code);
      continue;
    }

    await scheduleJobRetry(job, code);
  }
}

async function cleanupTerminalJobs(): Promise<void> {
  await query(
    `DELETE FROM push_delivery_jobs
     WHERE id IN (
       SELECT id FROM push_delivery_jobs
       WHERE status IN ('sent', 'dead')
         AND updated_at < NOW() - make_interval(days => $1)
       LIMIT 1000
     )`,
    [TERMINAL_RETENTION_DAYS]
  ).catch(() => {});
}

let workerRunning = false;
let rerunRequested = false;
let workerStopping = false;
let retryTimer: NodeJS.Timeout | null = null;
let scheduledRetryAtMs: number | null = null;

function clearRetryTimer(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  scheduledRetryAtMs = null;
}

function scheduleRetryWakeup(nextAttemptAtMs: number): void {
  if (workerStopping) return;
  const delayMs = Math.max(0, nextAttemptAtMs - Date.now());
  if (delayMs >= workerIntervalMs()) {
    // 10-minute fallback poll will fire before or at this deadline.
    return;
  }
  if (
    retryTimer !== null &&
    scheduledRetryAtMs !== null &&
    scheduledRetryAtMs <= nextAttemptAtMs
  ) {
    // Keep the earlier scheduled retry timer.
    return;
  }
  clearRetryTimer();
  scheduledRetryAtMs = nextAttemptAtMs;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    scheduledRetryAtMs = null;
    if (!workerStopping) {
      void processPushDeliveryJobs();
    }
  }, delayMs);
  retryTimer.unref?.();
}

/**
 * Drain due jobs in Expo-sized chunks. Single-flight per process;
 * cross-process safety comes from FOR UPDATE SKIP LOCKED claims.
 * If kicked again while running, drains once more before exiting so
 * newly enqueued jobs do not wait for the 10-minute fallback poll.
 * Never throws.
 */
export async function processPushDeliveryJobs(): Promise<void> {
  if (workerRunning) {
    rerunRequested = true;
    return;
  }
  workerRunning = true;
  try {
    do {
      rerunRequested = false;
      for (;;) {
        const claimed = await claimDueJobs(EXPO_CHUNK_SIZE);
        if (claimed.length === 0) break;
        await processClaimedJobs(claimed);
        if (claimed.length < EXPO_CHUNK_SIZE) break;
      }
      await cleanupTerminalJobs();
    } while (rerunRequested && !workerStopping);
  } catch (error) {
    console.error("Push delivery worker failed:", error);
  } finally {
    workerRunning = false;
  }
}

function kickPushWorker(): void {
  workerStopping = false;
  void processPushDeliveryJobs();
}

export const PUSH_DELIVERY_FALLBACK_INTERVAL_MS = 10 * 60 * 1000;

function workerIntervalMs(): number {
  const raw = Number.parseInt(process.env.PUSH_DELIVERY_INTERVAL_MS ?? "", 10);
  if (!Number.isFinite(raw)) return PUSH_DELIVERY_FALLBACK_INTERVAL_MS;
  return Math.max(5000, raw);
}

let workerTimer: NodeJS.Timeout | null = null;

export function startPushDeliveryWorker(): void {
  if (workerTimer) return;
  workerStopping = false;
  const intervalMs = workerIntervalMs();
  workerTimer = setInterval(() => {
    void processPushDeliveryJobs();
  }, intervalMs);
  workerTimer.unref?.();
  // Drain anything queued while the server was down.
  void processPushDeliveryJobs();
  console.log(
    `Push delivery worker scheduled every ${intervalMs}ms (batch ${EXPO_CHUNK_SIZE})`
  );
}

export function stopPushDeliveryWorker(): void {
  workerStopping = true;
  rerunRequested = false;
  clearRetryTimer();
  if (workerTimer) {
    clearInterval(workerTimer);
    workerTimer = null;
  }
}

export async function sendPushToUsers(
  userIds: string[],
  notification: PushNotificationMessage,
  options?: {
    conversationId?: string;
    excludeMuted?: boolean;
    dedupeKey?: string;
    /** Send pure data-only high-priority payloads to Android tokens so FCM invokes onMessageReceived in background/killed state. */
    androidDataOnly?: boolean;
    /** Restrict delivery to Android tokens only (e.g. silent call cancellation signals). */
    androidOnly?: boolean;
  }
): Promise<void> {
  if (userIds.length === 0) return;

  try {
    let targetTokens: Array<{
      token: string;
      user_id: string;
      platform?: PushPlatform;
    }> = [];

    if (options?.conversationId && options.excludeMuted) {
      const res = await query<{
        token: string;
        user_id: string;
        platform?: PushPlatform;
      }>(
        `SELECT DISTINCT dpt.token, dpt.user_id, dpt.platform
         FROM device_push_tokens dpt
         JOIN conversation_participants cp
           ON cp.user_id = dpt.user_id AND cp.conversation_id = $2
         WHERE dpt.user_id = ANY($1::uuid[])
           AND cp.is_muted = FALSE
           AND cp.is_hidden = FALSE`,
        [userIds, options.conversationId]
      );
      targetTokens = res.rows;
    } else {
      const res = await query<{
        token: string;
        user_id: string;
        platform?: PushPlatform;
      }>(
        `SELECT DISTINCT token, user_id, platform
         FROM device_push_tokens
         WHERE user_id = ANY($1::uuid[])`,
        [userIds]
      );
      targetTokens = res.rows;
    }

    const jobs: EnqueueJob[] = [];
    for (const row of targetTokens) {
      const isAndroid = row.platform === "android";
      if (options?.androidOnly && !isAndroid) {
        continue;
      }

      const payload: Record<string, unknown> =
        options?.androidDataOnly && isAndroid
          ? {
              data: notification.data ?? {},
              priority: notification.priority ?? "high",
              ...(typeof notification.ttl === "number"
                ? { ttl: notification.ttl }
                : {}),
            }
          : {
              sound: "default",
              title: notification.title,
              body: notification.body,
              data: notification.data ?? {},
              channelId: notification.channelId ?? "messages_v2",
              priority: notification.priority ?? "high",
              ...(notification.categoryId
                ? { categoryId: notification.categoryId }
                : {}),
              ...(notification.imageUrl
                ? { imageUrl: notification.imageUrl }
                : {}),
              ...(typeof notification.ttl === "number"
                ? { ttl: notification.ttl }
                : {}),
            };

      jobs.push({
        userId: row.user_id,
        token: row.token,
        payload,
        dedupeKey: options?.dedupeKey ?? null,
      });
    }

    if (jobs.length === 0) return;

    await enqueuePushJobs(jobs);
  } catch (error) {
    // Non-fatal: push delivery must never break messaging or calling,
    // but failures must be visible (structured log, no tokens/PII).
    logPushFailure(
      "generic",
      { userIdsCount: userIds.length, dedupeKey: options?.dedupeKey ?? null },
      error
    );
  }
}

export async function sendCallEndedPushToUsers(
  userIds: string[],
  input: {
    callId: string;
    conversationId: string;
    reason: string;
  }
): Promise<void> {
  await sendPushToUsers(
    userIds,
    {
      title: "",
      body: "",
      data: {
        type: "call_ended",
        callId: input.callId,
        conversationId: input.conversationId,
        reason: input.reason,
      },
      priority: "high",
      ttl: 30,
    },
    {
      androidOnly: true,
      androidDataOnly: true,
      dedupeKey: `call:${input.callId}:ended`,
    }
  );
}

export async function sendMessagePushNotification(input: {
  conversationId: string;
  senderId: string;
  messageId: string;
  messageType: string;
  content: string;
  isEncrypted?: boolean;
  deferMessageFk?: boolean;
}): Promise<void> {
  try {
    const [senderRes, convRes, recipientsRes] = await Promise.all([
      query<{ name: string; avatar_url: string | null }>(
        "SELECT name, avatar_url FROM users WHERE id = $1",
        [input.senderId]
      ),
      query<{ type: string; name: string }>(
        "SELECT type, name FROM conversations WHERE id = $1",
        [input.conversationId]
      ),
      query<{
        token: string;
        user_id: string;
        privacy_settings: unknown;
      }>(
        // Preferences live on users.privacy_settings (JSONB) — there is
        // no user_settings table. JOIN (not LEFT JOIN) users so every
        // token row carries its owner's settings; resolvePushPreferences
        // applies defaults per recipient.
        `SELECT DISTINCT ON (dpt.token)
           dpt.token,
           dpt.user_id,
           u.privacy_settings
         FROM device_push_tokens dpt
         JOIN conversation_participants cp
           ON cp.user_id = dpt.user_id AND cp.conversation_id = $1
         JOIN users u
           ON u.id = dpt.user_id
         WHERE dpt.user_id != $2
           AND cp.is_muted = FALSE
           AND cp.is_hidden = FALSE`,
        [input.conversationId, input.senderId]
      ),
    ]);

    const validRows = recipientsRes.rows.filter((r) => isExpoPushToken(r.token));
    if (validRows.length === 0) return;

    const senderName = senderRes.rows[0]?.name?.trim() || "Someone";
    const senderAvatarUrl = senderRes.rows[0]?.avatar_url?.trim() || null;
    const conv = convRes.rows[0];
    const isGroup = conv?.type === "group";
    const title = isGroup ? conv?.name?.trim() || "Group" : senderName;

    const mediaFallback =
      input.messageType === "image"
        ? "Sent a photo"
        : input.messageType === "voice"
          ? "Sent a voice message"
          : input.messageType === "file"
            ? "Sent a file"
            : input.isEncrypted
              ? "New encrypted message"
              : input.content.trim().slice(0, 120) || "New message";

    const jobs: EnqueueJob[] = validRows.map((row) => {
      const prefs = resolvePushPreferences(row.privacy_settings);
      const baseBody = prefs.previewText ? mediaFallback : "New message";
      const body = isGroup ? `${senderName}: ${baseBody}` : baseBody;

      return {
        userId: row.user_id,
        token: row.token,
        messageId: input.deferMessageFk ? null : input.messageId,
        dedupeKey: input.deferMessageFk ? `message:${input.messageId}` : null,
        payload: {
          ...(prefs.soundsEnabled ? { sound: "default" } : {}),
          title,
          body,
          data: {
            type: "message",
            conversationId: input.conversationId,
            messageId: input.messageId,
          },
          // Versioned channels (v2) carry sound configured at creation;
          // Android channels are immutable, so the original soundless
          // 'messages' channel can never be fixed in place. Users with
          // soundsEnabled=false go to the silent sibling channel —
          // channel sound overrides the payload sound field on Android.
          channelId: prefs.soundsEnabled ? "messages_v2" : "messages_v2_silent",
          priority: "high",
          categoryId: "message",
          // Retain on FCM for up to 24h while the device is offline so
          // connectivity returning delivers the notification without
          // the recipient opening the app.
          ttl: 86400,
          ...(senderAvatarUrl ? { imageUrl: senderAvatarUrl } : {}),
          collapseId: input.conversationId,
          threadId: input.conversationId,
        },
      };
    });

    await enqueuePushJobs(jobs);
  } catch (error) {
    // Non-fatal: push delivery must never break messaging. Log
    // structured context (ids only — never tokens or content) so an
    // enqueue failure like a missing relation is immediately visible.
    logPushFailure(
      "message",
      { conversationId: input.conversationId, messageId: input.messageId },
      error
    );
  }
}
