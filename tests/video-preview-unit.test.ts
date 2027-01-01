import { beforeEach, describe, expect, it, vi } from "vitest";

const mockQuery = vi.fn(async () => ({ rows: [] as unknown[] }));
const mockGetSignedUploadUrl = vi.fn();
const mockGetPublicFileUrl = vi.fn();
const mockGetWorkerFileUrl = vi.fn();
const mockDeleteB2File = vi.fn();
const mockIsB2Configured = vi.fn();
const mockIsValidB2MediaUrl = vi.fn();

vi.mock("../src/config/database", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  withTransaction: vi.fn(
    async (fn: (client: { query: typeof mockQuery }) => Promise<unknown>) =>
      fn({ query: (...args: unknown[]) => mockQuery(...args) })
  ),
}));

vi.mock("../src/services/b2", () => ({
  isB2Configured: () => mockIsB2Configured(),
  isValidB2MediaUrl: (...args: unknown[]) => mockIsValidB2MediaUrl(...args),
  getSignedUploadUrl: (...args: unknown[]) => mockGetSignedUploadUrl(...args),
  getSignedDownloadUrl: vi.fn(),
  getPublicFileUrl: (...args: unknown[]) => mockGetPublicFileUrl(...args),
  getWorkerFileUrl: (...args: unknown[]) => mockGetWorkerFileUrl(...args),
  deleteFile: (...args: unknown[]) => mockDeleteB2File(...args),
  uploadImage: vi.fn(),
  uploadVideo: vi.fn(),
  uploadAudio: vi.fn(),
}));

vi.mock("../src/modules/statuses/hashtags.helper", () => ({
  syncStatusHashtags: vi.fn(async () => undefined),
}));

vi.mock("../src/sockets/io", () => ({
  getSocketIO: () => null,
}));

vi.mock("../src/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config")>();
  return {
    ...actual,
    config: {
      ...actual.config,
      jwt: { ...actual.config.jwt, secret: "unit-test-jwt-secret-1234567890" },
      cloudinary: {
        cloudName: "demo",
        apiKey: "key",
        apiSecret: "secret",
      },
    },
  };
});

import {
  authorizeVideoStatusUpload,
  createVideoStatus,
  deleteOwnStatus,
  mapAndSignStatusRow,
  MAX_STATUS_VIDEO_PREVIEW_BYTES,
} from "../src/modules/statuses/statuses.service";

