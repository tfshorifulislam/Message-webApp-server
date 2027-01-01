import { query, withTransaction } from "../../config/database";
import { getSocketIO } from "../../sockets/io";
import { SOCKET_EVENTS } from "../../sockets/socket.constants";
import { AppError } from "../../utils/app-error";
import { createCommentNotification } from "../notifications/notifications.service";
import { sendPushToUsers } from "../notifications/push.service";
import { getBlockedStatusMapForUser } from "../relationships/relationships.queries";
import { attachMentionsToStatuses } from "./mentions.helper";
import { attachSpaceToStatuses } from "../spaces/spaces.helper";
import { attachPollsToStatuses } from "../polls/polls.helper";
import { attachSavedStateToStatuses } from "./saved-posts.helper";
import {
  applyPendingLoveOverlay,
  mapAndSignStatusRow,
  type StatusRow,
} from "./statuses.service";
import {
  MAX_DAILY_POST_QUOTE_REPOSTS,
  MAX_DAILY_POST_REPOSTS,
  type PaginatedStatuses,
  type PostRepostQuota,
  type StatusItem,
} from "./statuses.types";

function computeQuota(
  dateValue: string | null | undefined,
  countValue: number | null | undefined,
  todayDhaka: string,
  limit: number
): PostRepostQuota {
  const used =
    dateValue === todayDhaka ? Math.max(0, Number(countValue ?? 0)) : 0;
  return {
    limit,
    used,
    remaining: Math.max(0, limit - used),
  };
}

/**
 * Batch-hydrates `repostCount` and `repostedByMe` onto StatusItem arrays
 * using at most two bounded `ANY($1::uuid[])` queries (zero N+1 queries).
 */
export async function attachRepostStateToStatuses<T extends StatusItem>(
  items: T[],
  viewerUserId?: string
): Promise<T[]> {
  if (items.length === 0) return items;
  const ids = Array.from(new Set(items.map((item) => item.id)));

  const [countRes, mineRes] = await Promise.all([
    query<{ status_id: string; cnt: number }>(
      `SELECT status_id, COUNT(*)::int AS cnt
       FROM reposts
       WHERE status_id = ANY($1::uuid[])
       GROUP BY status_id`,
      [ids]
    ),
    viewerUserId
      ? query<{ status_id: string }>(
          `SELECT status_id
           FROM reposts
           WHERE user_id = $1 AND status_id = ANY($2::uuid[])`,
          [viewerUserId, ids]
        )
      : Promise.resolve({ rows: [] as Array<{ status_id: string }> }),
  ]);

  const countMap = new Map<string, number>();
  for (const row of countRes.rows) {
    countMap.set(row.status_id, Number(row.cnt ?? 0));
  }
  const mineSet = new Set(mineRes.rows.map((r) => r.status_id));

  return items.map((item) => ({
    ...item,
    repostCount: countMap.get(item.id) ?? 0,
    repostedByMe: viewerUserId ? mineSet.has(item.id) : false,
  }));
}

