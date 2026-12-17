import { describe, expect, it } from "vitest";
import {
  applyRefreshSessionRanking,
  classifyFeedCandidate,
  compareRankedCandidates,
  countLearnedTopicMatches,
  diversifyRankedEntries,
  extractStatusTopics,
  FEED_RANKING_WEIGHTS,
  FeedCandidateSignals,
  findTopicMatches,
  isAfterCursor,
  learnedTermSet,
  learnedWeightedTerms,
  normalizeTopic,
  normalizeTopics,
  scoreFeedCandidate,
  seededUnitRandom,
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
  });
});

describe("comment / view / mutual-engagement affinity", () => {
  it("rewards author comments more than likes, capped", () => {
    const oneComment = scoreFeedCandidate({
      ...baseSignals,
      authorCommentCount: 1,
    });
    const oneLike = scoreFeedCandidate({
      ...baseSignals,
      authorInteractionCount: 1,
    });
    expect(oneComment).toBeGreaterThan(oneLike);
    expect(
      scoreFeedCandidate({ ...baseSignals, authorCommentCount: 99 })
    ).toBe(
      scoreFeedCandidate({
        ...baseSignals,
        authorCommentCount: FEED_RANKING_WEIGHTS.authorCommentInteractionCap,
      })
    );
  });

  it("rewards Day views weakly, capped", () => {
    const oneView = scoreFeedCandidate({
      ...baseSignals,
      authorViewCount: 1,
    });
    expect(oneView).toBeGreaterThan(scoreFeedCandidate(baseSignals));
    expect(oneView).toBeLessThan(
      scoreFeedCandidate({ ...baseSignals, authorInteractionCount: 1 })
    );
    expect(scoreFeedCandidate({ ...baseSignals, authorViewCount: 99 })).toBe(
      scoreFeedCandidate({
        ...baseSignals,
        authorViewCount: FEED_RANKING_WEIGHTS.authorViewInteractionCap,
      })
    );
  });

  it("rewards distinct mutual-friend engagers, capped", () => {
    const two = scoreFeedCandidate({
      ...baseSignals,
      mutualEngagementCount: 2,
    });
    expect(two).toBeGreaterThan(scoreFeedCandidate(baseSignals));
    expect(scoreFeedCandidate({ ...baseSignals, mutualEngagementCount: 99 })).toBe(
      scoreFeedCandidate({
        ...baseSignals,
        mutualEngagementCount: FEED_RANKING_WEIGHTS.mutualEngagementCap,
      })
    );
  });

  it("classifies mutual-engagement and comment-author posts as recommended", () => {
    const byFriends = classifyFeedCandidate({
      ...baseSignals,
      mutualEngagementCount: 2,
    });
    expect(byFriends.feedSource).toBe("recommended");
    expect(byFriends.recommendationReason).toBeTruthy();

    const byComments = classifyFeedCandidate({
      ...baseSignals,
      authorCommentCount: 2,
    });
    expect(byComments.feedSource).toBe("recommended");
    expect(byComments.recommendationReason).toBe(
      "From an author you interact with"
    );

    // A single comment alone stays public, like a single like did.
    expect(
      classifyFeedCandidate({ ...baseSignals, authorCommentCount: 1 })
    ).toEqual({ feedSource: "public" });
  });
});

