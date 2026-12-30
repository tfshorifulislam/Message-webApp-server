import { query } from "../../config/database";
import {
  isVerifiedUntilActive,
  verifiedUntilToIso,
} from "../subscription/verified-status";
import {
  applyPendingLoveOverlay,
  mapAndSignStatusRow,
  runWithLoveReadConsistency,
  type StatusRow,
} from "../statuses/statuses.service";
import { attachMentionsToStatuses } from "../statuses/mentions.helper";
import { attachSpaceToStatuses } from "../spaces/spaces.helper";
import type { StatusItem } from "../statuses/statuses.types";

export type SearchTabType = "top" | "people" | "posts" | "hashtags";

export interface SearchPersonItem {
  id: string;
  name: string;
  username: string;
  avatarUrl: string | null;
  bio: string | null;
  isVerified: boolean;
  verifiedUntil: string | null;
}

export interface SearchHashtagItem {
  id: string;
  name: string;
  postCount: number;
}

export interface SearchPagination {
  page: number;
  limit: number;
  total: number;
  totalPages: number;
  hasMore: boolean;
}

export interface UnifiedSearchResult {
  query: string;
  type: SearchTabType;
  people: SearchPersonItem[];
  posts: StatusItem[];
  hashtags: SearchHashtagItem[];
  pagination: SearchPagination;
}

export interface HashtagPostsResult {
  hashtag: string;
  items: StatusItem[];
  pagination: SearchPagination;
}

const NOT_BLOCKED_USER_PREDICATE = (viewerParam: string, targetExpr: string) => `
  (${viewerParam}::uuid IS NULL OR NOT EXISTS (
    SELECT 1 FROM user_relationships ur
    WHERE ur.status = 'blocked'
      AND (
        (ur.user_one_id = ${viewerParam}::uuid AND ur.user_two_id = ${targetExpr})
        OR (ur.user_one_id = ${targetExpr} AND ur.user_two_id = ${viewerParam}::uuid)
      )
  ))
`;

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, "\\$&");
}

