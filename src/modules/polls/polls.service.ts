import { query, withTransaction } from "../../config/database";
import { AppError } from "../../utils/app-error";
import { getBlockedStatusMapForUser } from "../relationships/relationships.queries";
import { syncStatusHashtags } from "../statuses/hashtags.helper";
import {
  attachMentionsToStatuses,
  syncPostMentions,
} from "../statuses/mentions.helper";
import { getStatusById } from "../statuses/statuses.service";
import { assertSpaceExists, attachSpaceToStatuses } from "../spaces/spaces.helper";
import type { StatusItem } from "../statuses/statuses.types";
import { buildPollData, type PollJoinedRow } from "./polls.helper";
import type {
  PollData,
  PollDurationHours,
  PollResultsData,
} from "./polls.types";

async function assertPollAccessible(
  pollId: string,
  viewerUserId: string
): Promise<{ pollId: string; statusId: string; creatorId: string }> {
  const res = await query<{
    id: string;
    status_id: string;
    user_id: string;
  }>(
    `SELECT p.id, p.status_id, p.user_id
     FROM polls p
     JOIN user_statuses s ON s.id = p.status_id
     JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
     WHERE p.id = $1
       AND s.deleted_at IS NULL
       AND s.visibility = 'public'`,
    [pollId]
  );

  const row = res.rows[0];
  if (!row) {
    throw new AppError("Poll not found", 404, "POLL_NOT_FOUND");
  }

  if (row.user_id !== viewerUserId) {
    const blockMap = await getBlockedStatusMapForUser(viewerUserId);
    if (blockMap.get(row.user_id)) {
      throw new AppError("Poll not found", 404, "POLL_NOT_FOUND");
    }
  }

  return {
    pollId: row.id,
    statusId: row.status_id,
    creatorId: row.user_id,
  };
}

async function fetchPollDataInternal(
  pollId: string,
  viewerUserId: string
): Promise<PollData> {
  const [rowsRes, voteRes] = await Promise.all([
    query<PollJoinedRow>(
      `SELECT
         p.id AS poll_id,
         p.status_id,
         p.user_id,
         p.question,
         p.expires_at,
         p.is_closed,
         p.closed_at,
         p.created_at,
         o.id AS option_id,
         o.option_text,
         o.position,
         o.vote_count
       FROM polls p
       JOIN poll_options o ON o.poll_id = p.id
       WHERE p.id = $1
       ORDER BY o.position ASC`,
      [pollId]
    ),
    query<{ option_id: string }>(
      `SELECT option_id
       FROM poll_votes
       WHERE poll_id = $1 AND user_id = $2`,
      [pollId, viewerUserId]
    ),
  ]);

  if (rowsRes.rows.length === 0) {
    throw new AppError("Poll not found", 404, "POLL_NOT_FOUND");
  }

  return buildPollData(
    rowsRes.rows,
    voteRes.rows[0]?.option_id ?? null
  );
}

export async function createPoll(
  userId: string,
  input: {
    question: string;
    options: string[];
    durationHours: PollDurationHours;
    spaceId?: string | null;
  }
): Promise<StatusItem> {
  const question = input.question.trim();
  const options = input.options.map((opt) => opt.trim());
  const spaceId = input.spaceId ?? null;

  const created = await withTransaction(async (client) => {
    if (spaceId) {
      await assertSpaceExists(spaceId, client);
    }
    const statusRes = await client.query<{ id: string }>(
      `INSERT INTO user_statuses (user_id, type, text_content, visibility, space_id)
       VALUES ($1, 'poll', $2, 'public', $3)
       RETURNING id`,
      [userId, question, spaceId]
    );
    const statusId = statusRes.rows[0].id;

    const pollRes = await client.query<{ id: string }>(
      `INSERT INTO polls (status_id, user_id, question, expires_at)
       VALUES ($1, $2, $3, NOW() + make_interval(hours => $4))
       RETURNING id`,
      [statusId, userId, question, input.durationHours]
    );
    const pollId = pollRes.rows[0].id;

    for (let i = 0; i < options.length; i += 1) {
      await client.query(
        `INSERT INTO poll_options (poll_id, option_text, position)
         VALUES ($1, $2, $3)`,
        [pollId, options[i], i]
      );
    }

    await syncStatusHashtags(client, statusId, question);
    await syncPostMentions(client, statusId, question, userId);

    return { statusId, pollId };
  });

  const statusItem = await getStatusById(created.statusId, userId);
  const [withMentions] = await attachMentionsToStatuses([statusItem]);
  const [withSpace] = await attachSpaceToStatuses([withMentions]);
  return withSpace;
}

