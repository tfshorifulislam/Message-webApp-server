import { query, withTransaction } from "../../config/database";
import { AppError } from "../../utils/app-error";
import { attachPollsToStatuses } from "../polls/polls.helper";
import { getRelationshipBetweenUsers } from "../relationships/relationships.queries";
import { attachMentionsToStatuses } from "../statuses/mentions.helper";
import {
  applyPendingLoveOverlay,
  mapAndSignStatusRow,
  runWithLoveReadConsistency,
  type StatusRow,
} from "../statuses/statuses.service";
import type { PaginatedStatuses } from "../statuses/statuses.types";
import {
  MAX_JOINED_OTHER_SPACES,
  MAX_OWNED_SPACES,
  MAX_TOTAL_USER_SPACES,
  type PaginatedSpaces,
  type SpaceItem,
} from "./spaces.types";

interface SpaceRow {
  id: string;
  name: string;
  description: string;
  creator_id: string | null;
  member_count: number | string;
  is_member?: boolean;
  created_at: Date;
}

function mapSpaceRow(row: SpaceRow): SpaceItem {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    creatorId: row.creator_id,
    memberCount: Number(row.member_count ?? 0),
    isMember: Boolean(row.is_member),
    createdAt: row.created_at.toISOString(),
  };
}

function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, "\\$&");
}

export async function createSpace(
  creatorId: string,
  input: { name: string; description?: string }
): Promise<SpaceItem> {
  const trimmedName = input.name.trim();
  const normalizedName = trimmedName.toLowerCase();
  const description = (input.description ?? "").trim();

  return withTransaction(async (client) => {
    // Serialize concurrent creation/join operations per user so the 5-Space
    // membership limit cannot be bypassed by parallel requests.
    const userRes = await client.query<{ id: string }>(
      `SELECT id FROM users WHERE id = $1 AND is_active = TRUE FOR UPDATE`,
      [creatorId]
    );
    if (userRes.rows.length === 0) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }

    const existingRes = await client.query<{ id: string }>(
      `SELECT id FROM spaces WHERE normalized_name = $1`,
      [normalizedName]
    );
    if (existingRes.rows.length > 0) {
      throw new AppError(
        "A Space with this name already exists",
        409,
        "SPACE_NAME_TAKEN"
      );
    }

    const [ownedCountRes, totalCountRes] = await Promise.all([
      client.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM spaces WHERE creator_id = $1`,
        [creatorId]
      ),
      client.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM space_memberships WHERE user_id = $1`,
        [creatorId]
      ),
    ]);
    const ownedCount = Number(ownedCountRes.rows[0]?.count ?? 0);
    if (ownedCount >= MAX_OWNED_SPACES) {
      throw new AppError(
        `You can create a maximum of ${MAX_OWNED_SPACES} Spaces (you can still join up to ${MAX_JOINED_OTHER_SPACES} Spaces created by others)`,
        400,
        "SPACE_CREATE_LIMIT_REACHED",
        {
          limit: MAX_OWNED_SPACES,
          joinedOtherLimit: MAX_JOINED_OTHER_SPACES,
          totalLimit: MAX_TOTAL_USER_SPACES,
        }
      );
    }

    const totalCount = Number(totalCountRes.rows[0]?.count ?? 0);
    if (totalCount >= MAX_TOTAL_USER_SPACES) {
      throw new AppError(
        `You can belong to a maximum of ${MAX_TOTAL_USER_SPACES} Spaces (${MAX_OWNED_SPACES} owned and ${MAX_JOINED_OTHER_SPACES} joined)`,
        400,
        "SPACE_TOTAL_LIMIT_REACHED",
        { limit: MAX_TOTAL_USER_SPACES }
      );
    }

    const res = await client.query<SpaceRow>(
      `INSERT INTO spaces (name, normalized_name, description, creator_id, member_count)
       VALUES ($1, $2, $3, $4, 1)
       ON CONFLICT (normalized_name) DO NOTHING
       RETURNING id, name, description, creator_id, member_count, TRUE AS is_member, created_at`,
      [trimmedName, normalizedName, description, creatorId]
    );
    if (res.rows.length === 0) {
      throw new AppError(
        "A Space with this name already exists",
        409,
        "SPACE_NAME_TAKEN"
      );
    }

    const space = res.rows[0];
    await client.query(
      `INSERT INTO space_memberships (space_id, user_id)
       VALUES ($1, $2)`,
      [space.id, creatorId]
    );

    return mapSpaceRow(space);
  });
}

