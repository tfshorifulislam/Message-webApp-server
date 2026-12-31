import { query } from "../../config/database";
import type { RelationshipStatus } from "../conversations/conversations.types";

export interface RelationshipRecord {
  id: string;
  pair_key: string;
  user_one_id: string;
  user_two_id: string;
  status: RelationshipStatus;
  initiator_id: string;
  blocked_by: string | null;
  pending_message_count: number;
  pending_char_count: number;
  accepted_at: Date | null;
}

export function buildPairKey(
  userA: string,
  userB: string
): { pairKey: string; userOneId: string; userTwoId: string } {
  const [userOneId, userTwoId] = [userA, userB].sort();
  return {
    pairKey: `${userOneId}:${userTwoId}`,
    userOneId,
    userTwoId,
  };
}

export async function getRelationshipBetweenUsers(
  userA: string,
  userB: string
): Promise<RelationshipRecord | null> {
  const { pairKey } = buildPairKey(userA, userB);
  const res = await query<RelationshipRecord>(
    `SELECT id, pair_key, user_one_id, user_two_id, status, initiator_id,
            blocked_by, pending_message_count, pending_char_count, accepted_at
     FROM user_relationships
     WHERE pair_key = $1`,
    [pairKey]
  );
  return res.rows[0] ?? null;
}

export async function getBlockedStatusMapForUser(
  userId: string
): Promise<Map<string, { blockedBy: string | null }>> {
  const res = await query<{ other_user_id: string; blocked_by: string | null }>(
    `SELECT
       CASE WHEN user_one_id = $1 THEN user_two_id ELSE user_one_id END AS other_user_id,
       blocked_by
     FROM user_relationships
     WHERE (user_one_id = $1 OR user_two_id = $1)
       AND status = 'blocked'`,
    [userId]
  );
  const map = new Map<string, { blockedBy: string | null }>();
  for (const row of res?.rows ?? []) {
    map.set(row.other_user_id, { blockedBy: row.blocked_by ?? null });
  }
  return map;
}

export async function getBlockedUserIdsForUser(
  userId: string
): Promise<Set<string>> {
  const map = await getBlockedStatusMapForUser(userId);
  return new Set(map.keys());
}
