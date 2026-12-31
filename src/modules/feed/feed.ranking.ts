/**
 * Pure, dependency-free feed ranking helpers.
 *
 * The ranking service combines relationship, interest, engagement and
 * recency signals with configurable weights. Nothing here touches the
 * database, so scoring rules can be unit-tested in isolation and later
 * swapped for a Redis/Kafka-backed pipeline without changing callers.
 */

export const FEED_RANKING_WEIGHTS = {
  /** Flat boost for posts authored by mutual friends. */
  mutual: 40,
  /** Boost for posts from Spaces the viewer currently belongs to. */
  joinedSpace: 26,
  /** Points per matched explicit interest (capped). */
  explicitInterestMatch: 25,
  explicitInterestMatchCap: 2,
  /** Flat boost when a post matches topics learned from past likes. */
  learnedTopicMatch: 12,
  /** Distinct weighted learned-term matches needed for the full boost. */
  learnedTopicMatchesForFullBoost: 2,
  /** Penalty per matched negative-feedback topic (capped). */
  negativeTopicPenalty: 10,
  negativeTopicPenaltyCap: 20,
  /** Points per past reaction to the author (capped). */
  authorInteraction: 6,
  authorInteractionCap: 5,
  /** Points per past comment on the author's posts (capped). */
  authorCommentInteraction: 9,
  authorCommentInteractionCap: 4,
  /** Points per past reaction/comment in the post's Space (capped). */
  spaceInteraction: 5,
  spaceInteractionCap: 4,
  /** Points per distinct mutual friend who reacted to / commented on the post (capped). */
  mutualEngagement: 8,
  mutualEngagementCap: 3,
  /**
   * Small boost for interest-relevant posts from creators the viewer has
   * never interacted with, so relevant new creators can be discovered.
   */
  discoveryRelevance: 5,
  /** Small boost for fresh low-engagement posts from emerging/new creators. */
  emergingCreatorBoost: 4,
  /** Gentle penalty for posts already seen in a prior session without engagement. */
  viewedPenalty: 6,
  /** Penalty for posts by authors the viewer has explicitly reported. */
  reportedAuthorPenalty: 40,
  /** Scaled by log1p(reactionCount) / log1p(engagementQualityScale). */
  engagementQuality: 10,
  engagementQualityScale: 100,
  /** Decays exponentially with post age. */
  recency: 20,
  recencyHalfLifeHours: 8,
  /**
   * Diversity penalties applied by diversifyRankedEntries: each additional
   * post by the same author, Space, or type already placed higher in the
   * ranking lowers this post's score, interleaving creators, Spaces, and
   * media types instead of stacking one author or Space consecutively.
   */
  sameAuthorPenaltyPerPost: 4,
  sameAuthorPenaltyCap: 20,
  sameSpacePenaltyPerPost: 4,
  sameSpacePenaltyCap: 20,
  sameTypePenaltyPerPost: 1,
  sameTypePenaltyCap: 10,
  /** Controlled per-session score variation across refresh operations. */
  refreshVariation: 7.5,
  /** Max score gap tolerated to break consecutive posts from the same author or Space. */
  authorStreakBreakMaxGap: 25,
  spaceStreakBreakMaxGap: 18,
} as const;