export async function updateSpace(
  spaceId: string,
  requesterUserId: string,
  input: { name?: string; description?: string }
): Promise<SpaceItem> {
  const checkRes = await query<{
    id: string;
    name: string;
    description: string;
    creator_id: string | null;
    requester_role: string | null;
  }>(
    `SELECT sp.id, sp.name, sp.description, sp.creator_id, u.role AS requester_role
     FROM spaces sp
     LEFT JOIN users u ON u.id = $2 AND u.is_active = TRUE
     WHERE sp.id = $1`,
    [spaceId, requesterUserId]
  );

  if (checkRes.rows.length === 0) {
    throw new AppError("Space not found", 404, "SPACE_NOT_FOUND");
  }

  const row = checkRes.rows[0];
  const isOwner = row.creator_id !== null && row.creator_id === requesterUserId;
  const isAdmin = row.requester_role === "admin";
  if (!isOwner && !isAdmin) {
    throw new AppError(
      "Only the Space owner can edit this Space",
      403,
      "SPACE_EDIT_FORBIDDEN"
    );
  }

  const nextName = input.name !== undefined ? input.name.trim() : row.name;
  const nextNormalizedName = nextName.toLowerCase();
  const nextDescription =
    input.description !== undefined ? input.description.trim() : row.description;

  if (input.name !== undefined && nextNormalizedName !== row.name.toLowerCase()) {
    const duplicateRes = await query<{ id: string }>(
      `SELECT id FROM spaces WHERE normalized_name = $1 AND id != $2`,
      [nextNormalizedName, spaceId]
    );
    if (duplicateRes.rows.length > 0) {
      throw new AppError(
        "A Space with this name already exists",
        409,
        "SPACE_NAME_TAKEN"
      );
    }
  }

  try {
    const updatedRes = await query<SpaceRow>(
      `UPDATE spaces
       SET name = $2, normalized_name = $3, description = $4, updated_at = NOW()
       WHERE id = $1
       RETURNING
         id,
         name,
         description,
         creator_id,
         member_count,
         EXISTS (
           SELECT 1 FROM space_memberships sm
           WHERE sm.space_id = spaces.id AND sm.user_id = $5
         ) AS is_member,
         created_at`,
      [spaceId, nextName, nextNormalizedName, nextDescription, requesterUserId]
    );

    return mapSpaceRow(updatedRes.rows[0]);
  } catch (err) {
    const pgErr = err as { code?: string };
    if (pgErr?.code === "23505") {
      throw new AppError(
        "A Space with this name already exists",
        409,
        "SPACE_NAME_TAKEN"
      );
    }
    throw err;
  }
}

export async function deleteSpace(
  spaceId: string,
  requesterUserId: string
): Promise<void> {
  const checkRes = await query<{
    id: string;
    creator_id: string | null;
    requester_role: string | null;
  }>(
    `SELECT sp.id, sp.creator_id, u.role AS requester_role
     FROM spaces sp
     LEFT JOIN users u ON u.id = $2 AND u.is_active = TRUE
     WHERE sp.id = $1`,
    [spaceId, requesterUserId]
  );

  if (checkRes.rows.length === 0) {
    throw new AppError("Space not found", 404, "SPACE_NOT_FOUND");
  }

  const row = checkRes.rows[0];
  const isOwner = row.creator_id !== null && row.creator_id === requesterUserId;
  const isAdmin = row.requester_role === "admin";
  if (!isOwner && !isAdmin) {
    throw new AppError(
      "Only the Space owner can delete this Space",
      403,
      "SPACE_DELETE_FORBIDDEN"
    );
  }

  await query(`DELETE FROM spaces WHERE id = $1`, [spaceId]);
}

