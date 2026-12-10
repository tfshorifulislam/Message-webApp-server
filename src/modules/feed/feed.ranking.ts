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
  /** Points per matched explicit interest (capped). */
  explicitInterestMatch: 25,
  explicitInterestMatchCap: 2,
  /** Flat boost when a post matches topics learned from past likes. */
  learnedTopicMatch: 12,
  /** Points per past reaction to the author (capped). */
  authorInteraction: 6,
  authorInteractionCap: 5,
  /** Scaled by log1p(reactionCount) / log1p(engagementQualityScale). */
  engagementQuality: 10,
  engagementQualityScale: 100,
  /** Decays exponentially with post age. */
  recency: 20,
  recencyHalfLifeHours: 8,
  /**
   * Flat penalty for posts the viewer has already been shown (impressions).
   * Seen posts are demoted, not excluded, so a feed refresh can still
   * return them when they remain eligible.
   */
  seenPenalty: 30,
} as const;

export interface FeedCandidateSignals {
  isMutual: boolean;
  /** First matched explicit interest, if any. */
  explicitInterestMatch: string | null;
  /** Number of matched explicit interests (before capping). */
  explicitInterestMatchCount: number;
  hasLearnedTopicMatch: boolean;
  /** How many statuses by this author the viewer reacted to in the past. */
  authorInteractionCount: number;
  reactionCount: number;
  ageHours: number;
  /** True when the viewer was already shown this post (feed impression). */
  previouslySeen: boolean;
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

  score +=
    w.explicitInterestMatch *
    Math.min(signals.explicitInterestMatchCount, w.explicitInterestMatchCap);

  if (signals.hasLearnedTopicMatch) {
    score += w.learnedTopicMatch;
  }

  score +=
    w.authorInteraction *
    Math.min(signals.authorInteractionCount, w.authorInteractionCap);

  const engagementScale = Math.log1p(w.engagementQualityScale);
  const engagement =
    Math.min(1, Math.log1p(Math.max(0, signals.reactionCount)) / engagementScale) *
    w.engagementQuality;
  score += engagement;

  // Recency is quantized to whole hours so a candidate's score is stable
  // across consecutive paginated requests. A continuously decaying score
  // would let already-returned items drift below the cursor threshold
  // and reappear on later pages.
  const age = Math.floor(Math.max(0, signals.ageHours));
  score += w.recency * Math.exp(-age / w.recencyHalfLifeHours);

  if (signals.previouslySeen) {
    score -= w.seenPenalty;
  }

  return round6(score);
}

export function classifyFeedCandidate(
  signals: FeedCandidateSignals
): FeedClassification {
  if (signals.isMutual) {
    return { feedSource: "mutual" };
  }

  if (signals.explicitInterestMatch) {
    return {
      feedSource: "recommended",
      recommendationReason: `Because you like ${signals.explicitInterestMatch}`,
    };
  }

  if (signals.hasLearnedTopicMatch) {
    return {
      feedSource: "recommended",
      recommendationReason: "Based on posts you've liked",
    };
  }

  if (signals.authorInteractionCount >= 2) {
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
  musicGenre?: string | null;
  musicMood?: string | null;
  musicLanguage?: string | null;
}

export interface ExtractedTopics {
  /** Whole phrases: post type, music genre/mood/language. */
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
  addPhrase(source.musicGenre);
  addPhrase(source.musicMood);
  addPhrase(source.musicLanguage);

  const text = (source.textContent ?? "").toLowerCase().slice(0, MAX_TEXT_TOPIC_CHARS);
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

const TYPE_TOPIC_TOKENS = new Set(["text", "image", "video"]);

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