export interface FeedCandidateSignals {
  isMutual: boolean;
  /** True when the post belongs to a Space the viewer currently joined. */
  isJoinedSpace?: boolean;
  /** First matched explicit interest, if any. */
  explicitInterestMatch: string | null;
  /** Number of matched explicit interests (before capping). */
  explicitInterestMatchCount: number;
  hasLearnedTopicMatch: boolean;
  /**
   * Graded learned-topic match: sum of min(1, learned weight) over matched
   * terms. More distinct matched terms = stronger relevance. Falls back to
   * hasLearnedTopicMatch (one match) when omitted by older callers.
   */
  learnedTopicMatchStrength?: number;
  /** Graded negative-feedback topic match strength. */
  negativeTopicMatchStrength?: number;
  /** How many statuses by this author the viewer reacted to in the past. */
  authorInteractionCount: number;
  /** How many statuses by this author the viewer commented on (decayed). */
  authorCommentCount?: number;
  /** How many statuses in this Space the viewer reacted/commented on (decayed). */
  spaceInteractionCount?: number;
  /** Explicit user feedback adjustment for this author (+ for show_more, - for show_less/not_interested). */
  authorFeedbackScore?: number;
  /** Explicit user feedback adjustment for this Space. */
  spaceFeedbackScore?: number;
  /** True when the viewer already saw this post in a prior session without engaging. */
  isPreviouslyViewed?: boolean;
  /** True when this is a fresh low-engagement post from an emerging/unfollowed creator. */
  isEmergingCreator?: boolean;
  /** Distinct mutual friends who reacted to or commented on this post. */
  mutualEngagementCount?: number;
  /** True when the viewer has reported this author. */
  isReportedAuthor?: boolean;
  reactionCount: number;
  /** Active comment count on this post. */
  commentCount?: number;
  ageHours: number;
}

export type FeedSource = "mutual" | "public" | "recommended";

export interface FeedClassification {
  feedSource: FeedSource;
  recommendationReason?: string;
}

function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function scoreFeedCandidate(signals: FeedCandidateSignals): number {
  const w = FEED_RANKING_WEIGHTS;
  let score = 0;

  if (signals.isMutual) {
    score += w.mutual;
  }

  if (signals.isJoinedSpace) {
    score += w.joinedSpace;
  }

  score +=
    w.explicitInterestMatch *
    Math.min(signals.explicitInterestMatchCount, w.explicitInterestMatchCap);

  const learnedMatches =
    signals.learnedTopicMatchStrength ??
    (signals.hasLearnedTopicMatch ? 1 : 0);
  if (learnedMatches > 0) {
    score +=
      w.learnedTopicMatch *
      Math.min(1, learnedMatches / w.learnedTopicMatchesForFullBoost);
  }

  const negativeTopicMatches = signals.negativeTopicMatchStrength ?? 0;
  if (negativeTopicMatches > 0) {
    score -= Math.min(
      w.negativeTopicPenaltyCap,
      negativeTopicMatches * w.negativeTopicPenalty
    );
  }

  const authorComments = signals.authorCommentCount ?? 0;
  score +=
    w.authorInteraction *
    Math.min(signals.authorInteractionCount, w.authorInteractionCap);
  score +=
    w.authorCommentInteraction *
    Math.min(authorComments, w.authorCommentInteractionCap);

  score +=
    w.spaceInteraction *
    Math.min(signals.spaceInteractionCount ?? 0, w.spaceInteractionCap);

  score += signals.authorFeedbackScore ?? 0;
  score += signals.spaceFeedbackScore ?? 0;

  score +=
    w.mutualEngagement *
    Math.min(signals.mutualEngagementCount ?? 0, w.mutualEngagementCap);

  // Relevant content from a never-interacted-with creator gets a small
  // discovery boost; established affinity above still wins on its own.
  if (
    (signals.explicitInterestMatchCount > 0 ||
      learnedMatches > 0 ||
      signals.isJoinedSpace) &&
    signals.authorInteractionCount === 0 &&
    authorComments === 0
  ) {
    score += w.discoveryRelevance;
  }

  if (signals.isReportedAuthor) {
    score -= w.reportedAuthorPenalty;
  }

  if (signals.isPreviouslyViewed) {
    score -= w.viewedPenalty;
  }

  const engagementScale = Math.log1p(w.engagementQualityScale);
  // Comments count double: they are a stronger engagement signal than a
  // reaction, but the term stays capped at engagementQuality points.
  const effectiveEngagement =
    Math.max(0, signals.reactionCount) +
    2 * Math.max(0, signals.commentCount ?? 0);
  const engagement =
    Math.min(1, Math.log1p(effectiveEngagement) / engagementScale) *
    w.engagementQuality;
  score += engagement;

  // Give fresh low-engagement posts from unfollowed/new creators a fair
  // chance in discovery so popularity alone does not dominate.
  if (signals.isEmergingCreator) {
    score += w.emergingCreatorBoost;
  }

  // Recency is quantized to whole hours so a candidate's score is stable
  // across consecutive paginated requests. A continuously decaying score
  // would let already-returned items drift below the cursor threshold
  // and reappear on later pages.
  const age = Math.floor(Math.max(0, signals.ageHours));
  score += w.recency * Math.exp(-age / w.recencyHalfLifeHours);

  return round6(score);
}