export async function listSpaces(options: {
  q?: string;
  page: number;
  limit: number;
  viewerUserId: string;
}): Promise<PaginatedSpaces> {
  const { q, page, limit, viewerUserId } = options;
  const offset = (page - 1) * limit;
  const cleanQ = q?.trim() ?? "";

  const params: unknown[] = [];
  let whereClause = "";
  let relevanceExpr = "0";

  if (cleanQ.length > 0) {
    const normalizedQ = cleanQ.toLowerCase();
    const partialPattern = `%${escapeLikePattern(normalizedQ)}%`;
    const prefixPattern = `${escapeLikePattern(normalizedQ)}%`;

    const partialIdx = params.push(partialPattern);
    const exactIdx = params.push(normalizedQ);
    const prefixIdx = params.push(prefixPattern);

    whereClause = `WHERE (sp.normalized_name LIKE $${partialIdx} ESCAPE '\\' OR sp.description ILIKE $${partialIdx} ESCAPE '\\')`;
    relevanceExpr = `CASE
      WHEN sp.normalized_name = $${exactIdx} THEN 0
      WHEN sp.normalized_name LIKE $${prefixIdx} ESCAPE '\\' THEN 1
      WHEN sp.normalized_name LIKE $${partialIdx} ESCAPE '\\' THEN 2
      ELSE 3
    END`;
  }

  const viewerIdx = params.push(viewerUserId);
  const limitIdx = params.push(limit);
  const offsetIdx = params.push(offset);

  const res = await query<SpaceRow & { total: number | string; id: string | null }>(
    `WITH total_count AS (
       SELECT COUNT(*)::int AS total
       FROM spaces sp
       ${whereClause}
     ),
     page_rows AS (
       SELECT
         sp.id,
         sp.name,
         sp.description,
         sp.creator_id,
         sp.member_count,
         EXISTS (
           SELECT 1 FROM space_memberships sm
           WHERE sm.space_id = sp.id AND sm.user_id = $${viewerIdx}
         ) AS is_member,
         sp.created_at,
         ${relevanceExpr} AS relevance_rank
       FROM spaces sp
       ${whereClause}
       ORDER BY relevance_rank ASC, sp.member_count DESC, sp.created_at DESC, sp.id DESC
       LIMIT $${limitIdx} OFFSET $${offsetIdx}
     )
     SELECT
       tc.total,
       pr.id,
       pr.name,
       pr.description,
       pr.creator_id,
       pr.member_count,
       pr.is_member,
       pr.created_at
     FROM total_count tc
     LEFT JOIN page_rows pr ON TRUE
     ORDER BY
       pr.relevance_rank ASC NULLS LAST,
       pr.member_count DESC NULLS LAST,
       pr.created_at DESC NULLS LAST,
       pr.id DESC NULLS LAST`,
    params
  );

  const total = Number(res.rows[0]?.total ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const items = res.rows
    .filter((row): row is SpaceRow & { total: number | string } => row.id !== null)
    .map(mapSpaceRow);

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

export async function getSpaceById(
  spaceId: string,
  viewerUserId: string
): Promise<SpaceItem> {
  const res = await query<SpaceRow>(
    `SELECT
       sp.id,
       sp.name,
       sp.description,
       sp.creator_id,
       sp.member_count,
       EXISTS (
         SELECT 1 FROM space_memberships sm
         WHERE sm.space_id = sp.id AND sm.user_id = $2
       ) AS is_member,
       sp.created_at
     FROM spaces sp
     WHERE sp.id = $1`,
    [spaceId, viewerUserId]
  );

  if (res.rows.length === 0) {
    throw new AppError("Space not found", 404, "SPACE_NOT_FOUND");
  }

  return mapSpaceRow(res.rows[0]);
}

export async function joinSpace(
  userId: string,
  spaceId: string
): Promise<SpaceItem> {
  return withTransaction(async (client) => {
    // Serialize concurrent join/leave operations per user so the 5-Space limit
    // cannot be bypassed by parallel requests.
    const userRes = await client.query<{ id: string }>(
      `SELECT id FROM users WHERE id = $1 AND is_active = TRUE FOR UPDATE`,
      [userId]
    );
    if (userRes.rows.length === 0) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }

    const spaceRes = await client.query<SpaceRow>(
      `SELECT id, name, description, creator_id, member_count, created_at
       FROM spaces WHERE id = $1`,
      [spaceId]
    );
    if (spaceRes.rows.length === 0) {
      throw new AppError("Space not found", 404, "SPACE_NOT_FOUND");
    }
    const space = spaceRes.rows[0];

    const existingMemberRes = await client.query<{ id: string }>(
      `SELECT id FROM space_memberships WHERE space_id = $1 AND user_id = $2`,
      [spaceId, userId]
    );
    if (existingMemberRes.rows.length > 0) {
      return mapSpaceRow({ ...space, is_member: true });
    }

    const [joinedOtherRes, totalCountRes] = await Promise.all([
      client.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count
         FROM space_memberships sm
         JOIN spaces sp ON sp.id = sm.space_id
         WHERE sm.user_id = $1
           AND sp.creator_id IS DISTINCT FROM $1`,
        [userId]
      ),
      client.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count
         FROM space_memberships
         WHERE user_id = $1`,
        [userId]
      ),
    ]);

    const isOwnSpace = space.creator_id === userId;
    const joinedOtherCount = Number(joinedOtherRes.rows[0]?.count ?? 0);
    if (!isOwnSpace && joinedOtherCount >= MAX_JOINED_OTHER_SPACES) {
      throw new AppError(
        `You can join a maximum of ${MAX_JOINED_OTHER_SPACES} Spaces created by other users (you can also create up to ${MAX_OWNED_SPACES} of your own)`,
        400,
        "SPACE_JOIN_LIMIT_REACHED",
        {
          limit: MAX_JOINED_OTHER_SPACES,
          ownedLimit: MAX_OWNED_SPACES,
          totalLimit: MAX_TOTAL_USER_SPACES,
        }
      );
    }

    const totalCount = Number(totalCountRes.rows[0]?.count ?? 0);
    if (totalCount >= MAX_TOTAL_USER_SPACES) {
      throw new AppError(
        `You can belong to a maximum of ${MAX_TOTAL_USER_SPACES} Spaces (${MAX_OWNED_SPACES} owned and ${MAX_JOINED_OTHER_SPACES} joined)`,
        400,
        "SPACE_TOTAL_LIMIT_REACHED",
        { limit: MAX_TOTAL_USER_SPACES }
      );
    }

    const insertRes = await client.query<{ id: string }>(
      `INSERT INTO space_memberships (space_id, user_id)
       VALUES ($1, $2)
       ON CONFLICT (space_id, user_id) DO NOTHING
       RETURNING id`,
      [spaceId, userId]
    );

    let updatedMemberCount = Number(space.member_count ?? 0);
    if (insertRes.rows.length > 0) {
      const incRes = await client.query<{ member_count: number }>(
        `UPDATE spaces
         SET member_count = member_count + 1, updated_at = NOW()
         WHERE id = $1
         RETURNING member_count`,
        [spaceId]
      );
      updatedMemberCount = Number(incRes.rows[0]?.member_count ?? updatedMemberCount + 1);
    }

    return mapSpaceRow({
      ...space,
      member_count: updatedMemberCount,
      is_member: true,
    });
  });
}

