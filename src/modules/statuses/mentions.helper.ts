import type { PoolClient } from "pg";

import { query } from "../../config/database";
import { getSocketIO } from "../../sockets/io";
import { SOCKET_EVENTS } from "../../sockets/socket.constants";
import { resolveMentionUsers } from "../comments/comments.service";
import { createCommentNotification } from "../notifications/notifications.service";
import { sendPushToUsers } from "../notifications/push.service";
import type { PostMention, StatusItem } from "./statuses.types";

export interface CreatedPostMentionNotification {
  id: string;
  createdAt: Date;
  recipientId: string;
}

/**
 * Resolves @username mentions from a post caption, persists them to
 * `post_mentions`, and optionally creates `post_mention` notifications
 * (on publish only — edits re-sync mentions without re-notifying).
 */
export async function syncPostMentions(
  client: PoolClient,
  statusId: string,
  caption: string | null | undefined,
  actorUserId: string,
  options?: { isEdit?: boolean; notify?: boolean }
): Promise<CreatedPostMentionNotification[]> {
  const mentionedUsers = await resolveMentionUsers(
    client,
    caption ?? "",
    actorUserId
  );

  if (options?.isEdit) {
    await client.query(`DELETE FROM post_mentions WHERE status_id = $1`, [
      statusId,
    ]);
  }

  if (mentionedUsers.length > 0) {
    await client.query(
      `INSERT INTO post_mentions (status_id, user_id)
       SELECT $1, user_id
       FROM unnest($2::uuid[]) AS t(user_id)
       ON CONFLICT (status_id, user_id) DO NOTHING`,
      [statusId, mentionedUsers.map((u) => u.id)]
    );
  }

  if (!options?.notify || mentionedUsers.length === 0) {
    return [];
  }

  const created: CreatedPostMentionNotification[] = [];
  for (const mentioned of mentionedUsers) {
    const row = await createCommentNotification(client, {
      recipientId: mentioned.id,
      actorId: actorUserId,
      type: "post_mention",
      statusId,
      commentId: null,
    });
    if (row) {
      created.push({
        id: row.id,
        createdAt: row.createdAt,
        recipientId: mentioned.id,
      });
    }
  }
  return created;
}

export function emitPostMentionNotifications(
  created: CreatedPostMentionNotification[],
  input: {
    actorId: string;
    actorName: string;
    statusId: string;
  }
): void {
  if (created.length === 0) return;
  const io = getSocketIO();

  for (const notification of created) {
    io?.to(`user:${notification.recipientId}`).emit(SOCKET_EVENTS.NOTIFICATION_NEW, {
      id: notification.id,
      type: "post_mention",
      actorId: input.actorId,
      recipientId: notification.recipientId,
      postId: input.statusId,
      statusId: input.statusId,
      commentId: null,
      readAt: null,
      createdAt: new Date(notification.createdAt).toISOString(),
    });
  }

  void sendPushToUsers(
    created.map((n) => n.recipientId),
    {
      title: "beeSky",
      body: `${input.actorName} mentioned you in a post`,
      data: {
        type: "post_mention",
        postId: input.statusId,
        statusId: input.statusId,
        actorId: input.actorId,
      },
    }
  ).catch((error) => {
    console.error("Failed to send post mention push notifications:", error);
  });
}

/**
 * Batch-hydrates `mentionedUsers` onto StatusItem arrays using a single query,
 * skipping the DB altogether when no caption in the batch contains `@`.
 */
export async function attachMentionsToStatuses<T extends StatusItem>(
  items: T[]
): Promise<T[]> {
  if (items.length === 0) return items;

  const candidateIds = items
    .filter((item) => item.textContent?.includes("@"))
    .map((item) => item.id);

  if (candidateIds.length === 0) {
    return items.map((item) =>
      item.mentionedUsers ? item : { ...item, mentionedUsers: [] }
    );
  }

  const res = await query<{
    status_id: string;
    id: string;
    username: string;
  }>(
    `SELECT pm.status_id, u.id, u.username
     FROM post_mentions pm
     JOIN users u ON u.id = pm.user_id AND u.is_active = TRUE
     WHERE pm.status_id = ANY($1::uuid[])
     ORDER BY u.username ASC`,
    [candidateIds]
  );

  const byStatus = new Map<string, PostMention[]>();
  for (const row of res.rows) {
    const list = byStatus.get(row.status_id) ?? [];
    list.push({ id: row.id, username: row.username });
    byStatus.set(row.status_id, list);
  }

  return items.map((item) => ({
    ...item,
    mentionedUsers: byStatus.get(item.id) ?? item.mentionedUsers ?? [],
  }));
}