export function classifyFeedCandidate(
  signals: FeedCandidateSignals
): FeedClassification {
  if (signals.isMutual) {
    return { feedSource: "mutual" };
  }

  if (signals.isJoinedSpace) {
    return {
      feedSource: "recommended",
      recommendationReason: "From a Space you joined",
    };
  }

  if (signals.explicitInterestMatch) {
    return {
      feedSource: "recommended",
      recommendationReason: `Because you like ${signals.explicitInterestMatch}`,
    };
  }

  if (
    signals.hasLearnedTopicMatch ||
    (signals.learnedTopicMatchStrength ?? 0) > 0
  ) {
    return {
      feedSource: "recommended",
      recommendationReason: "Based on posts you've liked",
    };
  }

  if ((signals.mutualEngagementCount ?? 0) >= 2) {
    return {
      feedSource: "recommended",
      recommendationReason: "Popular with your friends",
    };
  }

  if (
    signals.authorInteractionCount + (signals.authorCommentCount ?? 0) >=
    2
  ) {
    return {
      feedSource: "recommended",
      recommendationReason: "From an author you interact with",
    };
  }

  return { feedSource: "public" };
}

/** Total ordering for ranked candidates: score desc, newest first, id desc. */
export function compareRankedCandidates(
  a: { score: number; createdAtMs: number; id: string },
  b: { score: number; createdAtMs: number; id: string }
): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.createdAtMs !== b.createdAtMs) return b.createdAtMs - a.createdAtMs;
  if (a.id === b.id) return 0;
  return a.id > b.id ? -1 : 1;
}

/** True when `candidate` sorts strictly after the cursor position. */
export function isAfterCursor(
  candidate: { score: number; createdAtMs: number; id: string },
  cursor: { score: number; createdAtMs: number; id: string }
): boolean {
  if (candidate.score !== cursor.score) return candidate.score < cursor.score;
  if (candidate.createdAtMs !== cursor.createdAtMs) {
    return candidate.createdAtMs < cursor.createdAtMs;
  }
  return candidate.id < cursor.id;
}

export interface DiversifiableEntry {
  score: number;
  createdAtMs: number;
  id: string;
  authorId: string;
  spaceId?: string | null;
  type: string;
}

/**
 * Applies diminishing same-author / same-Space / same-type penalties based on
 * each entry's rank among the base-scored candidates. The first post by an
 * author (or Space, or type) keeps its score; each later one is penalized a
 * little more (capped), so sorting by the adjusted score interleaves
 * creators, Spaces, and media types instead of stacking one author or Space
 * consecutively. Because the penalty depends only on the candidate set (not
 * on page boundaries), the adjusted score can safely be stored in the
 * existing (score, createdAtMs, id) cursor: pagination order is the
 * adjusted-score order on every request.
 */
export interface DiversifyOptions {
  disableTypePenalty?: boolean;
}