function normalizeHashtagToken(raw: string): string {
  return raw.replace(/^#+/, "").trim().toLowerCase();
}

function mapPersonRow(row: {
  id: string;
  name: string;
  username: string;
  avatar_url: string | null;
  bio: string | null;
  is_verified: boolean;
  verified_until: Date | null;
}): SearchPersonItem {
  return {
    id: row.id,
    name: row.name,
    username: row.username,
    avatarUrl: row.avatar_url,
    bio: row.bio,
    isVerified: isVerifiedUntilActive(row.verified_until, row.is_verified),
    verifiedUntil: verifiedUntilToIso(row.verified_until),
  };
}

function buildPagination(
  page: number,
  limit: number,
  total: number
): SearchPagination {
  const totalPages = Math.max(1, Math.ceil(total / limit));
  return {
    page,
    limit,
    total,
    totalPages,
    hasMore: page < totalPages,
  };
}

const STATUS_PROJECTION = `
  s.id, s.user_id, s.type, s.text_content, s.background_color,
  s.image_public_id, s.image_url, s.image_mime_type, s.image_byte_size,
  s.video_public_id, s.video_preview_public_id, s.video_url, s.video_mime_type, s.video_byte_size,
  s.video_duration_seconds, s.video_width, s.video_height,
  s.audio_public_id, s.audio_url, s.audio_mime_type, s.audio_byte_size,
  s.audio_duration_seconds, s.audio_waveform,
  s.visibility, s.expires_at, s.created_at,
  u.name AS author_name,
  u.username AS author_username,
  u.avatar_url AS author_avatar_url,
  u.is_verified AS author_is_verified,
  u.verified_until AS author_verified_until,
  (SELECT COUNT(*)::int FROM status_reactions sr WHERE sr.status_id = s.id) AS reaction_count,
  s.comment_count,
  ($1::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM status_reactions sr2 WHERE sr2.status_id = s.id AND sr2.user_id = $1::uuid)) AS reacted_by_me,
  ($1::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM saved_posts sp WHERE sp.status_id = s.id AND sp.user_id = $1::uuid)) AS saved_by_me,
  (SELECT COUNT(*)::int FROM reposts rp WHERE rp.status_id = s.id) AS repost_count,
  ($1::uuid IS NOT NULL AND EXISTS (SELECT 1 FROM reposts rp2 WHERE rp2.status_id = s.id AND rp2.user_id = $1::uuid)) AS reposted_by_me
`;

async function searchPeople(
  viewerUserId: string,
  rawQuery: string,
  page: number,
  limit: number
): Promise<{ items: SearchPersonItem[]; total: number }> {
  const cleaned = rawQuery.replace(/^[@#]+/, "").trim();
  if (!cleaned) return { items: [], total: 0 };

  const pattern = `%${escapeLikePattern(cleaned)}%`;
  const offset = (page - 1) * limit;
  const blockedFilter = NOT_BLOCKED_USER_PREDICATE("$1", "u.id");

  const [rowsRes, countRes] = await Promise.all([
    query<{
      id: string;
      name: string;
      username: string;
      avatar_url: string | null;
      bio: string | null;
      is_verified: boolean;
      verified_until: Date | null;
    }>(
      `SELECT u.id, u.name, u.username, u.avatar_url, u.bio, u.is_verified, u.verified_until
       FROM users u
       WHERE u.id <> $1
         AND u.is_active = TRUE
         AND ${blockedFilter}
         AND (LOWER(u.username) LIKE LOWER($2) ESCAPE '\\' OR LOWER(u.name) LIKE LOWER($2) ESCAPE '\\')
       ORDER BY
         CASE WHEN LOWER(u.username) = LOWER($3) THEN 0
              WHEN LOWER(u.username) LIKE LOWER($4) ESCAPE '\\' THEN 1
              ELSE 2
         END,
         u.name ASC,
         u.id ASC
       LIMIT $5 OFFSET $6`,
      [
        viewerUserId,
        pattern,
        cleaned,
        `${escapeLikePattern(cleaned)}%`,
        limit,
        offset,
      ]
    ),
    query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM users u
       WHERE u.id <> $1
         AND u.is_active = TRUE
         AND ${blockedFilter}
         AND (LOWER(u.username) LIKE LOWER($2) ESCAPE '\\' OR LOWER(u.name) LIKE LOWER($2) ESCAPE '\\')`,
      [viewerUserId, pattern]
    ),
  ]);

  return {
    items: rowsRes.rows.map(mapPersonRow),
    total: Number(countRes.rows[0]?.count ?? 0),
  };
}

async function searchPosts(
  viewerUserId: string,
  rawQuery: string,
  page: number,
  limit: number
): Promise<{ items: StatusItem[]; total: number }> {
  const trimmed = rawQuery.trim();
  if (!trimmed) return { items: [], total: 0 };

  const offset = (page - 1) * limit;
  const hasViewer = Boolean(viewerUserId);
  const viewerParam = hasViewer ? viewerUserId : null;
  const blockedFilter = NOT_BLOCKED_USER_PREDICATE("$1", "s.user_id");
  const isHashtagQuery = trimmed.startsWith("#");

  if (isHashtagQuery) {
    const tag = normalizeHashtagToken(trimmed);
    if (!tag) return { items: [], total: 0 };
    return getPostsByHashtag(viewerUserId, tag, page, limit);
  }

  const pattern = `%${escapeLikePattern(trimmed)}%`;
  const tagCandidate = normalizeHashtagToken(trimmed);

  const whereClause = `
    s.deleted_at IS NULL
    AND s.visibility = 'public'
    AND u.is_active = TRUE
    AND ${blockedFilter}
    AND (
      s.text_content ILIKE $2 ESCAPE '\\'
      OR EXISTS (
        SELECT 1
        FROM status_hashtags sh
        JOIN hashtags h ON h.id = sh.hashtag_id
        WHERE sh.status_id = s.id AND h.name = $3
      )
    )
  `;

  return runWithLoveReadConsistency(async () => {
    const [rowsRes, countRes] = await Promise.all([
      query<StatusRow>(
        `SELECT ${STATUS_PROJECTION}
         FROM user_statuses s
         JOIN users u ON u.id = s.user_id
         WHERE ${whereClause}
         ORDER BY s.created_at DESC, s.id DESC
         LIMIT $4 OFFSET $5`,
        [viewerParam, pattern, tagCandidate, limit, offset]
      ),
      query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM user_statuses s
         JOIN users u ON u.id = s.user_id
         WHERE ${whereClause}`,
        [viewerParam, pattern, tagCandidate]
      ),
    ]);

    const mapped = await Promise.all(rowsRes.rows.map(mapAndSignStatusRow));
    const withLove = await applyPendingLoveOverlay(
      mapped,
      hasViewer ? viewerUserId : undefined
    );
    const withMentions = await attachMentionsToStatuses(withLove);
    const items = await attachSpaceToStatuses(withMentions);
    return {
      items,
      total: Number(countRes.rows[0]?.count ?? 0),
    };
  });
}