export async function getPollById(
  pollId: string,
  viewerUserId: string
): Promise<PollData> {
  await assertPollAccessible(pollId, viewerUserId);
  return fetchPollDataInternal(pollId, viewerUserId);
}

export async function getPollResults(
  pollId: string,
  viewerUserId: string
): Promise<PollResultsData> {
  const poll = await getPollById(pollId, viewerUserId);
  return {
    pollId: poll.id,
    statusId: poll.statusId,
    question: poll.question,
    options: poll.options,
    totalVotes: poll.totalVotes,
    expiresAt: poll.expiresAt,
    isClosed: poll.isClosed,
    isExpired: poll.isExpired,
    closedAt: poll.closedAt,
    hasVoted: poll.hasVoted,
    userVotedOptionId: poll.userVotedOptionId,
  };
}

export async function voteOnPoll(
  pollId: string,
  userId: string,
  optionId: string
): Promise<PollData> {
  await assertPollAccessible(pollId, userId);

  return withTransaction(async (client) => {
    const pollRes = await client.query<{
      id: string;
      status_id: string;
      user_id: string;
      question: string;
      expires_at: Date;
      is_closed: boolean;
      is_expired_db: boolean;
      closed_at: Date | null;
      created_at: Date;
    }>(
      `SELECT p.id, p.status_id, p.user_id, p.question, p.expires_at, p.is_closed,
              (p.expires_at <= NOW()) AS is_expired_db,
              p.closed_at, p.created_at
       FROM polls p
       JOIN user_statuses s ON s.id = p.status_id
       WHERE p.id = $1
         AND s.deleted_at IS NULL
         AND s.visibility = 'public'
       FOR UPDATE OF p`,
      [pollId]
    );

    const poll = pollRes.rows[0];
    if (!poll) {
      throw new AppError("Poll not found", 404, "POLL_NOT_FOUND");
    }

    if (poll.is_closed) {
      throw new AppError("This poll is closed", 400, "POLL_CLOSED");
    }

    if (poll.is_expired_db) {
      throw new AppError("This poll has expired", 400, "POLL_EXPIRED");
    }

    const optionRes = await client.query<{ id: string }>(
      `SELECT id FROM poll_options WHERE id = $1 AND poll_id = $2`,
      [optionId, pollId]
    );
    if (!optionRes.rows[0]) {
      throw new AppError(
        "Poll option not found",
        404,
        "POLL_OPTION_NOT_FOUND"
      );
    }

    const insertRes = await client.query<{ id: string }>(
      `INSERT INTO poll_votes (poll_id, option_id, user_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (poll_id, user_id) DO NOTHING
       RETURNING id`,
      [pollId, optionId, userId]
    );

    if (insertRes.rowCount === 0) {
      throw new AppError(
        "You have already voted on this poll",
        409,
        "POLL_ALREADY_VOTED"
      );
    }

    await client.query(
      `UPDATE poll_options
       SET vote_count = vote_count + 1
       WHERE id = $1 AND poll_id = $2`,
      [optionId, pollId]
    );

    const updatedOptionsRes = await client.query<PollJoinedRow>(
      `SELECT
         p.id AS poll_id,
         p.status_id,
         p.user_id,
         p.question,
         p.expires_at,
         p.is_closed,
         p.closed_at,
         p.created_at,
         o.id AS option_id,
         o.option_text,
         o.position,
         o.vote_count
       FROM polls p
       JOIN poll_options o ON o.poll_id = p.id
       WHERE p.id = $1
       ORDER BY o.position ASC`,
      [pollId]
    );

    return buildPollData(updatedOptionsRes.rows, optionId);
  });
}

export async function closePoll(
  pollId: string,
  userId: string
): Promise<PollData> {
  const meta = await assertPollAccessible(pollId, userId);

  if (meta.creatorId !== userId) {
    throw new AppError(
      "Only the poll creator can close this poll",
      403,
      "POLL_CLOSE_FORBIDDEN"
    );
  }

  await query(
    `UPDATE polls
     SET is_closed = TRUE,
         closed_at = COALESCE(closed_at, NOW())
     WHERE id = $1 AND user_id = $2`,
    [pollId, userId]
  );

  return fetchPollDataInternal(pollId, userId);
}