describe("Cross-device video status preview thumbnails", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsB2Configured.mockReturnValue(true);
    mockIsValidB2MediaUrl.mockReturnValue(true);
    mockGetPublicFileUrl.mockImplementation(
      (key: string) => `https://s3.eu-central-003.backblazeb2.com/qmeet-media/${key}`
    );
    mockGetWorkerFileUrl.mockImplementation(
      (key: string) => `https://qmeet-media.tfshorifulislam.workers.dev/${key}`
    );
    mockGetSignedUploadUrl.mockImplementation(
      async (key: string) =>
        `https://s3.eu-central-003.backblazeb2.com/qmeet-media/${key}?X-Amz-Signature=sig`
    );
    mockDeleteB2File.mockResolvedValue({ deleted: true });
  });

  it("authorizes direct B2 WebP preview upload alongside video when previewByteSize is provided", async () => {
    const auth = await authorizeVideoStatusUpload("user-a", {
      fileName: "clip.mp4",
      mimeType: "video/mp4",
      byteSize: 2_000_000,
      durationSeconds: 12,
      previewByteSize: 32_000,
    });

    expect(auth.preview).toBeDefined();
    expect(auth.preview?.contentType).toBe("image/webp");
    expect(auth.preview?.objectKey).toMatch(/^qmeet\/statuses\/user-a\/.+-preview\.webp$/);
    expect(auth.preview?.maxBytes).toBe(32_000);
    expect(mockGetSignedUploadUrl).toHaveBeenCalledWith(
      auth.preview!.objectKey,
      "image/webp",
      { expiresInSeconds: 900 }
    );
  });

  it("rejects oversized previewByteSize", async () => {
    await expect(
      authorizeVideoStatusUpload("user-a", {
        fileName: "clip.mp4",
        mimeType: "video/mp4",
        byteSize: 2_000_000,
        durationSeconds: 12,
        previewByteSize: MAX_STATUS_VIDEO_PREVIEW_BYTES + 1,
      })
    ).rejects.toMatchObject({ code: "STATUS_VIDEO_PREVIEW_TOO_LARGE" });
  });

  it("omits preview auth when client does not send previewByteSize", async () => {
    const auth = await authorizeVideoStatusUpload("user-a", {
      fileName: "clip.mp4",
      mimeType: "video/mp4",
      byteSize: 2_000_000,
      durationSeconds: 12,
    });
    expect(auth.preview).toBeUndefined();
    expect(mockGetSignedUploadUrl).toHaveBeenCalledTimes(1);
  });

  it("prevents user B from attaching user A's preview object or mismatched key", async () => {
    const authA = await authorizeVideoStatusUpload("user-a", {
      fileName: "clip.mp4",
      mimeType: "video/mp4",
      byteSize: 2_000_000,
      durationSeconds: 12,
      previewByteSize: 30_000,
    });
    const authB = await authorizeVideoStatusUpload("user-b", {
      fileName: "other.mp4",
      mimeType: "video/mp4",
      byteSize: 2_000_000,
      durationSeconds: 12,
      previewByteSize: 30_000,
    });

    await expect(
      createVideoStatus("user-b", {
        uploadToken: authB.uploadToken,
        publicId: `qmeet/statuses/user-b/${authB.publicId}`,
        secureUrl: authB.publicUrl,
        bytes: 1_500_000,
        durationSeconds: 12,
        width: 720,
        height: 1280,
        mimeType: "video/mp4",
        caption: "Attempted spoof",
        previewPublicId: authA.preview!.objectKey,
        previewUploadToken: authA.preview!.uploadToken,
      })
    ).rejects.toMatchObject({ code: "INVALID_VIDEO_PREVIEW_TOKEN" });

    // Also reject replaying a video uploadToken as a previewUploadToken
    await expect(
      createVideoStatus("user-b", {
        uploadToken: authB.uploadToken,
        publicId: `qmeet/statuses/user-b/${authB.publicId}`,
        secureUrl: authB.publicUrl,
        bytes: 1_500_000,
        durationSeconds: 12,
        width: 720,
        height: 1280,
        mimeType: "video/mp4",
        caption: "Attempted token replay",
        previewPublicId: authB.preview!.objectKey,
        previewUploadToken: authB.uploadToken,
      })
    ).rejects.toMatchObject({ code: "INVALID_VIDEO_PREVIEW_TOKEN" });
  });

  it("signs Worker CDN videoPreviewUrl and deletes preview object on status deletion", async () => {
    const signed = await mapAndSignStatusRow({
      id: "status-1",
      user_id: "user-a",
      type: "video",
      text_content: "Demo video",
      background_color: null,
      image_public_id: null,
      image_url: null,
      image_mime_type: null,
      image_byte_size: null,
      video_public_id: "qmeet/statuses/user-a/vid1.mp4",
      video_preview_public_id: "qmeet/statuses/user-a/vid1-preview.webp",
      video_url:
        "https://s3.eu-central-003.backblazeb2.com/qmeet-media/qmeet/statuses/user-a/vid1.mp4",
      video_mime_type: "video/mp4",
      video_byte_size: 1_500_000,
      video_duration_seconds: 12,
      video_width: 720,
      video_height: 1280,
      visibility: "public",
      expires_at: null,
      created_at: new Date("2026-12-26T00:00:00.000Z"),
      author_name: "Alice",
      author_username: "alice",
      author_avatar_url: null,
    });

    expect(signed.videoPreviewUrl).toMatch(
      /^https:\/\/qmeet-media\.tfshorifulislam\.workers\.dev\/qmeet\/statuses\/user-a\/vid1-preview\.webp\?token=/
    );
    expect(signed.videoUrl).toMatch(
      /^https:\/\/qmeet-media\.tfshorifulislam\.workers\.dev\/qmeet\/statuses\/user-a\/vid1\.mp4\?token=/
    );

    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: "status-1",
            user_id: "user-a",
            image_public_id: null,
            video_public_id: "qmeet/statuses/user-a/vid1.mp4",
            video_preview_public_id: "qmeet/statuses/user-a/vid1-preview.webp",
            audio_public_id: null,
            deleted_at: null,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    await deleteOwnStatus("status-1", "user-a");
    expect(mockDeleteB2File).toHaveBeenCalledWith(
      "qmeet/statuses/user-a/vid1.mp4"
    );
    expect(mockDeleteB2File).toHaveBeenCalledWith(
      "qmeet/statuses/user-a/vid1-preview.webp"
    );
  });

  it("executes a valid single-VALUES INSERT into user_statuses when creating a video status", async () => {
    const auth = await authorizeVideoStatusUpload("user-a", {
      fileName: "clip.mp4",
      mimeType: "video/mp4",
      byteSize: 1_500_000,
      durationSeconds: 10,
      previewByteSize: 15_000,
    });

    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: "user-a" }] }) // SELECT id FROM users FOR UPDATE
      .mockResolvedValueOnce({ rows: [{ count: 0 }] }) // daily limit count
      .mockResolvedValueOnce({ rows: [{ id: "status-new" }] }) // INSERT INTO user_statuses
      .mockResolvedValueOnce({ rows: [] }) // UPDATE users SET recent_post_timestamps
      .mockResolvedValueOnce({
        rows: [
          {
            id: "status-new",
            user_id: "user-a",
            type: "video",
            text_content: "Clean SQL",
            background_color: null,
            image_public_id: null,
            image_url: null,
            image_mime_type: null,
            image_byte_size: null,
            video_public_id: `qmeet/statuses/user-a/${auth.publicId}`,
            video_preview_public_id: auth.preview!.objectKey,
            video_url: auth.publicUrl,
            video_mime_type: "video/mp4",
            video_byte_size: 1_200_000,
            video_duration_seconds: 10,
            video_width: 720,
            video_height: 1280,
            visibility: "public",
            expires_at: null,
            created_at: new Date("2026-12-26T00:00:00.000Z"),
            author_name: "Alice",
            author_username: "alice",
            author_avatar_url: null,
          },
        ],
      });

    const created = await createVideoStatus("user-a", {
      uploadToken: auth.uploadToken,
      publicId: `qmeet/statuses/user-a/${auth.publicId}`,
      secureUrl: auth.publicUrl,
      bytes: 1_200_000,
      durationSeconds: 10,
      width: 720,
      height: 1280,
      mimeType: "video/mp4",
      caption: "Clean SQL",
      previewPublicId: auth.preview!.objectKey,
      previewUploadToken: auth.preview!.uploadToken,
    });

    const insertCall = mockQuery.mock.calls.find(
      (call) => typeof call[0] === "string" && call[0].includes("INSERT INTO user_statuses")
    );
    expect(insertCall).toBeDefined();
    const sql = String(insertCall![0]);
    expect(sql.match(/\bVALUES\b/gi)?.length).toBe(1);
    expect(sql.match(/\bexpires_at\b/gi)?.length).toBe(1);
    expect(created.videoPreviewUrl).toContain(auth.preview!.objectKey);
  });
});