async function searchHashtags(
  viewerUserId: string,
  rawQuery: string,
  page: number,
  limit: number
): Promise<{ items: SearchHashtagItem[]; total: number }> {
  const cleaned = normalizeHashtagToken(rawQuery);
  if (!cleaned) return { items: [], total: 0 };

  const pattern = `%${escapeLikePattern(cleaned)}%`;
  const prefixPattern = `${escapeLikePattern(cleaned)}%`;
  const offset = (page - 1) * limit;
  const blockedFilter = NOT_BLOCKED_USER_PREDICATE("$1", "s.user_id");

  const [rowsRes, countRes] = await Promise.all([
    query<{ id: string; name: string; post_count: number }>(
      `SELECT
         h.id,
         h.name,
         COUNT(s.id)::int AS post_count
       FROM hashtags h
       JOIN status_hashtags sh ON sh.hashtag_id = h.id
       JOIN user_statuses s ON s.id = sh.status_id
         AND s.deleted_at IS NULL
         AND s.visibility = 'public'
       JOIN users u ON u.id = s.user_id
         AND u.is_active = TRUE
         AND ${blockedFilter}
       WHERE h.name LIKE $2 ESCAPE '\\'
       GROUP BY h.id, h.name
       HAVING COUNT(s.id) > 0
       ORDER BY
         CASE WHEN h.name = $3 THEN 0
              WHEN h.name LIKE $4 ESCAPE '\\' THEN 1
              ELSE 2
         END,
         COUNT(s.id) DESC,
         h.name ASC
       LIMIT $5 OFFSET $6`,
      [viewerUserId, pattern, cleaned, prefixPattern, limit, offset]
    ),
    query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM (
         SELECT h.id
         FROM hashtags h
         JOIN status_hashtags sh ON sh.hashtag_id = h.id
         JOIN user_statuses s ON s.id = sh.status_id
           AND s.deleted_at IS NULL
           AND s.visibility = 'public'
         JOIN users u ON u.id = s.user_id
           AND u.is_active = TRUE
           AND ${blockedFilter}
         WHERE h.name LIKE $2 ESCAPE '\\'
         GROUP BY h.id
       ) sub`,
      [viewerUserId, pattern]
    ),
  ]);

  return {
    items: rowsRes.rows.map((r) => ({
      id: r.id,
      name: r.name,
      postCount: Number(r.post_count ?? 0),
    })),
    total: Number(countRes.rows[0]?.count ?? 0),
  };
}

export async function getPostsByHashtag(
  viewerUserId: string,
  rawTag: string,
  page: number,
  limit: number
): Promise<HashtagPostsResult & { total: number }> {
  const tag = normalizeHashtagToken(rawTag);
  if (!tag) {
    return {
      hashtag: "",
      items: [],
      total: 0,
      pagination: buildPagination(page, limit, 0),
    };
  }

  const offset = (page - 1) * limit;
  const hasViewer = Boolean(viewerUserId);
  const viewerParam = hasViewer ? viewerUserId : null;
  const blockedFilter = NOT_BLOCKED_USER_PREDICATE("$1", "s.user_id");

  return runWithLoveReadConsistency(async () => {
    const [rowsRes, countRes] = await Promise.all([
      query<StatusRow>(
        `SELECT ${STATUS_PROJECTION}
         FROM hashtags h
         JOIN status_hashtags sh ON sh.hashtag_id = h.id
         JOIN user_statuses s ON s.id = sh.status_id
         JOIN users u ON u.id = s.user_id
         WHERE h.name = $2
           AND s.deleted_at IS NULL
           AND s.visibility = 'public'
           AND u.is_active = TRUE
           AND ${blockedFilter}
         ORDER BY s.created_at DESC, s.id DESC
         LIMIT $3 OFFSET $4`,
        [viewerParam, tag, limit, offset]
      ),
      query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM hashtags h
         JOIN status_hashtags sh ON sh.hashtag_id = h.id
         JOIN user_statuses s ON s.id = sh.status_id
         JOIN users u ON u.id = s.user_id
         WHERE h.name = $2
           AND s.deleted_at IS NULL
           AND s.visibility = 'public'
           AND u.is_active = TRUE
           AND ${blockedFilter}`,
        [viewerParam, tag]
      ),
    ]);

    const total = Number(countRes.rows[0]?.count ?? 0);
    const mapped = await Promise.all(rowsRes.rows.map(mapAndSignStatusRow));
    const withLove = await applyPendingLoveOverlay(
      mapped,
      hasViewer ? viewerUserId : undefined
    );
    const withMentions = await attachMentionsToStatuses(withLove);
    const items = await attachSpaceToStatuses(withMentions);
    return {
      hashtag: tag,
      items,
      total,
      pagination: buildPagination(page, limit, total),
    };
  });
}

