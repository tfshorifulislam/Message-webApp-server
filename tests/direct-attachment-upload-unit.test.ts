import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Readable } from "stream";

const hoisted = vi.hoisted(() => ({
  allowed: new Set<string>(),
  attachmentRow: null as Record<string, unknown> | null,
}));

vi.mock("../src/modules/conversations/conversations.service", () => ({
  assertConversationParticipant: vi.fn(async (convId: string, userId: string) => {
    if (!hoisted.allowed.has(`${convId}:${userId}`)) {
      const { AppError } = await import("../src/utils/app-error");
      throw new AppError("Not a participant of this conversation", 403, "FORBIDDEN");
    }
  }),
  isPrivateConversationBlocked: vi.fn(async () => false),
}));

vi.mock("../src/config/database", () => ({
  query: vi.fn(async () => ({ rows: hoisted.attachmentRow ? [hoisted.attachmentRow] : [] })),
  withTransaction: vi.fn(async (fn: (client: unknown) => Promise<unknown>) => fn({})),
}));

const CONV_ID = "11111111-1111-4111-8111-111111111111";
const SENDER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_ID = "33333333-3333-4333-8333-333333333333";
const CLOUD_NAME = "test-cloud";

let service: typeof import("../src/modules/messages/messages.service");
let cloudinary: typeof import("../src/modules/messages/cloudinary.service");
let validation: typeof import("../src/modules/messages/messages.validation");
let errorMiddleware: typeof import("../src/middleware/error.middleware");

beforeAll(async () => {
  vi.stubEnv("DATABASE_URL", "postgresql://user:pass@localhost:5432/callink_test");
  vi.stubEnv("JWT_SECRET", "test-jwt-secret-for-direct-attachments");
  vi.stubEnv("GOOGLE_CLIENT_ID", "test-client-id");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-client-secret");
  vi.stubEnv("CLOUDINARY_CLOUD_NAME", CLOUD_NAME);
  vi.stubEnv("CLOUDINARY_API_KEY", "test-api-key");
  vi.stubEnv("CLOUDINARY_API_SECRET", "test-api-secret");

  service = await import("../src/modules/messages/messages.service");
  cloudinary = await import("../src/modules/messages/cloudinary.service");
  validation = await import("../src/modules/messages/messages.validation");
  errorMiddleware = await import("../src/middleware/error.middleware");

  hoisted.allowed.add(`${CONV_ID}:${SENDER_ID}`);
});

