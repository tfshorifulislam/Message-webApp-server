import { beforeEach, describe, expect, it, vi } from "vitest";

const mockQuery = vi.fn();
const mockWithTransaction = vi.fn();
const mockGetSignedDownloadUrl = vi.fn();
const mockDeleteB2File = vi.fn();
const mockUploadImage = vi.fn();
const mockGetPublicFileUrl = vi.fn(
  (key: string) => `https://s3.us-west-004.backblazeb2.com/qmeet-media/${key}`
);
const mockGetWorkerFileUrl = vi.fn(
  (key: string) => `https://qmeet-media.example.workers.dev/${key}`
);
const mockSocketToEmit = vi.fn();
const mockSocketTo = vi.fn(() => ({ emit: mockSocketToEmit }));
const mockSocketGlobalEmit = vi.fn();

vi.mock("../src/config/database", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  withTransaction: (...args: unknown[]) => mockWithTransaction(...args),
}));

vi.mock("../src/services/b2", () => ({
  isB2Configured: () => true,
  isValidB2MediaUrl: () => true,
  getSignedDownloadUrl: (...args: unknown[]) =>
    mockGetSignedDownloadUrl(...args),
  deleteFile: (...args: unknown[]) => mockDeleteB2File(...args),
  uploadImage: (...args: unknown[]) => mockUploadImage(...args),
  uploadVideo: vi.fn(),
  uploadAudio: vi.fn(),
  getSignedUploadUrl: vi.fn(),
  getPublicFileUrl: (...args: unknown[]) => mockGetPublicFileUrl(...args),
  getWorkerFileUrl: (...args: unknown[]) => mockGetWorkerFileUrl(...args),
}));

vi.mock("../src/modules/messages/cloudinary.service", () => ({
  deleteCloudinaryAsset: vi.fn(),
  isCloudinaryConfigured: () => false,
  uploadPublicImageToCloudinary: vi.fn(),
  createSignedAudioStatusUploadAuth: vi.fn(),
  createSignedVideoStatusUploadAuth: vi.fn(),
  verifySignedAudioStatusToken: vi.fn(() => ({
    publicId: "aud-1.mp3",
  })),
  verifySignedVideoStatusToken: vi.fn(() => ({
    publicId: "vid-1.mp4",
  })),
}));

vi.mock("../src/modules/ads/ads.service", () => ({
  fetchSponsoredCandidates: vi.fn(async () => []),
}));

vi.mock("../src/sockets/io", () => ({
  getSocketIO: () => ({
    to: mockSocketTo,
    emit: mockSocketGlobalEmit,
  }),
}));

import { getPersonalizedFeed } from "../src/modules/feed/feed.service";
import {
  canAccessStatusRoom,
  createAudioStatus,
  createImageStatus,
  createVideoStatus,
  listMyStatuses,
  MAX_STATUS_AUDIO_BYTES as SERVICE_AUDIO_BYTES,
  MAX_STATUS_AUDIO_DURATION_SECONDS as SERVICE_AUDIO_SEC,
  MAX_STATUS_VIDEO_BYTES as SERVICE_VIDEO_BYTES,
  MAX_STATUS_VIDEO_DURATION_SECONDS as SERVICE_VIDEO_SEC,
  toggleStatusLoveReaction,
} from "../src/modules/statuses/statuses.service";
import {
  MAX_STATUS_AUDIO_BYTES as VALIDATION_AUDIO_BYTES,
  MAX_STATUS_AUDIO_DURATION_SECONDS as VALIDATION_AUDIO_SEC,
  MAX_STATUS_VIDEO_BYTES as VALIDATION_VIDEO_BYTES,
  MAX_STATUS_VIDEO_DURATION_SECONDS as VALIDATION_VIDEO_SEC,
} from "../src/modules/statuses/statuses.validation";

