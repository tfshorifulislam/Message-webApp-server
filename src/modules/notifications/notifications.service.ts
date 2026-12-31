import type { PoolClient } from "pg";
import { query } from "../../config/database";
import {
  getSignedDownloadUrl as getB2SignedDownloadUrl,
  getWorkerFileUrl,
  isB2Configured,
} from "../../services/b2";
import { AppError } from "../../utils/app-error";
import { signMediaToken } from "../../utils/jwt";
import type {
  ListNotificationsParams,
  NotificationItem,
  NotificationStatusSummary,
  PaginatedNotifications,
} from "./notifications.types";

interface NotificationRow {
  id: string;
  type: NotificationItem["type"];
  read_at: Date | null;
  created_at: Date;
  actor_id: string | null;
  actor_name: string | null;
  actor_username: string | null;
  actor_avatar_url: string | null;
  actor_is_active: boolean | null;
  status_pk: string | null;
  status_user_id: string | null;
  status_type: string | null;
  status_text: string | null;
  status_image_public_id: string | null;
  status_image_url: string | null;
  status_video_public_id: string | null;
  status_video_url: string | null;
  status_audio_public_id: string | null;
  status_audio_url: string | null;
  status_deleted_at: Date | null;
  comment_id: string | null;
  actor_is_following: boolean;
}

const NOTIFICATION_SELECT = `
  SELECT
    n.id,
    n.type,
    n.read_at,
    n.created_at,
    a.id AS actor_id,
    a.name AS actor_name,
    a.username AS actor_username,
    a.avatar_url AS actor_avatar_url,
    a.is_active AS actor_is_active,
    s.id AS status_pk,
    s.user_id AS status_user_id,
    s.type AS status_type,
    s.text_content AS status_text,
    s.image_public_id AS status_image_public_id,
    s.image_url AS status_image_url,
    s.video_public_id AS status_video_public_id,
    s.video_url AS status_video_url,
    s.audio_public_id AS status_audio_public_id,
    s.audio_url AS status_audio_url,
    s.deleted_at AS status_deleted_at,
    n.comment_id,
    EXISTS(
      SELECT 1 FROM user_follows uf
      WHERE uf.follower_id = n.recipient_id AND uf.following_id = n.actor_id
    ) AS actor_is_following
  FROM notifications n
  LEFT JOIN users a ON a.id = n.actor_id
  LEFT JOIN user_statuses s ON s.id = n.status_id
`;

async function resolveNotificationMediaUrl(
  rawUrl: string | null,
  publicId: string | null,
  ownerUserId: string | null
): Promise<string | null> {
  if (!rawUrl) return null;
  if (!publicId || !ownerUserId || rawUrl.includes("res.cloudinary.com") || !isB2Configured()) {
    return rawUrl;
  }
  const cleanKey = publicId.trim().replace(/^\/+/, "");
  if (!cleanKey) return rawUrl;
  try {
    const base = getWorkerFileUrl(cleanKey);
    const token = signMediaToken({ sub: ownerUserId, key: cleanKey });
    return `${base}?token=${encodeURIComponent(token)}`;
  } catch {
    return getB2SignedDownloadUrl(cleanKey, { expiresInSeconds: 604800 });
  }
}

async function mapNotificationRow(row: NotificationRow): Promise<NotificationItem> {
  const actor =
    row.actor_id && row.actor_is_active
      ? {
          id: row.actor_id,
          name: row.actor_name ?? "",
          username: row.actor_username ?? "",
          avatarUrl: row.actor_avatar_url,
        }
      : null;

  const statusAvailable =
    row.status_pk !== null &&
    row.status_deleted_at === null;

  let status: NotificationStatusSummary | null = null;
  if (statusAvailable) {
    const signedImageUrl =
      row.status_type === "image"
        ? await resolveNotificationMediaUrl(
            row.status_image_url,
            row.status_image_public_id,
            row.status_user_id
          )
        : null;
    const mediaUrl =
      row.status_type === "image"
        ? signedImageUrl
        : row.status_type === "video"
          ? await resolveNotificationMediaUrl(
              row.status_video_url,
              row.status_video_public_id,
              row.status_user_id
            )
          : row.status_type === "audio"
            ? await resolveNotificationMediaUrl(
                row.status_audio_url,
                row.status_audio_public_id,
                row.status_user_id
              )
            : null;
    status = {
      id: row.status_pk as string,
      type: row.status_type ?? "text",
      text: row.status_text,
      mediaUrl,
      thumbnailUrl: signedImageUrl,
    };
  }

  return {
    id: row.id,
    type: row.type,
    readAt: row.read_at ? new Date(row.read_at).toISOString() : null,
    createdAt: new Date(row.created_at).toISOString(),
    actor,
    status,
    postId: row.status_pk,
    commentId: row.comment_id,
    ...(row.type === "follow" || row.type === "follow_back"
      ? { isFollowingActor: Boolean(row.actor_is_following) }
      : {}),
  };
}

/**
 * Creates a status_like notification inside the caller's transaction.
 * No-ops for self-likes; duplicate unread notifications for the same
 * actor + status are suppressed by the partial unique index
 * (idx_notifications_status_like_unread_unique).
 */
