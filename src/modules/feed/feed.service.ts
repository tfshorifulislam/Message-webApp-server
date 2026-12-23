import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import config from "../../config";
import { query } from "../../config/database";
import { AppError } from "../../utils/app-error";
import {
  fetchSponsoredCandidates,
  SPONSORED_PER_PAGE,
} from "../ads/ads.service";
import {
  mapAndSignStatusRow,
  StatusRow,
} from "../statuses/statuses.service";
import type { StatusType } from "../statuses/statuses.types";
import {
  applyRefreshSessionRanking,
  classifyFeedCandidate,
  compareRankedCandidates,
  countLearnedTopicMatches,
  extractStatusTopics,
  findTopicMatches,
  FeedCandidateSignals,
  isAfterCursor,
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
 * bounded slices of the viewer's reaction/comment/Day-view history (with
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
const HISTORY_KIND_WEIGHTS = { like: 1, comment: 1.5, view: 0.4 } as const;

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
/* Cursor (opaque, HMAC-signed, tuple-comparison pagination)           */
/* ------------------------------------------------------------------ */

interface FeedCursorPayloadV1 {
  v: 1;
  s: number;
  c: number;
  i: string;
}

interface FeedCursorPayloadV2 {
  v: 2;
  s: number;
  c: number;
  i: string;
  r: string;
  t: number;
}

type FeedCursorPayload = FeedCursorPayloadV1 | FeedCursorPayloadV2;

interface DecodedFeedCursor {
  score: number;
  createdAtMs: number;
  id: string;
  sessionSeed?: string;
  anchorMs?: number;
}

function signCursorPayload(payload: string): string {
  return createHmac("sha256", config.jwt.secret)
    .update(payload)
    .digest("base64url");
}

function encodeFeedCursor(
  entry: RankedEntry,
  sessionSeed: string,
  anchorMs: number
): string {
  const payload: FeedCursorPayloadV2 = {
    v: 2,
    s: entry.score,
    c: entry.createdAtMs,
    i: entry.id,
    r: sessionSeed,
    t: anchorMs,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url"
  );
  return `${encoded}.${signCursorPayload(encoded)}`;
}

function decodeFeedCursor(cursor: string): DecodedFeedCursor {
  const invalid = () =>
    new AppError("Invalid feed cursor", 400, "INVALID_FEED_CURSOR");

  const parts = cursor.split(".");
  if (parts.length !== 2) throw invalid();
  const [encoded, signature] = parts;

  const expected = signCursorPayload(encoded);
  const signatureBuffer = Buffer.from(signature);
  const expectedBuffer = Buffer.from(expected);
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

  const candidate = payload as Partial<FeedCursorPayload>;
  if (
    candidate === null ||
    typeof candidate !== "object" ||
    typeof candidate.s !== "number" ||
    !Number.isFinite(candidate.s) ||
    typeof candidate.c !== "number" ||
    !Number.isFinite(candidate.c) ||
    typeof candidate.i !== "string" ||
    candidate.i.length === 0
  ) {
    throw invalid();
  }

  if (candidate.v === 1) {
    return { score: candidate.s, createdAtMs: candidate.c, id: candidate.i };
  }

  if (
    candidate.v === 2 &&
    typeof candidate.r === "string" &&
    candidate.r.length > 0 &&
    candidate.r.length <= 128 &&
    typeof candidate.t === "number" &&
    Number.isFinite(candidate.t) &&
    candidate.t > 0
  ) {
    return {
      score: candidate.s,
      createdAtMs: candidate.c,
      id: candidate.i,
      sessionSeed: candidate.r,
      anchorMs: candidate.t,
    };
  }

  throw invalid();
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

const STATUS_SELECT_COLUMNS = `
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
  s.music_track_id,
  s.music_start_seconds,
  s.music_end_seconds,
  mt.title AS mt_title,
  mt.artist AS mt_artist,
  mt.language AS mt_language,
  mt.genre AS mt_genre,
  mt.mood AS mt_mood,
  mt.duration_seconds AS mt_duration_seconds,
  mt.audio_url AS mt_audio_url,
  mt.cover_image_url AS mt_cover_image_url,
  mt.license_type AS mt_license_type,
  mt.source AS mt_source,
  mt.is_trending AS mt_is_trending,
  mt.play_count AS mt_play_count,
  u.name AS author_name,
  u.username AS author_username,
  u.avatar_url AS author_avatar_url,
  u.verified_until AS author_verified_until,
  (SELECT COUNT(*)::int FROM status_reactions sr WHERE sr.status_id = s.id) AS reaction_count,
  s.comment_count,
  s.view_count,
  EXISTS (
    SELECT 1 FROM status_reactions sr2
    WHERE sr2.status_id = s.id AND sr2.user_id = $1
  ) AS reacted_by_me`;

/** Eligibility shared by feed candidates and hide checks. */
const FEED_ELIGIBILITY = `
  s.deleted_at IS NULL
  AND s.visibility = 'public'
  AND (s.expires_at IS NULL OR s.expires_at > NOW())
  AND u.is_active = TRUE
  AND NOT EXISTS (
    SELECT 1 FROM user_relationships ur
    WHERE ur.status = 'blocked'
      AND (
        (ur.user_one_id = $1 AND ur.user_two_id = s.user_id)
        OR (ur.user_one_id = s.user_id AND ur.user_two_id = $1)
      )
  )`;

/** Posts the viewer hid never surface in the feed. */
const FEED_NOT_HIDDEN = `
  AND NOT EXISTS (
    SELECT 1 FROM feed_hidden_posts fh WHERE fh.user_id = $1 AND fh.status_id = s.id
  )`;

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
      SELECT
        CASE WHEN mf.user_one_id = $1 THEN mf.user_two_id ELSE mf.user_one_id END AS author_id
      FROM mutual_friendships mf
      WHERE mf.user_one_id = $1 OR mf.user_two_id = $1
    )
    SELECT * FROM (
      (
        SELECT ${STATUS_SELECT_COLUMNS}, TRUE AS is_mutual
        FROM user_statuses s
        JOIN users u ON u.id = s.user_id
        LEFT JOIN music_tracks mt ON mt.id = s.music_track_id AND mt.is_active = TRUE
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
        SELECT ${STATUS_SELECT_COLUMNS}, FALSE AS is_mutual
        FROM user_statuses s
        JOIN users u ON u.id = s.user_id
        LEFT JOIN music_tracks mt ON mt.id = s.music_track_id AND mt.is_active = TRUE
        WHERE ${FEED_ELIGIBILITY}
          AND s.user_id <> $1
          AND s.user_id NOT IN (SELECT author_id FROM mutual_authors)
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

interface ViewerHistoryRow {
  author_id: string;
  kind: "like" | "comment" | "view";
  interacted_at: Date;
  type: string;
  text_content: string | null;
  music_genre: string | null;
  music_mood: string | null;
  music_language: string | null;
}

interface ViewerHistory {
  /** Combined decayed affinity (likes + 1.5×comments + 0.4×views); used for sponsored relevance. */
  authorAffinity: Map<string, number>;
  authorLikeAffinity: Map<string, number>;
  authorCommentAffinity: Map<string, number>;
  authorViewAffinity: Map<string, number>;
  learnedTerms: Set<string>;
  learnedMultiWordTerms: string[];
  learnedTermWeights: Map<string, number>;
}

/**
 * Bounded slices of the viewer's existing interaction history: recent
 * reactions, comments (deleted comments excluded) and Day views from
 * `status_views` (opened in the Day viewer — an explicit view, never
 * feed impressions). Each interaction decays with a 30-day half-life so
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
               s.type, s.text_content,
               mt.genre AS music_genre, mt.mood AS music_mood, mt.language AS music_language
        FROM status_reactions sr
        JOIN user_statuses s ON s.id = sr.status_id
        LEFT JOIN music_tracks mt ON mt.id = s.music_track_id AND mt.is_active = TRUE
        WHERE sr.user_id = $1
        ORDER BY sr.created_at DESC
        LIMIT $2)
       UNION ALL
       (SELECT s.user_id, 'comment', pc.created_at,
               s.type, s.text_content,
               mt.genre, mt.mood, mt.language
        FROM post_comments pc
        JOIN user_statuses s ON s.id = pc.post_id
        LEFT JOIN music_tracks mt ON mt.id = s.music_track_id AND mt.is_active = TRUE
        WHERE pc.user_id = $1 AND pc.deleted_at IS NULL
        ORDER BY pc.created_at DESC
        LIMIT $3)
       UNION ALL
       (SELECT s.user_id, 'view', sv.viewed_at,
               s.type, s.text_content,
               mt.genre, mt.mood, mt.language
        FROM status_views sv
        JOIN user_statuses s ON s.id = sv.status_id
        LEFT JOIN music_tracks mt ON mt.id = s.music_track_id AND mt.is_active = TRUE
        WHERE sv.user_id = $1
        ORDER BY sv.viewed_at DESC
        LIMIT $4)
     )
     SELECT author_id, kind, interacted_at, type, text_content,
            music_genre, music_mood, music_language
     FROM interactions`,
    [userId, VIEWER_HISTORY_LIMIT, COMMENT_HISTORY_LIMIT, VIEW_HISTORY_LIMIT]
  );

  const authorAffinity = new Map<string, number>();
  const authorLikeAffinity = new Map<string, number>();
  const authorCommentAffinity = new Map<string, number>();
  const authorViewAffinity = new Map<string, number>();
  const learnedTermWeights = new Map<string, number>();
  const nowMs = Date.now();

  const addAffinity = (map: Map<string, number>, authorId: string, value: number) => {
    map.set(authorId, (map.get(authorId) ?? 0) + value);
  };

  for (const row of res.rows) {
    const ageDays = Math.max(
      0,
      (nowMs - new Date(row.interacted_at).getTime()) / 86_400_000
    );
    const decay = Math.pow(0.5, ageDays / AFFINITY_HALF_LIFE_DAYS);
    const kindWeight = HISTORY_KIND_WEIGHTS[row.kind];

    if (row.kind === "like") addAffinity(authorLikeAffinity, row.author_id, decay);
    else if (row.kind === "comment")
      addAffinity(authorCommentAffinity, row.author_id, decay);
    else addAffinity(authorViewAffinity, row.author_id, decay);
    addAffinity(authorAffinity, row.author_id, decay * kindWeight);

    const topics = extractStatusTopics({
      type: row.type,
      textContent: row.text_content,
      musicGenre: row.music_genre,
      musicMood: row.music_mood,
      musicLanguage: row.music_language,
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
    authorViewAffinity,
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
       SELECT CASE WHEN mf.user_one_id = $1 THEN mf.user_two_id ELSE mf.user_one_id END AS author_id
       FROM mutual_friendships mf
       WHERE mf.user_one_id = $1 OR mf.user_two_id = $1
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

  for (const row of res.rows) {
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
 * Inserts eligible sponsored posts into one organic page at random
 * positions (never first, never replacing organic items). Candidates
 * come from the ads delivery service (approved campaigns, budget and
 * per-viewer frequency caps, block/hide exclusions); relevance here
 * reuses the same preference/history signals as organic ranking.
 * Sponsored items are excluded from cursor math entirely.
 */
async function insertSponsoredItems(args: {
  userId: string;
  type?: StatusType;
  preferences: FeedPreferences;
  history: Awaited<ReturnType<typeof fetchViewerHistory>>;
  organicCandidateIds: string[];
  organicItems: FeedItem[];
}): Promise<FeedItem[]> {
  const candidates = await fetchSponsoredCandidates(args.userId, {
    type: args.type,
    excludeStatusIds: args.organicCandidateIds,
    limit: 20,
  });
  if (candidates.length === 0) return args.organicItems;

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
      musicGenre: row.mt_genre ?? null,
      musicMood: row.mt_mood ?? null,
      musicLanguage: row.mt_language ?? null,
    });
    const isExcluded = args.preferences.excludedTopics.some((topic) =>
      topicMatchesInterest(topics, topic)
    );
    if (isExcluded) continue;

    const explicitMatch =
      findTopicMatches(topics, args.preferences.interests).length > 0;
    const learnedMatch = topicsIntersectTerms(
      topics,
      args.history.learnedTerms,
      args.history.learnedMultiWordTerms
    );
    const authorAffinity = args.history.authorAffinity.get(row.user_id) ?? 0;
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

  const pickedCandidates = scored.slice(0, SPONSORED_PER_PAGE);
  const signedPicked = await Promise.all(
    pickedCandidates.map(async (picked) => ({
      ...(await mapAndSignStatusRow(picked.row)),
      feedSource: "sponsored" as const,
      sponsoredCampaignId: picked.campaignId,
    }))
  );

  const items = [...args.organicItems];
  for (const sponsoredItem of signedPicked) {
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
  }
): Promise<FeedPage> {
  const { limit } = options;
  const cursorPosition = options.cursor
    ? decodeFeedCursor(options.cursor)
    : null;
  const sessionAnchorMs = cursorPosition?.anchorMs ?? Date.now();
  const sessionSeed =
    cursorPosition?.sessionSeed ??
    (cursorPosition ? "v1-default" : options.seed?.trim() || randomBytes(8).toString("hex"));

  const [preferences, reportedAuthorIds] = await Promise.all([
    getFeedPreferences(userId),
    fetchReportedAuthorIds(userId),
  ]);
  const [candidates, history] = await Promise.all([
    fetchFeedCandidates(userId, options.type, cursorPosition?.anchorMs),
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
      musicGenre: row.mt_genre ?? null,
      musicMood: row.mt_mood ?? null,
      musicLanguage: row.mt_language ?? null,
    });

    const isExcluded = preferences.excludedTopics.some((topic) =>
      topicMatchesInterest(topics, topic)
    );
    if (isExcluded) continue;

    const explicitMatches = findTopicMatches(topics, preferences.interests);
    const createdAtMs = new Date(row.created_at).getTime();
    const learnedTopicMatchStrength = countLearnedTopicMatches(
      topics,
      history.learnedTermWeights,
      history.learnedMultiWordTerms
    );
    const signals: FeedCandidateSignals = {
      isMutual: Boolean(row.is_mutual),
      explicitInterestMatch: explicitMatches[0] ?? null,
      explicitInterestMatchCount: explicitMatches.length,
      hasLearnedTopicMatch: learnedTopicMatchStrength > 0,
      learnedTopicMatchStrength,
      authorInteractionCount: history.authorLikeAffinity.get(row.user_id) ?? 0,
      authorCommentCount: history.authorCommentAffinity.get(row.user_id) ?? 0,
      authorViewCount: history.authorViewAffinity.get(row.user_id) ?? 0,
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

  // Session-seeded jitter, author/type diversity, and streak spreading all
  // bake cleanly into strictly monotonic descending scores so the signed
  // cursor paginates one ranking session consistently with zero duplicates.
  const ranked = applyRefreshSessionRanking(entries, { sessionSeed });
  ranked.sort(compareRankedCandidates);

  const visible = cursorPosition
    ? ranked.filter(
        (entry) =>
          entry.id !== cursorPosition.id && isAfterCursor(entry, cursorPosition)
      )
    : ranked;
  const page = visible.slice(0, limit);
  const hasMore = visible.length > limit;

  const organicItems: FeedItem[] = await Promise.all(
    page.map(async (entry) => ({
      ...(await mapAndSignStatusRow(entry.row)),
      feedSource: entry.feedSource,
      ...(entry.recommendationReason
        ? { recommendationReason: entry.recommendationReason }
        : {}),
    }))
  );
  const items =
    organicItems.length > 0
      ? await insertSponsoredItems({
          userId,
          type: options.type,
          preferences,
          history,
          organicCandidateIds: ranked.map((entry) => entry.id),
          organicItems,
        })
      : organicItems;

  return {
    items,
    nextCursor: hasMore
      ? encodeFeedCursor(page[page.length - 1], sessionSeed, sessionAnchorMs)
      : null,
    hasMore,
  };
}

/* ------------------------------------------------------------------ */
/* Hide                                                                */
/* ------------------------------------------------------------------ */

/**
 * Accessible-post predicate for hide writes: the post must
 * exist, be public, unexpired, undeleted, authored by an active user,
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
    AND (s.expires_at IS NULL OR s.expires_at > NOW())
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