describe("learned topic grading, discovery and reported authors", () => {
  it("gives a fuller boost for more distinct learned-term matches", () => {
    const one = scoreFeedCandidate({
      ...baseSignals,
      hasLearnedTopicMatch: true,
      learnedTopicMatchStrength: 1,
    });
    const two = scoreFeedCandidate({
      ...baseSignals,
      hasLearnedTopicMatch: true,
      learnedTopicMatchStrength: 2,
    });
    const five = scoreFeedCandidate({
      ...baseSignals,
      hasLearnedTopicMatch: true,
      learnedTopicMatchStrength: 5,
    });
    expect(two).toBeGreaterThan(one);
    expect(five).toBe(two);
    // Full learned boost (12) plus discovery boost (5): no author affinity.
    expect(two - scoreFeedCandidate(baseSignals)).toBeCloseTo(
      FEED_RANKING_WEIGHTS.learnedTopicMatch +
        FEED_RANKING_WEIGHTS.discoveryRelevance,
      5
    );
  });

  it("adds a small discovery boost for relevant posts from new creators", () => {
    const discovered = scoreFeedCandidate({
      ...baseSignals,
      explicitInterestMatch: "technology",
      explicitInterestMatchCount: 1,
    });
    const established = scoreFeedCandidate({
      ...baseSignals,
      explicitInterestMatch: "technology",
      explicitInterestMatchCount: 1,
      authorInteractionCount: 1,
    });
    // Affinity still outweighs the discovery boost.
    expect(established).toBeGreaterThan(discovered);
    expect(discovered - scoreFeedCandidate(baseSignals)).toBeCloseTo(
      FEED_RANKING_WEIGHTS.explicitInterestMatch +
        FEED_RANKING_WEIGHTS.discoveryRelevance,
      5
    );
  });

  it("demotes posts by reported authors without hiding them", () => {
    const reported = scoreFeedCandidate({
      ...baseSignals,
      isReportedAuthor: true,
    });
    expect(reported).toBeLessThan(scoreFeedCandidate(baseSignals));
    expect(scoreFeedCandidate(baseSignals) - reported).toBeCloseTo(
      FEED_RANKING_WEIGHTS.reportedAuthorPenalty,
      5
    );
  });

  it("counts comments toward capped engagement quality", () => {
    const commented = scoreFeedCandidate({
      ...baseSignals,
      commentCount: 500,
    });
    const quiet = scoreFeedCandidate(baseSignals);
    expect(commented).toBeGreaterThan(quiet);
    expect(commented - quiet).toBeLessThanOrEqual(
      FEED_RANKING_WEIGHTS.engagementQuality + 1e-9
    );
  });

  it("learns plain content words at half weight, excluding stopwords and types", () => {
    const weighted = learnedWeightedTerms(
      extractStatusTopics({
        type: "text",
        textContent: "New technology gadgets are here for the win",
        musicGenre: null,
        musicMood: null,
        musicLanguage: null,
      })
    );
    expect(weighted.get("technology")).toBe(0.5);
    expect(weighted.get("gadgets")).toBe(0.5);
    expect(weighted.has("the")).toBe(false);
    expect(weighted.has("are")).toBe(false);
    expect(weighted.has("text")).toBe(false);
    // The legacy hashtag/phrase-only term set is unchanged.
    expect(learnedTermSet(extractStatusTopics({
      type: "text",
      textContent: "New technology gadgets",
      musicGenre: null,
      musicMood: null,
      musicLanguage: null,
    })).has("technology")).toBe(false);
  });

  it("grades matches by distinct terms and accumulated weight", () => {
    const topics = extractStatusTopics({
      type: "text",
      textContent: "technology and gadgets #tech",
      musicGenre: null,
      musicMood: null,
      musicLanguage: null,
    });
    const weak = new Map([["technology", 0.5]]);
    expect(countLearnedTopicMatches(topics, weak, [])).toBeCloseTo(0.5);
    const strong = new Map([
      ["technology", 3],
      ["gadgets", 2],
      ["tech", 1],
    ]);
    expect(countLearnedTopicMatches(topics, strong, [])).toBe(3);
  });
});

