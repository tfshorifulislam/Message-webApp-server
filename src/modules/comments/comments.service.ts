import crypto from "crypto";
import jwt from "jsonwebtoken";
import type { PoolClient } from "pg";
import config from "../../config";
import { query, withTransaction } from "../../config/database";
import {
  deleteFile as deleteB2File,
  getPublicFileUrl,
  getSignedDownloadUrl as getB2SignedDownloadUrl,
  getSignedUploadUrl as getB2SignedUploadUrl,
  getWorkerFileUrl,
  isB2Configured,
  isValidB2MediaUrl,
} from "../../services/b2";
import { getSocketIO } from "../../sockets/io";
import { SOCKET_EVENTS } from "../../sockets/socket.constants";
import { AppError } from "../../utils/app-error";
import { signMediaToken } from "../../utils/jwt";
import {
  getBlockedStatusMapForUser,
  getRelationshipBetweenUsers,
} from "../relationships/relationships.queries";
import {
  isVerifiedUntilActive,
  verifiedUntilToIso,
} from "../subscription/verified-status";
import { createCommentNotification } from "../notifications/notifications.service";
import { sendPushToUsers } from "../notifications/push.service";
import {
  AuthorizeVoiceCommentInput,
  AuthorizeVoiceCommentResult,
  CreatePostCommentInput,
  CreatePostCommentResult,
  CreateVoiceCommentInput,
  DeletePostCommentResult,
  ListPostCommentRepliesResult,
  ListPostCommentsResult,
  PostCommentItem,
  PostCommentType,
  UpdatePostCommentResult,
} from "./comments.types";
import {
  MAX_COMMENT_CONTENT_LENGTH,
  MAX_COMMENT_DEPTH,
  MAX_VOICE_COMMENT_BYTES,
  MAX_VOICE_COMMENT_DURATION_SECONDS,
} from "./comments.validation";

/** Depths run 0..MAX_COMMENT_DEPTH-1 (top-level comments are depth 0). */
const MAX_STORED_DEPTH = MAX_COMMENT_DEPTH - 1;
const MAX_MENTIONS_PER_COMMENT = 50;
const VOICE_COMMENT_PREFIX = "qmeet/voice-comments";
const VOICE_COMMENT_MEDIA_TOKEN_TTL_SECONDS = 3600;

const ALLOWED_VOICE_COMMENT_MIMES = new Set([
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/aac",
  "audio/x-aac",
  "audio/ogg",
  "audio/opus",
  "audio/webm",
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-wav",
  "audio/3gpp",
]);

const ALLOWED_VOICE_COMMENT_EXTENSIONS = new Set([
  "m4a",
  "mp4",
  "aac",
  "ogg",
  "opus",
  "webm",
  "mp3",
  "wav",
  "3gp",
]);

interface PostCommentRow {
  id: string;
  post_id: string;
  user_id: string;
  parent_comment_id: string | null;
  root_comment_id: string;
  type: PostCommentType;
  content: string;
  audio_public_id: string | null;
  audio_url: string | null;
  audio_mime_type: string | null;
  audio_byte_size: number | null;
  audio_duration_seconds: number | null;
  audio_waveform: unknown;
  depth: number;
  deleted_at: Date | null;
  created_at: Date;
  updated_at: Date;
  author_name: string | null;
  author_username: string | null;
  author_avatar_url: string | null;
  author_is_verified: boolean | null;
  author_verified_until: Date | null;
  reply_count: number | string;
  mentioned_users: Array<{ id: string; username: string }>;
}

const COMMENT_SELECT = `
  SELECT
    c.id,
    c.post_id,
    c.user_id,
    c.parent_comment_id,
    c.root_comment_id,
    c.type,
    c.content,
    c.audio_public_id,
    c.audio_url,
    c.audio_mime_type,
    c.audio_byte_size,
    c.audio_duration_seconds,
    c.audio_waveform,
    c.depth,
    c.deleted_at,
    c.created_at,
    c.updated_at,
    u.name AS author_name,
    u.username AS author_username,
    u.avatar_url AS author_avatar_url,
    u.is_verified AS author_is_verified,
    u.verified_until AS author_verified_until,
    (
      SELECT COUNT(*)::int FROM post_comments r
      WHERE r.parent_comment_id = c.id
        AND (
          r.deleted_at IS NULL
          OR EXISTS (
            SELECT 1 FROM post_comments d
            WHERE d.parent_comment_id = r.id AND d.deleted_at IS NULL
          )
        )
    ) AS reply_count,
    COALESCE((
      SELECT json_agg(
        json_build_object('id', m.user_id, 'username', mu.username)
        ORDER BY mu.username
      )
      FROM post_comment_mentions m
      JOIN users mu ON mu.id = m.user_id
      WHERE m.comment_id = c.id
    ), '[]'::json) AS mentioned_users
  FROM post_comments c
  LEFT JOIN users u ON u.id = c.user_id
`;

/** A deleted comment stays listed only while it has active descendants. */
const VISIBLE_COMMENT_CONDITION = (alias: string) => `
  (${alias}.deleted_at IS NULL OR EXISTS (
    SELECT 1 FROM post_comments dx
    WHERE dx.parent_comment_id = ${alias}.id AND dx.deleted_at IS NULL
  ))`;

