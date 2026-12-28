import { beforeEach, describe, expect, it, vi } from "vitest";

const mockWithTransaction = vi.fn();
const mockQuery = vi.fn();

vi.mock("../src/config/database", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  withTransaction: (fn: (client: unknown) => Promise<unknown>) =>
    mockWithTransaction(fn),
}));

vi.mock("../src/sockets/io", () => ({
  getSocketIO: () => null,
}));

import {
  mapStatusRow,
  recordStatusViewsBatch,
} from "../src/modules/statuses/statuses.service";
import { batchRecordStatusViewsSchema } from "../src/modules/statuses/statuses.validation";

describe("Unique Post Views (unit)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("validates batch postIds payload and enforces max 100 items", () => {
    const validId = "11111111-1111-4111-8111-111111111111";
    expect(
      batchRecordStatusViewsSchema.safeParse({ postIds: [validId] }).success
    ).toBe(true);
    expect(
      batchRecordStatusViewsSchema.safeParse({
        postIds: Array.from({ length: 100 }, () => validId),
      }).success
    ).toBe(true);
    expect(
      batchRecordStatusViewsSchema.safeParse({ postIds: [] }).success
    ).toBe(false);
    expect(
      batchRecordStatusViewsSchema.safeParse({ postIds: ["not-a-uuid"] }).success
    ).toBe(false);
    expect(
      batchRecordStatusViewsSchema.safeParse({
        postIds: Array.from({ length: 101 }, () => validId),
      }).success
    ).toBe(false);
  });

  it("deduplicates postIds and returns newlyCountedIds + updatedCounts from bulk CTE", async () => {
    const idA = "11111111-1111-4111-8111-111111111111";
    const idB = "22222222-2222-4222-8222-222222222222";
    const clientQuery = vi.fn().mockResolvedValueOnce({
      rows: [
        {
          newly_viewed_ids: [idA],
          updated_counts: [{ postId: idA, viewCount: 4 }],
        },
      ],
    });
    mockWithTransaction.mockImplementationOnce(
      async (fn: (client: { query: typeof clientQuery }) => Promise<unknown>) =>
        fn({ query: clientQuery })
    );

    const result = await recordStatusViewsBatch([idA, idA, idB], "viewer-1");
    expect(clientQuery).toHaveBeenCalledTimes(1);
    expect(clientQuery.mock.calls[0][1]).toEqual([[idA, idB], "viewer-1"]);
    expect(result).toEqual({
      newlyCountedIds: [idA],
      updatedCounts: { [idA]: 4 },
    });
  });

  it("maps view_count onto StatusItem.viewCount", () => {
    const mapped = mapStatusRow({
      id: "post-1",
      user_id: "user-1",
      type: "text",
      text_content: "Hello",
      background_color: "#111111",
      image_public_id: null,
      image_url: null,
      image_mime_type: null,
      image_byte_size: null,
      video_public_id: null,
      video_url: null,
      video_mime_type: null,
      video_byte_size: null,
      video_duration_seconds: null,
      video_width: null,
      video_height: null,
      audio_public_id: null,
      audio_url: null,
      audio_mime_type: null,
      audio_byte_size: null,
      audio_duration_seconds: null,
      audio_waveform: null,
      visibility: "public",
      expires_at: null,
      created_at: new Date("2026-12-23T12:00:00.000Z"),
      author_name: "Author",
      author_username: "author",
      author_avatar_url: null,
      reaction_count: 2,
      comment_count: 3,
      view_count: 42,
      reacted_by_me: false,
      music_track_id: null,
      music_start_seconds: null,
      music_end_seconds: null,
      mt_title: null,
      mt_artist: null,
      mt_language: null,
      mt_genre: null,
      mt_mood: null,
      mt_duration_seconds: null,
      mt_audio_url: null,
      mt_cover_image_url: null,
      mt_license_type: null,
      mt_source: null,
      mt_is_trending: null,
      mt_play_count: null,
    });
    expect(mapped.viewCount).toBe(42);
  });
});