export async function leaveSpace(
  userId: string,
  spaceId: string
): Promise<SpaceItem> {
  return withTransaction(async (client) => {
    await client.query(
      `SELECT id FROM users WHERE id = $1 FOR UPDATE`,
      [userId]
    );

    const spaceRes = await client.query<SpaceRow>(
      `SELECT id, name, description, creator_id, member_count, created_at
       FROM spaces WHERE id = $1`,
      [spaceId]
    );
    if (spaceRes.rows.length === 0) {
      throw new AppError("Space not found", 404, "SPACE_NOT_FOUND");
    }
    const space = spaceRes.rows[0];

    const delRes = await client.query<{ id: string }>(
      `DELETE FROM space_memberships
       WHERE space_id = $1 AND user_id = $2
       RETURNING id`,
      [spaceId, userId]
    );

    let updatedMemberCount = Number(space.member_count ?? 0);
    if (delRes.rows.length > 0) {
      const decRes = await client.query<{ member_count: number }>(
        `UPDATE spaces
         SET member_count = GREATEST(0, member_count - 1), updated_at = NOW()
         WHERE id = $1
         RETURNING member_count`,
        [spaceId]
      );
      updatedMemberCount = Number(
        decRes.rows[0]?.member_count ?? Math.max(0, updatedMemberCount - 1)
      );
    }

    return mapSpaceRow({
      ...space,
      member_count: updatedMemberCount,
      is_member: false,
    });
  });
}