export async function createStatusLikeNotification(
  client: {
    query: <
      T extends { id: string; created_at: Date } = { id: string; created_at: Date }
    >(
      text: string,
      params?: unknown[]
    ) => Promise<{ rows: T[] }>;
  },
  input: {
    recipientId: string;
    actorId: string;
    statusId: string;
  }
): Promise<{ id: string; createdAt: Date } | null> {
  if (input.recipientId === input.actorId) {
    return null;
  }

  const result = await client.query<{ id: string; created_at: Date }>(
    `INSERT INTO notifications (recipient_id, actor_id, type, status_id)
     SELECT $1, $2, 'status_like', s.id
     FROM user_statuses s
     WHERE s.id = $3
       AND s.deleted_at IS NULL
       AND s.visibility = 'public'
     ON CONFLICT DO NOTHING
     RETURNING id, created_at`,
    [input.recipientId, input.actorId, input.statusId]
  );

  const row = result?.rows?.[0];
  return row ? { id: row.id, createdAt: row.created_at } : null;
}

/**
 * Creates a comment notification inside the caller's transaction.
 * No-ops for self-notifications (also enforced by the
 * notifications_not_self CHECK). Unlike status_like there is no unique
 * suppression: every comment activity notifies once per recipient —
 * callers must dedupe recipients so a user gets at most one
 * notification per comment.
 */
export async function createCommentNotification(
  client: PoolClient,
  input: {
    recipientId: string;
    actorId: string;
    type:
      | "post_comment"
      | "comment_reply"
      | "comment_mention"
      | "post_mention"
      | "post_repost"
      | "post_quote_repost";
    statusId: string;
    commentId: string | null;
  }
): Promise<{ id: string; createdAt: Date } | null> {
  if (input.recipientId === input.actorId) {
    return null;
  }

  const result = await client.query<{ id: string; created_at: Date }>(
    `INSERT INTO notifications (recipient_id, actor_id, type, status_id, comment_id)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, created_at`,
    [input.recipientId, input.actorId, input.type, input.statusId, input.commentId]
  );

  const row = result?.rows?.[0];
  return row ? { id: row.id, createdAt: row.created_at } : null;
}

export async function listNotifications(
  recipientId: string,
  { page, limit }: ListNotificationsParams
): Promise<PaginatedNotifications> {
  const offset = (page - 1) * limit;

  const result = await query<
    Partial<NotificationRow> & { total_count: string | number }
  >(
    `WITH total AS (
       SELECT COUNT(*)::int AS total_count
       FROM notifications
       WHERE recipient_id = $1
     ),
     page AS (
       ${NOTIFICATION_SELECT}
       WHERE n.recipient_id = $1
       ORDER BY n.created_at DESC, n.id DESC
       LIMIT $2 OFFSET $3
     )
     SELECT t.total_count, p.*
     FROM total t
     LEFT JOIN page p ON TRUE
     ORDER BY p.created_at DESC NULLS LAST, p.id DESC NULLS LAST`,
    [recipientId, limit, offset]
  );

  const total = Number(result.rows[0]?.total_count ?? 0);
  const pageRows = result.rows.filter(
    (row): row is NotificationRow & { total_count: string | number } =>
      Boolean(row.id)
  );

  return {
    items: await Promise.all(pageRows.map(mapNotificationRow)),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function getUnreadNotificationCount(
  recipientId: string
): Promise<{ unreadCount: number }> {
  const result = await query<{ unread_count: string }>(
    `SELECT COUNT(*)::text AS unread_count
     FROM notifications
     WHERE recipient_id = $1 AND read_at IS NULL`,
    [recipientId]
  );
  return { unreadCount: Number(result.rows[0]?.unread_count ?? 0) };
}

export async function markNotificationAsRead(
  notificationId: string,
  recipientId: string
): Promise<{
  id: string;
  type: NotificationItem["type"];
  actorId: string;
  statusId: string | null;
  readAt: string;
  createdAt: string;
}> {
  const result = await query<{
    id: string;
    type: NotificationItem["type"];
    actor_id: string;
    status_id: string | null;
    read_at: Date;
    created_at: Date;
  }>(
    `UPDATE notifications
     SET read_at = COALESCE(read_at, NOW()),
         updated_at = NOW()
     WHERE id = $1 AND recipient_id = $2
     RETURNING id, type, actor_id, status_id, read_at, created_at`,
    [notificationId, recipientId]
  );

  const row = result.rows[0];
  if (!row) {
    // Includes notifications owned by someone else: never leak existence.
    throw new AppError("Notification not found", 404, "NOTIFICATION_NOT_FOUND");
  }

  return {
    id: row.id,
    type: row.type,
    actorId: row.actor_id,
    statusId: row.status_id,
    readAt: new Date(row.read_at).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

export async function markAllNotificationsAsRead(recipientId: string): Promise<{
  updatedCount: number;
  unreadCount: number;
}> {
  const result = await query<{ updated_count: number }>(
    `WITH updated AS (
       UPDATE notifications
       SET read_at = NOW(), updated_at = NOW()
       WHERE recipient_id = $1 AND read_at IS NULL
       RETURNING id
     )
     SELECT COUNT(*)::int AS updated_count FROM updated`,
    [recipientId]
  );

  return {
    updatedCount: Number(result.rows[0]?.updated_count ?? 0),
    unreadCount: 0,
  };
}
