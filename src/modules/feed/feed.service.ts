import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import config from "../../config";
import { query } from "../../config/database";
import { AppError } from "../../utils/app-error";
import {
  fetchSponsoredCandidates,
  SPONSORED_PER_PAGE,
} from "../ads/ads.service";
import {
  applyPendingLoveOverlay,
  mapAndSignStatusRow,
  runWithLoveReadConsistency,
  StatusRow,
} from "../statuses/statuses.service";
import { attachMentionsToStatuses } from "../statuses/mentions.helper";
import { attachSpaceToStatuses } from "../spaces/spaces.helper";
import { attachPollsToStatuses } from "../polls/polls.helper";
import { fetchHomeFeedReposts } from "../statuses/reposts.helper";
import type { StatusType } from "../statuses/statuses.types";
import {
  applyRefreshSessionRanking,
  classifyFeedCandidate,
  compareRankedCandidates,
  countLearnedTopicMatches,
  extractStatusTopics,
  findTopicMatches,
  FeedCandidateSignals,
  learnedWeightedTerms,
  MAX_EXCLUDED_TOPICS,
  MAX_INTERESTS,
  normalizeTopics,
  scoreFeedCandidate,
  topicMatchesInterest,
  topicsIntersectTerms,
} from "./feed.ranking";
import {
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
export const PUBLIC_CANDIDATE_LIMIT = 200;
export const VIEWER_HISTORY_LIMIT = 500;
export const COMMENT_HISTORY_LIMIT = 250;
export const VIEW_HISTORY_LIMIT = 250;

/** Half-life (days) for recency decay of like/comment/view affinity. */
const AFFINITY_HALF_LIFE_DAYS = 30;
/** Relative weight of each interaction kind when learning interests. */
const HISTORY_KIND_WEIGHTS = { like: 1, comment: 1.5 } as const;

type FeedCandidateRow = StatusRow & { is_mutual: boolean };

interface RankedEntry {
  row: FeedCandidateRow;
  feedSource: FeedItem["feedSource"];
  recommendationReason?: string;
  /** Diversity-adjusted score; this is what the cursor stores. */
  score: number;
  createdAtMs: number;
  id: string;
  authorId: string;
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
  const current = await getFeedPreferences(userId);
  const interests =
    normalizeTopics(input.interests, MAX_INTERESTS) ?? current.interests;
  const excludedTopics =
    normalizeTopics(input.excludedTopics, MAX_EXCLUDED_TOPICS) ??
    current.excludedTopics;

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

/** Eligibility shared by feed candidates and hide checks. */
const FEED_ELIGIBILITY = `
  s.deleted_at IS NULL
  AND s.visibility = 'public'
  AND (s.type <> 'video' OR s.video_url IS NOT NULL)
  AND u.is_active = TRUE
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

async function fetchFeedCandidates(
  userId: string,
  type?: StatusType,
  anchorMs?: number
): Promise<FeedCandidateRow[]> {
  const params: Array<string | number | Date> = [
    userId,
    MUTUAL_CANDIDATE_LIMIT,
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
    )
    SELECT * FROM (
      (
        SELECT ${CANDIDATE_BASE_COLUMNS}, TRUE AS is_mutual
        FROM user_statuses s
        JOIN users u ON u.id = s.user_id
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
        SELECT ${CANDIDATE_BASE_COLUMNS}, FALSE AS is_mutual
        FROM user_statuses s
        JOIN users u ON u.id = s.user_id
        WHERE ${FEED_ELIGIBILITY}
          AND s.user_id <> $1
          AND NOT EXISTS (SELECT 1 FROM mutual_authors ma WHERE ma.author_id = s.user_id)
          ${FEED_NOT_HIDDEN}
          ${FEED_NOT_LIVE_CAMPAIGN}
          ${typeCondition}
          ${anchorCondition}
        ORDER BY s.created_at DESC
        LIMIT $3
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
): Promise<StatusRow[]> {
  if (ids.length === 0) return [];
  const params: Array<string | string[]> = [userId, ids];
  const typeCondition = type ? `AND s.type = $${params.push(type)}` : "";
  const res = await query<StatusRow>(
    `SELECT ${STATUS_SELECT_COLUMNS}
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id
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
  }
): Promise<StatusRow[]> {
  const params: Array<string | number | Date | string[]> = [
    userId,
    new Date(options.anchorMs),
  ];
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

  const res = await query<StatusRow>(
    `SELECT ${STATUS_SELECT_COLUMNS}
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id
     WHERE ${FEED_ELIGIBILITY}
       AND s.user_id <> $1
       AND s.created_at <= $2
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
  }
): Promise<boolean> {
  const rows = await fetchTailCandidates(userId, { ...options, limit: 1 });
  return rows.length > 0;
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

interface ViewerHistoryRow {
  author_id: string;
  kind: "like" | "comment";
  interacted_at: Date;
  type: string;
  text_content: string | null;
}

interface ViewerHistory {
  /** Combined decayed affinity (likes + 1.5×comments); used for sponsored relevance. */
  authorAffinity: Map<string, number>;
  authorLikeAffinity: Map<string, number>;
  authorCommentAffinity: Map<string, number>;
  learnedTerms: Set<string>;
  learnedMultiWordTerms: string[];
  learnedTermWeights: Map<string, number>;
}

/**
 * Bounded slices of the viewer's existing interaction history: recent
 * reactions and comments (deleted comments excluded). Each interaction decays with a 30-day half-life so
 * recent behavior gradually outweighs old behavior, and contributes
 * kind-weighted terms (hashtags, music phrases, content words) to the
 * learned interest profile. Interactions the viewer merely did not have
 * (no row in any slice) never penalize anyone: there is no impression
 * data to infer ignores from.
 */
async function fetchViewerHistory(userId: string): Promise<ViewerHistory> {
  const res = await query<ViewerHistoryRow>(
    `WITH interactions AS (
       (SELECT s.user_id AS author_id, 'like' AS kind, sr.created_at AS interacted_at,
               s.type, s.text_content
        FROM status_reactions sr
        JOIN user_statuses s ON s.id = sr.status_id
        WHERE sr.user_id = $1
        ORDER BY sr.created_at DESC
        LIMIT $2)
       UNION ALL
       (SELECT s.user_id, 'comment', pc.created_at,
               s.type, s.text_content
        FROM post_comments pc
        JOIN user_statuses s ON s.id = pc.post_id
        WHERE pc.user_id = $1 AND pc.deleted_at IS NULL
        ORDER BY pc.created_at DESC
        LIMIT $3)
     )
     SELECT author_id, kind, interacted_at, type, text_content
     FROM interactions`,
    [userId, VIEWER_HISTORY_LIMIT, COMMENT_HISTORY_LIMIT]
  );

  const authorAffinity = new Map<string, number>();
  const authorLikeAffinity = new Map<string, number>();
  const authorCommentAffinity = new Map<string, number>();
  const learnedTermWeights = new Map<string, number>();
  const nowMs = Date.now();

  const addAffinity = (map: Map<string, number>, authorId: string, value: number) => {
    map.set(authorId, (map.get(authorId) ?? 0) + value);
  };

  for (const row of res?.rows ?? []) {
    const ageDays = Math.max(
      0,
      (nowMs - new Date(row.interacted_at).getTime()) / 86_400_000
    );
    const decay = Math.pow(0.5, ageDays / AFFINITY_HALF_LIFE_DAYS);
    const kindWeight = HISTORY_KIND_WEIGHTS[row.kind];

    if (row.kind === "like") addAffinity(authorLikeAffinity, row.author_id, decay);
    else addAffinity(authorCommentAffinity, row.author_id, decay);
    addAffinity(authorAffinity, row.author_id, decay * kindWeight);

    const topics = extractStatusTopics({
      type: row.type,
      textContent: row.text_content,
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
    authorAffinity,
    authorLikeAffinity,
    authorCommentAffinity,
    learnedTerms,
    learnedMultiWordTerms,
    learnedTermWeights,
  };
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

/** Authors the viewer has explicitly reported (user-level reports). */
async function fetchReportedAuthorIds(userId: string): Promise<Set<string>> {
  const res = await query<{ reported_user_id: string }>(
    `SELECT DISTINCT reported_user_id
     FROM user_reports
     WHERE reporter_id = $1
     LIMIT 500`,
    [userId]
  );
  return new Set(res.rows.map((row) => row.reported_user_id));
}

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
}): Promise<FeedItem[]> {
  if (args.maxSponsored <= 0) return [];
  const candidates = await fetchSponsoredCandidates(args.userId, {
    type: args.type,
    excludeStatusIds: args.organicCandidateIds,
    excludeCampaignIds: args.excludeCampaignIds,
    limit: 20,
  });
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
  const [withMentions, withPolls, withSpaces] = await Promise.all([
    attachMentionsToStatuses(items),
    attachPollsToStatuses(items, viewerUserId),
    attachSpaceToStatuses(items),
  ]);
  const pollById = new Map(withPolls.map((item) => [item.id, item.poll]));
  const spaceById = new Map(withSpaces.map((item) => [item.id, item.space ?? null]));
  return withMentions.map((item) => {
    const poll = pollById.get(item.id);
    const space = spaceById.get(item.id) ?? null;
    return {
      ...item,
      ...(poll !== undefined ? { poll } : {}),
      space,
    };
  });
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
    seed?: string;
    surface?: "feed" | "reels";
  }
): Promise<FeedPage> {
  const { limit } = options;
  const feedSurface =
    options.surface === "reels"
      ? "reels"
      : options.type
        ? `feed:${options.type}`
        : "feed:all";
  const cursorPosition = options.cursor
    ? decodeFeedCursor(options.cursor, { userId, feedSurface })
    : null;
  const sessionAnchorMs = cursorPosition?.anchorMs ?? Date.now();
  const sessionSeed =
    cursorPosition?.sessionSeed ??
    (options.seed?.trim() || randomBytes(8).toString("hex"));

  return runWithLoveReadConsistency(async () => {
    const maxSponsored = limit > 1 ? SPONSORED_PER_PAGE : 0;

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

      // Phase 1: Serve remaining items from frozen ranked head
      if (!inTailMode && cursorPosition.offset < session.orderedIds.length) {
        const fetchWindow = Math.min(
          session.orderedIds.length - cursorPosition.offset,
          limit + 20
        );
        const sliceIds = session.orderedIds.slice(
          cursorPosition.offset,
          cursorPosition.offset + fetchWindow
        );
        const rows = await fetchStatusesByIds(userId, sliceIds, options.type);
        const rowById = new Map(rows.map((r) => [r.id, r]));

        for (let i = 0; i < sliceIds.length; i += 1) {
          const id = sliceIds[i];
          const row = rowById.get(id);
          const idxInSession = cursorPosition.offset + i;
          nextOffset = idxInSession + 1;
          if (!row) continue;
          const reason = session.recommendationReasons[idxInSession];
          selectedEntries.push({
            row,
            feedSource: session.feedSources[idxInSession] ?? "public",
            ...(reason ? { recommendationReason: reason } : {}),
            consumedOffset: idxInSession + 1,
          });
          if (selectedEntries.length >= limit + 1) break;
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

      // Phase 2: Transition to keyset-paginated tail beyond ranked head
      if (selectedEntries.length < limit) {
        inTailMode = true;
        const needed = limit - selectedEntries.length + 1;
        const tailRows = await fetchTailCandidates(userId, {
          type: options.type,
          anchorMs: session.anchorMs,
          excludeIds: session.orderedIds,
          tailCreatedAtMs: nextTailCreatedAtMs,
          tailId: nextTailId,
          limit: needed,
        });
        if (tailRows.length > limit - selectedEntries.length) {
          hasMoreOrganic = true;
        }
        const takeCount = Math.min(
          tailRows.length,
          limit - selectedEntries.length
        );
        for (let i = 0; i < takeCount; i += 1) {
          const row = tailRows[i];
          selectedEntries.push({ row, feedSource: "public" });
          nextTailCreatedAtMs = new Date(row.created_at).getTime();
          nextTailId = row.id;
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
      } else if (!hasMoreOrganic && selectedEntries.length > 0) {
        hasMoreOrganic = await hasMoreTailCandidates(userId, {
          type: options.type,
          anchorMs: session.anchorMs,
          excludeIds: session.orderedIds,
          tailCreatedAtMs: nextTailCreatedAtMs,
          tailId: nextTailId,
        });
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
      const organicItems = await attachMentionsAndPolls(
        organicWithLove,
        userId
      );

      if (sponsoredItems.length > 0) {
        const newlyServed = sponsoredItems
          .map((s) => s.sponsoredCampaignId)
          .filter((id): id is string => Boolean(id));
        await appendServedSponsoredIds(
          userId,
          feedSurface,
          sessionSeed,
          newlyServed
        );
      }

      const items =
        organicItems.length > 0 && sponsoredItems.length > 0
          ? mergeSponsoredIntoOrganic(organicItems, sponsoredItems)
          : organicItems;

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
    const [preferences, reportedAuthorIds, candidates, viewerHistory] =
      await Promise.all([
        getFeedPreferences(userId),
        fetchReportedAuthorIds(userId),
        fetchFeedCandidates(userId, options.type),
        fetchViewerHistory(userId),
      ]);
    const mutualEngagement = await fetchMutualEngagement(
      userId,
      candidates.map((row) => row.id)
    );

    const entries: RankedEntry[] = [];

    for (const row of candidates) {
      const topics = extractStatusTopics({
        type: row.type,
        textContent: row.text_content,
      });

      const isExcluded = preferences.excludedTopics.some((topic) =>
        topicMatchesInterest(topics, topic)
      );
      if (isExcluded) continue;

      const explicitMatches = findTopicMatches(topics, preferences.interests);
      const createdAtMs = new Date(row.created_at).getTime();
      const learnedTopicMatchStrength = countLearnedTopicMatches(
        topics,
        viewerHistory.learnedTermWeights,
        viewerHistory.learnedMultiWordTerms
      );
      const signals: FeedCandidateSignals = {
        isMutual: Boolean(row.is_mutual),
        explicitInterestMatch: explicitMatches[0] ?? null,
        explicitInterestMatchCount: explicitMatches.length,
        hasLearnedTopicMatch: learnedTopicMatchStrength > 0,
        learnedTopicMatchStrength,
        authorInteractionCount:
          viewerHistory.authorLikeAffinity.get(row.user_id) ?? 0,
        authorCommentCount:
          viewerHistory.authorCommentAffinity.get(row.user_id) ?? 0,
        mutualEngagementCount: mutualEngagement.get(row.id) ?? 0,
        isReportedAuthor: reportedAuthorIds.has(row.user_id),
        reactionCount: Number(row.reaction_count ?? 0),
        commentCount: Number(row.comment_count ?? 0),
        ageHours: Math.max(0, (sessionAnchorMs - createdAtMs) / 3_600_000),
      };

      const score = scoreFeedCandidate(signals);
      const classification = classifyFeedCandidate(signals);

      entries.push({
        score,
        createdAtMs,
        id: row.id,
        authorId: row.user_id,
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

    const orderedIds = ranked.map((e) => e.id);
    const initialPool = ranked.slice(0, limit);

    const sponsoredItems =
      initialPool.length > 0 && maxSponsored > 0
        ? await pickSponsoredItems({
            userId,
            type: options.type,
            preferences,
            history: viewerHistory,
            organicCandidateIds: orderedIds,
            excludeCampaignIds: [],
            maxSponsored: Math.min(maxSponsored, limit - 1),
          })
        : [];

    const organicTake =
      initialPool.length > 0
        ? Math.max(1, limit - sponsoredItems.length)
        : 0;
    const page = initialPool.slice(0, organicTake);

    let hasMoreOrganic = ranked.length > page.length;
    if (
      !hasMoreOrganic &&
      page.length > 0 &&
      candidates.length >= MUTUAL_CANDIDATE_LIMIT
    ) {
      hasMoreOrganic = await hasMoreTailCandidates(userId, {
        type: options.type,
        anchorMs: effectiveAnchorMs,
        excludeIds: orderedIds,
      });
    }

    const seenIds = new Set(page.map((e) => e.id));
    const [hydratedOrganic, feedReposts] = await Promise.all([
      (async () => {
        const [engagementMap, mapped] = await Promise.all([
          fetchViewerStatusEngagement(userId, page.map((e) => e.id)),
          Promise.all(
            page.map(async (entry) => ({
              ...(await mapAndSignStatusRow(entry.row)),
              feedSource: entry.feedSource,
              ...(entry.recommendationReason
                ? { recommendationReason: entry.recommendationReason }
                : {}),
            }))
          ),
        ]);
        const withEngagement = mapped.map((item) => {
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
        const organicWithLove = await applyPendingLoveOverlay(
          withEngagement,
          userId
        );
        return attachMentionsAndPolls(organicWithLove, userId);
      })(),
      feedSurface === "feed:all" && !options.type
        ? fetchHomeFeedReposts(userId, seenIds, 4).catch(() => [])
        : Promise.resolve([] as FeedItem[]),
    ]);

    const organicItems =
      feedReposts.length > 0
        ? [
            ...feedReposts.map((item) => ({
              ...item,
              feedSource: "mutual" as const,
            })),
            ...hydratedOrganic,
          ]
        : hydratedOrganic;

    const newlyServedSponsored = sponsoredItems
      .map((s) => s.sponsoredCampaignId)
      .filter((id): id is string => Boolean(id));

    if (hasMoreOrganic) {
      await saveFeedSession({
        userId,
        feedSurface,
        sessionSeed,
        anchorMs: effectiveAnchorMs,
        orderedIds,
        feedSources: ranked.map((e) => e.feedSource),
        recommendationReasons: ranked.map(
          (e) => e.recommendationReason ?? ""
        ),
        servedSponsoredIds: newlyServedSponsored,
      });
    }

    const items =
      organicItems.length > 0 && sponsoredItems.length > 0
        ? mergeSponsoredIntoOrganic(organicItems, sponsoredItems)
        : organicItems;

    const nextCursor =
      hasMoreOrganic && page.length > 0
        ? encodeFeedCursor({
            userId,
            feedSurface,
            sessionSeed,
            anchorMs: effectiveAnchorMs,
            offset: page.length,
          })
        : null;

    return {
      items,
      nextCursor,
      hasMore: hasMoreOrganic,
    };
  });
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
  SELECT s.id
  FROM user_statuses s
  JOIN users u ON u.id = s.user_id
  WHERE s.id = ANY($2::uuid[])
    AND s.deleted_at IS NULL
    AND s.visibility = 'public'
    AND u.is_active = TRUE
    AND s.user_id <> $1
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
