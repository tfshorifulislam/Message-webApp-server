import { createHmac, timingSafeEqual } from "crypto";
import config from "../../config";
import { query } from "../../config/database";
import { AppError } from "../../utils/app-error";
import {
  fetchSponsoredCandidates,
  SPONSORED_PER_PAGE,
} from "../ads/ads.service";
import {
  mapStatusRow,
  StatusRow,
} from "../statuses/statuses.service";
import {
  classifyFeedCandidate,
  compareRankedCandidates,
  extractStatusTopics,
  findTopicMatches,
  FeedCandidateSignals,
  isAfterCursor,
  learnedTermSet,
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
  RecordImpressionsResult,
  UpdateFeedPreferencesInput,
} from "./feed.types";

/**
 * Personalized feed over existing statuses.
 *
 * Candidate generation is bounded: the newest MUTUAL_CANDIDATE_LIMIT posts
 * from mutual friends plus the newest PUBLIC_CANDIDATE_LIMIT public posts
 * are fetched with two indexed, eligibility-filtered queries, enriched with
 * a bounded slice of the viewer's reaction history, then scored and ranked
 * in process. The store stays stateless (Postgres only), so this maps
 * cleanly onto a future Redis/Kafka serving path.
 */

export const MUTUAL_CANDIDATE_LIMIT = 150;
export const PUBLIC_CANDIDATE_LIMIT = 200;
export const VIEWER_HISTORY_LIMIT = 500;

type FeedCandidateRow = StatusRow & { is_mutual: boolean };

interface RankedEntry {
  item: FeedItem;
  score: number;
  createdAtMs: number;
  id: string;
}

/* ------------------------------------------------------------------ */
/* Cursor (opaque, HMAC-signed, tuple-comparison pagination)           */
/* ------------------------------------------------------------------ */

interface FeedCursorPayload {
  v: 1;
  s: number;
  c: number;
  i: string;
}

function signCursorPayload(payload: string): string {
  return createHmac("sha256", config.jwt.secret)
    .update(payload)
    .digest("base64url");
}

function encodeFeedCursor(entry: RankedEntry): string {
  const payload: FeedCursorPayload = {
    v: 1,
    s: entry.score,
    c: entry.createdAtMs,
    i: entry.id,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url"
  );
  return `${encoded}.${signCursorPayload(encoded)}`;
}

function decodeFeedCursor(cursor: string): {
  score: number;
  createdAtMs: number;
  id: string;
} {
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
    candidate.v !== 1 ||
    typeof candidate.s !== "number" ||
    !Number.isFinite(candidate.s) ||
    typeof candidate.c !== "number" ||
    !Number.isFinite(candidate.c) ||
    typeof candidate.i !== "string" ||
    candidate.i.length === 0
  ) {
    throw invalid();
  }

  return { score: candidate.s, createdAtMs: candidate.c, id: candidate.i };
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
  (SELECT COUNT(*)::int FROM status_reactions sr WHERE sr.status_id = s.id) AS reaction_count,
  s.comment_count,
  EXISTS (
    SELECT 1 FROM status_reactions sr2
    WHERE sr2.status_id = s.id AND sr2.user_id = $1
  ) AS reacted_by_me`;

/** Eligibility shared by feed candidates, impressions and hide checks. */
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

async function fetchFeedCandidates(
  userId: string,
  type?: "text" | "image" | "video"
): Promise<FeedCandidateRow[]> {
  const params: Array<string | number> = [
    userId,
    MUTUAL_CANDIDATE_LIMIT,
    PUBLIC_CANDIDATE_LIMIT,
  ];
  const typeCondition = type ? `AND s.type = $${params.push(type)}` : "";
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
          AND NOT EXISTS (
            SELECT 1 FROM feed_hidden_posts fh WHERE fh.user_id = $1 AND fh.status_id = s.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM ad_campaigns ac
            WHERE ac.post_id = s.id AND ac.status = 'active'
              AND ac.start_at <= NOW() AND ac.end_at > NOW()
              AND (SELECT COUNT(*) FROM ad_impressions ai3
                   WHERE ai3.campaign_id = ac.id) < ac.budget
          )
          ${typeCondition}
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
          AND NOT EXISTS (
            SELECT 1 FROM feed_hidden_posts fh WHERE fh.user_id = $1 AND fh.status_id = s.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM ad_campaigns ac
            WHERE ac.post_id = s.id AND ac.status = 'active'
              AND ac.start_at <= NOW() AND ac.end_at > NOW()
              AND (SELECT COUNT(*) FROM ad_impressions ai3
                   WHERE ai3.campaign_id = ac.id) < ac.budget
          )
          ${typeCondition}
        ORDER BY s.created_at DESC
        LIMIT $3
      )
    ) AS candidates`,
    params
  );
  return res.rows;
}

/**
 * Status ids from the candidate set that the viewer has already been
 * shown. Impressions are a ranking signal (demotion), never an exclusion:
 * excluding them permanently would empty the feed on every refresh once
 * the client records impressions for everything it displayed.
 */
async function fetchPreviouslySeenStatusIds(
  userId: string,
  candidateIds: string[]
): Promise<Set<string>> {
  if (candidateIds.length === 0) return new Set();
  const res = await query<{ status_id: string }>(
    `SELECT status_id
     FROM feed_impressions
     WHERE user_id = $1 AND status_id = ANY($2::uuid[])`,
    [userId, candidateIds]
  );
  return new Set(res.rows.map((row) => row.status_id));
}

