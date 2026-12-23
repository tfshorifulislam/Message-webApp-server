import { describe, expect, it, vi } from "vitest";

vi.mock("../src/config/database", () => ({
  query: vi.fn(),
  withTransaction: vi.fn(),
}));

vi.mock("../src/sockets/io", () => ({
  getSocketIO: () => null,
}));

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

describe("Status 300-character maximum (unit)", () => {
  it("uses 300 as maximum for both text and caption schemas", () => {
    expect(MAX_TEXT_STATUS_LENGTH).toBe(300);
    expect(MAX_STATUS_CAPTION_LENGTH).toBe(300);
  });

  it("accepts 300 trimmed chars and rejects 301 chars on text status creation", async () => {
    const exact300 = "a".repeat(300);
    const exact300WithSpaces = `  ${exact300}  `;
    const over301 = "a".repeat(301);

    expect(
      createTextStatusSchema.safeParse({ textContent: exact300 }).success
    ).toBe(true);
    expect(
      createTextStatusSchema.safeParse({ textContent: exact300WithSpaces })
        .success
    ).toBe(true);
    expect(
      createTextStatusSchema.safeParse({ textContent: over301 }).success
    ).toBe(false);

    await expect(
      createTextStatus("user-1", { textContent: over301 })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: "TEXT_STATUS_TOO_LONG",
      message: "Text Status cannot exceed 300 characters",
    });
  });

  it("accepts 300 chars and rejects 301 chars on image, video, audio, and edit captions", () => {
    const exact300 = "b".repeat(300);
    const over301 = "b".repeat(301);
    const validUuid = "11111111-1111-4111-8111-111111111111";

    // Image caption
    expect(
      uploadImageStatusQuerySchema.safeParse({ caption: exact300 }).success
    ).toBe(true);
    expect(
      uploadImageStatusQuerySchema.safeParse({ caption: over301 }).success
    ).toBe(false);

    // Video caption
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
    expect(
      createVideoStatusSchema.safeParse({ ...videoBase, caption: exact300 })
        .success
    ).toBe(true);
    expect(
      createVideoStatusSchema.safeParse({ ...videoBase, caption: over301 })
        .success
    ).toBe(false);

    // Audio caption
    const audioBase = {
      uploadToken: "token-1234567890",
      publicId: "qmeet/statuses/u/a.m4a",
      secureUrl: "https://s3.eu-central-003.backblazeb2.com/qmeet-media/a.m4a",
      bytes: 1024,
      durationSeconds: 5,
      mimeType: "audio/mp4",
    };
    expect(
      createAudioStatusSchema.safeParse({ ...audioBase, caption: exact300 })
        .success
    ).toBe(true);
    expect(
      createAudioStatusSchema.safeParse({ ...audioBase, caption: over301 })
        .success
    ).toBe(false);

    // Edit caption / textContent
    expect(
      editStatusCaptionSchema.safeParse({ caption: exact300 }).success
    ).toBe(true);
    expect(
      editStatusCaptionSchema.safeParse({ caption: over301 }).success
    ).toBe(false);
    expect(
      editStatusCaptionSchema.safeParse({ textContent: exact300 }).success
    ).toBe(true);
    expect(
      editStatusCaptionSchema.safeParse({ textContent: over301 }).success
    ).toBe(false);
    expect(validUuid.length).toBe(36);
  });
});
