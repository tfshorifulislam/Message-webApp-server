import { query } from "../../config/database";

export type PushPlatform = "android" | "ios" | "web";

export interface PushNotificationMessage {
  title: string;
  body: string;
  data?: Record<string, unknown>;
  channelId?: string;
  priority?: "default" | "normal" | "high";
}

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

export async function sendPushToUsers(
  userIds: string[],
  notification: PushNotificationMessage,
  options?: { conversationId?: string; excludeMuted?: boolean }
): Promise<void> {
  if (userIds.length === 0) return;

  try {
    let targetTokens: Array<{ token: string }> = [];

    if (options?.conversationId && options.excludeMuted) {
      const res = await query<{ token: string }>(
        `SELECT DISTINCT dpt.token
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
      const res = await query<{ token: string }>(
        `SELECT DISTINCT token
         FROM device_push_tokens
         WHERE user_id = ANY($1::uuid[])`,
        [userIds]
      );
      targetTokens = res.rows;
    }

    const expoTokens = targetTokens
      .map((r) => r.token)
      .filter(
        (token) =>
          token.startsWith("ExponentPushToken[") ||
          token.startsWith("ExpoPushToken[")
      );

    if (expoTokens.length === 0) return;

    const payloads = expoTokens.map((to) => ({
      to,
      sound: "default",
      title: notification.title,
      body: notification.body,
      data: notification.data ?? {},
      channelId: notification.channelId ?? "messages",
      priority: notification.priority ?? "high",
    }));

    await fetch("https://exp.host/--/api/v2/push/send", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payloads),
    });
  } catch {
    // Non-fatal: push delivery must never break messaging or calling
  }
}
