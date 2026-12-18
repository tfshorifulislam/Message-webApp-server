import { beforeEach, describe, expect, it, vi } from "vitest";

const mockQuery = vi.fn();
const mockGetSignedDownloadUrl = vi.fn();
const mockDeleteB2File = vi.fn();
const mockIsB2Configured = vi.fn();
const mockDeleteCloudinaryAsset = vi.fn();

vi.mock("../src/config/database", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  withTransaction: vi.fn(),
}));

vi.mock("../src/services/b2", () => ({
  isB2Configured: () => mockIsB2Configured(),
  getSignedDownloadUrl: (...args: unknown[]) =>
    mockGetSignedDownloadUrl(...args),
  deleteFile: (...args: unknown[]) => mockDeleteB2File(...args),
  uploadImage: vi.fn(),
}));

vi.mock("../src/modules/messages/cloudinary.service", () => ({
  deleteCloudinaryAsset: (...args: unknown[]) =>
    mockDeleteCloudinaryAsset(...args),
  isCloudinaryConfigured: () => true,
  uploadPublicImageToCloudinary: vi.fn(),
  createSignedAudioStatusUploadAuth: vi.fn(),
  createSignedVideoStatusUploadAuth: vi.fn(),
  verifySignedAudioStatusToken: vi.fn(),
  verifySignedVideoStatusToken: vi.fn(),
}));

vi.mock("../src/sockets/io", () => ({
  getSocketIO: () => null,
}));

import {
  deleteOwnStatus,
  getStatusImageData,
} from "../src/modules/statuses/statuses.service";

describe("Status B2 Integration (unit)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsB2Configured.mockReturnValue(true);
    mockDeleteCloudinaryAsset.mockResolvedValue(undefined);
  });

  it("generates a signed B2 download URL in getStatusImageData for B2-hosted images", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          type: "image",
          image_public_id: "callink/statuses/user-1/img.png",
          image_url:
            "https://s3.us-west-004.backblazeb2.com/qmeet-media/callink/statuses/user-1/img.png",
          image_mime_type: "image/png",
          image_data: null,
        },
      ],
    });
    mockGetSignedDownloadUrl.mockResolvedValueOnce(
      "https://s3.us-west-004.backblazeb2.com/qmeet-media/signed-url"
    );

    const res = await getStatusImageData("status-1");
    expect(mockGetSignedDownloadUrl).toHaveBeenCalledWith(
      "callink/statuses/user-1/img.png"
    );
    expect(res.redirectUrl).toBe(
      "https://s3.us-west-004.backblazeb2.com/qmeet-media/signed-url"
    );
    expect(res.mimeType).toBe("image/png");
  });

  it("preserves existing Cloudinary URLs unchanged in getStatusImageData", async () => {
    const cloudinaryUrl =
      "https://res.cloudinary.com/demo/image/upload/v1/sample.jpg";
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          type: "image",
          image_public_id: "sample",
          image_url: cloudinaryUrl,
          image_mime_type: "image/jpeg",
          image_data: null,
        },
      ],
    });

    const res = await getStatusImageData("status-2");
    expect(mockGetSignedDownloadUrl).not.toHaveBeenCalled();
    expect(res.redirectUrl).toBe(cloudinaryUrl);
  });

  it("deletes B2 object in deleteStatus when B2 is configured", async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: "status-1",
            user_id: "user-1",
            image_public_id: "callink/statuses/user-1/img.png",
            video_public_id: null,
            audio_public_id: null,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });
    mockDeleteB2File.mockResolvedValueOnce({ deleted: true });

    const res = await deleteOwnStatus("status-1", "user-1");
    expect(res).toEqual({ id: "status-1", deleted: true });
    expect(mockDeleteB2File).toHaveBeenCalledWith(
      "callink/statuses/user-1/img.png"
    );
    expect(mockDeleteCloudinaryAsset).not.toHaveBeenCalled();
  });

  it("falls back to deleteCloudinaryAsset when B2 deletion fails", async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: "status-2",
            user_id: "user-1",
            image_public_id: "legacy-cloudinary-id",
            video_public_id: null,
            audio_public_id: null,
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });
    mockDeleteB2File.mockRejectedValueOnce(new Error("B2 not found"));

    await deleteOwnStatus("status-2", "user-1");
    // Allow microtask queue to flush catch handler
    await new Promise((r) => setTimeout(r, 0));

    expect(mockDeleteB2File).toHaveBeenCalledWith("legacy-cloudinary-id");
    expect(mockDeleteCloudinaryAsset).toHaveBeenCalledWith(
      "legacy-cloudinary-id",
      "image",
      "upload"
    );
  });

  it("deletes video_public_id and audio_public_id from B2 in deleteOwnStatus", async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [
          {
            id: "status-3",
            user_id: "user-1",
            image_public_id: null,
            video_public_id: "callink/statuses/user-1/vid.mp4",
            audio_public_id: "callink/statuses/user-1/aud.mp3",
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [] });
    mockDeleteB2File.mockResolvedValue({ deleted: true });

    const res = await deleteOwnStatus("status-3", "user-1");
    expect(res).toEqual({ id: "status-3", deleted: true });
    expect(mockDeleteB2File).toHaveBeenCalledWith(
      "callink/statuses/user-1/vid.mp4"
    );
    expect(mockDeleteB2File).toHaveBeenCalledWith(
      "callink/statuses/user-1/aud.mp3"
    );
  });
});