describe("diversifyRankedEntries", () => {
  const entry = (
    id: string,
    authorId: string,
    type: string,
    score: number,
    createdAtMs: number
  ) => ({ id, authorId, type, score, createdAtMs });

  it("interleaves authors instead of stacking consecutive posts", () => {
    const diversified = diversifyRankedEntries([
      entry("a1", "author-a", "text", 100, 300),
      entry("a2", "author-a", "text", 99, 200),
      entry("a3", "author-a", "text", 98, 100),
      entry("b1", "author-b", "text", 97, 400),
    ]);
    const ordered = [...diversified]
      .sort(compareRankedCandidates)
      .map((e) => e.id);
    expect(ordered).toEqual(["a1", "b1", "a2", "a3"]);
  });

  it("keeps the first post per author/type at its base score and caps penalties", () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      entry(`a${i}`, "author-a", "text", 200 - i, 1000 - i)
    );
    const diversified = diversifyRankedEntries(many);
    const byId = new Map(diversified.map((e) => [e.id, e.score]));
    expect(byId.get("a0")).toBe(200);
    expect(byId.get("a1")).toBeCloseTo(200 - 1 - 4 - 1, 5);
    // Author penalty caps at 20 and type penalty at 10.
    expect(byId.get("a11")).toBeCloseTo(189 - 20 - 10, 5);
  });

  it("spreads media types at the top of the ranking", () => {
    const diversified = diversifyRankedEntries([
      entry("t1", "a", "text", 100, 300),
      entry("t2", "b", "text", 99, 200),
      entry("v1", "c", "video", 90, 100),
    ]);
    const ordered = [...diversified]
      .sort(compareRankedCandidates)
      .map((e) => e.id);
    // t2 loses 1 type point (99 -> 98), still above v1, but the gap closes.
    expect(ordered).toEqual(["t1", "t2", "v1"]);
    expect(diversified.find((e) => e.id === "t2")?.score).toBe(98);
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

describe("applyRefreshSessionRanking", () => {
  const entry = (
    id: string,
    authorId: string,
    type: string,
    score: number,
    createdAtMs: number
  ) => ({ id, authorId, type, score, createdAtMs });

  it("produces deterministic order within a session and varies across seeds", () => {
    const candidates = Array.from({ length: 10 }, (_, i) =>
      entry(`post-${i}`, `author-${i}`, i % 2 === 0 ? "text" : "image", 60, 10_000 - i)
    );

    const run1 = applyRefreshSessionRanking(candidates, { sessionSeed: "seed-a" }).map(
      (e) => e.id
    );
    const run1Repeat = applyRefreshSessionRanking(candidates, {
      sessionSeed: "seed-a",
    }).map((e) => e.id);
    expect(run1Repeat).toEqual(run1);

    const distinctTopOrders = new Set<string>();
    for (let i = 0; i < 6; i += 1) {
      const order = applyRefreshSessionRanking(candidates, {
        sessionSeed: `refresh-${i}`,
      })
        .slice(0, 4)
        .map((e) => e.id)
        .join(",");
      distinctTopOrders.add(order);
    }
    expect(distinctTopOrders.size).toBeGreaterThan(1);
  });

  it("preserves strong personalization and freshness hierarchies while varying similar items", () => {
    const mutual = entry("mutual-1", "author-m", "text", 60, 1_000);
    const freshPublic = entry("public-fresh", "author-p1", "image", 20, 2_000);
    const stalePublic = entry("public-stale", "author-p2", "text", 1, 500);
    const reported = entry("reported-1", "author-r", "text", -20, 3_000);

    for (let i = 0; i < 10; i += 1) {
      const ordered = applyRefreshSessionRanking(
        [stalePublic, reported, freshPublic, mutual],
        { sessionSeed: `s-${i}` }
      ).map((e) => e.id);
      expect(ordered[0]).toBe("mutual-1");
      expect(ordered.indexOf("public-fresh")).toBeLessThan(
        ordered.indexOf("public-stale")
      );
      expect(ordered[ordered.length - 1]).toBe("reported-1");
    }
  });

  it("interleaves consecutive posts from the same author and keeps strictly decreasing cursor scores", () => {
    const candidates = [
      entry("a1", "author-a", "text", 84, 5_000),
      entry("a2", "author-a", "text", 83, 4_000),
      entry("a3", "author-a", "image", 82, 3_000),
      entry("b1", "author-b", "image", 72, 2_500),
      entry("c1", "author-c", "video", 70, 2_000),
      entry("d1", "author-d", "text", 68, 1_500),
    ];

    const ranked = applyRefreshSessionRanking(candidates, {
      sessionSeed: "interleave-seed",
    });

    // No consecutive top posts from the same author when other authors are eligible.
    expect(ranked[0].authorId).toBe("author-a");
    expect(ranked[1].authorId).not.toBe("author-a");

    // Strictly decreasing score ensures zero-duplicate cursor pagination.
    for (let i = 1; i < ranked.length; i += 1) {
      expect(ranked[i].score).toBeLessThan(ranked[i - 1].score);
      expect(isAfterCursor(ranked[i], ranked[i - 1])).toBe(true);
    }

    // Uniform PRNG returns [0, 1).
    const sample = seededUnitRandom("s", "id");
    expect(sample).toBeGreaterThanOrEqual(0);
    expect(sample).toBeLessThan(1);
  });
});
