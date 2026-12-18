import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockSend = vi.fn();
const mockGetSignedUrl = vi.fn();

vi.mock("@aws-sdk/client-s3", () => {
  return {
    S3Client: class MockS3Client {
      send = mockSend;
    },
    PutObjectCommand: class MockPutObjectCommand {
      input: unknown;
      constructor(input: unknown) {
        this.input = input;
      }
    },
    GetObjectCommand: class MockGetObjectCommand {
      input: unknown;
      constructor(input: unknown) {
        this.input = input;
      }
    },
    DeleteObjectCommand: class MockDeleteObjectCommand {
      input: unknown;
      constructor(input: unknown) {
        this.input = input;
      }
    },
  };
});

vi.mock("@aws-sdk/s3-request-presigner", () => ({
  getSignedUrl: (...args: unknown[]) => mockGetSignedUrl(...args),
}));

import {
  B2StorageError,
  deleteFile,
  downloadFile,
  getPublicFileUrl,
  getSignedDownloadUrl,
  isB2Configured,
  resetB2Client,
  uploadAudio,
  uploadImage,
  uploadVideo,
} from "../src/services/b2";

const ORIGINAL_ENV = { ...process.env };

describe("Backblaze B2 Storage Service (unit)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetB2Client();
    process.env.B2_KEY_ID = "test-key-id";
    process.env.B2_APPLICATION_KEY = "test-app-key";
    process.env.B2_BUCKET_NAME = "qmeet-media";
    process.env.B2_ENDPOINT = "s3.us-west-004.backblazeb2.com";
    process.env.B2_REGION = "us-west-004";
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("detects missing B2 configuration", () => {
    expect(isB2Configured()).toBe(true);
    delete process.env.B2_BUCKET_NAME;
    expect(isB2Configured()).toBe(false);
    expect(() => getPublicFileUrl("images/a.png")).toThrowError(B2StorageError);
  });

  it("uploads image, video, and audio with proper keys and URLs", async () => {
    mockSend.mockResolvedValue({ ETag: '"abc123"' });

    const img = await uploadImage({
      body: Buffer.from("img-bytes"),
      contentType: "image/png",
      folder: "avatars",
    });
    expect(img.key).toMatch(/^avatars\/[0-9a-f-]+\.png$/);
    expect(img.bucket).toBe("qmeet-media");
    expect(img.etag).toBe("abc123");
    expect(img.url).toBe(
      `https://s3.us-west-004.backblazeb2.com/qmeet-media/${img.key}`
    );

    const vid = await uploadVideo({
      body: Buffer.from("vid-bytes"),
      contentType: "video/mp4",
      key: "reels/clip.mp4",
    });
    expect(vid.key).toBe("reels/clip.mp4");
    expect(vid.sizeBytes).toBe(9);

    const aud = await uploadAudio({
      body: Buffer.from("aud-bytes"),
      contentType: "audio/mpeg",
    });
    expect(aud.key).toMatch(/^audios\/[0-9a-f-]+\.mp3$/);
  });

  it("rejects empty files and mismatched content types", async () => {
    await expect(
      uploadImage({ body: Buffer.alloc(0), contentType: "image/png" })
    ).rejects.toMatchObject({ code: "B2_EMPTY_FILE" });

    await expect(
      uploadImage({ body: Buffer.from("x"), contentType: "video/mp4" })
    ).rejects.toMatchObject({ code: "B2_INVALID_CONTENT_TYPE" });
  });

  it("downloads and deletes files", async () => {
    mockSend.mockResolvedValueOnce({
      ContentType: "image/jpeg",
      ContentLength: 5,
      ETag: '"etag-1"',
      Body: {
        transformToByteArray: async () => new Uint8Array([1, 2, 3, 4, 5]),
      },
    });

    const downloaded = await downloadFile("/images/photo.jpg");
    expect(downloaded.key).toBe("images/photo.jpg");
    expect(downloaded.body).toEqual(Buffer.from([1, 2, 3, 4, 5]));
    expect(downloaded.contentType).toBe("image/jpeg");

    mockSend.mockResolvedValueOnce({});
    const deleted = await deleteFile("images/photo.jpg");
    expect(deleted).toEqual({
      key: "images/photo.jpg",
      bucket: "qmeet-media",
      deleted: true,
    });
  });

  it("generates signed download URLs and validates expiry", async () => {
    mockGetSignedUrl.mockResolvedValueOnce("https://signed.example.com/file");
    const url = await getSignedDownloadUrl("images/photo.jpg", {
      expiresInSeconds: 600,
    });
    expect(url).toBe("https://signed.example.com/file");
    expect(mockGetSignedUrl).toHaveBeenCalledTimes(1);

    await expect(
      getSignedDownloadUrl("images/photo.jpg", { expiresInSeconds: 0 })
    ).rejects.toMatchObject({ code: "B2_INVALID_EXPIRY" });
  });
});