export async function getUserJoinedSpaces(
  targetUserId: string,
  viewerUserId: string
): Promise<SpaceItem[]> {
  if (targetUserId !== viewerUserId) {
    const rel = await getRelationshipBetweenUsers(viewerUserId, targetUserId);
    if (rel?.status === "blocked") {
      return [];
    }
  }

  const res = await query<SpaceRow>(
    `SELECT
       sp.id,
       sp.name,
       sp.description,
       sp.creator_id,
       sp.member_count,
       EXISTS (
         SELECT 1 FROM space_memberships sm2
         WHERE sm2.space_id = sp.id AND sm2.user_id = $2
       ) AS is_member,
       sp.created_at
     FROM space_memberships sm
     JOIN spaces sp ON sp.id = sm.space_id
     WHERE sm.user_id = $1
     ORDER BY sm.joined_at DESC
     LIMIT $3`,
    [targetUserId, viewerUserId, MAX_TOTAL_USER_SPACES]
  );

  return res.rows.map(mapSpaceRow);
}

export async function listSpacePosts(options: {
  spaceId: string;
  viewerUserId: string;
  page: number;
  limit: number;
}): Promise<PaginatedStatuses> {
  const { spaceId, viewerUserId, page, limit } = options;
  const offset = (page - 1) * limit;

  const spaceRes = await query<{ id: string; name: string }>(
    `SELECT id, name FROM spaces WHERE id = $1`,
    [spaceId]
  );
  const spaceRow = spaceRes.rows[0];
  if (!spaceRow) {
    throw new AppError("Space not found", 404, "SPACE_NOT_FOUND");
  }

  const visibilityWhere = `
    s.space_id = $1
    AND s.deleted_at IS NULL
    AND s.visibility = 'public'
    AND (s.expires_at IS NULL OR s.expires_at > NOW())
    AND NOT EXISTS (
      SELECT 1 FROM user_relationships ur
      WHERE ur.status = 'blocked'
        AND (
          (ur.user_one_id = $2 AND ur.user_two_id = s.user_id)
          OR (ur.user_two_id = $2 AND ur.user_one_id = s.user_id)
        )
    )
    AND (
      COALESCE((u.privacy_settings->>'privateAccount')::boolean, FALSE) = FALSE
      OR s.user_id = $2
      OR EXISTS (
        SELECT 1 FROM user_follows uf
        WHERE uf.follower_id = $2 AND uf.following_id = s.user_id
      )
    )
  `;

  return runWithLoveReadConsistency(async () => {
    const rowsRes = await query<StatusRow & { total: number | string; id: string | null }>(
      `WITH total_count AS (
         SELECT COUNT(*)::int AS total
         FROM user_statuses s
         JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
         WHERE ${visibilityWhere}
       ),
       page_rows AS (
         SELECT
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
           EXISTS (SELECT 1 FROM status_reactions sr2 WHERE sr2.status_id = s.id AND sr2.user_id = $2) AS reacted_by_me,
           EXISTS (SELECT 1 FROM saved_posts sp WHERE sp.status_id = s.id AND sp.user_id = $2) AS saved_by_me,
           (SELECT COUNT(*)::int FROM reposts rp WHERE rp.status_id = s.id) AS repost_count,
           EXISTS (SELECT 1 FROM reposts rp2 WHERE rp2.status_id = s.id AND rp2.user_id = $2) AS reposted_by_me
         FROM user_statuses s
         JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
         WHERE ${visibilityWhere}
         ORDER BY s.created_at DESC, s.id DESC
         LIMIT $3 OFFSET $4
       )
       SELECT tc.total, pr.*
       FROM total_count tc
       LEFT JOIN page_rows pr ON TRUE
       ORDER BY pr.created_at DESC NULLS LAST, pr.id DESC NULLS LAST`,
      [spaceId, viewerUserId, limit, offset]
    );

    const total = Number(rowsRes.rows[0]?.total ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const actualRows = rowsRes.rows.filter(
      (row): row is StatusRow & { total: number | string } => row.id !== null
    );

    const mapped = await Promise.all(actualRows.map(mapAndSignStatusRow));
    const withLove = await applyPendingLoveOverlay(mapped, viewerUserId);
    const [withMentions, withPolls] = await Promise.all([
      attachMentionsToStatuses(withLove),
      attachPollsToStatuses(withLove, viewerUserId),
    ]);
    const pollsById = new Map(withPolls.map((item) => [item.id, item.poll]));
    const items = withMentions.map((item) => ({
      ...item,
      poll: pollsById.get(item.id) ?? null,
      space: { id: spaceRow.id, name: spaceRow.name },
    }));

    return {
      items,
      pagination: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  });
}