export async function createRepost(
  statusId: string,
  userId: string,
  options?: { quoteText?: string | null; requireQuote?: boolean }
): Promise<{
  statusId: string;
  repostedByMe: true;
  alreadyReposted: boolean;
  repostCount: number;
  quoteText: string | null;
  repostQuota: PostRepostQuota;
}> {
  const trimmedQuote = options?.quoteText?.trim() || null;
  if (options?.requireQuote && !trimmedQuote) {
    throw new AppError("Quote text is required", 400, "INVALID_QUOTE_TEXT");
  }
  if (trimmedQuote && trimmedQuote.length > 500) {
    throw new AppError(
      "Quote text cannot exceed 500 characters",
      400,
      "INVALID_QUOTE_TEXT"
    );
  }

  const isQuote = Boolean(trimmedQuote);
  const targetRes = await query<{ user_id: string }>(
    `SELECT s.user_id
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
     WHERE s.id = $1
       AND s.deleted_at IS NULL
       AND s.visibility = 'public'`,
    [statusId]
  );
  const target = targetRes.rows[0];
  if (!target) {
    throw new AppError("Status not found", 404, "STATUS_NOT_FOUND");
  }

  if (target.user_id === userId) {
    throw new AppError(
      "You cannot repost your own post",
      400,
      "CANNOT_REPOST_OWN_POST"
    );
  }

  const blockMap = await getBlockedStatusMapForUser(userId);
  if (blockMap.get(target.user_id)) {
    throw new AppError("Status not found", 404, "STATUS_NOT_FOUND");
  }

  const outcome = await withTransaction(async (client) => {
    const userRes = await client.query<{
      name: string;
      post_repost_date: string | null;
      post_repost_count: number | null;
      post_quote_repost_date: string | null;
      post_quote_repost_count: number | null;
      today_dhaka: string;
    }>(
      `SELECT
         name,
         post_repost_date::text AS post_repost_date,
         post_repost_count,
         post_quote_repost_date::text AS post_quote_repost_date,
         post_quote_repost_count,
         ((NOW() AT TIME ZONE 'Asia/Dhaka')::date)::text AS today_dhaka
       FROM users
       WHERE id = $1
       FOR UPDATE`,
      [userId]
    );
    const userRow = userRes.rows[0];
    if (!userRow) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }

    const normalQuota = computeQuota(
      userRow.post_repost_date,
      userRow.post_repost_count,
      userRow.today_dhaka,
      MAX_DAILY_POST_REPOSTS
    );
    const quoteQuota = computeQuota(
      userRow.post_quote_repost_date,
      userRow.post_quote_repost_count,
      userRow.today_dhaka,
      MAX_DAILY_POST_QUOTE_REPOSTS
    );
    const activeQuota = isQuote ? quoteQuota : normalQuota;

    const existingRes = await client.query<{
      id: string;
      quote_text: string | null;
    }>(
      `SELECT id, quote_text
       FROM reposts
       WHERE user_id = $1 AND status_id = $2`,
      [userId, statusId]
    );
    if (existingRes.rows[0]) {
      const cntRes = await client.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM reposts WHERE status_id = $1`,
        [statusId]
      );
      return {
        alreadyReposted: true,
        repostCount: Number(cntRes.rows[0]?.cnt ?? 0),
        quoteText: existingRes.rows[0].quote_text ?? null,
        repostQuota: activeQuota,
        actorName: userRow.name,
        notification: null as { id: string; createdAt: Date } | null,
      };
    }

    if (isQuote && quoteQuota.used >= MAX_DAILY_POST_QUOTE_REPOSTS) {
      throw new AppError(
        "Daily quote repost limit reached. Try again tomorrow.",
        429,
        "DAILY_QUOTE_REPOST_LIMIT_REACHED"
      );
    }
    if (!isQuote && normalQuota.used >= MAX_DAILY_POST_REPOSTS) {
      throw new AppError(
        "Daily repost limit reached. Try again tomorrow.",
        429,
        "DAILY_REPOST_LIMIT_REACHED"
      );
    }

    const insertRes = await client.query<{ id: string }>(
      `INSERT INTO reposts (user_id, status_id, quote_text)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id, status_id) DO NOTHING
       RETURNING id`,
      [userId, statusId, trimmedQuote]
    );

    if (!insertRes.rows[0]) {
      const cntRes = await client.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM reposts WHERE status_id = $1`,
        [statusId]
      );
      return {
        alreadyReposted: true,
        repostCount: Number(cntRes.rows[0]?.cnt ?? 0),
        quoteText: trimmedQuote,
        repostQuota: activeQuota,
        actorName: userRow.name,
        notification: null as { id: string; createdAt: Date } | null,
      };
    }

    const dateCol = isQuote ? "post_quote_repost_date" : "post_repost_date";
    const countCol = isQuote ? "post_quote_repost_count" : "post_repost_count";
    const quotaUpdateRes = await client.query<{
      quota_date: string;
      quota_count: number;
    }>(
      `UPDATE users
       SET
         ${dateCol} = ($2)::date,
         ${countCol} = CASE
           WHEN ${dateCol} = ($2)::date THEN ${countCol} + 1
           ELSE 1
         END
       WHERE id = $1
       RETURNING ${dateCol}::text AS quota_date, ${countCol} AS quota_count`,
      [userId, userRow.today_dhaka]
    );
    const updatedQuotaRow = quotaUpdateRes.rows[0];
    const nextQuota = computeQuota(
      updatedQuotaRow?.quota_date ?? userRow.today_dhaka,
      updatedQuotaRow?.quota_count ?? activeQuota.used + 1,
      userRow.today_dhaka,
      isQuote ? MAX_DAILY_POST_QUOTE_REPOSTS : MAX_DAILY_POST_REPOSTS
    );

    const cntRes = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM reposts WHERE status_id = $1`,
      [statusId]
    );

    const notifType = isQuote ? "post_quote_repost" : "post_repost";
    const notification = await createCommentNotification(client, {
      recipientId: target.user_id,
      actorId: userId,
      type: notifType,
      statusId,
      commentId: null,
    });

    return {
      alreadyReposted: false,
      repostCount: Number(cntRes.rows[0]?.cnt ?? 0),
      quoteText: trimmedQuote,
      repostQuota: nextQuota,
      actorName: userRow.name,
      notification,
    };
  });

  if (outcome.notification) {
    const notifType = isQuote ? "post_quote_repost" : "post_repost";
    const io = getSocketIO();
    io?.to(`user:${target.user_id}`).emit(SOCKET_EVENTS.NOTIFICATION_NEW, {
      id: outcome.notification.id,
      type: notifType,
      actorId: userId,
      recipientId: target.user_id,
      postId: statusId,
      statusId,
      commentId: null,
      readAt: null,
      createdAt: new Date(outcome.notification.createdAt).toISOString(),
    });

    void sendPushToUsers([target.user_id], {
      title: "beeSky",
      body: isQuote
        ? `${outcome.actorName} quoted your post`
        : `${outcome.actorName} reposted your post`,
      data: {
        type: notifType,
        postId: statusId,
        statusId,
        actorId: userId,
      },
    }).catch((error) => {
      console.error("Failed to send repost push notification:", error);
    });
  }

  return {
    statusId,
    repostedByMe: true as const,
    alreadyReposted: outcome.alreadyReposted,
    repostCount: outcome.repostCount,
    quoteText: outcome.quoteText,
    repostQuota: outcome.repostQuota,
  };
}

export async function undoRepost(
  statusId: string,
  userId: string
): Promise<{
  statusId: string;
  repostedByMe: false;
  repostCount: number;
}> {
  const repostCount = await withTransaction(async (client) => {
    await client.query(
      `DELETE FROM reposts
       WHERE user_id = $1 AND status_id = $2`,
      [userId, statusId]
    );
    await client.query(
      `DELETE FROM notifications
       WHERE actor_id = $1
         AND status_id = $2
         AND type IN ('post_repost', 'post_quote_repost')`,
      [userId, statusId]
    );

    const cntRes = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM reposts WHERE status_id = $1`,
      [statusId]
    );
    return Number(cntRes.rows[0]?.cnt ?? 0);
  });

  return {
    statusId,
    repostedByMe: false as const,
    repostCount,
  };
}