describe("Hardening: Feed Media Signing Optimization", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("signs media URLs only for the final returned page, not all ranked candidates", async () => {
    const candidates = Array.from({ length: 12 }, (_, idx) => ({
      id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
      user_id: `author-${idx + 1}`,
      type: "image",
      text_content: `Post ${idx + 1}`,
      background_color: null,
      image_public_id: `qmeet/statuses/author-${idx + 1}/img-${idx + 1}.webp`,
      image_url: `https://s3.us-west-004.backblazeb2.com/qmeet-media/img-${idx + 1}.webp`,
      image_mime_type: "image/webp",
      image_byte_size: 1000,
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
      created_at: new Date(Date.now() - idx * 60_000),
      music_track_id: null,
      music_start_seconds: null,
      music_end_seconds: null,
      author_name: `Author ${idx + 1}`,
      author_username: `author${idx + 1}`,
      author_avatar_url: null,
      author_verified_until: null,
      reaction_count: 0,
      comment_count: 0,
      view_count: 0,
      reacted_by_me: false,
      is_mutual: false,
    }));

    mockQuery
      // getFeedPreferences
      .mockResolvedValueOnce({ rows: [] })
      // fetchReportedAuthorIds
      .mockResolvedValueOnce({ rows: [] })
      // fetchFeedCandidates
      .mockResolvedValueOnce({ rows: candidates })
      // fetchViewerHistory
      .mockResolvedValueOnce({ rows: [] })
      // fetchMutualEngagement
      .mockResolvedValueOnce({ rows: [] });

    const page = await getPersonalizedFeed("viewer-1", { limit: 3 });

    expect(page.items).toHaveLength(3);
    expect(page.hasMore).toBe(true);
    // Only the 3 returned items should have their media URLs signed!
    expect(mockGetWorkerFileUrl).toHaveBeenCalledTimes(3);
  });
});

describe("Hardening: Targeted Socket Broadcasts for Status Reactions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("emits status:reaction:updated to author, reactor, and status room — never global io.emit", async () => {
    // 1. getStatusById lookup
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: "status-1",
          user_id: "author-1",
          type: "text",
          text_content: "Hi",
          background_color: "#000000",
          visibility: "public",
          expires_at: null,
          created_at: new Date(),
          author_name: "Author",
          author_username: "author",
          author_avatar_url: null,
          author_verified_until: null,
          reaction_count: 0,
          comment_count: 0,
          view_count: 0,
          reacted_by_me: false,
        },
      ],
    });

    const txClient = {
      query: vi
        .fn()
        // delete reaction -> none, so insert
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        // insert reaction
        .mockResolvedValueOnce({ rowCount: 1 })
        // notification insert
        .mockResolvedValueOnce({
          rowCount: 1,
          rows: [{ id: "notif-1", created_at: new Date() }],
        }),
    };
    mockWithTransaction.mockImplementationOnce(
      async (fn: (client: typeof txClient) => Promise<unknown>) => fn(txClient)
    );
    // 2. reaction count summary
    mockQuery.mockResolvedValueOnce({
      rows: [{ reaction_count: 1, reacted_by_me: true }],
    });

    await toggleStatusLoveReaction("status-1", "reactor-1", true);

    expect(mockSocketGlobalEmit).not.toHaveBeenCalled();
    expect(mockSocketTo).toHaveBeenCalledWith([
      "user:author-1",
      "user:reactor-1",
      "status:status-1",
    ]);
    expect(mockSocketToEmit).toHaveBeenCalledWith(
      "status:reaction:updated",
      expect.objectContaining({
        statusId: "status-1",
        reactionCount: 1,
        userId: "reactor-1",
        reacted: true,
      })
    );
  });

  it("authorizes status:join room access and blocks unauthorized/blocked viewers", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [{ ok: 1 }] });
    await expect(canAccessStatusRoom("status-1", "viewer-1")).resolves.toBe(
      true
    );

    mockQuery.mockResolvedValueOnce({ rows: [] });
    await expect(canAccessStatusRoom("private-status", "stranger")).resolves.toBe(
      false
    );
    expect(String(mockQuery.mock.calls[1][0])).toContain(
      "s.visibility = 'public' OR s.user_id = $2"
    );
    expect(String(mockQuery.mock.calls[1][0])).toContain(
      "ur.status = 'blocked'"
    );
  });
});

