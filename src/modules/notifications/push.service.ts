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

    const expoTokens = Array.from(
      new Set(
        targetTokens
          .map((r) => r.token)
          .filter(
            (token) =>
              token.startsWith("ExponentPushToken[") ||
              token.startsWith("ExpoPushToken[")
          )
      )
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
      ...(notification.categoryId ? { categoryId: notification.categoryId } : {}),
      ...(notification.imageUrl ? { imageUrl: notification.imageUrl } : {}),
      ...(typeof notification.ttl === "number" ? { ttl: notification.ttl } : {}),
    }));

    await sendExpoPushPayloads(payloads, expoTokens);
  } catch {
    // Non-fatal: push delivery must never break messaging or calling
  }
}

async function sendExpoPushPayloads(
  payloads: Array<Record<string, unknown>>,
  tokens: string[]
): Promise<void> {
  const response = await fetch("https://exp.host/--/api/v2/push/send", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payloads),
  });

  if (!response.ok) return;
  const result = (await response.json().catch(() => null)) as {
    data?: Array<{ status?: string; details?: { error?: string } }>;
  } | null;

  if (!Array.isArray(result?.data)) return;
  const staleTokens: string[] = [];
  result.data.forEach((ticket, idx) => {
    if (
      ticket?.status === "error" &&
      ticket?.details?.error === "DeviceNotRegistered" &&
      tokens[idx]
    ) {
      staleTokens.push(tokens[idx]);
    }
  });

  if (staleTokens.length > 0) {
    await query(
      `DELETE FROM device_push_tokens WHERE token = ANY($1::text[])`,
      [staleTokens]
    ).catch(() => {});
  }
}

export async function sendMessagePushNotification(input: {
  conversationId: string;
  senderId: string;
  messageId: string;
  messageType: string;
  content: string;
  isEncrypted?: boolean;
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
        sounds_enabled: boolean | null;
        preview_text: boolean | null;
      }>(
        `SELECT DISTINCT ON (dpt.token)
           dpt.token,
           us.sounds_enabled,
           us.preview_text
         FROM device_push_tokens dpt
         JOIN conversation_participants cp
           ON cp.user_id = dpt.user_id AND cp.conversation_id = $1
         LEFT JOIN user_settings us
           ON us.user_id = dpt.user_id
         WHERE dpt.user_id != $2
           AND cp.is_muted = FALSE
           AND cp.is_hidden = FALSE`,
        [input.conversationId, input.senderId]
      ),
    ]);

    const validRows = recipientsRes.rows.filter(
      (r) =>
        r.token.startsWith("ExponentPushToken[") ||
        r.token.startsWith("ExpoPushToken[")
    );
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

    const payloads = validRows.map((row) => {
      const showPreview = row.preview_text !== false;
      const baseBody = showPreview ? mediaFallback : "New message";
      const body = isGroup ? `${senderName}: ${baseBody}` : baseBody;

      return {
        to: row.token,
        ...(row.sounds_enabled === false ? {} : { sound: "default" }),
        title,
        body,
        data: {
          type: "message",
          conversationId: input.conversationId,
          messageId: input.messageId,
        },
        channelId: "messages",
        priority: "high",
        categoryId: "message",
        ...(senderAvatarUrl ? { imageUrl: senderAvatarUrl } : {}),
        collapseId: input.conversationId,
        threadId: input.conversationId,
      };
    });

    await sendExpoPushPayloads(
      payloads,
      validRows.map((r) => r.token)
    );
  } catch {
    // Non-fatal: push delivery must never break messaging
  }
}