export function diversifyRankedEntries<T extends DiversifiableEntry>(
  entries: T[],
  options?: DiversifyOptions
): T[] {
  const w = FEED_RANKING_WEIGHTS;
  const sorted = [...entries].sort(compareRankedCandidates);
  const authorSeen = new Map<string, number>();
  const spaceSeen = new Map<string, number>();
  const typeSeen = new Map<string, number>();
  const disableTypePenalty = options?.disableTypePenalty ?? false;

  return sorted.map((entry) => {
    const authorRank = authorSeen.get(entry.authorId) ?? 0;
    const spaceKey = entry.spaceId ?? null;
    const spaceRank = spaceKey ? (spaceSeen.get(spaceKey) ?? 0) : 0;
    const typeRank = disableTypePenalty ? 0 : (typeSeen.get(entry.type) ?? 0);
    authorSeen.set(entry.authorId, authorRank + 1);
    if (spaceKey) {
      spaceSeen.set(spaceKey, spaceRank + 1);
    }
    if (!disableTypePenalty) {
      typeSeen.set(entry.type, typeRank + 1);
    }

    const typePenalty = disableTypePenalty
      ? 0
      : Math.min(w.sameTypePenaltyCap, w.sameTypePenaltyPerPost * typeRank);
    const spacePenalty = spaceKey
      ? Math.min(w.sameSpacePenaltyCap, w.sameSpacePenaltyPerPost * spaceRank)
      : 0;
    const penalty =
      Math.min(w.sameAuthorPenaltyCap, w.sameAuthorPenaltyPerPost * authorRank) +
      spacePenalty +
      typePenalty;
    if (penalty === 0) return entry;
    return { ...entry, score: round6(entry.score - penalty) };
  });
}

/**
 * Deterministic uniform pseudo-random float in [0, 1) derived from a
 * session seed and item key. Pure and stateless so consecutive pages in
 * the same session evaluate identically.
 */
export function seededUnitRandom(seed: string, key: string): number {
  let h = 2166136261 >>> 0;
  const input = `${seed}\u0000${key}`;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

export interface RefreshSessionRankingOptions {
  sessionSeed: string;
  variationWeight?: number;
  maxStreakBreakGap?: number;
  disableTypePenalty?: boolean;
}

/**
 * Applies session-scoped controlled refresh variation, author/type
 * diversification, and consecutive-author interleaving while keeping the
 * resulting scores strictly decreasing so cursor pagination remains
 * duplicate-free throughout the session.
 */
export function applyRefreshSessionRanking<T extends DiversifiableEntry>(
  entries: T[],
  options: RefreshSessionRankingOptions
): T[] {
  if (entries.length === 0) return [];
  const w = FEED_RANKING_WEIGHTS;
  const variationWeight = options.variationWeight ?? w.refreshVariation;
  const maxStreakBreakGap =
    options.maxStreakBreakGap ?? w.authorStreakBreakMaxGap;

  const varied = entries.map((entry) => {
    if (variationWeight <= 0) return entry;
    const jitter = seededUnitRandom(options.sessionSeed, entry.id) * variationWeight;
    return { ...entry, score: round6(entry.score + jitter) };
  });

  const diversified = diversifyRankedEntries(varied, {
    disableTypePenalty: options.disableTypePenalty,
  });
  diversified.sort(compareRankedCandidates);

  const remaining = [...diversified];
  const placed: T[] = [];
  let lastAuthorId: string | null = null;
  let lastSpaceId: string | null = null;

  while (remaining.length > 0) {
    let chosenIndex = 0;
    const head = remaining[0];
    const repeatsAuthor = lastAuthorId !== null && head.authorId === lastAuthorId;
    const repeatsSpace =
      lastSpaceId !== null &&
      head.spaceId !== null &&
      head.spaceId !== undefined &&
      head.spaceId === lastSpaceId;

    if (repeatsAuthor || repeatsSpace) {
      const topScore = head.score;
      const gapLimit = repeatsAuthor
        ? maxStreakBreakGap
        : w.spaceStreakBreakMaxGap;
      const altIdx = remaining.findIndex(
        (candidate) =>
          (lastAuthorId === null || candidate.authorId !== lastAuthorId) &&
          (lastSpaceId === null || candidate.spaceId !== lastSpaceId) &&
          topScore - candidate.score <= gapLimit
      );
      if (altIdx > 0) {
        chosenIndex = altIdx;
      }
    }
    const [picked] = remaining.splice(chosenIndex, 1);
    placed.push(picked);
    lastAuthorId = picked.authorId;
    lastSpaceId = picked.spaceId ?? null;
  }

  let prevScore = Number.POSITIVE_INFINITY;
  return placed.map((entry) => {
    const adjustedScore =
      entry.score >= prevScore ? round6(prevScore - 0.0001) : entry.score;
    prevScore = adjustedScore;
    return adjustedScore === entry.score
      ? entry
      : { ...entry, score: adjustedScore };
  });
}

/* ------------------------------------------------------------------ */
/* Topic extraction & matching                                         */
/*                                                                     */
/* Statuses have no tag/topic columns. Topics are derived from the     */
/* fields that already exist: post type, attached music genre/mood/    */
/* language, hashtags and keywords in the text body.                   */
/* ------------------------------------------------------------------ */

export function normalizeTopic(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^#+/, "")
    .replace(/\s+/g, " ");
}

export const MAX_TOPIC_LENGTH = 50;
export const MAX_INTERESTS = 30;
export const MAX_EXCLUDED_TOPICS = 20;

/** Normalize, drop empties and de-duplicate a topic list, preserving order. */
export function normalizeTopics(
  values: string[] | undefined,
  cap: number
): string[] | undefined {
  if (values === undefined) return undefined;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const topic = normalizeTopic(value).slice(0, MAX_TOPIC_LENGTH);
    if (!topic || seen.has(topic)) continue;
    seen.add(topic);
    result.push(topic);
    if (result.length >= cap) break;
  }
  return result;
}

