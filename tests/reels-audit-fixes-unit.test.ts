import fs from "fs";
import path from "path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockQuery, mockFetchSponsoredCandidates } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockFetchSponsoredCandidates: vi.fn(),
}));

vi.mock("../src/config/database", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  withTransaction: vi.fn(),
  pool: { query: (...args: unknown[]) => mockQuery(...args) },
}));

vi.mock("../src/services/b2", () => ({
  isB2Configured: () => false,
  isValidB2MediaUrl: () => true,
  getSignedDownloadUrl: vi.fn(),
  deleteFile: vi.fn(),
  uploadImage: vi.fn(),
  uploadVideo: vi.fn(),
  uploadAudio: vi.fn(),
  getSignedUploadUrl: vi.fn(),
  getPublicFileUrl: vi.fn(),
  getWorkerFileUrl: vi.fn(),
}));

vi.mock("../src/modules/ads/ads.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/modules/ads/ads.service")>();
  return {
    ...actual,
    fetchSponsoredCandidates: (...args: unknown[]) =>
      mockFetchSponsoredCandidates(...args),
  };
});

import {
  applyRefreshSessionRanking,
  diversifyRankedEntries,
} from "../src/modules/feed/feed.ranking";
import { getPersonalizedFeed } from "../src/modules/feed/feed.service";

function makeVideoRow(id: string, userId: string, ageMinutes: number, opts?: { videoUrl?: string | null; commentCount?: number }) {
  return {
    id,
    user_id: userId,
    type: "video",
    text_content: `Video ${id}`,
    background_color: null,
    image_public_id: null,
    image_url: null,
    image_mime_type: null,
    image_byte_size: null,
    video_public_id: `qmeet/statuses/${userId}/${id}.mp4`,
    video_preview_public_id: null,
    video_url: opts?.videoUrl !== undefined ? opts.videoUrl : `https://cdn.example.com/${id}.mp4`,
    video_mime_type: "video/mp4",
    video_byte_size: 1024,
    video_duration_seconds: 10,
    video_width: 1080,
    video_height: 1920,
    audio_public_id: null,
    audio_url: null,
    audio_mime_type: null,
    audio_byte_size: null,
    audio_duration_seconds: null,
    audio_waveform: null,
    visibility: "public",
    expires_at: null,
    created_at: new Date(Date.now() - ageMinutes * 60_000),
    author_name: `Author ${userId}`,
    author_username: userId,
    author_avatar_url: null,
    author_is_verified: false,
    author_verified_until: null,
    reaction_count: 1,
    comment_count: opts?.commentCount ?? 2,
    reacted_by_me: false,
    is_mutual: false,
  };
}