export async function unifiedSearch(
  viewerUserId: string,
  options: {
    q: string;
    type: SearchTabType;
    page: number;
    limit: number;
  }
): Promise<UnifiedSearchResult> {
  const { q, type, page, limit } = options;

  if (type === "people") {
    const res = await searchPeople(viewerUserId, q, page, limit);
    return {
      query: q,
      type,
      people: res.items,
      posts: [],
      hashtags: [],
      pagination: buildPagination(page, limit, res.total),
    };
  }

  if (type === "posts") {
    const res = await searchPosts(viewerUserId, q, page, limit);
    return {
      query: q,
      type,
      people: [],
      posts: res.items,
      hashtags: [],
      pagination: buildPagination(page, limit, res.total),
    };
  }

  if (type === "hashtags") {
    const res = await searchHashtags(viewerUserId, q, page, limit);
    return {
      query: q,
      type,
      people: [],
      posts: [],
      hashtags: res.items,
      pagination: buildPagination(page, limit, res.total),
    };
  }

  // "top" tab: single API call returning top people + top hashtags (page 1) and paginated posts
  const [peopleRes, hashtagsRes, postsRes] = await Promise.all([
    page === 1 ? searchPeople(viewerUserId, q, 1, 5) : Promise.resolve({ items: [], total: 0 }),
    page === 1 ? searchHashtags(viewerUserId, q, 1, 5) : Promise.resolve({ items: [], total: 0 }),
    searchPosts(viewerUserId, q, page, limit),
  ]);

  return {
    query: q,
    type,
    people: peopleRes.items,
    posts: postsRes.items,
    hashtags: hashtagsRes.items,
    pagination: buildPagination(page, limit, postsRes.total),
  };
}