type RepostStatusRow = StatusRow & {
  repost_id: string;
  repost_user_id: string;
  repost_user_name: string;
  repost_user_username: string;
  repost_user_avatar_url: string | null;
  repost_quote_text: string | null;
  repost_created_at: Date;
  total_count: number;
};

export async function listUserReposts(
  viewerUserId: string,
  targetUserId: string,
  options: { page: number; limit: number }
): Promise<PaginatedStatuses> {
  if (viewerUserId !== targetUserId) {
    const blockMap = await getBlockedStatusMapForUser(viewerUserId);
    if (blockMap.get(targetUserId)) {
      return {
        items: [],
        pagination: { page: 1, limit: options.limit, total: 0, totalPages: 1 },
      };
    }
  }

  const page = Math.max(1, Math.trunc(options.page) || 1);
  const limit = Math.max(1, Math.min(Math.trunc(options.limit) || 20, 50));
  const offset = (page - 1) * limit;

  const rowsRes = await query<RepostStatusRow>(
    `SELECT
       s.id,
       s.user_id,
       s.type,
       s.text_content,
       s.background_color,
       s.image_public_id,
       s.image_url,
       s.image_mime_type,
       s.image_byte_size,
       s.video_public_id,
       s.video_preview_public_id,
       s.video_url,
       s.video_mime_type,
       s.video_byte_size,
       s.video_duration_seconds,
       s.video_width,
       s.video_height,
       s.audio_public_id,
       s.audio_url,
       s.audio_mime_type,
       s.audio_byte_size,
       s.audio_duration_seconds,
       s.audio_waveform,
       s.visibility,
       s.space_id,
       sp.name AS space_name,
       s.expires_at,
       s.created_at,
       u.name AS author_name,
       u.username AS author_username,
       u.avatar_url AS author_avatar_url,
       u.is_verified AS author_is_verified,
       u.verified_until AS author_verified_until,
       (SELECT COUNT(*)::int FROM status_reactions sr WHERE sr.status_id = s.id) AS reaction_count,
       s.comment_count,
       EXISTS (SELECT 1 FROM status_reactions sr2 WHERE sr2.status_id = s.id AND sr2.user_id = $1) AS reacted_by_me,
       rp.id AS repost_id,
       rp.user_id AS repost_user_id,
       ru.name AS repost_user_name,
       ru.username AS repost_user_username,
       ru.avatar_url AS repost_user_avatar_url,
       rp.quote_text AS repost_quote_text,
       rp.created_at AS repost_created_at,
       COUNT(*) OVER()::int AS total_count
     FROM reposts rp
     JOIN users ru ON ru.id = rp.user_id AND ru.is_active = TRUE
     JOIN user_statuses s ON s.id = rp.status_id
     JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
     LEFT JOIN spaces sp ON sp.id = s.space_id
     WHERE rp.user_id = $2
       AND s.deleted_at IS NULL
       AND s.visibility = 'public'
       AND NOT EXISTS (
         SELECT 1 FROM user_relationships ur
         WHERE ur.status = 'blocked'
           AND (
             (ur.user_one_id = $1 AND ur.user_two_id = s.user_id)
             OR (ur.user_one_id = s.user_id AND ur.user_two_id = $1)
           )
       )
     ORDER BY rp.created_at DESC, rp.id DESC
     LIMIT $3 OFFSET $4`,
    [viewerUserId, targetUserId, limit, offset]
  );

  const total = Number(rowsRes.rows[0]?.total_count ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const mapped = await Promise.all(
    rowsRes.rows.map(async (row) => {
      const base = await mapAndSignStatusRow(row);
      return {
        ...base,
        repost: {
          id: row.repost_id,
          user: {
            id: row.repost_user_id,
            name: row.repost_user_name,
            username: row.repost_user_username,
            avatarUrl: row.repost_user_avatar_url,
          },
          quoteText: row.repost_quote_text ?? null,
          createdAt: new Date(row.repost_created_at).toISOString(),
        },
      };
    })
  );

  const withLove = await applyPendingLoveOverlay(mapped, viewerUserId);
  const withMentions = await attachMentionsToStatuses(withLove);
  const withSaved = await attachSavedStateToStatuses(withMentions, viewerUserId);
  const withRepost = await attachRepostStateToStatuses(withSaved, viewerUserId);
  const withPolls = await attachPollsToStatuses(withRepost, viewerUserId);
  const items = await attachSpaceToStatuses(withPolls);

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages,
    },
  };
}

