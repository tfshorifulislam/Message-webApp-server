import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import config from "../../config";
import { query } from "../../config/database";
import { AppError } from "../../utils/app-error";
import {
  fetchSponsoredCandidates,
  SPONSORED_PER_PAGE,
} from "../ads/ads.service";
type SponsoredCandidate = Awaited<ReturnType<typeof fetchSponsoredCandidates>>[number];
import {
  applyPendingLoveOverlay,
  mapAndSignStatusRow,
  runWithLoveReadConsistency,
  StatusRow,
} from "../statuses/statuses.service";
import { attachMentionsToStatuses } from "../statuses/mentions.helper";
import { attachPollsToStatuses } from "../polls/polls.helper";
import { fetchHomeFeedReposts } from "../statuses/reposts.helper";
import { MAX_FEED_LIMIT } from "./feed.validation";
import type { StatusType } from "../statuses/statuses.types";
import {
  applyRefreshSessionRanking,
  classifyFeedCandidate,
  compareRankedCandidates,
  countLearnedTopicMatches,
  extractFeedbackTopics,
  extractStatusTopics,
  findTopicMatches,
  FeedCandidateSignals,
  learnedWeightedTerms,
  MAX_EXCLUDED_TOPICS,
  MAX_INTERESTS,
  normalizeTopics,
  scoreFeedCandidate,
  StatusTopicSource,
  topicMatchesInterest,
  topicsIntersectTerms,
} from "./feed.ranking";
import {
  FeedFeedbackResult,
  FeedFeedbackType,
  FeedItem,
  FeedPage,
  FeedPreferences,
  HidePostResult,
  UpdateFeedPreferencesInput,
} from "./feed.types";

/**
 * Personalized feed over existing statuses.
 *
 * Candidate generation is bounded: the newest MUTUAL_CANDIDATE_LIMIT posts
 * from mutual friends plus the newest PUBLIC_CANDIDATE_LIMIT public posts
 * are fetched with two indexed, eligibility-filtered queries, enriched with
 * bounded slices of the viewer's reaction/comment/view history (with
 * recency decay), mutual-friend engagement on the candidates, and authors
 * the viewer reported, then scored, diversity-adjusted and ranked in
 * process. The store stays stateless (Postgres only), so this maps
 * cleanly onto a future Redis/Kafka serving path.
 */

export const MUTUAL_CANDIDATE_LIMIT = 150;
export const SPACE_CANDIDATE_LIMIT = 120;
export const PUBLIC_CANDIDATE_LIMIT = 200;
export const VIEWER_HISTORY_LIMIT = 500;
export const COMMENT_HISTORY_LIMIT = 250;
export const VIEW_HISTORY_LIMIT = 250;
export const FEEDBACK_HISTORY_LIMIT = 200;
export const IMPRESSION_PENALTY_LIMIT = 200;

/** Half-life (days) for recency decay of like/comment/view affinity. */
const AFFINITY_HALF_LIFE_DAYS = 30;
/** Relative weight of each interaction kind when learning interests. */
const HISTORY_KIND_WEIGHTS = { like: 1, comment: 1.5 } as const;

type FeedCandidateRow = StatusRow & {
  is_mutual: boolean;
  is_joined_space?: boolean;
  space_id?: string | null;
  space_name?: string | null;
  space_description?: string | null;
};

type FeedTopicRow = StatusRow & {
  space_description?: string | null;
};

interface RankedEntry {
  row: FeedCandidateRow;
  feedSource: FeedItem["feedSource"];
  recommendationReason?: string;
  /** Diversity-adjusted score; this is what the cursor stores. */
  score: number;
  createdAtMs: number;
  id: string;
  authorId: string;
  spaceId?: string | null;
  type: string;
}

/* ------------------------------------------------------------------ */
/* Cursor (opaque, HMAC-signed, session + tail keyset pagination)      */
/* ------------------------------------------------------------------ */

interface FeedCursorPayloadV3 {
  v: 3;
  u: string;
  m: string;
  r: string;
  t: number;
  o: number;
  tc?: number;
  ti?: string;
}

interface DecodedFeedCursor {
  userId: string;
  feedSurface: string;
  sessionSeed: string;
  anchorMs: number;
  offset: number;
  tailCreatedAtMs?: number;
  tailId?: string;
}

function signCursorPayload(payload: string): string {
  return createHmac("sha256", config.jwt.secret)
    .update(payload)
    .digest("base64url");
}

function encodeFeedCursor(args: {
  userId: string;
  feedSurface: string;
  sessionSeed: string;
  anchorMs: number;
  offset: number;
  tailCreatedAtMs?: number;
  tailId?: string;
}): string {
  const payload: FeedCursorPayloadV3 = {
    v: 3,
    u: args.userId,
    m: args.feedSurface,
    r: args.sessionSeed,
    t: args.anchorMs,
    o: args.offset,
    ...(args.tailCreatedAtMs !== undefined && args.tailId !== undefined
      ? { tc: args.tailCreatedAtMs, ti: args.tailId }
      : {}),
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url"
  );
  return `${encoded}.${signCursorPayload(encoded)}`;
}

