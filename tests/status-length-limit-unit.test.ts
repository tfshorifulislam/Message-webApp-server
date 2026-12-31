import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config/database", () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
}));

vi.mock("../src/sockets/io", () => ({
  getSocketIO: () => null,
}));

import {
  createPostCommentSchema,
  MAX_COMMENT_CONTENT_LENGTH,
} from "../src/modules/comments/comments.validation";
import {
  createAudioStatusSchema,
  createTextStatusSchema,
  createVideoStatusSchema,
  editStatusCaptionSchema,
  MAX_STATUS_CAPTION_LENGTH,
  MAX_TEXT_STATUS_LENGTH,
  uploadImageStatusQuerySchema,
} from "../src/modules/statuses/statuses.validation";
import { createTextStatus } from "../src/modules/statuses/statuses.service";

describe("Post (500), Media Optional Caption, and Comment (300) limits", () => {
  it("uses 500 for text/caption and 300 for comments/replies", () => {
    expect(MAX_TEXT_STATUS_LENGTH).toBe(500);
    expect(MAX_STATUS_CAPTION_LENGTH).toBe(500);
    expect(MAX_COMMENT_CONTENT_LENGTH).toBe(300);
  });

  it("accepts 500 trimmed chars, rejects 501 chars, and rejects empty/whitespace text", async () => {
    const exact500 = "a".repeat(500);
    const exact500WithSpaces = `  ${exact500}  `;
    const over501 = "a".repeat(501);
    const validSpaceId = "11111111-1111-4111-8111-111111111111";

    expect(
      createTextStatusSchema.safeParse({ textContent: exact500 }).success
    ).toBe(true);
    expect(
      createTextStatusSchema.safeParse({ textContent: exact500WithSpaces }).success
    ).toBe(true);
    expect(
      createTextStatusSchema.safeParse({ textContent: over501 }).success
    ).toBe(false);

    // Space post: 500 accepted, 501 rejected
    expect(
      createTextStatusSchema.safeParse({ textContent: exact500, spaceId: validSpaceId }).success
    ).toBe(true);
    expect(
      createTextStatusSchema.safeParse({ textContent: over501, spaceId: validSpaceId }).success
    ).toBe(false);

    // Empty and whitespace-only text posts rejected
    expect(createTextStatusSchema.safeParse({ textContent: "" }).success).toBe(false);
    expect(createTextStatusSchema.safeParse({ textContent: "   \n\t " }).success).toBe(false);

    await expect(
      createTextStatus("user-1", { textContent: over501 })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: "TEXT_STATUS_TOO_LONG",
      message: "Text Status cannot exceed 500 characters",
    });

    await expect(
      createTextStatus("user-1", { textContent: "   " })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: "EMPTY_STATUS_TEXT",
    });
  });

  it("allows media-only posts and enforces 500-char optional captions on image, video, audio, and edit", () => {
    const exact500 = "b".repeat(500);
    const over501 = "b".repeat(501);

    // Image-only + optional 500 caption + reject 501
    expect(uploadImageStatusQuerySchema.safeParse({}).success).toBe(true);
    expect(uploadImageStatusQuerySchema.safeParse({ caption: "" }).success).toBe(true);
    expect(uploadImageStatusQuerySchema.safeParse({ caption: exact500 }).success).toBe(true);
    expect(uploadImageStatusQuerySchema.safeParse({ caption: over501 }).success).toBe(false);

    // Video-only + optional 500 caption + reject 501
    const videoBase = {
      uploadToken: "token-1234567890",
      publicId: "qmeet/statuses/u/v.mp4",
      secureUrl: "https://s3.eu-central-003.backblazeb2.com/qmeet-media/v.mp4",
      bytes: 1024,
      durationSeconds: 5,
      width: 720,
      height: 1280,
      mimeType: "video/mp4",
    };
    expect(createVideoStatusSchema.safeParse(videoBase).success).toBe(true);
    expect(createVideoStatusSchema.safeParse({ ...videoBase, caption: null }).success).toBe(true);
    expect(createVideoStatusSchema.safeParse({ ...videoBase, caption: exact500 }).success).toBe(true);
    expect(createVideoStatusSchema.safeParse({ ...videoBase, caption: over501 }).success).toBe(false);

    // Audio-only + optional 500 caption + reject 501
    const audioBase = {
      uploadToken: "token-1234567890",
      publicId: "qmeet/statuses/u/a.m4a",
      secureUrl: "https://s3.eu-central-003.backblazeb2.com/qmeet-media/a.m4a",
      bytes: 1024,
      durationSeconds: 5,
      mimeType: "audio/mp4",
    };
    expect(createAudioStatusSchema.safeParse(audioBase).success).toBe(true);
    expect(createAudioStatusSchema.safeParse({ ...audioBase, caption: null }).success).toBe(true);
    expect(createAudioStatusSchema.safeParse({ ...audioBase, caption: exact500 }).success).toBe(true);
    expect(createAudioStatusSchema.safeParse({ ...audioBase, caption: over501 }).success).toBe(false);

    // Edit caption / textContent
    expect(editStatusCaptionSchema.safeParse({ caption: exact500 }).success).toBe(true);
    expect(editStatusCaptionSchema.safeParse({ caption: over501 }).success).toBe(false);
    expect(editStatusCaptionSchema.safeParse({ textContent: exact500 }).success).toBe(true);
    expect(editStatusCaptionSchema.safeParse({ textContent: over501 }).success).toBe(false);
  });

  it("accepts 300 chars and rejects 301 chars on comments and replies", () => {
    const exact300 = "c".repeat(300);
    const over301 = "c".repeat(301);
    const parentId = "22222222-2222-4222-8222-222222222222";

    expect(createPostCommentSchema.safeParse({ content: exact300 }).success).toBe(true);
    expect(createPostCommentSchema.safeParse({ content: over301 }).success).toBe(false);
    expect(
      createPostCommentSchema.safeParse({ content: exact300, parentCommentId: parentId }).success
    ).toBe(true);
    expect(
      createPostCommentSchema.safeParse({ content: over301, parentCommentId: parentId }).success
    ).toBe(false);
  });
});
