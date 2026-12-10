import { describe, expect, it } from "vitest";
import {
  classifyFeedCandidate,
  compareRankedCandidates,
  extractStatusTopics,
  FEED_RANKING_WEIGHTS,
  FeedCandidateSignals,
  findTopicMatches,
  isAfterCursor,
  learnedTermSet,
  normalizeTopic,
  normalizeTopics,
  scoreFeedCandidate,
  topicMatchesInterest,
} from "../src/modules/feed/feed.ranking";

const baseSignals: FeedCandidateSignals = {
  isMutual: false,
  explicitInterestMatch: null,
  explicitInterestMatchCount: 0,
  hasLearnedTopicMatch: false,
  authorInteractionCount: 0,
  reactionCount: 0,
  ageHours: 1,
  previouslySeen: false,
};

describe("scoreFeedCandidate", () => {
  it("boosts mutual posts above otherwise identical public posts", () => {
    const mutual = scoreFeedCandidate({ ...baseSignals, isMutual: true });
    const pub = scoreFeedCandidate(baseSignals);
    expect(mutual).toBeGreaterThan(pub);
    expect(mutual - pub).toBeCloseTo(FEED_RANKING_WEIGHTS.mutual, 5);
  });

  it("rewards explicit interest matches with a cap", () => {
    const one = scoreFeedCandidate({
      ...baseSignals,
      explicitInterestMatch: "gardening",
      explicitInterestMatchCount: 1,
    });
    const two = scoreFeedCandidate({
      ...baseSignals,
      explicitInterestMatch: "gardening",
      explicitInterestMatchCount: 2,
    });
    const five = scoreFeedCandidate({
      ...baseSignals,
      explicitInterestMatch: "gardening",
      explicitInterestMatchCount: 5,
    });
    expect(one).toBeGreaterThan(scoreFeedCandidate(baseSignals));
    expect(two).toBeGreaterThan(one);
    expect(five).toBe(two);
  });

  it("rewards learned topic matches and author interaction (capped)", () => {
    const learned = scoreFeedCandidate({
      ...baseSignals,
      hasLearnedTopicMatch: true,
    });
    expect(learned).toBeGreaterThan(scoreFeedCandidate(baseSignals));

    const interact1 = scoreFeedCandidate({
      ...baseSignals,
      authorInteractionCount: 1,
    });
    const interactCap = scoreFeedCandidate({
      ...baseSignals,
      authorInteractionCount: FEED_RANKING_WEIGHTS.authorInteractionCap,
    });
    const interactBeyond = scoreFeedCandidate({
      ...baseSignals,
      authorInteractionCount: 99,
    });
    expect(interact1).toBeGreaterThan(scoreFeedCandidate(baseSignals));
    expect(interactBeyond).toBe(interactCap);
  });

  it("prefers newer and more engaging posts", () => {
    const newer = scoreFeedCandidate({ ...baseSignals, ageHours: 0.25 });
    const older = scoreFeedCandidate({ ...baseSignals, ageHours: 20 });
    expect(newer).toBeGreaterThan(older);

    // Recency is quantized to whole hours for cursor stability: sub-hour
    // age differences do not change the score.
    expect(scoreFeedCandidate({ ...baseSignals, ageHours: 0.1 })).toBe(
      scoreFeedCandidate({ ...baseSignals, ageHours: 0.9 })
    );

    const popular = scoreFeedCandidate({ ...baseSignals, reactionCount: 500 });
    const quiet = scoreFeedCandidate(baseSignals);
    expect(popular).toBeGreaterThan(quiet);
    expect(popular - quiet).toBeLessThanOrEqual(
      FEED_RANKING_WEIGHTS.engagementQuality + 1e-9
    );
  });

  it("demotes previously seen posts by the seen penalty without excluding them", () => {
    const unseen = scoreFeedCandidate({
      ...baseSignals,
      explicitInterestMatch: "gardening",
      explicitInterestMatchCount: 1,
    });
    const seen = scoreFeedCandidate({
      ...baseSignals,
      explicitInterestMatch: "gardening",
      explicitInterestMatchCount: 1,
      previouslySeen: true,
    });
    expect(seen).toBeLessThan(unseen);
    expect(unseen - seen).toBeCloseTo(FEED_RANKING_WEIGHTS.seenPenalty, 5);
  });
});