describe("Hardening: B2 Orphan Cleanup on Failed DB Insert", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDeleteB2File.mockResolvedValue({ deleted: true });
  });

  it("deletes uploaded B2 image if DB transaction fails", async () => {
    mockUploadImage.mockResolvedValueOnce({
      key: "qmeet/statuses/u1/img.webp",
      url: "https://s3.us-west-004.backblazeb2.com/qmeet-media/qmeet/statuses/u1/img.webp",
      sizeBytes: 123,
    });
    mockWithTransaction.mockRejectedValueOnce(new Error("DB insert failed"));

    await expect(
      createImageStatus("u1", {
        fileBuffer: Buffer.from("abc"),
        fileName: "a.png",
        mimeType: "image/png",
        caption: "Hello",
      })
    ).rejects.toThrow("DB insert failed");

    expect(mockDeleteB2File).toHaveBeenCalledWith("qmeet/statuses/u1/img.webp");
  });

  it("deletes uploaded B2 video and audio if DB transaction fails", async () => {
    mockWithTransaction.mockRejectedValueOnce(new Error("Daily limit"));
    await expect(
      createVideoStatus("u1", {
        uploadToken: "token-1234567890",
        publicId: "qmeet/statuses/u1/vid-1.mp4",
        secureUrl:
          "https://s3.us-west-004.backblazeb2.com/qmeet-media/qmeet/statuses/u1/vid-1.mp4",
        bytes: 1024,
        durationSeconds: 10,
        width: 720,
        height: 1280,
        mimeType: "video/mp4",
        caption: "Video",
      })
    ).rejects.toThrow("Daily limit");
    expect(mockDeleteB2File).toHaveBeenCalledWith(
      "qmeet/statuses/u1/vid-1.mp4"
    );

    mockWithTransaction.mockRejectedValueOnce(new Error("Daily limit"));
    await expect(
      createAudioStatus("u1", {
        uploadToken: "token-1234567890",
        publicId: "qmeet/statuses/u1/aud-1.mp3",
        secureUrl:
          "https://s3.us-west-004.backblazeb2.com/qmeet-media/qmeet/statuses/u1/aud-1.mp3",
        bytes: 1024,
        durationSeconds: 15,
        mimeType: "audio/mpeg",
        caption: "Audio",
      })
    ).rejects.toThrow("Daily limit");
    expect(mockDeleteB2File).toHaveBeenCalledWith(
      "qmeet/statuses/u1/aud-1.mp3"
    );
  });
});

describe("Hardening: Centralized Media Limits & listMyStatuses Pagination", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps video/audio limits identical across validation and service", () => {
    expect(SERVICE_VIDEO_BYTES).toBe(15 * 1024 * 1024);
    expect(VALIDATION_VIDEO_BYTES).toBe(SERVICE_VIDEO_BYTES);
    expect(SERVICE_VIDEO_SEC).toBe(60);
    expect(VALIDATION_VIDEO_SEC).toBe(SERVICE_VIDEO_SEC);

    expect(SERVICE_AUDIO_BYTES).toBe(3 * 1024 * 1024);
    expect(VALIDATION_AUDIO_BYTES).toBe(SERVICE_AUDIO_BYTES);
    expect(SERVICE_AUDIO_SEC).toBe(180);
    expect(VALIDATION_AUDIO_SEC).toBe(SERVICE_AUDIO_SEC);
  });

  it("paginates listMyStatuses with safe default limit 20 and clamps max 50", async () => {
    mockQuery.mockResolvedValueOnce({ rows: [] });
    const defaultRes = await listMyStatuses("u1");
    expect(defaultRes.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 0,
      totalPages: 1,
    });
    expect(mockQuery.mock.calls[0][1]).toEqual(["u1", 20, 0]);

    mockQuery.mockResolvedValueOnce({ rows: [] });
    const clampedRes = await listMyStatuses("u1", { page: 2, limit: 200 });
    expect(clampedRes.pagination.limit).toBe(50);
    expect(mockQuery.mock.calls[1][1]).toEqual(["u1", 50, 50]);
  });
});