function decodeFeedCursor(
  cursor: string,
  expected: { userId: string; feedSurface: string }
): DecodedFeedCursor {
  const invalid = () =>
    new AppError("Invalid feed cursor", 400, "INVALID_FEED_CURSOR");

  const parts = cursor.split(".");
  if (parts.length !== 2) throw invalid();
  const [encoded, signature] = parts;

  const expectedSig = signCursorPayload(encoded);
  const signatureBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expectedSig);
  if (
    signatureBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(signatureBuffer, expectedBuffer)
  ) {
    throw invalid();
  }

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw invalid();
  }

  const candidate = payload as Partial<FeedCursorPayloadV3>;
  if (
    candidate === null ||
    typeof candidate !== "object" ||
    candidate.v !== 3 ||
    typeof candidate.u !== "string" ||
    candidate.u !== expected.userId ||
    typeof candidate.m !== "string" ||
    candidate.m !== expected.feedSurface ||
    typeof candidate.r !== "string" ||
    candidate.r.length === 0 ||
    candidate.r.length > 128 ||
    typeof candidate.t !== "number" ||
    !Number.isFinite(candidate.t) ||
    candidate.t <= 0 ||
    typeof candidate.o !== "number" ||
    !Number.isSafeInteger(candidate.o) ||
    candidate.o < 0
  ) {
    throw invalid();
  }

  const hasTailCreated = candidate.tc !== undefined;
  const hasTailId = candidate.ti !== undefined;
  if (hasTailCreated !== hasTailId) {
    throw invalid();
  }
  if (
    hasTailCreated &&
    (typeof candidate.tc !== "number" ||
      !Number.isFinite(candidate.tc) ||
      typeof candidate.ti !== "string" ||
      candidate.ti.length === 0)
  ) {
    throw invalid();
  }

  return {
    userId: candidate.u,
    feedSurface: candidate.m,
    sessionSeed: candidate.r,
    anchorMs: candidate.t,
    offset: candidate.o,
    ...(hasTailCreated
      ? { tailCreatedAtMs: candidate.tc, tailId: candidate.ti }
      : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Preferences                                                         */
/* ------------------------------------------------------------------ */

export async function getFeedPreferences(
  userId: string
): Promise<FeedPreferences> {
  const res = await query<{
    interests: string[] | null;
    excluded_topics: string[] | null;
  }>(
    `SELECT interests, excluded_topics
     FROM feed_preferences
     WHERE user_id = $1`,
    [userId]
  );
  const row = res.rows[0];
  return {
    interests: row?.interests ?? [],
    excludedTopics: row?.excluded_topics ?? [],
  };
}

export async function updateFeedPreferences(
  userId: string,
  input: UpdateFeedPreferencesInput
): Promise<FeedPreferences> {
  const normalizedInterests = normalizeTopics(input.interests, MAX_INTERESTS);
  const normalizedExcluded = normalizeTopics(
    input.excludedTopics,
    MAX_EXCLUDED_TOPICS
  );
  const current =
    normalizedInterests === undefined || normalizedExcluded === undefined
      ? await getFeedPreferences(userId)
      : null;
  const interests = normalizedInterests ?? current?.interests ?? [];
  const excludedTopics =
    normalizedExcluded ?? current?.excludedTopics ?? [];

  const res = await query<{
    interests: string[];
    excluded_topics: string[];
  }>(
    `INSERT INTO feed_preferences (user_id, interests, excluded_topics, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       interests = EXCLUDED.interests,
       excluded_topics = EXCLUDED.excluded_topics,
       updated_at = NOW()
     RETURNING interests, excluded_topics`,
    [userId, interests, excludedTopics]
  );

  return {
    interests: res.rows[0].interests ?? [],
    excludedTopics: res.rows[0].excluded_topics ?? [],
  };
}

/* ------------------------------------------------------------------ */
/* Candidate generation                                                */
/* ------------------------------------------------------------------ */

const CANDIDATE_BASE_COLUMNS = `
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
  s.created_at,
  u.name AS author_name,
  u.username AS author_username,
  u.avatar_url AS author_avatar_url,
  u.is_verified AS author_is_verified,
  u.verified_until AS author_verified_until,
  (SELECT COUNT(*)::int FROM status_reactions sr WHERE sr.status_id = s.id) AS reaction_count,
  s.comment_count`;

const STATUS_SELECT_COLUMNS = `${CANDIDATE_BASE_COLUMNS},
  ($1::uuid IS NOT NULL AND EXISTS (
    SELECT 1 FROM status_reactions sr2
    WHERE sr2.status_id = s.id AND sr2.user_id = $1::uuid
  )) AS reacted_by_me,
  ($1::uuid IS NOT NULL AND EXISTS (
    SELECT 1 FROM saved_posts sp
    WHERE sp.status_id = s.id AND sp.user_id = $1::uuid
  )) AS saved_by_me,
  (SELECT COUNT(*)::int FROM reposts rp WHERE rp.status_id = s.id) AS repost_count,
  ($1::uuid IS NOT NULL AND EXISTS (
    SELECT 1 FROM reposts rp2
    WHERE rp2.status_id = s.id AND rp2.user_id = $1::uuid
  )) AS reposted_by_me`;

/** Eligibility shared by feed candidates and hide/feedback checks. */
const FEED_ELIGIBILITY = `
  s.deleted_at IS NULL
  AND s.visibility = 'public'
  AND (s.expires_at IS NULL OR s.expires_at > NOW())
  AND (s.type <> 'video' OR s.video_url IS NOT NULL)
  AND u.is_active = TRUE
  AND (
    COALESCE((u.privacy_settings->>'privateAccount')::boolean, FALSE) = FALSE
    OR ($1::uuid IS NOT NULL AND EXISTS (
      SELECT 1 FROM user_follows uf_priv
      WHERE uf_priv.follower_id = $1::uuid AND uf_priv.following_id = s.user_id
    ))
  )
  AND ($1::uuid IS NULL OR NOT EXISTS (
    SELECT 1 FROM user_relationships ur
    WHERE ur.status = 'blocked'
      AND (
        (ur.user_one_id = $1::uuid AND ur.user_two_id = s.user_id)
        OR (ur.user_one_id = s.user_id AND ur.user_two_id = $1::uuid)
      )
  ))`;

/** Posts the viewer hid never surface in the feed. */
const FEED_NOT_HIDDEN = `
  AND ($1::uuid IS NULL OR NOT EXISTS (
    SELECT 1 FROM feed_hidden_posts fh WHERE fh.user_id = $1::uuid AND fh.status_id = s.id
  ))`;

/** Posts with a live sponsored campaign are delivered as sponsored only. */
const FEED_NOT_LIVE_CAMPAIGN = `
  AND NOT EXISTS (
    SELECT 1 FROM ad_campaigns ac
    WHERE ac.post_id = s.id AND ac.status = 'active'
      AND ac.start_at <= NOW() AND ac.end_at > NOW()
      AND (SELECT COUNT(*) FROM ad_impressions ai3
           WHERE ai3.campaign_id = ac.id) < ac.budget
  )`;

function isExcludedByFeedTopics(
  source: StatusTopicSource,
  excludedTopics: string[]
): boolean {
  if (excludedTopics.length === 0) return false;
  const topics = extractStatusTopics(source);
  return excludedTopics.some((topic) => topicMatchesInterest(topics, topic));
}

function feedRowTopicSource(row: {
  type: string;
  text_content: string | null;
  space_name?: string | null;
  space_description?: string | null;
}): StatusTopicSource {
  return {
    type: row.type,
    textContent: row.text_content,
    spaceName: row.space_name,
    spaceDescription: row.space_description,
  };
}

async function fetchFeedCandidates(
  userId: string,
  type?: StatusType,
  anchorMs?: number,
  followingOnly = false
): Promise<FeedCandidateRow[]> {
  if (followingOnly) {
    const params: Array<string | number | Date> = [
      userId,
      MUTUAL_CANDIDATE_LIMIT,
    ];
    const typeCondition = type ? `AND s.type = $${params.push(type)}` : "";
    const anchorCondition =
      anchorMs !== undefined
        ? `AND s.created_at <= $${params.push(new Date(anchorMs))}`
        : "";
    const res = await query<FeedCandidateRow>(
      `
      WITH joined_spaces AS (
        SELECT sm.space_id
        FROM space_memberships sm
        WHERE sm.user_id = $1
      )
      SELECT ${STATUS_SELECT_COLUMNS},
        TRUE AS is_mutual,
        (s.space_id IS NOT NULL AND EXISTS (
          SELECT 1 FROM joined_spaces js WHERE js.space_id = s.space_id
        )) AS is_joined_space,
        sp.name AS space_name,
        sp.description AS space_description
      FROM user_statuses s
      JOIN users u ON u.id = s.user_id
      LEFT JOIN spaces sp ON sp.id = s.space_id
      WHERE ${FEED_ELIGIBILITY}
        AND s.user_id <> $1
        AND EXISTS (
          SELECT 1 FROM user_follows uf
          WHERE uf.follower_id = $1 AND uf.following_id = s.user_id
        )
        ${FEED_NOT_HIDDEN}
        ${FEED_NOT_LIVE_CAMPAIGN}
        ${typeCondition}
        ${anchorCondition}
      ORDER BY s.created_at DESC
      LIMIT $2`,
      params
    );
    return res.rows;
  }

  const params: Array<string | number | Date> = [
    userId,
    MUTUAL_CANDIDATE_LIMIT,
    SPACE_CANDIDATE_LIMIT,
    PUBLIC_CANDIDATE_LIMIT,
  ];
  const typeCondition = type ? `AND s.type = $${params.push(type)}` : "";
  const anchorCondition =
    anchorMs !== undefined
      ? `AND s.created_at <= $${params.push(new Date(anchorMs))}`
      : "";
  const res = await query<FeedCandidateRow>(
    `
    WITH mutual_authors AS (
      SELECT uf.following_id AS author_id
      FROM user_follows uf
      WHERE uf.follower_id = $1
    ),
    joined_spaces AS (
      SELECT sm.space_id
      FROM space_memberships sm
      WHERE sm.user_id = $1
    )
    SELECT * FROM (
      (
        SELECT ${STATUS_SELECT_COLUMNS},
          TRUE AS is_mutual,
          (s.space_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM joined_spaces js WHERE js.space_id = s.space_id
          )) AS is_joined_space,
          sp.name AS space_name,
          sp.description AS space_description
        FROM user_statuses s
        JOIN users u ON u.id = s.user_id
        LEFT JOIN spaces sp ON sp.id = s.space_id
        WHERE ${FEED_ELIGIBILITY}
          AND s.user_id <> $1
          AND s.user_id IN (SELECT author_id FROM mutual_authors)
          ${FEED_NOT_HIDDEN}
          ${FEED_NOT_LIVE_CAMPAIGN}
          ${typeCondition}
          ${anchorCondition}
        ORDER BY s.created_at DESC
        LIMIT $2
      )
      UNION ALL
      (
        SELECT ${STATUS_SELECT_COLUMNS},
          FALSE AS is_mutual,
          TRUE AS is_joined_space,
          sp.name AS space_name,
          sp.description AS space_description
        FROM user_statuses s
        JOIN users u ON u.id = s.user_id
        JOIN spaces sp ON sp.id = s.space_id
        WHERE ${FEED_ELIGIBILITY}
          AND s.user_id <> $1
          AND s.space_id IN (SELECT space_id FROM joined_spaces)
          AND NOT EXISTS (SELECT 1 FROM mutual_authors ma WHERE ma.author_id = s.user_id)
          ${FEED_NOT_HIDDEN}
          ${FEED_NOT_LIVE_CAMPAIGN}
          ${typeCondition}
          ${anchorCondition}
        ORDER BY s.created_at DESC
        LIMIT $3
      )
      UNION ALL
      (
        SELECT ${STATUS_SELECT_COLUMNS},
          FALSE AS is_mutual,
          FALSE AS is_joined_space,
          sp.name AS space_name,
          sp.description AS space_description
        FROM user_statuses s
        JOIN users u ON u.id = s.user_id
        LEFT JOIN spaces sp ON sp.id = s.space_id
        WHERE ${FEED_ELIGIBILITY}
          AND s.user_id <> $1
          AND NOT EXISTS (SELECT 1 FROM mutual_authors ma WHERE ma.author_id = s.user_id)
          AND (
            s.space_id IS NULL
            OR NOT EXISTS (SELECT 1 FROM joined_spaces js WHERE js.space_id = s.space_id)
          )
          ${FEED_NOT_HIDDEN}
          ${FEED_NOT_LIVE_CAMPAIGN}
          ${typeCondition}
          ${anchorCondition}
        ORDER BY s.created_at DESC
        LIMIT $4
      )
    ) AS candidates`,
    params
  );
  return res.rows;
}

async function fetchStatusesByIds(
  userId: string,
  ids: string[],
  type?: StatusType
): Promise<FeedTopicRow[]> {
  if (ids.length === 0) return [];
  const params: Array<string | string[]> = [userId, ids];
  const typeCondition = type ? `AND s.type = $${params.push(type)}` : "";
  const res = await query<FeedTopicRow>(
    `SELECT ${STATUS_SELECT_COLUMNS},
       sp.name AS space_name,
       sp.description AS space_description
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id
     LEFT JOIN spaces sp ON sp.id = s.space_id
     WHERE s.id = ANY($2::uuid[])
       AND ${FEED_ELIGIBILITY}
       AND s.user_id <> $1
       ${FEED_NOT_HIDDEN}
       ${FEED_NOT_LIVE_CAMPAIGN}
       ${typeCondition}
     ORDER BY array_position($2::uuid[], s.id)`,
    params
  );
  return res?.rows ?? [];
}

async function fetchTailCandidates(
  userId: string,
  options: {
    type?: StatusType;
    anchorMs: number;
    excludeIds: string[];
    tailCreatedAtMs?: number;
    tailId?: string;
    limit: number;
    followingOnly?: boolean;
  }
): Promise<FeedTopicRow[]> {
  const params: Array<string | number | Date | string[]> = [
    userId,
    new Date(options.anchorMs),
  ];
  const followingCondition = options.followingOnly
    ? `AND EXISTS (SELECT 1 FROM user_follows uf WHERE uf.follower_id = $1 AND uf.following_id = s.user_id)`
    : "";
  const typeCondition = options.type
    ? `AND s.type = $${params.push(options.type)}`
    : "";
  const excludeCondition =
    options.excludeIds.length > 0
      ? `AND s.id <> ALL($${params.push(options.excludeIds)}::uuid[])`
      : "";
  const keysetCondition =
    options.tailCreatedAtMs !== undefined && options.tailId !== undefined
      ? `AND (s.created_at, s.id) < ($${params.push(new Date(options.tailCreatedAtMs))}, $${params.push(options.tailId)}::uuid)`
      : "";
  const limitParam = params.push(options.limit);

  const res = await query<FeedTopicRow>(
    `SELECT ${STATUS_SELECT_COLUMNS},
       sp.name AS space_name,
       sp.description AS space_description
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id
     LEFT JOIN spaces sp ON sp.id = s.space_id
     WHERE ${FEED_ELIGIBILITY}
       AND s.user_id <> $1
       AND s.created_at <= $2
       ${followingCondition}
       ${typeCondition}
       ${excludeCondition}
       ${keysetCondition}
       ${FEED_NOT_HIDDEN}
       ${FEED_NOT_LIVE_CAMPAIGN}
     ORDER BY s.created_at DESC, s.id DESC
     LIMIT $${limitParam}`,
    params
  );
  return res?.rows ?? [];
}

async function hasMoreTailCandidates(
  userId: string,
  options: {
    type?: StatusType;
    anchorMs: number;
    excludeIds: string[];
    tailCreatedAtMs?: number;
    tailId?: string;
    followingOnly?: boolean;
  },
  excludedTopics: string[] = []
): Promise<boolean> {
  let tailCreatedAtMs = options.tailCreatedAtMs;
  let tailId = options.tailId;
  const batchSize = 20;
  while (true) {
    const rows = await fetchTailCandidates(userId, {
      ...options,
      tailCreatedAtMs,
      tailId,
      limit: batchSize,
    });
    if (rows.length === 0) return false;
    for (const row of rows) {
      if (!isExcludedByFeedTopics(feedRowTopicSource(row), excludedTopics)) {
        return true;
      }
    }
    const last = rows[rows.length - 1];
    tailCreatedAtMs = new Date(last.created_at).getTime();
    tailId = last.id;
    if (rows.length < batchSize) return false;
  }
}

interface StoredFeedSession {
  anchorMs: number;
  orderedIds: string[];
  feedSources: FeedItem["feedSource"][];
  recommendationReasons: string[];
  servedSponsoredIds: string[];
}

async function loadFeedSession(
  userId: string,
  feedSurface: string,
  sessionSeed: string
): Promise<StoredFeedSession | null> {
  try {
    const res = await query<{
      anchor_ms: string | number;
      ordered_ids: string[];
      feed_sources: string[];
      recommendation_reasons: string[];
      served_sponsored_ids: string[];
    }>(
      `SELECT anchor_ms, ordered_ids, feed_sources, recommendation_reasons, served_sponsored_ids
       FROM feed_sessions
       WHERE user_id = $1 AND feed_surface = $2 AND session_seed = $3
         AND expires_at > NOW()`,
      [userId, feedSurface, sessionSeed]
    );
    const row = res?.rows?.[0];
    if (!row) return null;
    return {
      anchorMs: Number(row.anchor_ms),
      orderedIds: row.ordered_ids ?? [],
      feedSources: (row.feed_sources ?? []) as FeedItem["feedSource"][],
      recommendationReasons: row.recommendation_reasons ?? [],
      servedSponsoredIds: row.served_sponsored_ids ?? [],
    };
  } catch {
    return null;
  }
}

async function saveFeedSession(args: {
  userId: string;
  feedSurface: string;
  sessionSeed: string;
  anchorMs: number;
  orderedIds: string[];
  feedSources: string[];
  recommendationReasons: string[];
  servedSponsoredIds: string[];
}): Promise<void> {
  try {
    await query(
      `INSERT INTO feed_sessions (
         user_id, feed_surface, session_seed, anchor_ms,
         ordered_ids, feed_sources, recommendation_reasons, served_sponsored_ids,
         expires_at
       )
       VALUES ($1, $2, $3, $4, $5::uuid[], $6::text[], $7::text[], $8::uuid[], NOW() + INTERVAL '2 hours')
       ON CONFLICT (user_id, feed_surface, session_seed) DO UPDATE SET
         anchor_ms = EXCLUDED.anchor_ms,
         ordered_ids = EXCLUDED.ordered_ids,
         feed_sources = EXCLUDED.feed_sources,
         recommendation_reasons = EXCLUDED.recommendation_reasons,
         served_sponsored_ids = EXCLUDED.served_sponsored_ids,
         expires_at = NOW() + INTERVAL '2 hours'`,
      [
        args.userId,
        args.feedSurface,
        args.sessionSeed,
        args.anchorMs,
        args.orderedIds,
        args.feedSources,
        args.recommendationReasons,
        args.servedSponsoredIds,
      ]
    );
    if (Math.random() < 0.01) {
      await query(`DELETE FROM feed_sessions WHERE expires_at <= NOW()`);
    }
  } catch {
    // Non-fatal in mocked unit tests or transient DB hiccups.
  }
}

async function appendServedSponsoredIds(
  userId: string,
  feedSurface: string,
  sessionSeed: string,
  campaignIds: string[]
): Promise<void> {
  if (campaignIds.length === 0) return;
  try {
    await query(
      `UPDATE feed_sessions
       SET served_sponsored_ids = ARRAY(
         SELECT DISTINCT unnest(array_cat(served_sponsored_ids, $4::uuid[]))
       )
       WHERE user_id = $1 AND feed_surface = $2 AND session_seed = $3`,
      [userId, feedSurface, sessionSeed, campaignIds]
    );
  } catch {
    // Non-fatal
  }
}

interface ViewerHistory {
  /** Combined decayed affinity (likes + 1.5×comments); used for sponsored relevance. */
  authorAffinity: Map<string, number>;
  authorLikeAffinity: Map<string, number>;
  authorCommentAffinity: Map<string, number>;
  spaceAffinity: Map<string, number>;
  learnedTerms: Set<string>;
  learnedMultiWordTerms: string[];
  learnedTermWeights: Map<string, number>;
}

/**
 * Bounded slices of the viewer's existing interaction history: recent
 * reactions and comments (deleted comments excluded). Each interaction decays with a 30-day half-life so
 * recent behavior gradually outweighs old behavior, and contributes
 * kind-weighted terms (hashtags, Space names, content words) to the
 * learned interest profile.
 */
/**
 * Loads bounded viewer interaction history (likes/comments), explicit feedback,
 * and un-engaged impressions in ONE SQL statement (4 indexed UNION ALL branches)
 * to minimize Neon round-trips and concurrent pool connection pressure.
 */
async function fetchViewerSignals(userId: string): Promise<{
  preferences: FeedPreferences;
  reportedAuthorIds: Set<string>;
  hasFollowing: boolean;
  hasActiveCampaigns: boolean;
  hasReposts: boolean;
  history: ViewerHistory;
  feedback: ViewerFeedbackSignals;
}> {
  const res = await query<{
    row_kind:
      | "like"
      | "comment"
      | "feedback"
      | "impression"
      | "prefs"
      | "reported"
      | "has_following"
      | "has_campaigns"
      | "has_reposts";
    status_id: string | null;
    author_id: string | null;
    space_id: string | null;
    type: StatusType | null;
    text_content: string | null;
    space_name: string | null;
    feedback_type: FeedFeedbackType | null;
    topics: string[] | null;
    excluded_topics: string[] | null;
    interacted_at: Date;
  }>(
    `(SELECT 'like'::text AS row_kind,
             sr.status_id,
             s.user_id AS author_id,
             s.space_id,
             s.type,
             s.text_content,
             sp.name AS space_name,
             NULL::varchar AS feedback_type,
             NULL::text[] AS topics,
             NULL::text[] AS excluded_topics,
             sr.created_at AS interacted_at
      FROM status_reactions sr
      JOIN user_statuses s ON s.id = sr.status_id
      LEFT JOIN spaces sp ON sp.id = s.space_id
      WHERE sr.user_id = $1
      ORDER BY sr.created_at DESC
      LIMIT $2)
     UNION ALL
     (SELECT 'comment'::text AS row_kind,
             pc.post_id AS status_id,
             s.user_id AS author_id,
             s.space_id,
             s.type,
             s.text_content,
             sp.name AS space_name,
             NULL::varchar AS feedback_type,
             NULL::text[] AS topics,
             NULL::text[] AS excluded_topics,
             pc.created_at AS interacted_at
      FROM post_comments pc
      JOIN user_statuses s ON s.id = pc.post_id
      LEFT JOIN spaces sp ON sp.id = s.space_id
      WHERE pc.user_id = $1 AND pc.deleted_at IS NULL
      ORDER BY pc.created_at DESC
      LIMIT $3)
     UNION ALL
     (SELECT 'feedback'::text AS row_kind,
             ff.status_id,
             ff.author_id,
             ff.space_id,
             NULL::varchar AS type,
             NULL::text AS text_content,
             NULL::text AS space_name,
             ff.feedback_type,
             ff.topics,
             NULL::text[] AS excluded_topics,
             ff.created_at AS interacted_at
      FROM feed_feedback ff
      WHERE ff.user_id = $1
      ORDER BY ff.created_at DESC
      LIMIT $4)
     UNION ALL
     (SELECT 'impression'::text AS row_kind,
             fi.status_id,
             NULL::uuid AS author_id,
             NULL::uuid AS space_id,
             NULL::varchar AS type,
             NULL::text AS text_content,
             NULL::text AS space_name,
             NULL::varchar AS feedback_type,
             NULL::text[] AS topics,
             NULL::text[] AS excluded_topics,
             fi.impressed_at AS interacted_at
      FROM feed_impressions fi
      WHERE fi.user_id = $1
        AND NOT EXISTS (
          SELECT 1 FROM status_reactions sr
          WHERE sr.status_id = fi.status_id AND sr.user_id = $1
        )
        AND NOT EXISTS (
          SELECT 1 FROM post_comments pc
          WHERE pc.post_id = fi.status_id AND pc.user_id = $1 AND pc.deleted_at IS NULL
        )
      ORDER BY fi.impressed_at DESC
      LIMIT $5)
     UNION ALL
     (SELECT 'prefs'::text AS row_kind,
             NULL::uuid AS status_id,
             NULL::uuid AS author_id,
             NULL::uuid AS space_id,
             NULL::varchar AS type,
             NULL::text AS text_content,
             NULL::text AS space_name,
             NULL::varchar AS feedback_type,
             fp.interests AS topics,
             fp.excluded_topics,
             NOW() AS interacted_at
      FROM feed_preferences fp
      WHERE fp.user_id = $1
      LIMIT 1)
     UNION ALL
     (SELECT DISTINCT 'reported'::text AS row_kind,
             NULL::uuid AS status_id,
             ur.reported_user_id AS author_id,
             NULL::uuid AS space_id,
             NULL::varchar AS type,
             NULL::text AS text_content,
             NULL::text AS space_name,
             NULL::varchar AS feedback_type,
             NULL::text[] AS topics,
             NULL::text[] AS excluded_topics,
             NOW() AS interacted_at
      FROM user_reports ur
      WHERE ur.reporter_id = $1
      LIMIT 500)
     UNION ALL
     (SELECT 'has_following'::text AS row_kind,
             NULL::uuid AS status_id,
             NULL::uuid AS author_id,
             NULL::uuid AS space_id,
             NULL::varchar AS type,
             NULL::text AS text_content,
             NULL::text AS space_name,
             NULL::varchar AS feedback_type,
             NULL::text[] AS topics,
             NULL::text[] AS excluded_topics,
             NOW() AS interacted_at
      FROM user_follows uf
      WHERE uf.follower_id = $1
      LIMIT 1)
     UNION ALL
     (SELECT 'has_campaigns'::text AS row_kind,
             NULL::uuid AS status_id,
             NULL::uuid AS author_id,
             NULL::uuid AS space_id,
             NULL::varchar AS type,
             NULL::text AS text_content,
             NULL::text AS space_name,
             NULL::varchar AS feedback_type,
             NULL::text[] AS topics,
             NULL::text[] AS excluded_topics,
             NOW() AS interacted_at
      FROM ad_campaigns ac
      WHERE ac.status = 'active' AND ac.start_at <= NOW() AND ac.end_at > NOW()
      LIMIT 1)
     UNION ALL
     (SELECT 'has_reposts'::text AS row_kind,
             NULL::uuid AS status_id,
             NULL::uuid AS author_id,
             NULL::uuid AS space_id,
             NULL::varchar AS type,
             NULL::text AS text_content,
             NULL::text AS space_name,
             NULL::varchar AS feedback_type,
             NULL::text[] AS topics,
             NULL::text[] AS excluded_topics,
             NOW() AS interacted_at
      FROM reposts r
      JOIN user_statuses s ON s.id = r.status_id
      WHERE s.deleted_at IS NULL
      LIMIT 1)`,
    [
      userId,
      VIEWER_HISTORY_LIMIT,
      COMMENT_HISTORY_LIMIT,
      FEEDBACK_HISTORY_LIMIT,
      IMPRESSION_PENALTY_LIMIT,
    ]
  );

  const authorAffinity = new Map<string, number>();
  const authorLikeAffinity = new Map<string, number>();
  const authorCommentAffinity = new Map<string, number>();
  const spaceAffinity = new Map<string, number>();
  const learnedTermWeights = new Map<string, number>();

  const authorFeedbackScore = new Map<string, number>();
  const spaceFeedbackScore = new Map<string, number>();
  const positiveTermWeights = new Map<string, number>();
  const negativeTermWeights = new Map<string, number>();
  const viewedPostIds = new Set<string>();
  const reportedAuthorIds = new Set<string>();
  let preferences: FeedPreferences = { interests: [], excludedTopics: [] };
  let hasFollowing = false;
  let hasActiveCampaigns = false;
  let hasReposts = false;
  const nowMs = Date.now();

  const addAffinity = (map: Map<string, number>, key: string, value: number) => {
    map.set(key, (map.get(key) ?? 0) + value);
  };

  for (const row of res?.rows ?? []) {
    if (row.row_kind === "has_following") {
      hasFollowing = true;
      continue;
    }
    if (row.row_kind === "has_campaigns") {
      hasActiveCampaigns = true;
      continue;
    }
    if (row.row_kind === "has_reposts") {
      hasReposts = true;
      continue;
    }
    if (row.row_kind === "prefs") {
      preferences = {
        interests: row.topics ?? [],
        excludedTopics: row.excluded_topics ?? [],
      };
      continue;
    }
    if (row.row_kind === "reported") {
      if (row.author_id) reportedAuthorIds.add(row.author_id);
      continue;
    }
    if (row.row_kind === "impression") {
      if (row.status_id) viewedPostIds.add(row.status_id);
      continue;
    }

    const ageDays = Math.max(
      0,
      (nowMs - new Date(row.interacted_at).getTime()) / 86_400_000
    );
    const decay = Math.pow(0.5, ageDays / AFFINITY_HALF_LIFE_DAYS);

    if (row.row_kind === "feedback") {
      if (!row.feedback_type) continue;
      if (row.author_id) {
        const prev = authorFeedbackScore.get(row.author_id) ?? 0;
        const next = prev + FEEDBACK_AUTHOR_WEIGHTS[row.feedback_type] * decay;
        authorFeedbackScore.set(row.author_id, Math.max(-35, Math.min(24, next)));
      }
      if (row.space_id) {
        const prev = spaceFeedbackScore.get(row.space_id) ?? 0;
        const next = prev + FEEDBACK_SPACE_WEIGHTS[row.feedback_type] * decay;
        spaceFeedbackScore.set(row.space_id, Math.max(-24, Math.min(18, next)));
      }
      for (const rawTopic of row.topics ?? []) {
        const topic = rawTopic.trim().toLowerCase();
        if (!topic) continue;
        if (row.feedback_type === "show_more") {
          positiveTermWeights.set(
            topic,
            (positiveTermWeights.get(topic) ?? 0) + 1.5 * decay
          );
        } else {
          negativeTermWeights.set(
            topic,
            (negativeTermWeights.get(topic) ?? 0) + 1.2 * decay
          );
        }
      }
      continue;
    }

    if (!row.author_id || !row.type) continue;
    const kindWeight = HISTORY_KIND_WEIGHTS[row.row_kind];
    if (row.row_kind === "like") addAffinity(authorLikeAffinity, row.author_id, decay);
    else addAffinity(authorCommentAffinity, row.author_id, decay);
    addAffinity(authorAffinity, row.author_id, decay * kindWeight);
    if (row.space_id) {
      addAffinity(spaceAffinity, row.space_id, decay * kindWeight);
    }

    const topics = extractStatusTopics({
      type: row.type,
      textContent: row.text_content,
      spaceName: row.space_name,
    });
    for (const [term, factor] of learnedWeightedTerms(topics)) {
      learnedTermWeights.set(
        term,
        (learnedTermWeights.get(term) ?? 0) + factor * kindWeight * decay
      );
    }
  }

  const learnedTerms = new Set(learnedTermWeights.keys());
  const learnedMultiWordTerms = [...learnedTerms].filter((term) =>
    term.includes(" ")
  );

  return {
    preferences,
    reportedAuthorIds,
    hasFollowing,
    hasActiveCampaigns,
    hasReposts,
    history: {
      authorAffinity,
      authorLikeAffinity,
      authorCommentAffinity,
      spaceAffinity,
      learnedTerms,
      learnedMultiWordTerms,
      learnedTermWeights,
    },
    feedback: {
      authorFeedbackScore,
      spaceFeedbackScore,
      positiveTermWeights,
      negativeTermWeights,
      negativeMultiWordTerms: [...negativeTermWeights.keys()].filter((t) =>
        t.includes(" ")
      ),
      viewedPostIds,
    },
  };
}

interface ViewerFeedbackSignals {
  authorFeedbackScore: Map<string, number>;
  spaceFeedbackScore: Map<string, number>;
  positiveTermWeights: Map<string, number>;
  negativeTermWeights: Map<string, number>;
  negativeMultiWordTerms: string[];
  viewedPostIds: Set<string>;
}

const FEEDBACK_AUTHOR_WEIGHTS: Record<FeedFeedbackType, number> = {
  show_more: 12,
  show_less: -16,
  not_interested: -22,
};

const FEEDBACK_SPACE_WEIGHTS: Record<FeedFeedbackType, number> = {
  show_more: 8,
  show_less: -12,
  not_interested: -15,
};

async function recordFeedImpressions(
  userId: string,
  statusIds: string[]
): Promise<void> {
  if (statusIds.length === 0) return;
  try {
    await query(
      `INSERT INTO feed_impressions (user_id, status_id)
       SELECT $1, UNNEST($2::uuid[])
       ON CONFLICT (user_id, status_id) DO NOTHING`,
      [userId, statusIds]
    );
  } catch {
    // Non-fatal
  }
}

/**
 * Distinct mutual friends who reacted to or commented on each candidate
 * (one grouped query over the bounded candidate id list; no per-post
 * queries). Posts the viewer's friends engage with are more relevant to
 * the viewer even when the author is not a mutual friend.
 */
async function fetchMutualEngagement(
  userId: string,
  candidateIds: string[]
): Promise<Map<string, number>> {
  const engagement = new Map<string, number>();
  if (candidateIds.length === 0) return engagement;

  const res = await query<{ status_id: string; engagers: number | string }>(
    `WITH mutual_authors AS (
       SELECT uf.following_id AS author_id
       FROM user_follows uf
       WHERE uf.follower_id = $1
     ),
     engagers AS (
       SELECT sr.status_id, sr.user_id
       FROM status_reactions sr
       WHERE sr.status_id = ANY($2::uuid[])
         AND sr.user_id IN (SELECT author_id FROM mutual_authors)
       UNION
       SELECT pc.post_id, pc.user_id
       FROM post_comments pc
       WHERE pc.post_id = ANY($2::uuid[])
         AND pc.deleted_at IS NULL
         AND pc.user_id IN (SELECT author_id FROM mutual_authors)
     )
     SELECT status_id, COUNT(DISTINCT user_id)::int AS engagers
     FROM engagers
     GROUP BY status_id`,
    [userId, candidateIds]
  );

  for (const row of res?.rows ?? []) {
    engagement.set(row.status_id, Number(row.engagers));
  }
  return engagement;
}

/**
 * Fetches feed preferences and reported authors in a single SQL round-trip
 * to stay well within the per-request query cap on initial feed loads.
 */
/* ------------------------------------------------------------------ */
/* Feed                                                                */
/* ------------------------------------------------------------------ */

/**
 * Selects up to `maxSponsored` eligible sponsored posts for one feed page,
 * excluding organic candidates and campaigns already served in this session.
 */
async function pickSponsoredItems(args: {
  userId: string;
  type?: StatusType;
  preferences: FeedPreferences;
  history: ViewerHistory | null;
  organicCandidateIds: string[];
  excludeCampaignIds: string[];
  maxSponsored: number;
  skipHydration?: boolean;
  prefetchedCandidates?: SponsoredCandidate[];
}): Promise<FeedItem[]> {
  if (args.maxSponsored <= 0) return [];
  let candidates: SponsoredCandidate[];
  if (args.prefetchedCandidates) {
    const excludeSet = new Set(args.organicCandidateIds);
    const excludeCampaignSet = new Set(args.excludeCampaignIds);
    candidates = args.prefetchedCandidates.filter(
      (c) => !excludeSet.has(c.row.id) && !excludeCampaignSet.has(c.campaignId)
    );
  } else {
    candidates = await fetchSponsoredCandidates(args.userId, {
      type: args.type,
      excludeStatusIds: args.organicCandidateIds,
      excludeCampaignIds: args.excludeCampaignIds,
      limit: 20,
    });
  }
  if (candidates.length === 0) return [];

  const scored: Array<{
    relevance: number;
    createdAtMs: number;
    row: StatusRow;
    campaignId: string;
  }> = [];
  for (const candidate of candidates) {
    const row = candidate.row;
    const topics = extractStatusTopics({
      type: row.type,
      textContent: row.text_content,
    });
    const isExcluded = args.preferences.excludedTopics.some((topic) =>
      topicMatchesInterest(topics, topic)
    );
    if (isExcluded) continue;

    const explicitMatch =
      findTopicMatches(topics, args.preferences.interests).length > 0;
    const learnedMatch = args.history
      ? topicsIntersectTerms(
          topics,
          args.history.learnedTerms,
          args.history.learnedMultiWordTerms
        )
      : false;
    const authorAffinity =
      args.history?.authorAffinity.get(row.user_id) ?? 0;
    const relevance =
      (explicitMatch ? 2 : 0) + (learnedMatch ? 1 : 0) + authorAffinity * 0.25;

    scored.push({
      relevance,
      createdAtMs: new Date(row.created_at).getTime(),
      row,
      campaignId: candidate.campaignId,
    });
  }

  scored.sort(
    (a, b) => b.relevance - a.relevance || b.createdAtMs - a.createdAtMs
  );

  const pickedCandidates = scored.slice(0, Math.min(SPONSORED_PER_PAGE, args.maxSponsored));
  if (pickedCandidates.length === 0) return [];

  const signedPicked = await Promise.all(
    pickedCandidates.map(async (picked) => ({
      ...(await mapAndSignStatusRow(picked.row)),
      feedSource: "sponsored" as const,
      sponsoredCampaignId: picked.campaignId,
    }))
  );
  const signedWithLove = await applyPendingLoveOverlay(signedPicked, args.userId);
  if (args.skipHydration) return signedWithLove;
  return attachMentionsAndPolls(signedWithLove, args.userId);
}

async function fetchViewerStatusEngagement(
  viewerUserId: string | null | undefined,
  statusIds: string[]
): Promise<
  Map<
    string,
    {
      reactedByMe: boolean;
      savedByMe: boolean;
      repostCount: number;
      repostedByMe: boolean;
    }
  >
> {
  const result = new Map<
    string,
    {
      reactedByMe: boolean;
      savedByMe: boolean;
      repostCount: number;
      repostedByMe: boolean;
    }
  >();
  if (statusIds.length === 0) return result;
  const viewerParam = viewerUserId || null;
  const res = await query<{
    id: string;
    reacted_by_me: boolean;
    saved_by_me: boolean;
    repost_count: number;
    reposted_by_me: boolean;
  }>(
    `SELECT
       t.id,
       ($1::uuid IS NOT NULL AND EXISTS (
         SELECT 1 FROM status_reactions sr2
         WHERE sr2.status_id = t.id AND sr2.user_id = $1::uuid
       )) AS reacted_by_me,
       ($1::uuid IS NOT NULL AND EXISTS (
         SELECT 1 FROM saved_posts sp
         WHERE sp.status_id = t.id AND sp.user_id = $1::uuid
       )) AS saved_by_me,
       (SELECT COUNT(*)::int FROM reposts rp WHERE rp.status_id = t.id) AS repost_count,
       ($1::uuid IS NOT NULL AND EXISTS (
         SELECT 1 FROM reposts rp2
         WHERE rp2.status_id = t.id AND rp2.user_id = $1::uuid
       )) AS reposted_by_me
     FROM unnest($2::uuid[]) AS t(id)`,
    [viewerParam, statusIds]
  );
  for (const row of res?.rows ?? []) {
    result.set(row.id, {
      reactedByMe: Boolean(row.reacted_by_me),
      savedByMe: Boolean(row.saved_by_me),
      repostCount: Number(row.repost_count ?? 0),
      repostedByMe: Boolean(row.reposted_by_me),
    });
  }
  return result;
}

async function attachMentionsAndPolls<T extends FeedItem>(
  items: T[],
  viewerUserId?: string
): Promise<T[]> {
  if (items.length === 0) return items;
  const [withMentions, withPolls] = await Promise.all([
    attachMentionsToStatuses(items),
    attachPollsToStatuses(items, viewerUserId),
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

const IN_FLIGHT_FEED_MAX_ENTRIES = 1_000;
const inFlightFeedRequests = new Map<string, Promise<FeedPage>>();

const MAX_CONCURRENT_FEED_EXECUTIONS = Math.max(
  1,
  Number.parseInt(process.env.FEED_MAX_CONCURRENT_EXECUTIONS ?? "10", 10) || 10
);
let activeFeedExecutions = 0;
const feedExecutionWaiters: Array<() => void> = [];

async function withFeedConcurrencySlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeFeedExecutions >= MAX_CONCURRENT_FEED_EXECUTIONS) {
    await new Promise<void>((resolve) => {
      feedExecutionWaiters.push(resolve);
    });
  }
  activeFeedExecutions += 1;
  try {
    return await fn();
  } finally {
    activeFeedExecutions = Math.max(0, activeFeedExecutions - 1);
    const next = feedExecutionWaiters.shift();
    if (next) next();
  }
}

function mergeSponsoredIntoOrganic(
  organicItems: FeedItem[],
  sponsoredItems: FeedItem[]
): FeedItem[] {
  const items = [...organicItems];
  for (const sponsoredItem of sponsoredItems) {
    // Random varying position, never displacing the first organic post.
    const position = 1 + Math.floor(Math.random() * items.length);
    items.splice(position, 0, sponsoredItem);
  }
  return items;
}

export async function getPersonalizedFeed(
  userId: string,
  options: {
    cursor?: string;
    limit: number;
    type?: StatusType;
    filter?: "discover" | "following";
    seed?: string;
    surface?: "feed" | "reels";
  }
): Promise<FeedPage> {
  const limit = Math.max(
    1,
    Math.min(MAX_FEED_LIMIT, Math.floor(Number(options.limit) || 20))
  );
  const followingOnly = options.filter === "following" && options.surface !== "reels";
  const feedSurface =
    options.surface === "reels"
      ? "reels"
      : followingOnly
        ? options.type
          ? `feed:following:${options.type}`
          : "feed:following"
        : options.type
          ? `feed:${options.type}`
          : "feed:all";
  const normalizedSeed = options.seed?.trim() || undefined;
  const coalesceKey =
    options.cursor || normalizedSeed
      ? `${userId}:${feedSurface}:${limit}:${options.cursor ?? `init:${normalizedSeed}`}`
      : null;

  if (coalesceKey) {
    const existing = inFlightFeedRequests.get(coalesceKey);
    if (existing) {
      return existing;
    }
  }

  const run = withFeedConcurrencySlot(async (): Promise<FeedPage> => {
    const cursorPosition = options.cursor
      ? decodeFeedCursor(options.cursor, { userId, feedSurface })
      : null;
    const sessionAnchorMs = cursorPosition?.anchorMs ?? Date.now();
    const sessionSeed =
      cursorPosition?.sessionSeed ??
      (normalizedSeed || randomBytes(8).toString("hex"));

    return runWithLoveReadConsistency(async () => {
    const maxSponsored =
      followingOnly ? 0 : limit > 1 ? SPONSORED_PER_PAGE : 0;

    // ----------------------------------------------------------------
    // Paginated request (cursor present): use frozen session + tail
    // ----------------------------------------------------------------
    if (cursorPosition) {
      const [preferences, session] = await Promise.all([
        getFeedPreferences(userId),
        loadFeedSession(userId, feedSurface, sessionSeed),
      ]);
      if (!session) {
        throw new AppError("Invalid feed cursor", 400, "INVALID_FEED_CURSOR");
      }

      let selectedEntries: Array<{
        row: StatusRow;
        feedSource: FeedItem["feedSource"];
        recommendationReason?: string;
        consumedOffset?: number;
      }> = [];
      let nextOffset = cursorPosition.offset;
      let nextTailCreatedAtMs = cursorPosition.tailCreatedAtMs;
      let nextTailId = cursorPosition.tailId;
      let hasMoreOrganic = false;
      let inTailMode = cursorPosition.tailCreatedAtMs !== undefined;

      // Phase 1: Serve remaining eligible items from frozen ranked head.
      // Keep scanning past ineligible rows instead of switching to the tail.
      if (!inTailMode && cursorPosition.offset < session.orderedIds.length) {
        let scanOffset = cursorPosition.offset;
        const fetchChunkSize = Math.max(1, limit + 20);
        while (
          scanOffset < session.orderedIds.length &&
          selectedEntries.length < limit + 1
        ) {
          const fetchWindow = Math.min(
            session.orderedIds.length - scanOffset,
            fetchChunkSize
          );
          const sliceIds = session.orderedIds.slice(
            scanOffset,
            scanOffset + fetchWindow
          );
          const rows = await fetchStatusesByIds(userId, sliceIds, options.type);
          const rowById = new Map(rows.map((r) => [r.id, r]));

          for (let i = 0; i < sliceIds.length; i += 1) {
            const id = sliceIds[i];
            const row = rowById.get(id);
            const idxInSession = scanOffset + i;
            nextOffset = idxInSession + 1;
            if (!row) continue;
            if (isExcludedByFeedTopics(feedRowTopicSource(row), preferences.excludedTopics)) {
              continue;
            }
            const reason = session.recommendationReasons[idxInSession];
            selectedEntries.push({
              row,
              feedSource: session.feedSources[idxInSession] ?? "public",
              ...(reason ? { recommendationReason: reason } : {}),
              consumedOffset: idxInSession + 1,
            });
            if (selectedEntries.length >= limit + 1) break;
          }
          scanOffset += fetchWindow;
        }

        if (selectedEntries.length > limit) {
          hasMoreOrganic = true;
          selectedEntries = selectedEntries.slice(0, limit);
          nextOffset =
            selectedEntries[selectedEntries.length - 1].consumedOffset ??
            nextOffset;
        } else if (nextOffset < session.orderedIds.length) {
          hasMoreOrganic = true;
        }
      }

      // Phase 2: Transition to keyset-paginated tail beyond ranked head,
      // filtering excluded topics while scanning so valid rows are not skipped.
      if (!hasMoreOrganic) {
        inTailMode = true;
        let scanTailCreatedAtMs = nextTailCreatedAtMs;
        let scanTailId = nextTailId;
        while (selectedEntries.length < limit + 1) {
          const needed = limit - selectedEntries.length + 1;
          const tailRows = await fetchTailCandidates(userId, {
            type: options.type,
            anchorMs: session.anchorMs,
            excludeIds: session.orderedIds,
            tailCreatedAtMs: scanTailCreatedAtMs,
            tailId: scanTailId,
            limit: needed,
            followingOnly,
          });
          if (tailRows.length === 0) break;

          for (const row of tailRows) {
            const rowCreatedAtMs = new Date(row.created_at).getTime();
            scanTailCreatedAtMs = rowCreatedAtMs;
            scanTailId = row.id;
            if (
              isExcludedByFeedTopics(
                feedRowTopicSource(row),
                preferences.excludedTopics
              )
            ) {
              continue;
            }
            selectedEntries.push({ row, feedSource: "public" });
            nextTailCreatedAtMs = rowCreatedAtMs;
            nextTailId = row.id;
            if (selectedEntries.length >= limit + 1) break;
          }

          if (selectedEntries.length >= limit + 1) {
            hasMoreOrganic = true;
            break;
          }
          if (tailRows.length < needed) break;
        }
        nextOffset = session.orderedIds.length;
      }

      const sponsoredItems =
        selectedEntries.length > 0 && maxSponsored > 0
          ? await pickSponsoredItems({
              userId,
              type: options.type,
              preferences,
              history: null,
              organicCandidateIds: session.orderedIds.concat(
                selectedEntries.map((e) => e.row.id)
              ),
              excludeCampaignIds: session.servedSponsoredIds,
              maxSponsored: Math.min(maxSponsored, limit - 1),
              skipHydration: true,
            })
          : [];

      const organicTake = Math.max(
        selectedEntries.length > 0 ? 1 : 0,
        limit - sponsoredItems.length
      );
      if (selectedEntries.length > organicTake) {
        hasMoreOrganic = true;
        selectedEntries = selectedEntries.slice(0, organicTake);
        const last = selectedEntries[selectedEntries.length - 1];
        if (last?.consumedOffset !== undefined) {
          nextOffset = last.consumedOffset;
          nextTailCreatedAtMs = undefined;
          nextTailId = undefined;
        } else if (last) {
          nextTailCreatedAtMs = new Date(last.row.created_at).getTime();
          nextTailId = last.row.id;
        }
      }

      const mapped = await Promise.all(
        selectedEntries.map(async (entry) => ({
          ...(await mapAndSignStatusRow(entry.row)),
          feedSource: entry.feedSource,
          ...(entry.recommendationReason
            ? { recommendationReason: entry.recommendationReason }
            : {}),
        }))
      );
      const organicWithLove = await applyPendingLoveOverlay(mapped, userId);
      const merged =
        organicWithLove.length > 0 && sponsoredItems.length > 0
          ? mergeSponsoredIntoOrganic(organicWithLove, sponsoredItems)
          : organicWithLove;

      const newlyServed = sponsoredItems
        .map((s) => s.sponsoredCampaignId)
        .filter((id): id is string => Boolean(id));

      const [items] = await Promise.all([
        attachMentionsAndPolls(merged, userId),
        newlyServed.length > 0
          ? appendServedSponsoredIds(userId, feedSurface, sessionSeed, newlyServed)
          : Promise.resolve(),
        feedSurface.startsWith("feed") && selectedEntries.length > 0
          ? recordFeedImpressions(
              userId,
              selectedEntries.map((e) => e.row.id)
            )
          : Promise.resolve(),
      ]);

      const nextCursor =
        hasMoreOrganic && selectedEntries.length > 0
          ? encodeFeedCursor({
              userId,
              feedSurface,
              sessionSeed,
              anchorMs: session.anchorMs,
              offset: nextOffset,
              ...(nextTailCreatedAtMs !== undefined && nextTailId !== undefined
                ? {
                    tailCreatedAtMs: nextTailCreatedAtMs,
                    tailId: nextTailId,
                  }
                : {}),
            })
          : null;

      return { items, nextCursor, hasMore: hasMoreOrganic };
    }

    // ----------------------------------------------------------------
    // Initial request (no cursor): rank head and persist frozen session
    // ----------------------------------------------------------------
    const [
      candidates,
      {
        preferences,
        reportedAuthorIds,
        hasFollowing,
        hasActiveCampaigns,
        hasReposts,
        history: viewerHistory,
        feedback: feedbackSignals,
      },
    ] = await Promise.all([
      fetchFeedCandidates(userId, options.type, undefined, followingOnly),
      fetchViewerSignals(userId),
    ]);
    const [mutualEngagement, prefetchedSponsored, rawFeedReposts] =
      await Promise.all([
        candidates.length > 0 && hasFollowing
          ? fetchMutualEngagement(
              userId,
              candidates.map((row) => row.id)
            )
          : Promise.resolve(new Map<string, number>()),
        candidates.length > 0 && maxSponsored > 0 && hasActiveCampaigns
          ? fetchSponsoredCandidates(userId, {
              type: options.type,
              excludeCampaignIds: [],
              limit: 20,
            }).catch(() => [] as SponsoredCandidate[])
          : Promise.resolve([] as SponsoredCandidate[]),
        feedSurface === "feed:all" && !options.type && hasReposts
          ? fetchHomeFeedReposts(userId, new Set(), 4, {
              skipAttachmentHydration: true,
            }).catch(() => [])
          : Promise.resolve([] as FeedItem[]),
      ]);

    const eligibleFeedReposts = rawFeedReposts.filter((item) =>
      !isExcludedByFeedTopics(
        {
          type: item.type,
          textContent: item.textContent,
          spaceName: item.space?.name ?? null,
        },
        preferences.excludedTopics
      )
    );
    const repostTargetIds = new Set(eligibleFeedReposts.map((item) => item.id));
    const maxPinnedReposts =
      limit > 1 ? Math.min(eligibleFeedReposts.length, limit - 1) : 0;
    const feedReposts = eligibleFeedReposts.slice(0, maxPinnedReposts);
    const remainingCapacity = Math.max(0, limit - feedReposts.length);

    const combinedLearnedWeights = new Map(viewerHistory.learnedTermWeights);
    for (const [term, weight] of feedbackSignals.positiveTermWeights) {
      combinedLearnedWeights.set(
        term,
        (combinedLearnedWeights.get(term) ?? 0) + weight
      );
    }
    const combinedMultiWordTerms = [
      ...new Set([
        ...viewerHistory.learnedMultiWordTerms,
        ...[...feedbackSignals.positiveTermWeights.keys()].filter((t) =>
          t.includes(" ")
        ),
      ]),
    ];

    const entries: RankedEntry[] = [];

    for (const row of candidates) {
      if (repostTargetIds.has(row.id)) continue;
      const topics = extractStatusTopics({
        type: row.type,
        textContent: row.text_content,
        spaceName: row.space_name,
        spaceDescription: row.space_description,
      });

      const isExcluded = preferences.excludedTopics.some((topic) =>
        topicMatchesInterest(topics, topic)
      );
      if (isExcluded) continue;

      const explicitMatches = findTopicMatches(topics, preferences.interests);
      const createdAtMs = new Date(row.created_at).getTime();
      const learnedTopicMatchStrength = countLearnedTopicMatches(
        topics,
        combinedLearnedWeights,
        combinedMultiWordTerms
      );
      const negativeTopicMatchStrength = countLearnedTopicMatches(
        topics,
        feedbackSignals.negativeTermWeights,
        feedbackSignals.negativeMultiWordTerms
      );
      const spaceId = row.space_id ?? null;
      const reactionCount = Number(row.reaction_count ?? 0);
      const commentCount = Number(row.comment_count ?? 0);
      const ageHours = Math.max(0, (sessionAnchorMs - createdAtMs) / 3_600_000);
      const authorFeedbackScore =
        feedbackSignals.authorFeedbackScore.get(row.user_id) ?? 0;
      const isReportedAuthor = reportedAuthorIds.has(row.user_id);
      const effectiveEngagement = reactionCount + 2 * commentCount;
      const signals: FeedCandidateSignals = {
        isMutual: Boolean(row.is_mutual),
        isJoinedSpace: Boolean(row.is_joined_space),
        explicitInterestMatch: explicitMatches[0] ?? null,
        explicitInterestMatchCount: explicitMatches.length,
        hasLearnedTopicMatch: learnedTopicMatchStrength > 0,
        learnedTopicMatchStrength,
        negativeTopicMatchStrength,
        authorInteractionCount:
          viewerHistory.authorLikeAffinity.get(row.user_id) ?? 0,
        authorCommentCount:
          viewerHistory.authorCommentAffinity.get(row.user_id) ?? 0,
        spaceInteractionCount: spaceId
          ? (viewerHistory.spaceAffinity.get(spaceId) ?? 0)
          : 0,
        authorFeedbackScore,
        spaceFeedbackScore: spaceId
          ? (feedbackSignals.spaceFeedbackScore.get(spaceId) ?? 0)
          : 0,
        isPreviouslyViewed: feedbackSignals.viewedPostIds.has(row.id),
        isEmergingCreator:
          !row.is_mutual &&
          !isReportedAuthor &&
          authorFeedbackScore >= 0 &&
          effectiveEngagement <= 10 &&
          ageHours <= 72,
        mutualEngagementCount: mutualEngagement.get(row.id) ?? 0,
        isReportedAuthor,
        reactionCount,
        commentCount,
        ageHours,
      };

      const score = scoreFeedCandidate(signals);
      const classification = classifyFeedCandidate(signals);

      entries.push({
        score,
        createdAtMs,
        id: row.id,
        authorId: row.user_id,
        spaceId,
        type: row.type,
        row,
        feedSource: classification.feedSource,
        ...(classification.recommendationReason
          ? { recommendationReason: classification.recommendationReason }
          : {}),
      });
    }

    const ranked = applyRefreshSessionRanking(entries, {
      sessionSeed,
      disableTypePenalty: options.type !== undefined,
    });
    ranked.sort(compareRankedCandidates);

    const effectiveAnchorMs = entries.reduce(
      (maxMs, entry) => Math.max(maxMs, entry.createdAtMs),
      sessionAnchorMs
    );

    const pinnedRepostIds = feedReposts.map((item) => item.id);
    const orderedIds = [...pinnedRepostIds, ...ranked.map((e) => e.id)];
    const sessionFeedSources = [
      ...pinnedRepostIds.map(() => "public" as const),
      ...ranked.map((e) => e.feedSource),
    ];
    const sessionRecommendationReasons = [
      ...pinnedRepostIds.map(() => ""),
      ...ranked.map((e) => e.recommendationReason ?? ""),
    ];
    const initialPool = ranked.slice(0, limit);
    const initialMaxSponsored = Math.min(
      maxSponsored,
      Math.max(0, remainingCapacity - 1)
    );

    const sponsoredItems =
      initialPool.length > 0 && initialMaxSponsored > 0
        ? await pickSponsoredItems({
            userId,
            type: options.type,
            preferences,
            history: viewerHistory,
            organicCandidateIds: orderedIds,
            excludeCampaignIds: [],
            maxSponsored: initialMaxSponsored,
            skipHydration: true,
            prefetchedCandidates: prefetchedSponsored,
          })
        : [];

    const organicTake =
      initialPool.length > 0 && remainingCapacity > 0
        ? Math.max(1, remainingCapacity - sponsoredItems.length)
        : 0;
    const page = initialPool.slice(0, organicTake);
    const newlyServedSponsored = sponsoredItems
      .map((s) => s.sponsoredCampaignId)
      .filter((id): id is string => Boolean(id));

    const needTailCheck =
      ranked.length <= page.length &&
      page.length > 0 &&
      candidates.length >= MUTUAL_CANDIDATE_LIMIT;

    const preMergedBase: FeedItem[] = [
      ...feedReposts.map((item) => ({
        ...item,
        feedSource: "public" as const,
      })),
      ...(await Promise.all(
        page.map(async (entry) => ({
          ...(await mapAndSignStatusRow(entry.row)),
          feedSource: entry.feedSource,
          ...(entry.recommendationReason
            ? { recommendationReason: entry.recommendationReason }
            : {}),
        }))
      )),
    ];
    const preMerged =
      preMergedBase.length > 0 && sponsoredItems.length > 0
        ? mergeSponsoredIntoOrganic(preMergedBase, sponsoredItems)
        : preMergedBase;

    const hasMoreOrganic =
      ranked.length > page.length ||
      (needTailCheck
        ? await hasMoreTailCandidates(
            userId,
            {
              type: options.type,
              anchorMs: effectiveAnchorMs,
              excludeIds: orderedIds,
              followingOnly,
            },
            preferences.excludedTopics
          )
        : false);

    const hasInlineEngagement =
      page.length === 0 ||
      page.every(
        (e) =>
          typeof (e.row as { saved_by_me?: unknown }).saved_by_me === "boolean" &&
          typeof (e.row as { reposted_by_me?: unknown }).reposted_by_me === "boolean"
      );

    const inlineEngagementMap = new Map<
      string,
      {
        reactedByMe: boolean;
        savedByMe: boolean;
        repostCount: number;
        repostedByMe: boolean;
      }
    >();
    if (hasInlineEngagement) {
      for (const e of page) {
        const r = e.row as StatusRow & {
          saved_by_me?: boolean;
          repost_count?: number | string;
          reposted_by_me?: boolean;
        };
        inlineEngagementMap.set(e.id, {
          reactedByMe: Boolean(r.reacted_by_me),
          savedByMe: Boolean(r.saved_by_me),
          repostCount: Number(r.repost_count ?? 0),
          repostedByMe: Boolean(r.reposted_by_me),
        });
      }
    }

    if (feedSurface.startsWith("feed") && page.length > 0) {
      void recordFeedImpressions(
        userId,
        page.map((e) => e.id)
      );
    }

    // Run mention/poll hydration, session save, and (only if inline engagement
    // was absent, e.g. unit-test mocks) viewer engagement lookup in ONE round-trip.
    const [engagementMap, hydratedWithMentionsAndPolls] = await Promise.all([
      hasInlineEngagement
        ? Promise.resolve(inlineEngagementMap)
        : fetchViewerStatusEngagement(userId, page.map((e) => e.id)),
      attachMentionsAndPolls(preMerged, userId),
      hasMoreOrganic
        ? saveFeedSession({
            userId,
            feedSurface,
            sessionSeed,
            anchorMs: effectiveAnchorMs,
            orderedIds,
            feedSources: sessionFeedSources,
            recommendationReasons: sessionRecommendationReasons,
            servedSponsoredIds: newlyServedSponsored,
          })
        : Promise.resolve(),
    ]);

    const withEngagement = hydratedWithMentionsAndPolls.map((item) => {
      const eng = engagementMap.get(item.id);
      return eng
        ? {
            ...item,
            reactedByMe: eng.reactedByMe,
            savedByMe: eng.savedByMe,
            repostCount: eng.repostCount,
            repostedByMe: eng.repostedByMe,
          }
        : item;
    });
    const items = await applyPendingLoveOverlay(withEngagement, userId);

    const nextCursor =
      hasMoreOrganic && page.length > 0
        ? encodeFeedCursor({
            userId,
            feedSurface,
            sessionSeed,
            anchorMs: effectiveAnchorMs,
            offset: pinnedRepostIds.length + page.length,
          })
        : null;

    return {
      items,
      nextCursor,
      hasMore: hasMoreOrganic,
    };
  });
  });

  if (coalesceKey) {
    if (inFlightFeedRequests.size >= IN_FLIGHT_FEED_MAX_ENTRIES) {
      inFlightFeedRequests.clear();
    }
    inFlightFeedRequests.set(coalesceKey, run);
  }
  try {
    return await run;
  } finally {
    if (coalesceKey && inFlightFeedRequests.get(coalesceKey) === run) {
      inFlightFeedRequests.delete(coalesceKey);
    }
  }
}

/* ------------------------------------------------------------------ */
/* Hide                                                                */
/* ------------------------------------------------------------------ */

/**
 * Accessible-post predicate for hide writes: the post must
 * exist, be public, undeleted, authored by an active user,
 * not be the viewer's own post and not be blocked in either direction.
 * `$1` is the viewer id, `$2` the candidate id list.
 */
const ACCESSIBLE_POSTS_CTE = `
  SELECT
    s.id,
    s.user_id AS author_id,
    s.space_id,
    s.type,
    s.text_content,
    sp.name AS space_name,
    sp.description AS space_description
  FROM user_statuses s
  JOIN users u ON u.id = s.user_id
  LEFT JOIN spaces sp ON sp.id = s.space_id
  WHERE s.id = ANY($2::uuid[])
    AND s.deleted_at IS NULL
    AND s.visibility = 'public'
    AND (s.expires_at IS NULL OR s.expires_at > NOW())
    AND u.is_active = TRUE
    AND s.user_id <> $1
    AND (
      COALESCE((u.privacy_settings->>'privateAccount')::boolean, FALSE) = FALSE
      OR EXISTS (
        SELECT 1 FROM user_follows uf_priv
        WHERE uf_priv.follower_id = $1 AND uf_priv.following_id = s.user_id
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM user_relationships ur
      WHERE ur.status = 'blocked'
        AND (
          (ur.user_one_id = $1 AND ur.user_two_id = s.user_id)
          OR (ur.user_one_id = s.user_id AND ur.user_two_id = $1)
        )
    )`;

export async function hideFeedPost(
  userId: string,
  postId: string
): Promise<HidePostResult> {
  const accessible = await query<{ id: string }>(ACCESSIBLE_POSTS_CTE, [
    userId,
    [postId],
  ]);
  if (accessible.rows.length === 0) {
    throw new AppError("Post not found", 404, "POST_NOT_FOUND");
  }

  await query(
    `INSERT INTO feed_hidden_posts (user_id, status_id)
     VALUES ($1, $2)
     ON CONFLICT (user_id, status_id) DO NOTHING`,
    [userId, postId]
  );

  return { postId, hidden: true };
}

export async function submitFeedFeedback(
  userId: string,
  postId: string,
  feedbackType: FeedFeedbackType
): Promise<FeedFeedbackResult> {
  const accessible = await query<{
    id: string;
    author_id: string;
    space_id: string | null;
    type: string;
    text_content: string | null;
    space_name: string | null;
    space_description: string | null;
  }>(ACCESSIBLE_POSTS_CTE, [userId, [postId]]);

  const post = accessible.rows[0];
  if (!post) {
    throw new AppError("Post not found", 404, "POST_NOT_FOUND");
  }

  const topics = extractFeedbackTopics({
    type: post.type,
    textContent: post.text_content,
    spaceName: post.space_name,
    spaceDescription: post.space_description,
  });

  await query(
    `INSERT INTO feed_feedback (user_id, status_id, author_id, space_id, feedback_type, topics)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id, status_id) DO UPDATE SET
       feedback_type = EXCLUDED.feedback_type,
       topics = EXCLUDED.topics,
       created_at = NOW()`,
    [userId, postId, post.author_id, post.space_id, feedbackType, topics]
  );

  const hidden = feedbackType === "not_interested";
  if (hidden) {
    await query(
      `INSERT INTO feed_hidden_posts (user_id, status_id)
       VALUES ($1, $2)
       ON CONFLICT (user_id, status_id) DO NOTHING`,
      [userId, postId]
    );
  }

  return { postId, feedbackType, hidden };
}