afterAll(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("direct-to-Cloudinary attachment uploads", () => {
  it("caps uploads at the Cloudinary Free raw limit of 10 MB", () => {
    expect(cloudinary.MAX_DIRECT_ATTACHMENT_BYTES).toBe(10_000_000);
    expect(
      validation.authorizeDirectAttachmentSchema.safeParse({
        fileName: "clip.mp4",
        mimeType: "application/octet-stream",
        byteSize: 10_000_001,
      }).success
    ).toBe(false);
    expect(
      validation.authorizeDirectAttachmentSchema.safeParse({
        fileName: "clip.mp4",
        mimeType: "application/octet-stream",
        byteSize: 10_000_000,
      }).success
    ).toBe(true);
  });

  it("rejects non-participants and oversized/blocked declarations at authorize", async () => {
    await expect(
      service.authorizeDirectAttachmentUpload(CONV_ID, OTHER_ID, {
        fileName: "clip.mp4",
        mimeType: "application/octet-stream",
        byteSize: 1024,
      })
    ).rejects.toMatchObject({ statusCode: 403 });

    await expect(
      service.authorizeDirectAttachmentUpload(CONV_ID, SENDER_ID, {
        fileName: "clip.mp4",
        mimeType: "application/octet-stream",
        byteSize: 10_000_001,
      })
    ).rejects.toMatchObject({ statusCode: 413, code: "ATTACHMENT_TOO_LARGE" });

    await expect(
      service.authorizeDirectAttachmentUpload(CONV_ID, SENDER_ID, {
        fileName: "evil.html",
        mimeType: "text/html",
        byteSize: 1024,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "UNSUPPORTED_ATTACHMENT_TYPE" });
  });

  it("authorizes a raw authenticated upload and finalizes into an attachmentToken", async () => {
    const auth = await service.authorizeDirectAttachmentUpload(CONV_ID, SENDER_ID, {
      fileName: "clip.mp4",
      mimeType: "application/octet-stream",
      byteSize: 5_000_000,
    });

    expect(auth.uploadUrl).toBe(
      `https://api.cloudinary.com/v1_1/${CLOUD_NAME}/raw/upload`
    );
    expect(auth.deliveryType).toBe("authenticated");
    expect(auth.folder).toBe(`callink/attachments/${CONV_ID}`);
    expect(auth.maxBytes).toBe(5_000_000);

    const tokenPayload = cloudinary.verifySignedDirectAttachmentToken(
      auth.uploadToken,
      CONV_ID,
      SENDER_ID
    );
    expect(tokenPayload.publicId).toBe(auth.publicId);
    expect(tokenPayload.maxBytes).toBe(5_000_000);

    const finalized = await service.finalizeDirectAttachmentUpload(CONV_ID, SENDER_ID, {
      uploadToken: auth.uploadToken,
      publicId: `${auth.folder}/${auth.publicId}`,
      secureUrl: `https://res.cloudinary.com/${CLOUD_NAME}/raw/upload/v1/${auth.folder}/${auth.publicId}`,
      bytes: 5_000_000,
      fileName: "clip.mp4",
      mimeType: "application/octet-stream",
    });

    expect(finalized.byteSize).toBe(5_000_000);
    expect(finalized.fileName).toBe("clip.mp4");

    // The minted token must work with the pre-existing sendMessage flow.
    const verified = cloudinary.verifyAttachmentUploadToken(
      finalized.attachmentToken,
      CONV_ID,
      SENDER_ID
    );
    expect(verified.cloudinaryResourceType).toBe("raw");
    expect(verified.cloudinaryPublicId).toBe(`${auth.folder}/${auth.publicId}`);
    expect(verified.mimeType).toBe("application/octet-stream");
    expect(verified.byteSize).toBe(5_000_000);
  });

  it("rejects tampered tokens, wrong sender, mismatched publicId/URL/MIME/size at finalize", async () => {
    const auth = await service.authorizeDirectAttachmentUpload(CONV_ID, SENDER_ID, {
      fileName: "clip.mp4",
      mimeType: "application/octet-stream",
      byteSize: 5_000_000,
    });
    const goodUrl = `https://res.cloudinary.com/${CLOUD_NAME}/raw/upload/v1/${auth.folder}/${auth.publicId}`;
    const base = {
      uploadToken: auth.uploadToken,
      publicId: `${auth.folder}/${auth.publicId}`,
      secureUrl: goodUrl,
      bytes: 5_000_000,
      fileName: "clip.mp4",
      mimeType: "application/octet-stream",
    };

    await expect(
      service.finalizeDirectAttachmentUpload(CONV_ID, SENDER_ID, {
        ...base,
        uploadToken: `${auth.uploadToken}x`,
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    await expect(
      service.finalizeDirectAttachmentUpload(CONV_ID, OTHER_ID, base)
    ).rejects.toMatchObject({ statusCode: 403 });

    await expect(
      service.finalizeDirectAttachmentUpload(CONV_ID, SENDER_ID, {
        ...base,
        publicId: `${auth.folder}/someone-elses-id`,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_ATTACHMENT_UPLOAD_TOKEN" });

    await expect(
      service.finalizeDirectAttachmentUpload(CONV_ID, SENDER_ID, {
        ...base,
        secureUrl: `https://res.cloudinary.com/other-cloud/raw/upload/v1/${auth.folder}/${auth.publicId}`,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_ATTACHMENT_URL" });

    await expect(
      service.finalizeDirectAttachmentUpload(CONV_ID, SENDER_ID, {
        ...base,
        secureUrl: `https://res.cloudinary.com/${CLOUD_NAME}/video/upload/v1/${auth.folder}/${auth.publicId}`,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_ATTACHMENT_URL" });

    await expect(
      service.finalizeDirectAttachmentUpload(CONV_ID, SENDER_ID, {
        ...base,
        mimeType: "video/mp4",
      })
    ).rejects.toMatchObject({ statusCode: 400 });

    await expect(
      service.finalizeDirectAttachmentUpload(CONV_ID, SENDER_ID, {
        ...base,
        bytes: 5_000_001,
      })
    ).rejects.toMatchObject({ statusCode: 400, code: "INVALID_ATTACHMENT_UPLOAD_TOKEN" });

    await expect(
      service.finalizeDirectAttachmentUpload(CONV_ID, SENDER_ID, {
        ...base,
        bytes: 10_000_001,
      })
    ).rejects.toMatchObject({ statusCode: 413, code: "ATTACHMENT_TOO_LARGE" });
  });
});

describe("attachment download streaming", () => {
  function mockRow(overrides: Record<string, unknown>) {
    return {
      id: "44444444-4444-4444-8444-444444444444",
      file_name: "clip.mp4",
      mime_type: "application/octet-stream",
      byte_size: 12,
      attachment_data: null,
      cloudinary_public_id: null,
      cloudinary_resource_type: null,
      deleted_at: null,
      is_hidden: false,
      history_cleared_at: null,
      message_created_at: new Date(),
      ...overrides,
    };
  }

  async function readAll(stream: Readable): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  it("streams Cloudinary bytes without buffering via fetchAttachmentFromCloudinary", async () => {
    hoisted.attachmentRow = mockRow({
      cloudinary_public_id: `${CONV_ID}/abc123`,
      cloudinary_resource_type: "raw",
    });
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response("hello-stream", {
          status: 200,
          headers: { "content-length": "12" },
        })
      );

    const attachment = await service.getAttachmentForUser(
      "44444444-4444-4444-8444-444444444444",
      SENDER_ID
    );
    expect(attachment.contentLength).toBe(12);
    expect(await readAll(attachment.body)).toBe("hello-stream");
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(String(fetchSpy.mock.calls[0][0])).toContain("/raw/download?");
  });

  it("streams DB-stored fallback bytes", async () => {
    hoisted.attachmentRow = mockRow({
      attachment_data: Buffer.from("db-fallback-bytes"),
      byte_size: 17,
    });

    const attachment = await service.getAttachmentForUser(
      "44444444-4444-4444-8444-444444444444",
      SENDER_ID
    );
    expect(attachment.contentLength).toBe(17);
    expect(await readAll(attachment.body)).toBe("db-fallback-bytes");
  });
});

describe("error middleware payload-too-large mapping", () => {
  function mockRes() {
    const res = {
      statusCode: 0,
      body: null as unknown,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: unknown) {
        this.body = payload;
        return this;
      },
    };
    return res;
  }

  it("maps body-parser entity.too.large to a JSON 413", () => {
    const res = mockRes();
    const err = Object.assign(new Error("request entity too large"), {
      type: "entity.too.large",
      status: 413,
    });
    errorMiddleware.errorHandler(err, {} as never, res as never, () => {});
    expect(res.statusCode).toBe(413);
    expect(res.body).toMatchObject({
      success: false,
      error: { code: "PAYLOAD_TOO_LARGE" },
    });
  });

  it("still maps AppError explicitly", async () => {
    const { AppError } = await import("../src/utils/app-error");
    const res = mockRes();
    errorMiddleware.errorHandler(
      new AppError("Attachment exceeds maximum size of 10 MB", 413, "ATTACHMENT_TOO_LARGE"),
      {} as never,
      res as never,
      () => {}
    );
    expect(res.statusCode).toBe(413);
    expect(res.body).toMatchObject({
      success: false,
      error: { code: "ATTACHMENT_TOO_LARGE" },
    });
  });
});