function parseAudioWaveform(raw: unknown): number[] | null {
  let arr: unknown = raw;
  if (typeof arr === "string") {
    try {
      arr = JSON.parse(arr);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const cleaned = arr
    .slice(0, 64)
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v))
    .map((v) => Number(Math.min(1, Math.max(0.08, v)).toFixed(3)));
  return cleaned.length > 0 ? cleaned : null;
}

async function resolveVoiceCommentAudioUrl(
  row: PostCommentRow
): Promise<string | null> {
  if (!row.audio_url) return null;
  if (!row.audio_public_id || !isB2Configured()) {
    return row.audio_url;
  }
  const cleanKey = row.audio_public_id.trim().replace(/^\/+/, "");
  if (!cleanKey) return row.audio_url;
  try {
    const base = getWorkerFileUrl(cleanKey);
    const token = signMediaToken(
      { sub: row.user_id, key: cleanKey },
      { expiresInSeconds: VOICE_COMMENT_MEDIA_TOKEN_TTL_SECONDS }
    );
    return `${base}?token=${encodeURIComponent(token)}`;
  } catch {
    return getB2SignedDownloadUrl(cleanKey, {
      expiresInSeconds: VOICE_COMMENT_MEDIA_TOKEN_TTL_SECONDS,
    });
  }
}

