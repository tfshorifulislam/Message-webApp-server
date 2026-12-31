import { query, withTransaction } from "../../config/database";
import { AppError } from "../../utils/app-error";
import { getBlockedStatusMapForUser } from "../relationships/relationships.queries";
import { attachMentionsToStatuses } from "./mentions.helper";
import { attachSpaceToStatuses } from "../spaces/spaces.helper";
import { attachPollsToStatuses } from "../polls/polls.helper";
import {
  applyPendingLoveOverlay,
  mapAndSignStatusRow,
  type StatusRow,
} from "./statuses.service";
import {
  MAX_DAILY_POST_SAVES,
  type PaginatedStatuses,
  type PostSaveQuota,
  type StatusItem,
} from "./statuses.types";

function computePostSaveQuota(
  postSaveDate: string | null | undefined,
  postSaveCount: number | null | undefined,
  todayDhaka: string
): PostSaveQuota {
  const used =
    postSaveDate === todayDhaka
      ? Math.max(0, Number(postSaveCount ?? 0))
      : 0;
  return {
    limit: MAX_DAILY_POST_SAVES,
    used,
    remaining: Math.max(0, MAX_DAILY_POST_SAVES - used),
  };
}

/**
 * Batch-hydrates `savedByMe` onto StatusItem arrays using a single query,
 * avoiding per-post N+1 lookups.
 */
export async function attachSavedStateToStatuses<T extends StatusItem>(
  items: T[],
  viewerUserId?: string
): Promise<T[]> {
  if (items.length === 0) return items;
  if (!viewerUserId) {
    return items.map((item) =>
      typeof item.savedByMe === "boolean"
        ? item
        : { ...item, savedByMe: false }
    );
  }

  const ids = items.map((item) => item.id);
  const res = await query<{ status_id: string }>(
    `SELECT status_id
     FROM saved_posts
     WHERE user_id = $1 AND status_id = ANY($2::uuid[])`,
    [viewerUserId, ids]
  );

  const savedSet = new Set(res.rows.map((r) => r.status_id));
  return items.map((item) => ({
    ...item,
    savedByMe: savedSet.has(item.id),
  }));
}

export async function saveStatus(
  statusId: string,
  userId: string
): Promise<{
  statusId: string;
  savedByMe: true;
  alreadySaved: boolean;
  saveQuota: PostSaveQuota;
}> {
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

  if (target.user_id !== userId) {
    const blockMap = await getBlockedStatusMapForUser(userId);
    if (blockMap.get(target.user_id)) {
      throw new AppError("Status not found", 404, "STATUS_NOT_FOUND");
    }
  }

  return withTransaction(async (client) => {
    const userRes = await client.query<{
      post_save_date: string | null;
      post_save_count: number | null;
      today_dhaka: string;
    }>(
      `SELECT
         post_save_date::text AS post_save_date,
         post_save_count,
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

    const currentQuota = computePostSaveQuota(
      userRow.post_save_date,
      userRow.post_save_count,
      userRow.today_dhaka
    );

    const existingRes = await client.query<{ status_id: string }>(
      `SELECT status_id
       FROM saved_posts
       WHERE user_id = $1 AND status_id = $2`,
      [userId, statusId]
    );
    if (existingRes.rows[0]) {
      return {
        statusId,
        savedByMe: true as const,
        alreadySaved: true,
        saveQuota: currentQuota,
      };
    }

    if (currentQuota.used >= MAX_DAILY_POST_SAVES) {
      throw new AppError(
        "Daily save limit reached. Try again tomorrow.",
        429,
        "DAILY_SAVE_LIMIT_REACHED"
      );
    }

    const insertRes = await client.query<{ status_id: string }>(
      `INSERT INTO saved_posts (user_id, status_id)
       VALUES ($1, $2)
       ON CONFLICT (user_id, status_id) DO NOTHING
       RETURNING status_id`,
      [userId, statusId]
    );

    if (!insertRes.rows[0]) {
      return {
        statusId,
        savedByMe: true as const,
        alreadySaved: true,
        saveQuota: currentQuota,
      };
    }

    const quotaUpdateRes = await client.query<{
      post_save_date: string;
      post_save_count: number;
    }>(
      `UPDATE users
       SET
         post_save_date = ($2)::date,
         post_save_count = CASE
           WHEN post_save_date = ($2)::date THEN post_save_count + 1
           ELSE 1
         END
       WHERE id = $1
       RETURNING post_save_date::text AS post_save_date, post_save_count`,
      [userId, userRow.today_dhaka]
    );
    const updatedRow = quotaUpdateRes.rows[0];
    const nextQuota = computePostSaveQuota(
      updatedRow?.post_save_date ?? userRow.today_dhaka,
      updatedRow?.post_save_count ?? currentQuota.used + 1,
      userRow.today_dhaka
    );

    return {
      statusId,
      savedByMe: true as const,
      alreadySaved: false,
      saveQuota: nextQuota,
    };
  });
}

export async function unsaveStatus(
  statusId: string,
  userId: string
): Promise<{ statusId: string; savedByMe: false }> {
  await query(
    `DELETE FROM saved_posts
     WHERE user_id = $1 AND status_id = $2`,
    [userId, statusId]
  );

  return { statusId, savedByMe: false as const };
}

export async function listSavedStatuses(
  userId: string,
  options: { page: number; limit: number }
): Promise<PaginatedStatuses> {
  const page = Math.max(1, Math.trunc(options.page) || 1);
  const limit = Math.max(1, Math.min(Math.trunc(options.limit) || 20, 50));
  const offset = (page - 1) * limit;

  const rowsRes = await query<StatusRow & { total_count: number }>(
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
       COUNT(*) OVER()::int AS total_count
     FROM saved_posts sp
     JOIN user_statuses s ON s.id = sp.status_id
     JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
     WHERE sp.user_id = $1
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
       AND (
         COALESCE((u.privacy_settings->>'privateAccount')::boolean, FALSE) = FALSE
         OR s.user_id = $1
         OR EXISTS (
           SELECT 1 FROM user_follows uf
           WHERE uf.follower_id = $1 AND uf.following_id = s.user_id
         )
       )
     ORDER BY sp.created_at DESC, sp.status_id DESC
     LIMIT $2 OFFSET $3`,
    [userId, limit, offset]
  );

  const total = Number(rowsRes.rows[0]?.total_count ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const mapped = await Promise.all(rowsRes.rows.map(mapAndSignStatusRow));
  const withLove = await applyPendingLoveOverlay(mapped, userId);
  const withMentions = await attachMentionsToStatuses(withLove);
  const withPolls = await attachPollsToStatuses(withMentions, userId);
  const withSpaces = await attachSpaceToStatuses(withPolls);
  const items = withSpaces.map((item) => ({ ...item, savedByMe: true }));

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