interface ViewerHistoryRow {
  author_id: string;
  type: string;
  text_content: string | null;
  music_genre: string | null;
  music_mood: string | null;
  music_language: string | null;
}

async function fetchViewerHistory(userId: string): Promise<{
  authorAffinity: Map<string, number>;
  learnedTerms: Set<string>;
  learnedMultiWordTerms: string[];
}> {
  const res = await query<ViewerHistoryRow>(
    `SELECT
       s.user_id AS author_id,
       s.type,
       s.text_content,
       mt.genre AS music_genre,
       mt.mood AS music_mood,
       mt.language AS music_language
     FROM status_reactions sr
     JOIN user_statuses s ON s.id = sr.status_id
     LEFT JOIN music_tracks mt ON mt.id = s.music_track_id AND mt.is_active = TRUE
     WHERE sr.user_id = $1
     ORDER BY sr.created_at DESC
     LIMIT $2`,
    [userId, VIEWER_HISTORY_LIMIT]
  );

  const authorAffinity = new Map<string, number>();
  const learnedTerms = new Set<string>();
  for (const row of res.rows) {
    authorAffinity.set(
      row.author_id,
      (authorAffinity.get(row.author_id) ?? 0) + 1
    );
    const topics = extractStatusTopics({
      type: row.type,
      textContent: row.text_content,
      musicGenre: row.music_genre,
      musicMood: row.music_mood,
      musicLanguage: row.music_language,
    });
    for (const term of learnedTermSet(topics)) {
      learnedTerms.add(term);
    }
  }
  const learnedMultiWordTerms = [...learnedTerms].filter((term) =>
    term.includes(" ")
  );

  return { authorAffinity, learnedTerms, learnedMultiWordTerms };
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
  type?: "text" | "image" | "video";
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

  const scored: Array<{ relevance: number; createdAtMs: number; item: FeedItem }> = [];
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
      item: {
        ...mapStatusRow(row),
        feedSource: "sponsored",
        sponsoredCampaignId: candidate.campaignId,
      },
    });
  }

  scored.sort(
    (a, b) => b.relevance - a.relevance || b.createdAtMs - a.createdAtMs
  );

  const items = [...args.organicItems];
  for (const picked of scored.slice(0, SPONSORED_PER_PAGE)) {
    // Random varying position, never displacing the first organic post.
    const position = 1 + Math.floor(Math.random() * items.length);
    items.splice(position, 0, picked.item);
  }
  return items;
}

export async function getPersonalizedFeed(
  userId: string,
  options: {
    cursor?: string;
    limit: number;
    type?: "text" | "image" | "video";
  }
): Promise<FeedPage> {
  const { limit } = options;
  const cursorPosition = options.cursor
    ? decodeFeedCursor(options.cursor)
    : null;

  const [preferences, candidates, history] = await Promise.all([
    getFeedPreferences(userId),
    fetchFeedCandidates(userId, options.type),
    fetchViewerHistory(userId),
  ]);
  const previouslySeenIds = await fetchPreviouslySeenStatusIds(
    userId,
    candidates.map((row) => row.id)
  );

  const nowMs = Date.now();
  const ranked: RankedEntry[] = [];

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
    const signals: FeedCandidateSignals = {
      isMutual: Boolean(row.is_mutual),
      explicitInterestMatch: explicitMatches[0] ?? null,
      explicitInterestMatchCount: explicitMatches.length,
      hasLearnedTopicMatch: topicsIntersectTerms(
        topics,
        history.learnedTerms,
        history.learnedMultiWordTerms
      ),
      authorInteractionCount: history.authorAffinity.get(row.user_id) ?? 0,
      reactionCount: Number(row.reaction_count ?? 0),
      ageHours: Math.max(0, (nowMs - createdAtMs) / 3_600_000),
      previouslySeen: previouslySeenIds.has(row.id),
    };

    const score = scoreFeedCandidate(signals);
    const classification = classifyFeedCandidate(signals);

    ranked.push({
      score,
      createdAtMs,
      id: row.id,
      item: {
        ...mapStatusRow(row),
        feedSource: classification.feedSource,
        ...(classification.recommendationReason
          ? { recommendationReason: classification.recommendationReason }
          : {}),
      },
    });
  }

  ranked.sort(compareRankedCandidates);

  const visible = cursorPosition
    ? ranked.filter(
        (entry) =>
          entry.id !== cursorPosition.id && isAfterCursor(entry, cursorPosition)
      )
    : ranked;
  const page = visible.slice(0, limit);
  const hasMore = visible.length > limit;

  const organicItems = page.map((entry) => entry.item);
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
    nextCursor: hasMore ? encodeFeedCursor(page[page.length - 1]) : null,
    hasMore,
  };
}

/* ------------------------------------------------------------------ */
/* Impressions & hide                                                  */
/* ------------------------------------------------------------------ */

/**
 * Accessible-post predicate for impression/hide writes: the post must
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

export async function recordFeedImpressions(
  userId: string,
  postIds: string[]
): Promise<RecordImpressionsResult> {
  const uniquePostIds = [...new Set(postIds)];

  const res = await query<{ status_id: string }>(
    `INSERT INTO feed_impressions (user_id, status_id)
     SELECT $1, accessible.id
     FROM (${ACCESSIBLE_POSTS_CTE}) AS accessible
     ON CONFLICT (user_id, status_id) DO NOTHING
     RETURNING status_id`,
    [userId, uniquePostIds]
  );

  return { recordedCount: res.rowCount ?? 0 };
}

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
