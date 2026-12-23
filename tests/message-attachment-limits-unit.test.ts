import { describe, expect, it } from "vitest";

import {
  assertAttachmentSizeWithinLimit,
  MAX_AUDIO_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_BYTES,
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_VIDEO_ATTACHMENT_BYTES,
  MAX_VOICE_MESSAGE_BYTES,
} from "../src/modules/messages/messages.service";

describe("Message Attachment & Voice Size Limits (unit)", () => {
  it("matches configured limits: Image 10MB, Video 25MB, Audio/Voice 10MB", () => {
    expect(MAX_IMAGE_ATTACHMENT_BYTES).toBe(10 * 1024 * 1024);
    expect(MAX_VIDEO_ATTACHMENT_BYTES).toBe(25 * 1024 * 1024);
    expect(MAX_AUDIO_ATTACHMENT_BYTES).toBe(10 * 1024 * 1024);
    expect(MAX_VOICE_MESSAGE_BYTES).toBe(10 * 1024 * 1024);
    expect(MAX_ATTACHMENT_BYTES).toBe(25 * 1024 * 1024);
  });

  it("enforces 10 MB limit for images", () => {
    expect(() =>
      assertAttachmentSizeWithinLimit(MAX_IMAGE_ATTACHMENT_BYTES, "image/jpeg")
    ).not.toThrow();
    expect(() =>
      assertAttachmentSizeWithinLimit(
        MAX_IMAGE_ATTACHMENT_BYTES + 1,
        "image/png"
      )
    ).toThrow(/Image exceeds maximum size of 10 MB/);
  });

  it("enforces 25 MB limit for videos", () => {
    expect(() =>
      assertAttachmentSizeWithinLimit(MAX_VIDEO_ATTACHMENT_BYTES, "video/mp4")
    ).not.toThrow();
    expect(() =>
      assertAttachmentSizeWithinLimit(
        MAX_VIDEO_ATTACHMENT_BYTES + 1,
        "video/mp4"
      )
    ).toThrow(/Video exceeds maximum size of 25 MB/);
  });

  it("enforces 10 MB limit for audio attachments", () => {
    expect(() =>
      assertAttachmentSizeWithinLimit(MAX_AUDIO_ATTACHMENT_BYTES, "audio/mpeg")
    ).not.toThrow();
    expect(() =>
      assertAttachmentSizeWithinLimit(
        MAX_AUDIO_ATTACHMENT_BYTES + 1,
        "audio/mp4"
      )
    ).toThrow(/Audio exceeds maximum size of 10 MB/);
  });

  it("allows E2EE .enc framing overhead up to 25 MB + 4KB and rejects larger", () => {
    expect(() =>
      assertAttachmentSizeWithinLimit(
        MAX_ATTACHMENT_BYTES + 64,
        "application/octet-stream",
        "video.mp4.enc"
      )
    ).not.toThrow();
    expect(() =>
      assertAttachmentSizeWithinLimit(
        MAX_ATTACHMENT_BYTES + 8192,
        "application/octet-stream",
        "video.mp4.enc"
      )
    ).toThrow(/Attachment exceeds maximum size of 25 MB/);
  });
});
