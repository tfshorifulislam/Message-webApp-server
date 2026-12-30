import { query } from "../../config/database";
import type { StatusItem } from "../statuses/statuses.types";
import type { PollData, PollOptionData } from "./polls.types";

export interface PollJoinedRow {
  poll_id: string;
  status_id: string;
  user_id: string;
  question: string;
  expires_at: Date;
  is_closed: boolean;
  closed_at: Date | null;
  created_at: Date;
  option_id: string;
  option_text: string;
  position: number;
  vote_count: number;
}

export function buildPollData(
  rows: PollJoinedRow[],
  userVotedOptionId: string | null,
  nowMs: number = Date.now()
): PollData {
  const first = rows[0];
  const totalVotes = rows.reduce(
    (sum, r) => sum + Math.max(0, Number(r.vote_count ?? 0)),
    0
  );
  const expiresAtMs = new Date(first.expires_at).getTime();
  const isExpired = expiresAtMs <= nowMs;

  const options: PollOptionData[] = rows.map((r) => {
    const voteCount = Math.max(0, Number(r.vote_count ?? 0));
    const percentage =
      totalVotes > 0 ? Math.round((voteCount / totalVotes) * 100) : 0;
    return {
      id: r.option_id,
      text: r.option_text,
      position: Number(r.position),
      voteCount,
      percentage,
    };
  });

  return {
    id: first.poll_id,
    statusId: first.status_id,
    userId: first.user_id,
    question: first.question,
    options,
    totalVotes,
    expiresAt: new Date(first.expires_at).toISOString(),
    isClosed: Boolean(first.is_closed),
    isExpired,
    closedAt: first.closed_at ? new Date(first.closed_at).toISOString() : null,
    createdAt: new Date(first.created_at).toISOString(),
    hasVoted: userVotedOptionId !== null,
    userVotedOptionId,
  };
}

/**
 * Batch-hydrates `poll` onto StatusItem arrays using at most 2 indexed queries
 * for all `type === 'poll'` items on the page, avoiding per-post N+1 lookups.
 */
export async function attachPollsToStatuses<T extends StatusItem>(
  items: T[],
  viewerUserId?: string
): Promise<T[]> {
  if (items.length === 0) return items;

  const pollStatusIds = Array.from(
    new Set(
      items.filter((item) => item.type === "poll").map((item) => item.id)
    )
  );
  if (pollStatusIds.length === 0) return items;

  const [pollRowsRes, votesRes] = await Promise.all([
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
       WHERE p.status_id = ANY($1::uuid[])
       ORDER BY p.status_id, o.position ASC`,
      [pollStatusIds]
    ),
    viewerUserId
      ? query<{ status_id: string; option_id: string }>(
          `SELECT p.status_id, pv.option_id
           FROM poll_votes pv
           JOIN polls p ON p.id = pv.poll_id
           WHERE pv.user_id = $1 AND p.status_id = ANY($2::uuid[])`,
          [viewerUserId, pollStatusIds]
        )
      : Promise.resolve({
          rows: [] as Array<{ status_id: string; option_id: string }>,
        }),
  ]);

  const rowsByStatus = new Map<string, PollJoinedRow[]>();
  for (const row of pollRowsRes.rows) {
    const list = rowsByStatus.get(row.status_id);
    if (list) {
      list.push(row);
    } else {
      rowsByStatus.set(row.status_id, [row]);
    }
  }

  const voteByStatus = new Map<string, string>();
  for (const v of votesRes.rows) {
    voteByStatus.set(v.status_id, v.option_id);
  }

  const nowMs = Date.now();
  return items.map((item) => {
    if (item.type !== "poll") return item;
    const rows = rowsByStatus.get(item.id);
    if (!rows || rows.length === 0) return item;
    return {
      ...item,
      poll: buildPollData(rows, voteByStatus.get(item.id) ?? null, nowMs),
    };
  });
}