describe("classifyFeedCandidate", () => {
  it("classifies mutual, recommended (interest/learned/author) and public", () => {
    expect(
      classifyFeedCandidate({ ...baseSignals, isMutual: true }).feedSource
    ).toBe("mutual");

    const byInterest = classifyFeedCandidate({
      ...baseSignals,
      explicitInterestMatch: "gardening",
      explicitInterestMatchCount: 1,
    });
    expect(byInterest.feedSource).toBe("recommended");
    expect(byInterest.recommendationReason).toContain("gardening");

    const byLearned = classifyFeedCandidate({
      ...baseSignals,
      hasLearnedTopicMatch: true,
    });
    expect(byLearned.feedSource).toBe("recommended");
    expect(byLearned.recommendationReason).toBeTruthy();

    const byAuthor = classifyFeedCandidate({
      ...baseSignals,
      authorInteractionCount: 2,
    });
    expect(byAuthor.feedSource).toBe("recommended");
    expect(byAuthor.recommendationReason).toBeTruthy();

    const plain = classifyFeedCandidate({
      ...baseSignals,
      authorInteractionCount: 1,
    });
    expect(plain).toEqual({ feedSource: "public" });

    // Being previously seen does not change a post's source classification.
    expect(
      classifyFeedCandidate({ ...baseSignals, isMutual: true, previouslySeen: true })
        .feedSource
    ).toBe("mutual");
  });
});

describe("topic extraction and matching", () => {
  const topics = extractStatusTopics({
    type: "image",
    textContent: "My #Gardening weekend, planting tomatoes!",
    musicGenre: "Hip Hop",
    musicMood: null,
    musicLanguage: "English",
  });

  it("matches explicit interests against hashtags, words and phrases", () => {
    expect(topicMatchesInterest(topics, "gardening")).toBe(true);
    expect(topicMatchesInterest(topics, "tomatoes")).toBe(true);
    expect(topicMatchesInterest(topics, "hip hop")).toBe(true);
    expect(topicMatchesInterest(topics, "english")).toBe(true);
    expect(topicMatchesInterest(topics, "image")).toBe(true);
    expect(topicMatchesInterest(topics, "cooking")).toBe(false);
  });

  it("finds all matched interests in order", () => {
    expect(findTopicMatches(topics, ["cooking", "gardening", "hip hop"])).toEqual([
      "gardening",
      "hip hop",
    ]);
  });

  it("learned terms exclude bare type tokens and plain words", () => {
    const learned = learnedTermSet(topics);
    expect(learned.has("gardening")).toBe(true);
    expect(learned.has("hip hop")).toBe(true);
    expect(learned.has("image")).toBe(false);
    expect(learned.has("tomatoes")).toBe(false);
  });
});

describe("normalizeTopics", () => {
  it("normalizes case/whitespace/# and de-duplicates", () => {
    expect(normalizeTopic("  #Gardening  ")).toBe("gardening");
    expect(
      normalizeTopics([" Gardening ", "#GARDENING", "gardening", "Hip  Hop", ""], 30)
    ).toEqual(["gardening", "hip hop"]);
  });

  it("caps the number of topics", () => {
    expect(normalizeTopics(["a", "b", "c"], 2)).toEqual(["a", "b"]);
    expect(normalizeTopics(undefined, 30)).toBeUndefined();
  });
});

describe("cursor ordering helpers", () => {
  const entries = [
    { score: 10, createdAtMs: 300, id: "c" },
    { score: 10, createdAtMs: 200, id: "b" },
    { score: 5, createdAtMs: 999, id: "a" },
  ];

  it("sorts by score desc, then createdAt desc, then id desc", () => {
    const sorted = [...entries].reverse().sort(compareRankedCandidates);
    expect(sorted.map((e) => e.id)).toEqual(["c", "b", "a"]);
  });

  it("isAfterCursor implements strict tuple comparison", () => {
    const cursor = { score: 10, createdAtMs: 300, id: "c" };
    expect(isAfterCursor(entries[1], cursor)).toBe(true);
    expect(isAfterCursor(entries[2], cursor)).toBe(true);
    expect(isAfterCursor(entries[0], cursor)).toBe(false);

    const sameScoreOlder = { score: 10, createdAtMs: 100, id: "z" };
    expect(isAfterCursor(sameScoreOlder, cursor)).toBe(true);
  });
});