export interface StatusTopicSource {
  type: string;
  textContent: string | null;
  spaceName?: string | null;
  spaceDescription?: string | null;
}

export interface ExtractedTopics {
  /** Whole phrases: post type. */
  phrases: Set<string>;
  /** Individual tokens: hashtags and words from the text body. */
  tokens: Set<string>;
  /** Hashtag tokens only (stronger interest signal than plain words). */
  hashtags: Set<string>;
  /** Lower-cased text slice used for multi-word phrase matching. */
  text: string;
}

const MAX_TEXT_TOPIC_CHARS = 2000;
const MAX_TOKENS = 200;

export function extractStatusTopics(source: StatusTopicSource): ExtractedTopics {
  const phrases = new Set<string>();
  const addPhrase = (value: string | null | undefined) => {
    if (!value) return;
    const normalized = normalizeTopic(value);
    if (normalized) phrases.add(normalized);
  };
  addPhrase(source.type);
  addPhrase(source.spaceName);

  const combinedText = [
    source.textContent ?? "",
    source.spaceName ?? "",
    source.spaceDescription ?? "",
  ]
    .filter(Boolean)
    .join(" ");
  const text = combinedText.toLowerCase().slice(0, MAX_TEXT_TOPIC_CHARS);
  const tokens = new Set<string>();
  const hashtags = new Set<string>();
  const hashtagPattern = /#([\p{L}\p{N}_-]+)/gu;
  let match: RegExpExecArray | null;
  while ((match = hashtagPattern.exec(text)) !== null && tokens.size < MAX_TOKENS) {
    tokens.add(match[1]);
    hashtags.add(match[1]);
  }
  const wordPattern = /[\p{L}\p{N}][\p{L}\p{N}_-]*/gu;
  const words = text.match(wordPattern) ?? [];
  for (const word of words) {
    if (tokens.size >= MAX_TOKENS) break;
    if (word.length >= 2) tokens.add(word);
  }

  return { phrases, tokens, hashtags, text };
}

/** Does the extracted topic set contain the (already normalized) interest? */
export function topicMatchesInterest(topics: ExtractedTopics, interest: string): boolean {
  if (!interest) return false;
  if (topics.phrases.has(interest) || topics.tokens.has(interest)) {
    return true;
  }
  // Multi-word interests (e.g. a music genre) match as phrases in the text.
  if (interest.includes(" ") && topics.text.includes(interest)) {
    return true;
  }
  return false;
}

export function findTopicMatches(
  topics: ExtractedTopics,
  interests: string[]
): string[] {
  return interests.filter((interest) => topicMatchesInterest(topics, interest));
}

/** Flatten extracted topics into a single searchable term set. */
export function topicTermSet(topics: ExtractedTopics): Set<string> {
  return new Set([...topics.phrases, ...topics.tokens]);
}

const TYPE_TOPIC_TOKENS = new Set(["text", "image", "video", "audio"]);

/**
 * Terms learned from a liked post: music phrases and hashtags.
 * Bare post-type tokens and plain words are excluded — they are too
 * generic to signal a topical interest.
 */