async function mapAndSignCommentRow(
  row: PostCommentRow,
  viewerUserId: string
): Promise<PostCommentItem> {
  const isDeleted = row.deleted_at !== null;
  const type: PostCommentType = row.type === "audio" ? "audio" : "text";
  const isAudio = type === "audio" && !isDeleted;
  const signedAudioUrl = isAudio
    ? await resolveVoiceCommentAudioUrl(row)
    : null;

  return {
    id: row.id,
    postId: row.post_id,
    parentCommentId: row.parent_comment_id,
    rootCommentId: row.root_comment_id,
    depth: Number(row.depth),
    type,
    content: isDeleted ? "" : row.content,
    audioUrl: signedAudioUrl,
    audioMimeType: isAudio ? row.audio_mime_type ?? null : null,
    audioByteSize: isAudio && row.audio_byte_size != null ? Number(row.audio_byte_size) : null,
    audioDurationSeconds:
      isAudio && row.audio_duration_seconds != null
        ? Number(row.audio_duration_seconds)
        : null,
    audioWaveform: isAudio ? parseAudioWaveform(row.audio_waveform) : null,
    isDeleted,
    author:
      row.author_username !== null
        ? {
            id: row.user_id,
            name: row.author_name ?? "",
            username: row.author_username,
            avatarUrl: row.author_avatar_url,
            isVerified: isVerifiedUntilActive(
              row.author_verified_until,
              Boolean(row.author_is_verified)
            ),
            verifiedUntil: verifiedUntilToIso(row.author_verified_until),
          }
        : null,
    mentionedUsers: isDeleted ? [] : row.mentioned_users ?? [],
    replyCount: Number(row.reply_count ?? 0),
    isMine: row.user_id === viewerUserId,
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/**
 * Extracts @username tokens from plain-text content. A mention must
 * start the content or follow whitespace, so email-like strings
 * ("a@b.com") never match. Returns usernames lower-cased and deduped,
 * capped at MAX_MENTIONS_PER_COMMENT.
 */
export function parseMentionUsernames(content: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const match of content.matchAll(/(?:^|\s)@((?:beesky\.)?[A-Za-z0-9_]{2,50})/gi)) {
    const username = match[1].toLowerCase();
    if (seen.has(username)) continue;
    seen.add(username);
    result.push(username);
    if (result.length >= MAX_MENTIONS_PER_COMMENT) break;
  }
  return result;
}

/**
 * Resolves @username tokens to active users. The client never supplies
 * mentioned user IDs; unknown/inactive usernames are ignored and the
 * actor is excluded (users never mention-notify themselves).
 */
export async function resolveMentionUsers(
  client: PoolClient,
  content: string,
  actorUserId: string
): Promise<Array<{ id: string; username: string }>> {
  const usernames = parseMentionUsernames(content);
  if (usernames.length === 0) return [];

  const res = await client.query<{ id: string; username: string }>(
    `SELECT id, username FROM users
     WHERE is_active = TRUE AND lower(username) = ANY($1::text[])`,
    [usernames]
  );

  const byId = new Map<string, { id: string; username: string }>();
  for (const row of res.rows) {
    if (row.id === actorUserId) continue;
    byId.set(row.id, row);
  }
  return [...byId.values()];
}

async function insertMentions(
  client: PoolClient,
  commentId: string,
  users: Array<{ id: string; username: string }>
): Promise<void> {
  if (users.length === 0) return;
  await client.query(
    `INSERT INTO post_comment_mentions (comment_id, user_id)
     SELECT $1, user_id
     FROM unnest($2::uuid[]) AS t(user_id)
     ON CONFLICT (comment_id, user_id) DO NOTHING`,
    [commentId, users.map((u) => u.id)]
  );
}

interface PostGateRow {
  id: string;
  author_id: string;
  comment_count: number;
}

const POST_GATE_SQL = `
  SELECT s.id, s.user_id AS author_id, s.comment_count
  FROM user_statuses s
  JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
  WHERE s.id = $1 AND s.deleted_at IS NULL
    AND (s.visibility = 'public' OR s.user_id = $2)
`;

function assertValidContent(content: string): string {
  const trimmed = content.trim();
  if (trimmed.length === 0) {
    throw new AppError("Comment content cannot be empty", 400, "INVALID_COMMENT_CONTENT");
  }
  if (trimmed.length > MAX_COMMENT_CONTENT_LENGTH) {
    throw new AppError(
      `Comment cannot exceed ${MAX_COMMENT_CONTENT_LENGTH} characters`,
      400,
      "INVALID_COMMENT_CONTENT"
    );
  }
  return trimmed;
}

async function fetchCommentItem(
  commentId: string,
  postId: string,
  viewerUserId: string
): Promise<PostCommentItem> {
  const res = await query<PostCommentRow>(
    `${COMMENT_SELECT} WHERE c.id = $1 AND c.post_id = $2`,
    [commentId, postId]
  );
  if (!res.rows[0]) {
    throw new AppError("Comment not found", 404, "COMMENT_NOT_FOUND");
  }
  return mapAndSignCommentRow(res.rows[0], viewerUserId);
}

async function fetchPostCommentCount(postId: string): Promise<number> {
  const res = await query<{ comment_count: number }>(
    `SELECT comment_count FROM user_statuses WHERE id = $1`,
    [postId]
  );
  return Number(res.rows[0]?.comment_count ?? 0);
}

type CommentNotificationType = "post_comment" | "comment_reply" | "comment_mention";

interface CreatedNotification {
  id: string;
  createdAt: Date;
  recipientId: string;
  type: CommentNotificationType;
}

function emitCommentNotifications(
  created: CreatedNotification[],
  input: {
    actorId: string;
    actorName: string;
    postId: string;
    commentId: string;
    isVoice?: boolean;
  }
): void {
  const io = getSocketIO();
  const titles: Record<CommentNotificationType, string> = input.isVoice
    ? {
        post_comment: "commented with a voice note on your post",
        comment_reply: "replied with a voice note to your comment",
        comment_mention: "mentioned you in a comment",
      }
    : {
        post_comment: "commented on your post",
        comment_reply: "replied to your comment",
        comment_mention: "mentioned you in a comment",
      };

  for (const notification of created) {
    io?.to(`user:${notification.recipientId}`).emit(SOCKET_EVENTS.NOTIFICATION_NEW, {
      id: notification.id,
      type: notification.type,
      actorId: input.actorId,
      recipientId: notification.recipientId,
      postId: input.postId,
      statusId: input.postId,
      commentId: input.commentId,
      readAt: null,
      createdAt: new Date(notification.createdAt).toISOString(),
    });
  }

  if (created.length > 0) {
    void sendPushToUsers(
      created.map((n) => n.recipientId),
      {
        title: "beeSky",
        body: `${input.actorName} ${titles[created[0].type]}`,
        data: {
          type: created[0].type,
          postId: input.postId,
          statusId: input.postId,
          commentId: input.commentId,
          actorId: input.actorId,
        },
      }
    ).catch((error) => {
      console.error("Failed to send comment push notifications:", error);
    });
  }
}

export async function createPostComment(
  userId: string,
  postId: string,
  input: CreatePostCommentInput
): Promise<CreatePostCommentResult> {
  const content = assertValidContent(input.content);
  const blockedMap = await getBlockedStatusMapForUser(userId);

  const outcome = await withTransaction(async (client) => {
    const postRes = await client.query<PostGateRow>(POST_GATE_SQL, [
      postId,
      userId,
    ]);
    const post = postRes.rows[0];
    if (!post) {
      throw new AppError("Post not found", 404, "POST_NOT_FOUND");
    }

    let parent: {
      id: string;
      user_id: string;
      root_comment_id: string;
      depth: number;
    } | null = null;
    let depth = 0;
    let rootCommentId: string | null = null;

    if (input.parentCommentId) {
      const parentRes = await client.query<{
        id: string;
        user_id: string;
        root_comment_id: string;
        depth: number;
      }>(
        `SELECT id, user_id, root_comment_id, depth
         FROM post_comments
         WHERE id = $1 AND post_id = $2
         FOR UPDATE`,
        [input.parentCommentId, postId]
      );
      parent = parentRes.rows[0] ?? null;
      if (!parent) {
        throw new AppError(
          "Parent comment does not belong to this post",
          400,
          "INVALID_PARENT_COMMENT"
        );
      }
      depth = parent.depth + 1;
      if (depth > MAX_STORED_DEPTH) {
        throw new AppError(
          "Comment is nested too deeply",
          400,
          "MAX_COMMENT_DEPTH_EXCEEDED"
        );
      }
      rootCommentId = parent.root_comment_id;
    }

    const commentId = crypto.randomUUID();
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO post_comments
         (id, post_id, user_id, parent_comment_id, root_comment_id, content, depth)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id`,
      [
        commentId,
        postId,
        userId,
        input.parentCommentId ?? null,
        rootCommentId ?? commentId,
        content,
        depth,
      ]
    );
    if (!inserted.rows[0]) {
      throw new AppError("Failed to create comment", 500, "COMMENT_CREATE_FAILED");
    }

    const mentionedUsers = await resolveMentionUsers(client, content, userId);
    await insertMentions(client, commentId, mentionedUsers);

    // One notification per recipient. Precedence: mention > reply > post owner.
    const recipients = new Map<string, CommentNotificationType>();
    if (parent) {
      recipients.set(parent.user_id, "comment_reply");
    } else {
      recipients.set(post.author_id, "post_comment");
    }
    for (const mentioned of mentionedUsers) {
      recipients.set(mentioned.id, "comment_mention");
    }
    recipients.delete(userId);
    for (const blockedId of blockedMap.keys()) {
      recipients.delete(blockedId);
    }

    const createdNotifications: CreatedNotification[] = [];
    const recipientEntries = Array.from(recipients.entries());
    if (recipientEntries.length > 0) {
      const notificationResult = await client.query<{
        id: string;
        created_at: Date;
        recipient_id: string;
        type: CommentNotificationType;
      }>(
        `INSERT INTO notifications (recipient_id, actor_id, type, status_id, comment_id)
         SELECT t.recipient_id, $2, t.type, $3, $4
         FROM unnest($1::uuid[], $5::text[]) AS t(recipient_id, type)
         RETURNING id, created_at, recipient_id, type`,
        [
          recipientEntries.map(([r]) => r),
          userId,
          postId,
          commentId,
          recipientEntries.map(([, t]) => t),
        ]
      );
      for (const row of notificationResult.rows) {
        createdNotifications.push({
          id: row.id,
          createdAt: row.created_at,
          recipientId: row.recipient_id,
          type: row.type,
        });
      }
    }

    // Increment comment_count at the end of the transaction so the user_statuses
    // row lock is held only until COMMIT rather than across all prior round-trips.
    const countRes = await client.query<{ comment_count: number }>(
      `UPDATE user_statuses
       SET comment_count = comment_count + 1
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING comment_count`,
      [postId]
    );
    if (!countRes.rows[0]) {
      throw new AppError("Post not found", 404, "POST_NOT_FOUND");
    }
    const commentCount = Number(countRes.rows[0].comment_count ?? 0);

    return { commentId, commentCount, createdNotifications };
  });

  const comment = await fetchCommentItem(outcome.commentId, postId, userId);

  emitCommentNotifications(outcome.createdNotifications, {
    actorId: userId,
    actorName: comment.author?.name ?? "Someone",
    postId,
    commentId: outcome.commentId,
  });
  getSocketIO()?.emit(SOCKET_EVENTS.POST_COMMENT_UPDATED, {
    postId,
    commentId: outcome.commentId,
    commentCount: outcome.commentCount,
    action: "created",
  });

  return { comment, commentCount: outcome.commentCount };
}

export async function listPostComments(
  viewerUserId: string,
  postId: string,
  page: number,
  limit: number
): Promise<ListPostCommentsResult> {
  const postRes = await query<PostGateRow>(POST_GATE_SQL, [postId, viewerUserId]);
  const post = postRes.rows[0];
  if (!post) {
    throw new AppError("Post not found", 404, "POST_NOT_FOUND");
  }

  const where = `
    c.post_id = $1
    AND c.parent_comment_id IS NULL
    AND (
      c.deleted_at IS NULL
      OR EXISTS (
        SELECT 1 FROM post_comments d
        WHERE d.root_comment_id = c.id AND d.deleted_at IS NULL
      )
    )`;
  const offset = (page - 1) * limit;

  const res = await query<PostCommentRow & { total: number | string; id: string | null }>(
    `WITH total_count AS (
       SELECT COUNT(*)::int AS total FROM post_comments c WHERE ${where}
     ),
     page_rows AS (
       ${COMMENT_SELECT} WHERE ${where}
       ORDER BY c.created_at ASC, c.id ASC
       LIMIT $2 OFFSET $3
     )
     SELECT tc.total, pr.*
     FROM total_count tc
     LEFT JOIN page_rows pr ON TRUE
     ORDER BY pr.created_at ASC NULLS LAST, pr.id ASC NULLS LAST`,
    [postId, limit, offset]
  );

  const total = Number(res.rows[0]?.total ?? 0);
  const actualRows = res.rows.filter(
    (row): row is PostCommentRow & { total: number | string } => row.id !== null
  );
  return {
    items: await Promise.all(
      actualRows.map((row) => mapAndSignCommentRow(row, viewerUserId))
    ),
    commentCount: Number(post.comment_count ?? 0),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function listPostCommentReplies(
  viewerUserId: string,
  postId: string,
  commentId: string,
  page: number,
  limit: number
): Promise<ListPostCommentRepliesResult> {
  const postRes = await query<PostGateRow>(POST_GATE_SQL, [postId, viewerUserId]);
  if (!postRes.rows[0]) {
    throw new AppError("Post not found", 404, "POST_NOT_FOUND");
  }

  const parentRes = await query<{ id: string }>(
    `SELECT id FROM post_comments WHERE id = $1 AND post_id = $2`,
    [commentId, postId]
  );
  if (!parentRes.rows[0]) {
    throw new AppError("Comment not found", 404, "COMMENT_NOT_FOUND");
  }

  const where = `
    c.post_id = $1
    AND c.parent_comment_id = $2
    AND ${VISIBLE_COMMENT_CONDITION("c")}`;
  const offset = (page - 1) * limit;

  const res = await query<PostCommentRow & { total: number | string; id: string | null }>(
    `WITH total_count AS (
       SELECT COUNT(*)::int AS total FROM post_comments c WHERE ${where}
     ),
     page_rows AS (
       ${COMMENT_SELECT} WHERE ${where}
       ORDER BY c.created_at ASC, c.id ASC
       LIMIT $3 OFFSET $4
     )
     SELECT tc.total, pr.*
     FROM total_count tc
     LEFT JOIN page_rows pr ON TRUE
     ORDER BY pr.created_at ASC NULLS LAST, pr.id ASC NULLS LAST`,
    [postId, commentId, limit, offset]
  );

  const total = Number(res.rows[0]?.total ?? 0);
  const actualRows = res.rows.filter(
    (row): row is PostCommentRow & { total: number | string } => row.id !== null
  );
  return {
    items: await Promise.all(
      actualRows.map((row) => mapAndSignCommentRow(row, viewerUserId))
    ),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}

export async function updatePostComment(
  userId: string,
  postId: string,
  commentId: string,
  contentInput: string
): Promise<UpdatePostCommentResult> {
  const content = assertValidContent(contentInput);

  await withTransaction(async (client) => {
    const res = await client.query<{
      user_id: string;
      type: PostCommentType;
      deleted_at: Date | null;
    }>(
      `SELECT user_id, type, deleted_at FROM post_comments
       WHERE id = $1 AND post_id = $2
       FOR UPDATE`,
      [commentId, postId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new AppError("Comment not found", 404, "COMMENT_NOT_FOUND");
    }
    if (row.user_id !== userId) {
      throw new AppError("You can only edit your own comments", 403, "FORBIDDEN");
    }
    if (row.deleted_at !== null) {
      throw new AppError("Cannot edit a deleted comment", 400, "COMMENT_DELETED");
    }
    if (row.type === "audio") {
      throw new AppError(
        "Voice comments cannot be edited",
        400,
        "CANNOT_EDIT_VOICE_COMMENT"
      );
    }

    await client.query(
      `UPDATE post_comments SET content = $3, updated_at = NOW() WHERE id = $1 AND post_id = $2`,
      [commentId, postId, content]
    );

    // Mentions are re-resolved from the edited text; edits never send
    // notifications and never change comment_count.
    const mentionedUsers = await resolveMentionUsers(client, content, userId);
    await client.query(
      `DELETE FROM post_comment_mentions WHERE comment_id = $1`,
      [commentId]
    );
    await insertMentions(client, commentId, mentionedUsers);
  });

  const comment = await fetchCommentItem(commentId, postId, userId);
  const commentCount = await fetchPostCommentCount(postId);

  getSocketIO()?.emit(SOCKET_EVENTS.POST_COMMENT_UPDATED, {
    postId,
    commentId,
    commentCount,
    action: "updated",
  });

  return { comment, commentCount };
}

export async function deletePostComment(
  userId: string,
  postId: string,
  commentId: string
): Promise<DeletePostCommentResult> {
  const outcome = await withTransaction(async (client) => {
    const res = await client.query<{
      user_id: string;
      type: PostCommentType;
      audio_public_id: string | null;
      deleted_at: Date | null;
      post_author_id: string;
    }>(
      `SELECT c.user_id, c.type, c.audio_public_id, c.deleted_at, s.user_id AS post_author_id
       FROM post_comments c
       JOIN user_statuses s ON s.id = c.post_id
       WHERE c.id = $1 AND c.post_id = $2
       FOR UPDATE OF c`,
      [commentId, postId]
    );
    const row = res.rows[0];
    if (!row) {
      throw new AppError("Comment not found", 404, "COMMENT_NOT_FOUND");
    }
    if (row.user_id !== userId && row.post_author_id !== userId) {
      throw new AppError(
        "You can only delete your own comments or comments on your posts",
        403,
        "FORBIDDEN"
      );
    }

    const subtreeRes = await client.query<{
      id: string;
      type: PostCommentType;
      audio_public_id: string | null;
      deleted_at: Date | null;
    }>(
      `WITH RECURSIVE subtree AS (
         SELECT id, type, audio_public_id, deleted_at
         FROM post_comments
         WHERE id = $1 AND post_id = $2
         UNION ALL
         SELECT c.id, c.type, c.audio_public_id, c.deleted_at
         FROM post_comments c
         JOIN subtree s ON c.parent_comment_id = s.id
       )
       SELECT id, type, audio_public_id, deleted_at FROM subtree`,
      [commentId, postId]
    );

    const subtreeIds = subtreeRes.rows.map((r) => r.id);
    const activeDeletedCount = subtreeRes.rows.filter(
      (r) => r.deleted_at === null
    ).length;
    const audioKeys = subtreeRes.rows
      .filter((r) => r.type === "audio" && Boolean(r.audio_public_id))
      .map((r) => r.audio_public_id as string);

    if (subtreeIds.length > 0) {
      await client.query(
        `DELETE FROM notifications
         WHERE comment_id = ANY($1::uuid[])`,
        [subtreeIds]
      );
    }

    const deleted = await client.query(
      `DELETE FROM post_comments
       WHERE id = $1 AND post_id = $2`,
      [commentId, postId]
    );
    const transitioned = deleted.rowCount === 1;

    let commentCount: number;
    if (transitioned && activeDeletedCount > 0) {
      const countRes = await client.query<{ comment_count: number }>(
        `UPDATE user_statuses
         SET comment_count = GREATEST(comment_count - $2, 0)
         WHERE id = $1
         RETURNING comment_count`,
        [postId, activeDeletedCount]
      );
      commentCount = Number(countRes.rows[0]?.comment_count ?? 0);
    } else {
      commentCount = await fetchPostCommentCountInTx(client, postId);
    }

    return {
      commentCount,
      transitioned,
      audioKeys,
    };
  });

  if (outcome.audioKeys.length > 0 && isB2Configured()) {
    for (const audioKey of outcome.audioKeys) {
      void deleteB2File(audioKey).catch((err) => {
        console.error("[Comments] Failed to delete B2 voice comment audio:", {
          key: audioKey,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  getSocketIO()?.emit(SOCKET_EVENTS.POST_COMMENT_UPDATED, {
    postId,
    commentId,
    commentCount: outcome.commentCount,
    action: outcome.transitioned ? "deleted" : "updated",
  });

  return { postId, commentId, commentCount: outcome.commentCount, isDeleted: true };
}

interface VoiceCommentUploadTokenPayload {
  sub: string;
  postId: string;
  publicId: string;
  mimeType: string;
  maxBytes: number;
  purpose: "voice_comment_upload";
}

function normalizeVoiceCommentAudioMetadata(
  rawContentType: string | undefined,
  fileName?: string | null
): string {
  const base =
    (rawContentType || "")
      .split(";")[0]
      ?.trim()
      .toLowerCase() || "";
  if (!ALLOWED_VOICE_COMMENT_MIMES.has(base)) {
    throw new AppError(
      "Unsupported voice comment audio format",
      400,
      "UNSUPPORTED_VOICE_COMMENT_AUDIO"
    );
  }
  const cleanName = (fileName || "").trim();
  if (cleanName) {
    const baseName = cleanName.split(/[\\/]/).pop() ?? cleanName;
    const dotIdx = baseName.lastIndexOf(".");
    if (dotIdx >= 0 && dotIdx < baseName.length - 1) {
      const ext = baseName.slice(dotIdx + 1).toLowerCase();
      if (!ALLOWED_VOICE_COMMENT_EXTENSIONS.has(ext)) {
        throw new AppError(
          "Unsupported voice comment audio file extension",
          400,
          "UNSUPPORTED_VOICE_COMMENT_AUDIO_EXTENSION"
        );
      }
    }
  }
  return base;
}

function signVoiceCommentUploadToken(payload: VoiceCommentUploadTokenPayload): string {
  return jwt.sign(payload, config.jwt.secret, {
    algorithm: "HS256",
    expiresIn: "15m",
  });
}

function verifyVoiceCommentUploadToken(
  token: string,
  expectedUserId: string,
  expectedPostId: string
): VoiceCommentUploadTokenPayload {
  try {
    const decoded = jwt.verify(token, config.jwt.secret);
    if (
      typeof decoded === "string" ||
      decoded.purpose !== "voice_comment_upload" ||
      decoded.sub !== expectedUserId ||
      decoded.postId !== expectedPostId ||
      typeof decoded.publicId !== "string" ||
      !decoded.publicId
    ) {
      throw new AppError(
        "Invalid voice comment upload authorization token",
        400,
        "INVALID_VOICE_UPLOAD_TOKEN"
      );
    }
    return decoded as VoiceCommentUploadTokenPayload;
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      "Invalid or expired voice comment upload authorization token",
      400,
      "INVALID_VOICE_UPLOAD_TOKEN"
    );
  }
}

async function assertNotBlocked(userA: string, userB: string): Promise<void> {
  if (userA === userB) return;
  const rel = await getRelationshipBetweenUsers(userA, userB);
  if (rel?.status === "blocked") {
    throw new AppError(
      "You cannot comment on this content due to block settings",
      403,
      "USER_BLOCKED"
    );
  }
}

export async function authorizeVoiceCommentUpload(
  userId: string,
  postId: string,
  input: AuthorizeVoiceCommentInput
): Promise<AuthorizeVoiceCommentResult> {
  const normalizedMime = normalizeVoiceCommentAudioMetadata(
    input.mimeType,
    input.fileName
  );
  if (input.byteSize <= 0 || input.byteSize > MAX_VOICE_COMMENT_BYTES) {
    throw new AppError(
      "Voice comment audio exceeds maximum size of 1 MB",
      413,
      "VOICE_COMMENT_TOO_LARGE"
    );
  }
  if (
    input.durationSeconds <= 0 ||
    input.durationSeconds > MAX_VOICE_COMMENT_DURATION_SECONDS
  ) {
    throw new AppError(
      `Voice comment duration cannot exceed ${MAX_VOICE_COMMENT_DURATION_SECONDS} seconds`,
      400,
      "VOICE_COMMENT_TOO_LONG"
    );
  }

  const postRes = await query<PostGateRow>(POST_GATE_SQL, [postId, userId]);
  const post = postRes.rows[0];
  if (!post) {
    throw new AppError("Post not found", 404, "POST_NOT_FOUND");
  }
  await assertNotBlocked(userId, post.author_id);

  if (input.parentCommentId) {
    const parentRes = await query<{
      id: string;
      user_id: string;
      depth: number;
    }>(
      `SELECT id, user_id, depth FROM post_comments WHERE id = $1 AND post_id = $2`,
      [input.parentCommentId, postId]
    );
    const parent = parentRes.rows[0];
    if (!parent) {
      throw new AppError(
        "Parent comment does not belong to this post",
        400,
        "INVALID_PARENT_COMMENT"
      );
    }
    if (parent.depth + 1 > MAX_STORED_DEPTH) {
      throw new AppError(
        "Comment is nested too deeply",
        400,
        "MAX_COMMENT_DEPTH_EXCEEDED"
      );
    }
    await assertNotBlocked(userId, parent.user_id);
  }

  if (!isB2Configured()) {
    throw new AppError(
      "Backblaze B2 storage is required for voice comment uploads.",
      503,
      "B2_STORAGE_REQUIRED"
    );
  }

  const publicId = crypto.randomUUID();
  const folder = `${VOICE_COMMENT_PREFIX}/${userId}`;
  const objectKey = `${folder}/${publicId}`;
  const uploadUrl = await getB2SignedUploadUrl(objectKey, normalizedMime, {
    expiresInSeconds: 900,
  });
  const publicUrl = getPublicFileUrl(objectKey);
  const uploadToken = signVoiceCommentUploadToken({
    sub: userId,
    postId,
    publicId,
    mimeType: normalizedMime,
    maxBytes: input.byteSize,
    purpose: "voice_comment_upload",
  });

  return {
    uploadUrl,
    folder,
    publicId,
    uploadToken,
    publicUrl,
  };
}

export async function createVoiceComment(
  userId: string,
  postId: string,
  input: CreateVoiceCommentInput
): Promise<CreatePostCommentResult> {
  const token = verifyVoiceCommentUploadToken(input.uploadToken, userId, postId);
  const expectedObjectKey = `${VOICE_COMMENT_PREFIX}/${userId}/${token.publicId}`;
  if (input.publicId !== expectedObjectKey) {
    throw new AppError(
      "Uploaded voice comment key does not match authorization",
      400,
      "INVALID_VOICE_UPLOAD_TOKEN"
    );
  }
  if (
    typeof token.maxBytes === "number" &&
    input.bytes > token.maxBytes
  ) {
    throw new AppError(
      "Uploaded voice comment exceeds authorized byte size",
      400,
      "INVALID_VOICE_UPLOAD_TOKEN"
    );
  }

  const normalizedMime = normalizeVoiceCommentAudioMetadata(
    input.mimeType,
    input.fileName
  );
  if (input.bytes <= 0 || input.bytes > MAX_VOICE_COMMENT_BYTES) {
    throw new AppError(
      "Voice comment audio exceeds maximum size of 1 MB",
      413,
      "VOICE_COMMENT_TOO_LARGE"
    );
  }
  if (
    input.durationSeconds <= 0 ||
    input.durationSeconds > MAX_VOICE_COMMENT_DURATION_SECONDS
  ) {
    throw new AppError(
      `Voice comment duration cannot exceed ${MAX_VOICE_COMMENT_DURATION_SECONDS} seconds`,
      400,
      "VOICE_COMMENT_TOO_LONG"
    );
  }
  if (!isValidB2MediaUrl(input.secureUrl, expectedObjectKey)) {
    throw new AppError(
      "Audio URL must be a valid Backblaze B2 HTTPS URL for the authorized upload",
      400,
      "INVALID_AUDIO_URL"
    );
  }

  const canonicalAudioUrl = isB2Configured()
    ? getPublicFileUrl(expectedObjectKey)
    : input.secureUrl;

  const waveform = Array.isArray(input.waveform)
    ? input.waveform
        .slice(0, 64)
        .map((v) =>
          Number(Math.min(1, Math.max(0.08, Number(v) || 0.08)).toFixed(3))
        )
    : null;

  let outcome: {
    commentId: string;
    commentCount: number;
    createdNotifications: CreatedNotification[];
  };

  const blockedMap = await getBlockedStatusMapForUser(userId);

  try {
    outcome = await withTransaction(async (client) => {
      const postRes = await client.query<PostGateRow>(POST_GATE_SQL, [
        postId,
        userId,
      ]);
      const post = postRes.rows[0];
      if (!post) {
        throw new AppError("Post not found", 404, "POST_NOT_FOUND");
      }
      if (blockedMap.has(post.author_id)) {
        throw new AppError(
          "You cannot interact with this user",
          403,
          "USER_BLOCKED"
        );
      }

      let parent: {
        id: string;
        user_id: string;
        root_comment_id: string;
        depth: number;
      } | null = null;
      let depth = 0;
      let rootCommentId: string | null = null;

      if (input.parentCommentId) {
        const parentRes = await client.query<{
          id: string;
          user_id: string;
          root_comment_id: string;
          depth: number;
        }>(
          `SELECT id, user_id, root_comment_id, depth
           FROM post_comments
           WHERE id = $1 AND post_id = $2
           FOR UPDATE`,
          [input.parentCommentId, postId]
        );
        parent = parentRes.rows[0] ?? null;
        if (!parent) {
          throw new AppError(
            "Parent comment does not belong to this post",
            400,
            "INVALID_PARENT_COMMENT"
          );
        }
        depth = parent.depth + 1;
        if (depth > MAX_STORED_DEPTH) {
          throw new AppError(
            "Comment is nested too deeply",
            400,
            "MAX_COMMENT_DEPTH_EXCEEDED"
          );
        }
        if (blockedMap.has(parent.user_id)) {
          throw new AppError(
            "You cannot interact with this user",
            403,
            "USER_BLOCKED"
          );
        }
        rootCommentId = parent.root_comment_id;
      }

      const commentId = crypto.randomUUID();
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO post_comments (
           id,
           post_id,
           user_id,
           parent_comment_id,
           root_comment_id,
           type,
           content,
           audio_public_id,
           audio_url,
           audio_mime_type,
           audio_byte_size,
           audio_duration_seconds,
           audio_waveform,
           depth
         )
         VALUES ($1, $2, $3, $4, $5, 'audio', '', $6, $7, $8, $9, $10, $11::jsonb, $12)
         RETURNING id`,
        [
          commentId,
          postId,
          userId,
          input.parentCommentId ?? null,
          rootCommentId ?? commentId,
          expectedObjectKey,
          canonicalAudioUrl,
          normalizedMime,
          input.bytes,
          input.durationSeconds,
          waveform ? JSON.stringify(waveform) : null,
          depth,
        ]
      );
      if (!inserted.rows[0]) {
        throw new AppError(
          "Failed to create voice comment",
          500,
          "COMMENT_CREATE_FAILED"
        );
      }

      const recipients = new Map<string, CommentNotificationType>();
      if (parent) {
        recipients.set(parent.user_id, "comment_reply");
      } else {
        recipients.set(post.author_id, "post_comment");
      }
      recipients.delete(userId);
      for (const blockedId of blockedMap.keys()) {
        recipients.delete(blockedId);
      }

      const createdNotifications: CreatedNotification[] = [];
      const recipientEntries = Array.from(recipients.entries());
      if (recipientEntries.length > 0) {
        const notificationResult = await client.query<{
          id: string;
          created_at: Date;
          recipient_id: string;
          type: CommentNotificationType;
        }>(
          `INSERT INTO notifications (recipient_id, actor_id, type, status_id, comment_id)
           SELECT t.recipient_id, $2, t.type, $3, $4
           FROM unnest($1::uuid[], $5::text[]) AS t(recipient_id, type)
           RETURNING id, created_at, recipient_id, type`,
          [
            recipientEntries.map(([r]) => r),
            userId,
            postId,
            commentId,
            recipientEntries.map(([, t]) => t),
          ]
        );
        for (const row of notificationResult.rows) {
          createdNotifications.push({
            id: row.id,
            createdAt: row.created_at,
            recipientId: row.recipient_id,
            type: row.type,
          });
        }
      }

      const countRes = await client.query<{ comment_count: number }>(
        `UPDATE user_statuses
         SET comment_count = comment_count + 1
         WHERE id = $1 AND deleted_at IS NULL
         RETURNING comment_count`,
        [postId]
      );
      if (!countRes.rows[0]) {
        throw new AppError("Post not found", 404, "POST_NOT_FOUND");
      }
      const commentCount = Number(countRes.rows[0].comment_count ?? 0);

      return { commentId, commentCount, createdNotifications };
    });
  } catch (error) {
    if (isB2Configured()) {
      await deleteB2File(expectedObjectKey).catch(() => {});
    }
    throw error;
  }

  const comment = await fetchCommentItem(outcome.commentId, postId, userId);

  emitCommentNotifications(outcome.createdNotifications, {
    actorId: userId,
    actorName: comment.author?.name ?? "Someone",
    postId,
    commentId: outcome.commentId,
    isVoice: true,
  });
  getSocketIO()?.emit(SOCKET_EVENTS.POST_COMMENT_UPDATED, {
    postId,
    commentId: outcome.commentId,
    commentCount: outcome.commentCount,
    action: "created",
  });

  return { comment, commentCount: outcome.commentCount };
}

async function fetchPostCommentCountInTx(
  client: PoolClient,
  postId: string
): Promise<number> {
  const res = await client.query<{ comment_count: number }>(
    `SELECT comment_count FROM user_statuses WHERE id = $1`,
    [postId]
  );
  return Number(res.rows[0]?.comment_count ?? 0);
}