describe("Reels Audit Fixes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetchSponsoredCandidates.mockResolvedValue([]);
  });

  it("disables sameTypePenaltyPerPost when disableTypePenalty is true", () => {
    const entries = [
      { id: "v1", authorId: "a1", type: "video", score: 50, createdAtMs: 1000 },
      { id: "v2", authorId: "a2", type: "video", score: 50, createdAtMs: 900 },
      { id: "v3", authorId: "a3", type: "video", score: 50, createdAtMs: 800 },
    ];

    const withPenalty = diversifyRankedEntries(entries);
    expect(withPenalty.map((e) => e.score)).toEqual([50, 49, 48]);

    const withoutPenalty = diversifyRankedEntries(entries, { disableTypePenalty: true });
    expect(withoutPenalty.map((e) => e.score)).toEqual([50, 50, 50]);

    const sessionRanked = applyRefreshSessionRanking(entries, {
      sessionSeed: "seed-1",
      variationWeight: 0,
      disableTypePenalty: true,
    });
    // Only minimal 0.0001 monotonic separation, not 1-point type penalty
    expect(sessionRanked[0].score - sessionRanked[1].score).toBeLessThan(0.01);
  });

  it("binds cursors to the authenticated user and feed surface", async () => {
    const headRows = [
      makeVideoRow("00000000-0000-4000-8000-000000000001", "a1", 1),
      makeVideoRow("00000000-0000-4000-8000-000000000002", "a2", 2),
      makeVideoRow("00000000-0000-4000-8000-000000000003", "a3", 3),
    ];

    mockQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("'like'::text AS row_kind")) return { rows: [{ row_kind: "has_campaigns" }] };
      if (sql.includes("FROM feed_preferences")) return { rows: [] };
      if (sql.includes("FROM user_reports")) return { rows: [{ row_kind: "has_campaigns" }] };
      if (sql.includes("WITH mutual_authors AS")) return { rows: headRows };
      if (sql.includes("FROM status_reactions sr")) return { rows: [] };
      if (sql.includes("FROM engagers")) return { rows: [] };
      if (sql.includes("INSERT INTO feed_sessions")) return { rows: [] };
      return { rows: [] };
    });

    const page1 = await getPersonalizedFeed("viewer-1", {
      limit: 2,
      type: "video",
      surface: "reels",
      seed: "my-seed",
    });

    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).toBeTruthy();

    // Replay Reels cursor as a different user -> 400 INVALID_FEED_CURSOR
    await expect(
      getPersonalizedFeed("viewer-2", {
        cursor: page1.nextCursor!,
        limit: 2,
        type: "video",
        surface: "reels",
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_FEED_CURSOR" });

    // Replay Reels cursor on Home Feed (/api/feed?type=video) -> 400 INVALID_FEED_CURSOR
    await expect(
      getPersonalizedFeed("viewer-1", {
        cursor: page1.nextCursor!,
        limit: 2,
        type: "video",
        surface: "feed",
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_FEED_CURSOR" });
  });

  it("maintains frozen session order across pages and transitions to tail without duplicates", async () => {
    const headRows = [
      makeVideoRow("00000000-0000-4000-8000-000000000001", "a1", 1),
      makeVideoRow("00000000-0000-4000-8000-000000000002", "a2", 2),
      makeVideoRow("00000000-0000-4000-8000-000000000003", "a3", 3),
    ];
    const tailRows = [
      makeVideoRow("00000000-0000-4000-8000-000000000004", "a4", 400),
      makeVideoRow("00000000-0000-4000-8000-000000000005", "a5", 500),
    ];

    const sessionStore = new Map<string, {
      anchor_ms: number;
      ordered_ids: string[];
      feed_sources: string[];
      recommendation_reasons: string[];
      served_sponsored_ids: string[];
    }>();

    mockQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes("'like'::text AS row_kind")) return { rows: [{ row_kind: "has_campaigns" }] };
      if (sql.includes("FROM feed_preferences")) return { rows: [] };
      if (sql.includes("FROM user_reports")) return { rows: [{ row_kind: "has_campaigns" }] };
      if (sql.includes("WITH mutual_authors AS")) return { rows: headRows };
      if (sql.includes("FROM engagers")) return { rows: [] };
      if (sql.includes("INSERT INTO feed_sessions")) {
        const [userId, surface, seed, anchorMs, orderedIds, feedSources, reasons, sponsored] = params as [
          string, string, string, number, string[], string[], string[], string[]
        ];
        sessionStore.set(`${userId}:${surface}:${seed}`, {
          anchor_ms: anchorMs,
          ordered_ids: orderedIds,
          feed_sources: feedSources,
          recommendation_reasons: reasons,
          served_sponsored_ids: sponsored,
        });
        return { rows: [] };
      }
      if (sql.includes("FROM feed_sessions")) {
        const [userId, surface, seed] = params as [string, string, string];
        const row = sessionStore.get(`${userId}:${surface}:${seed}`);
        return { rows: row ? [row] : [] };
      }
      if (sql.includes("UPDATE feed_sessions")) {
        const [userId, surface, seed, newIds] = params as [string, string, string, string[]];
        const row = sessionStore.get(`${userId}:${surface}:${seed}`);
        if (row) {
          row.served_sponsored_ids = Array.from(new Set([...row.served_sponsored_ids, ...newIds]));
        }
        return { rows: [] };
      }
      if (sql.includes("ORDER BY array_position")) {
        const ids = params?.[1] as string[];
        const byId = new Map(headRows.map((r) => [r.id, r]));
        return { rows: ids.map((id) => byId.get(id)).filter(Boolean) };
      }
      if (sql.includes("ORDER BY s.created_at DESC, s.id DESC")) {
        // Tail query
        const hasKeyset = sql.includes("(s.created_at, s.id) <");
        const limitVal = params?.[params.length - 1] as number;
        let available = tailRows;
        if (hasKeyset) {
          const tc = params?.[params.length - 3] as Date;
          const ti = params?.[params.length - 2] as string;
          available = tailRows.filter((r) => {
            const rMs = r.created_at.getTime();
            const tcMs = tc.getTime();
            return rMs < tcMs || (rMs === tcMs && r.id < ti);
          });
        }
        return { rows: available.slice(0, limitVal) };
      }
      return { rows: [] };
    });

    const p1 = await getPersonalizedFeed("viewer-1", { limit: 2, type: "video", surface: "reels", seed: "s1" });
    expect(p1.items).toHaveLength(2);
    expect(p1.hasMore).toBe(true);

    // Simulate engagement changes on headRows between pages
    headRows[0].reaction_count = 999;
    headRows[2].reaction_count = 500;

    const p2 = await getPersonalizedFeed("viewer-1", { cursor: p1.nextCursor!, limit: 2, type: "video", surface: "reels" });
    // Page 2 gets remaining 1 item from head + 1 item from tail = 2 items
    expect(p2.items).toHaveLength(2);
    expect(p2.hasMore).toBe(true);

    const p3 = await getPersonalizedFeed("viewer-1", { cursor: p2.nextCursor!, limit: 2, type: "video", surface: "reels" });
    expect(p3.items).toHaveLength(1);
    expect(p3.hasMore).toBe(false);
    expect(p3.nextCursor).toBeNull();

    const allIds = [...p1.items, ...p2.items, ...p3.items].map((i) => i.id);
    expect(new Set(allIds).size).toBe(5);
    expect(allIds).toHaveLength(5);
  });

  it("enforces page limit, preserves displaced organic items, and deduplicates sponsored ads across pages", async () => {
    const headRows = [
      makeVideoRow("00000000-0000-4000-8000-000000000001", "a1", 1),
      makeVideoRow("00000000-0000-4000-8000-000000000002", "a2", 2),
      makeVideoRow("00000000-0000-4000-8000-000000000003", "a3", 3),
    ];
    const sponsoredRow = makeVideoRow(
      "00000000-0000-4000-8000-000000000099",
      "advertiser-1",
      5,
      { commentCount: 7 }
    );

    const sessionStore = new Map<string, {
      anchor_ms: number;
      ordered_ids: string[];
      feed_sources: string[];
      recommendation_reasons: string[];
      served_sponsored_ids: string[];
    }>();

    mockFetchSponsoredCandidates.mockImplementation(async (_uid: string, opts: { excludeCampaignIds?: string[] }) => {
      if (opts.excludeCampaignIds?.includes("camp-1")) return [];
      return [{ campaignId: "camp-1", advertiserId: "advertiser-1", row: sponsoredRow }];
    });

    mockQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes("'like'::text AS row_kind")) return { rows: [{ row_kind: "has_campaigns" }] };
      if (sql.includes("FROM feed_preferences")) return { rows: [] };
      if (sql.includes("FROM user_reports")) return { rows: [{ row_kind: "has_campaigns" }] };
      if (sql.includes("WITH mutual_authors AS")) return { rows: headRows };
      if (sql.includes("FROM engagers")) return { rows: [] };
      if (sql.includes("INSERT INTO feed_sessions")) {
        const [userId, surface, seed, anchorMs, orderedIds, feedSources, reasons, sponsored] = params as [
          string, string, string, number, string[], string[], string[], string[]
        ];
        sessionStore.set(`${userId}:${surface}:${seed}`, {
          anchor_ms: anchorMs,
          ordered_ids: orderedIds,
          feed_sources: feedSources,
          recommendation_reasons: reasons,
          served_sponsored_ids: sponsored,
        });
        return { rows: [] };
      }
      if (sql.includes("FROM feed_sessions")) {
        const [userId, surface, seed] = params as [string, string, string];
        const row = sessionStore.get(`${userId}:${surface}:${seed}`);
        return { rows: row ? [row] : [] };
      }
      if (sql.includes("UPDATE feed_sessions")) {
        const [userId, surface, seed, newIds] = params as [string, string, string, string[]];
        const row = sessionStore.get(`${userId}:${surface}:${seed}`);
        if (row) {
          row.served_sponsored_ids = Array.from(new Set([...row.served_sponsored_ids, ...newIds]));
        }
        return { rows: [] };
      }
      if (sql.includes("ORDER BY array_position")) {
        const ids = params?.[1] as string[];
        const byId = new Map(headRows.map((r) => [r.id, r]));
        return { rows: ids.map((id) => byId.get(id)).filter(Boolean) };
      }
      return { rows: [] };
    });

    // Request limit=2: 1 organic + 1 sponsored = 2 items (never exceeds limit)
    const p1 = await getPersonalizedFeed("viewer-1", { limit: 2, type: "video", surface: "reels", seed: "sp-1" });
    expect(p1.items).toHaveLength(2);
    expect(p1.hasMore).toBe(true);
    const sponsoredItem = p1.items.find((i) => i.feedSource === "sponsored");
    expect(sponsoredItem).toBeDefined();
    expect(sponsoredItem?.commentCount).toBe(7);

    // Page 2 gets the remaining 2 organic items and NO repeated sponsored item
    const p2 = await getPersonalizedFeed("viewer-1", { cursor: p1.nextCursor!, limit: 2, type: "video", surface: "reels" });
    expect(p2.items).toHaveLength(2);
    expect(p2.items.some((i) => i.sponsoredCampaignId === "camp-1")).toBe(false);
    expect(p2.hasMore).toBe(false);
  });

  it("includes video_url IS NOT NULL guard and migration 052 indexes", () => {
    const migrationSql = fs.readFileSync(
      path.join(process.cwd(), "database", "migrations", "052_reels_feed_indexes.sql"),
      "utf8"
    );
    expect(migrationSql).toContain("idx_user_statuses_public_type_created");
    expect(migrationSql).toContain("CREATE TABLE IF NOT EXISTS feed_sessions");

    const feedServiceSql = fs.readFileSync(
      path.join(process.cwd(), "src", "modules", "feed", "feed.service.ts"),
      "utf8"
    );
    expect(feedServiceSql).toContain("s.type <> 'video' OR s.video_url IS NOT NULL");

    const adsServiceSql = fs.readFileSync(
      path.join(process.cwd(), "src", "modules", "ads", "ads.service.ts"),
      "utf8"
    );
    expect(adsServiceSql).toContain("s.comment_count");
    expect(adsServiceSql).toContain("s.type <> 'video' OR s.video_url IS NOT NULL");
  });
});