export function learnedTermSet(topics: ExtractedTopics): Set<string> {
  const terms = new Set<string>();
  for (const phrase of topics.phrases) {
    if (!TYPE_TOPIC_TOKENS.has(phrase)) terms.add(phrase);
  }
  for (const hashtag of topics.hashtags) {
    terms.add(hashtag);
  }
  return terms;
}

/**
 * Does a candidate's topic set intersect a learned term set (built from
 * statuses the viewer previously reacted to)? Multi-word learned phrases
 * are matched against the candidate text.
 */
export function topicsIntersectTerms(
  topics: ExtractedTopics,
  terms: Set<string>,
  multiWordTerms: string[]
): boolean {
  for (const phrase of topics.phrases) {
    if (terms.has(phrase)) return true;
  }
  for (const token of topics.tokens) {
    if (terms.has(token)) return true;
  }
  for (const term of multiWordTerms) {
    if (topics.text.includes(term)) return true;
  }
  return false;
}

/**
 * Common function words excluded from learned plain-word terms: they occur
 * in almost every post and carry no topical signal.
 */
const LEARNED_TERM_STOPWORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "have", "will",
  "your", "you", "are", "was", "were", "been", "being", "into", "over",
  "under", "about", "after", "before", "when", "where", "which", "while",
  "there", "here", "what", "who", "how", "all", "any", "can", "could",
  "should", "would", "may", "might", "must", "shall", "just", "then",
  "than", "too", "very", "some", "more", "most", "other", "only", "own",
  "same", "such", "nor", "not", "but", "had", "has", "did", "does", "done",
  "get", "got", "they", "them", "their", "our", "us", "me", "my", "we",
]);

/**
 * Weighted terms learned from one engaged-with status: music phrases and
 * hashtags are the strongest topical signals (factor 1); plain content
 * words (length >= 3, not stopwords, not bare post types) also carry
 * interest signal at half weight, so e.g. frequently engaging with
 * technology posts can surface more technology posts even without
 * hashtags. Callers multiply by the interaction weight (kind × recency
 * decay) and accumulate across the viewer's history.
 */
export function learnedWeightedTerms(
  topics: ExtractedTopics
): Map<string, number> {
  const terms = new Map<string, number>();
  for (const phrase of topics.phrases) {
    if (!TYPE_TOPIC_TOKENS.has(phrase)) terms.set(phrase, 1);
  }
  for (const hashtag of topics.hashtags) {
    terms.set(hashtag, 1);
  }
  for (const token of topics.tokens) {
    if (terms.has(token)) continue;
    if (
      token.length >= 3 &&
      !TYPE_TOPIC_TOKENS.has(token) &&
      !LEARNED_TERM_STOPWORDS.has(token)
    ) {
      terms.set(token, 0.5);
    }
  }
  return terms;
}

/**
 * Graded learned-topic match for a candidate: each distinct matched term
 * contributes min(1, accumulated weight), so one term the viewer engaged
 * with once counts less than several repeatedly-engaged terms. Multi-word
 * learned phrases also match as substrings of the candidate text.
 */
export function countLearnedTopicMatches(
  topics: ExtractedTopics,
  termWeights: Map<string, number>,
  multiWordTerms: string[]
): number {
  let total = 0;
  const counted = new Set<string>();
  for (const term of [...topics.phrases, ...topics.tokens]) {
    const weight = termWeights.get(term);
    if (weight === undefined || counted.has(term)) continue;
    counted.add(term);
    total += Math.min(1, weight);
  }
  for (const term of multiWordTerms) {
    if (!counted.has(term) && topics.text.includes(term)) {
      total += 1;
    }
  }
  return total;
}

/**
 * Extracts up to 15 compact topic terms from a post for storing on
 * feed_feedback rows without re-reading or re-tokenizing on every feed load.
 */
export function extractFeedbackTopics(source: StatusTopicSource): string[] {
  const topics = extractStatusTopics(source);
  return [...learnedWeightedTerms(topics).keys()].slice(0, 15);
}
