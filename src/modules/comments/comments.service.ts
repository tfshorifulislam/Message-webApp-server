import crypto from "crypto";
import type { PoolClient } from "pg";
import { query, withTransaction } from "../../config/database";
import { getSocketIO } from "../../sockets/io";
import { AppError } from "../../utils/app-error";
import {
  isVerifiedUntilActive,
  verifiedUntilToIso,
} from "../subscription/verified-status";
import { createCommentNotification } from "../notifications/notifications.service";
import { sendPushToUsers } from "../notifications/push.service";
import {
  CreatePostCommentInput,
  CreatePostCommentResult,
  DeletePostCommentResult,
  ListPostCommentRepliesResult,
  ListPostCommentsResult,
  PostCommentItem,
  UpdatePostCommentResult,
} from "./comments.types";
import { MAX_COMMENT_CONTENT_LENGTH, MAX_COMMENT_DEPTH } from "./comments.validation";

/** Depths run 0..MAX_COMMENT_DEPTH-1 (top-level comments are depth 0). */
const MAX_STORED_DEPTH = MAX_COMMENT_DEPTH - 1;
const MAX_MENTIONS_PER_COMMENT = 50;

interface PostCommentRow {
  id: string;
  post_id: string;
  user_id: string;
  parent_comment_id: string | null;
  root_comment_id: string;
  content: string;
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
    c.content,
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

function mapCommentRow(row: PostCommentRow, viewerUserId: string): PostCommentItem {
  const isDeleted = row.deleted_at !== null;
  return {
    id: row.id,
    postId: row.post_id,
    parentCommentId: row.parent_comment_id,
    rootCommentId: row.root_comment_id,
    depth: Number(row.depth),
    content: isDeleted ? "" : row.content,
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
  for (const match of content.matchAll(/(?:^|\s)@([A-Za-z0-9_]{2,50})/g)) {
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
  return mapCommentRow(res.rows[0], viewerUserId);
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
  }
): void {
  const io = getSocketIO();
  const titles: Record<CommentNotificationType, string> = {
    post_comment: "commented on your post",
    comment_reply: "replied to your comment",
    comment_mention: "mentioned you in a comment",
  };

  for (const notification of created) {
    io?.to(`user:${notification.recipientId}`).emit("notification:new", {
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
        title: "Callink",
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

  const outcome = await withTransaction(async (client) => {
    const postRes = await client.query<PostGateRow>(
      `${POST_GATE_SQL} FOR UPDATE OF s`,
      [postId, userId]
    );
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

    const countRes = await client.query<{ comment_count: number }>(
      `UPDATE user_statuses
       SET comment_count = comment_count + 1
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING comment_count`,
      [postId]
    );
    const commentCount = Number(countRes.rows[0]?.comment_count ?? 0);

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

    return { commentId, commentCount, createdNotifications };
  });

  const comment = await fetchCommentItem(outcome.commentId, postId, userId);

  emitCommentNotifications(outcome.createdNotifications, {
    actorId: userId,
    actorName: comment.author?.name ?? "Someone",
    postId,
    commentId: outcome.commentId,
  });
  getSocketIO()?.emit("post:comment:updated", {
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

  const [countRes, rowsRes] = await Promise.all([
    query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM post_comments c WHERE ${where}`,
      [postId]
    ),
    query<PostCommentRow>(
      `${COMMENT_SELECT} WHERE ${where}
       ORDER BY c.created_at ASC, c.id ASC
       LIMIT $2 OFFSET $3`,
      [postId, limit, offset]
    ),
  ]);

  const total = Number(countRes.rows[0]?.total ?? 0);
  return {
    items: rowsRes.rows.map((row) => mapCommentRow(row, viewerUserId)),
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

  const [countRes, rowsRes] = await Promise.all([
    query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM post_comments c WHERE ${where}`,
      [postId, commentId]
    ),
    query<PostCommentRow>(
      `${COMMENT_SELECT} WHERE ${where}
       ORDER BY c.created_at ASC, c.id ASC
       LIMIT $3 OFFSET $4`,
      [postId, commentId, limit, offset]
    ),
  ]);

  const total = Number(countRes.rows[0]?.total ?? 0);
  return {
    items: rowsRes.rows.map((row) => mapCommentRow(row, viewerUserId)),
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
      deleted_at: Date | null;
    }>(
      `SELECT user_id, deleted_at FROM post_comments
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

  getSocketIO()?.emit("post:comment:updated", {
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
      deleted_at: Date | null;
      post_author_id: string;
    }>(
      `SELECT c.user_id, c.deleted_at, s.user_id AS post_author_id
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

    let decremented = false;
    if (row.deleted_at === null) {
      const updated = await client.query(
        `UPDATE post_comments
         SET deleted_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND deleted_at IS NULL`,
        [commentId]
      );
      decremented = updated.rowCount === 1;
    }

    let commentCount = await fetchPostCommentCountInTx(client, postId);
    if (decremented) {
      const countRes = await client.query<{ comment_count: number }>(
        `UPDATE user_statuses
         SET comment_count = GREATEST(comment_count - 1, 0)
         WHERE id = $1
         RETURNING comment_count`,
        [postId]
      );
      commentCount = Number(countRes.rows[0]?.comment_count ?? commentCount);
    }

    return { commentCount, transitioned: decremented };
  });

  getSocketIO()?.emit("post:comment:updated", {
    postId,
    commentId,
    commentCount: outcome.commentCount,
    action: outcome.transitioned ? "deleted" : "updated",
  });

  return { postId, commentId, commentCount: outcome.commentCount, isDeleted: true };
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