/**
 * Fetches recent reposts by active non-blocked users to include in Home Feed
 * without duplicating post storage or breaking feed cursor pagination.
 */
export async function fetchHomeFeedReposts(
  viewerUserId: string,
  excludeStatusIds: Set<string>,
  limit = 6,
  options?: { skipAttachmentHydration?: boolean }
): Promise<StatusItem[]> {
  const hasViewer = Boolean(viewerUserId);
  const viewerParam = hasViewer ? viewerUserId : null;
  const rowsRes = await query<Omit<RepostStatusRow, "total_count">>(
    `SELECT *
     FROM (
       SELECT DISTINCT ON (s.id)
         s.id,
         s.user_id,
         s.type,
         s.text_content,
         s.background_color,
         s.image_public_id,
         s.image_url,
         s.image_mime_type,
         s.image_byte_size,
         s.video_public_id,
         s.video_preview_public_id,
         s.video_url,
         s.video_mime_type,
         s.video_byte_size,
         s.video_duration_seconds,
         s.video_width,
         s.video_height,
         s.audio_public_id,
         s.audio_url,
         s.audio_mime_type,
         s.audio_byte_size,
         s.audio_duration_seconds,
         s.audio_waveform,
         s.visibility,
         s.space_id,
         sp.name AS space_name,
         s.expires_at,
         s.created_at,
         u.name AS author_name,
         u.username AS author_username,
         u.avatar_url AS author_avatar_url,
         u.is_verified AS author_is_verified,
         u.verified_until AS author_verified_until,
         (SELECT COUNT(*)::int FROM status_reactions sr WHERE sr.status_id = s.id) AS reaction_count,
         s.comment_count,
         ($1::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM status_reactions sr2 WHERE sr2.status_id = s.id AND sr2.user_id = $1::uuid)) AS reacted_by_me,
         ($1::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM saved_posts sp WHERE sp.status_id = s.id AND sp.user_id = $1::uuid)) AS saved_by_me,
         (SELECT COUNT(*)::int FROM reposts rp_cnt WHERE rp_cnt.status_id = s.id) AS repost_count,
         ($1::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM reposts rp2 WHERE rp2.status_id = s.id AND rp2.user_id = $1::uuid)) AS reposted_by_me,
         rp.id AS repost_id,
         rp.user_id AS repost_user_id,
         ru.name AS repost_user_name,
         ru.username AS repost_user_username,
         ru.avatar_url AS repost_user_avatar_url,
         rp.quote_text AS repost_quote_text,
         rp.created_at AS repost_created_at
       FROM reposts rp
       JOIN users ru ON ru.id = rp.user_id AND ru.is_active = TRUE
       JOIN user_statuses s ON s.id = rp.status_id
       JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
       LEFT JOIN spaces sp ON sp.id = s.space_id
       WHERE s.deleted_at IS NULL
         AND s.visibility = 'public'
         AND (s.expires_at IS NULL OR s.expires_at > NOW())
         AND (s.type <> 'video' OR s.video_url IS NOT NULL)
         AND (
           COALESCE((u.privacy_settings->>'privateAccount')::boolean, FALSE) = FALSE
           OR ($1::uuid IS NOT NULL AND EXISTS (
             SELECT 1 FROM user_follows uf_priv
             WHERE uf_priv.follower_id = $1::uuid
               AND uf_priv.following_id = s.user_id
           ))
         )
         AND (
           COALESCE((ru.privacy_settings->>'privateAccount')::boolean, FALSE) = FALSE
           OR ($1::uuid IS NOT NULL AND EXISTS (
             SELECT 1 FROM user_follows uf_priv2
             WHERE uf_priv2.follower_id = $1::uuid
               AND uf_priv2.following_id = rp.user_id
           ))
         )
         AND NOT EXISTS (
           SELECT 1 FROM ad_campaigns ac
           WHERE ac.post_id = s.id AND ac.status = 'active'
             AND ac.start_at <= NOW() AND ac.end_at > NOW()
             AND (SELECT COUNT(*) FROM ad_impressions ai3
                  WHERE ai3.campaign_id = ac.id) < ac.budget
         )
         AND ($1::uuid IS NULL OR NOT EXISTS (
           SELECT 1 FROM user_relationships ur
           WHERE ur.status = 'blocked'
             AND (
               (ur.user_one_id = $1::uuid AND ur.user_two_id IN (s.user_id, rp.user_id))
               OR (ur.user_two_id = $1::uuid AND ur.user_one_id IN (s.user_id, rp.user_id))
             )
         ))
         AND ($1::uuid IS NULL OR NOT EXISTS (
           SELECT 1 FROM feed_hidden_posts fh
           WHERE fh.user_id = $1::uuid AND fh.status_id = s.id
         ))
         AND s.id <> ALL($3::uuid[])
       ORDER BY s.id, rp.created_at DESC, rp.id DESC
     ) AS deduped
     ORDER BY repost_created_at DESC, repost_id DESC
     LIMIT $2`,
    [viewerParam, limit, Array.from(excludeStatusIds)]
  );

  const filtered = rowsRes.rows.filter((r) => !excludeStatusIds.has(r.id));
  if (filtered.length === 0) return [];

  const mapped = await Promise.all(
    filtered.map(async (row) => {
      const base = await mapAndSignStatusRow(row);
      return {
        ...base,
        repost: {
          id: row.repost_id,
          user: {
            id: row.repost_user_id,
            name: row.repost_user_name,
            username: row.repost_user_username,
            avatarUrl: row.repost_user_avatar_url,
          },
          quoteText: row.repost_quote_text ?? null,
          createdAt: new Date(row.repost_created_at).toISOString(),
        },
      };
    })
  );

  const withLove = await applyPendingLoveOverlay(
    mapped,
    hasViewer ? viewerUserId : undefined
  );
  if (options?.skipAttachmentHydration) {
    return withLove;
  }
  const [withMentions, withPolls] = await Promise.all([
    attachMentionsToStatuses(withLove),
    attachPollsToStatuses(withLove, hasViewer ? viewerUserId : undefined),
  ]);
  const pollById = new Map(withPolls.map((item) => [item.id, item.poll]));
  return withMentions.map((item) => {
    const poll = pollById.get(item.id);
    return {
      ...item,
      ...(poll !== undefined ? { poll } : {}),
    };
  });
}
