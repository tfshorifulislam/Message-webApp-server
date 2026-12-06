import { describe, expect, it } from "vitest";
import {
  forwardMessageBodySchema,
  pinMessageBodySchema,
  reactionBodySchema,
} from "../src/modules/messages/messages.validation";
import {
  archiveConversationSchema,
  disappearingConversationSchema,
} from "../src/modules/conversations/conversations.validation";
import {
  reportUserSchema,
  updateUserSettingsSchema,
} from "../src/modules/users/users.validation";
import { normalizeAttachmentMimeType } from "../src/modules/messages/messages.service";

describe("Premium messaging validation and security", () => {
  it("validates emoji reactions, pinning, and forwarding targets", () => {
    expect(reactionBodySchema.parse({ emoji: "👍" }).emoji).toBe("👍");
    expect(() => reactionBodySchema.parse({ emoji: "" })).toThrow();

    expect(pinMessageBodySchema.parse({ pinned: true }).pinned).toBe(true);

    const uuid = "11111111-1111-4111-8111-111111111111";
    expect(
      forwardMessageBodySchema.parse({ conversationIds: [uuid] }).conversationIds
    ).toEqual([uuid]);
    expect(() =>
      forwardMessageBodySchema.parse({ conversationIds: [] })
    ).toThrow();
  });

  it("validates archive and disappearing message settings", () => {
    expect(archiveConversationSchema.parse({ archived: true }).archived).toBe(true);
    expect(
      disappearingConversationSchema.parse({ ttlSeconds: 86400 }).ttlSeconds
    ).toBe(86400);
    expect(
      disappearingConversationSchema.parse({ ttlSeconds: null }).ttlSeconds
    ).toBeNull();
    expect(() =>
      disappearingConversationSchema.parse({ ttlSeconds: 10 })
    ).toThrow();
  });

  it("validates privacy/notification settings and user reports", () => {
    expect(
      updateUserSettingsSchema.parse({ showLastSeen: false, soundsEnabled: true })
    ).toEqual({ showLastSeen: false, soundsEnabled: true });

    expect(
      reportUserSchema.parse({ reason: "Spam", details: "Sending links" })
    ).toEqual({ reason: "Spam", details: "Sending links" });
    expect(() => reportUserSchema.parse({ reason: "a" })).toThrow();
  });

  it("blocks dangerous executable/script attachment MIME types", () => {
    expect(normalizeAttachmentMimeType("image/png; charset=utf-8")).toBe("image/png");
    expect(() => normalizeAttachmentMimeType("application/x-msdownload")).toThrow();
    expect(() => normalizeAttachmentMimeType("text/html")).toThrow();
  });
});
