import crypto from "crypto";
import { config } from "../../config";
import { AppError } from "../../utils/app-error";

/**
 * Cloudinary Free plan caps `raw` uploads at 10 MB (vs 100 MB for `video`).
 * E2EE ciphertext must be uploaded as `raw` (a `video` upload would be
 * transcoded and corrupt the plaintext), so direct message-attachment
 * uploads are capped at this size. Keep the frontend message-video target
 * (`MAX_MESSAGE_VIDEO_BYTES` in videoCompression.ts) below this value.
 */
export const MAX_DIRECT_ATTACHMENT_BYTES = 10_000_000;

const CLOUDINARY_UPLOAD_TIMEOUT_MS = 30_000;
const CLOUDINARY_DESTROY_TIMEOUT_MS = 10_000;

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export type CloudinaryResourceType = "image" | "video" | "raw";

export interface CloudinaryUploadResult {
  publicId: string;
  secureUrl: string;
  resourceType: CloudinaryResourceType;
  bytes: number;
}

export function isCloudinaryConfigured(): boolean {
  return Boolean(
    config.cloudinary.cloudName &&
      config.cloudinary.apiKey &&
      config.cloudinary.apiSecret
  );
}

/**
 * Maps a MIME type to Cloudinary's resource_type.
 * Encrypted E2EE payloads use `application/octet-stream` -> `"raw"` so
 * Cloudinary stores exact ciphertext bytes without transcoding or compression.
 */
export function resolveCloudinaryResourceType(
  mimeType: string
): CloudinaryResourceType {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() || "";
  if (base.startsWith("image/")) return "image";
  if (base.startsWith("video/") || base.startsWith("audio/")) return "video";
  return "raw";
}

function signCloudinaryParams(
  params: Record<string, string | number>,
  apiSecret: string
): string {
  const toSign = Object.keys(params)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join("&");

  return crypto
    .createHash("sha1")
    .update(`${toSign}${apiSecret}`)
    .digest("hex");
}

export async function uploadAttachmentToCloudinary(input: {
  buffer: Buffer;
  fileName: string;
  mimeType: string;
  conversationId: string;
  attachmentKey: string;
}): Promise<CloudinaryUploadResult> {
  const { cloudName, apiKey, apiSecret } = config.cloudinary;
  if (!cloudName || !apiKey || !apiSecret) {
    throw new AppError(
      "Cloudinary storage is not configured on the server",
      500,
      "CLOUDINARY_NOT_CONFIGURED"
    );
  }

  const resourceType = resolveCloudinaryResourceType(input.mimeType);
  const timestamp = Math.floor(Date.now() / 1000);
  const folder = `callink/attachments/${input.conversationId}`;
  const publicId = input.attachmentKey;
  const deliveryType = "authenticated";

  const signature = signCloudinaryParams(
    {
      folder,
      public_id: publicId,
      timestamp,
      type: deliveryType,
    },
    apiSecret
  );

  const form = new FormData();
  const blob = new Blob([new Uint8Array(input.buffer)], {
    type: input.mimeType || "application/octet-stream",
  });
  // Cloudinary blocks raw uploads whose multipart filename ends in `.bin`
  // (e.g. E2EE `"encrypted.bin"`). Use an extensionless key for `raw` assets;
  // the real fileName is stored in PostgreSQL.
  const uploadFileName =
    resourceType === "raw"
      ? input.attachmentKey
      : input.fileName || input.attachmentKey;
  form.append("file", blob, uploadFileName);
  form.append("api_key", apiKey);
  form.append("timestamp", String(timestamp));
  form.append("signature", signature);
  form.append("folder", folder);
  form.append("public_id", publicId);
  form.append("type", deliveryType);

  const endpoint = `https://api.cloudinary.com/v1_1/${encodeURIComponent(
    cloudName
  )}/${resourceType}/upload`;

  const response = await fetchWithTimeout(
    endpoint,
    {
      method: "POST",
      body: form,
    },
    CLOUDINARY_UPLOAD_TIMEOUT_MS
  );

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new AppError(
      `Cloudinary upload failed (${response.status})${errText ? `: ${errText.slice(0, 160)}` : ""}`,
      502,
      "CLOUDINARY_UPLOAD_FAILED"
    );
  }

  const payload = (await response.json()) as {
    public_id?: string;
    secure_url?: string;
    resource_type?: string;
    bytes?: number;
  };

  if (!payload.public_id || !payload.secure_url) {
    throw new AppError(
      "Cloudinary returned an incomplete upload response",
      502,
      "CLOUDINARY_UPLOAD_FAILED"
    );
  }

  return {
    publicId: payload.public_id,
    secureUrl: payload.secure_url,
    resourceType,
    bytes: Number(payload.bytes ?? input.buffer.length),
  };
}

export async function openAttachmentFromCloudinary(input: {
  publicId: string;
  resourceType?: string | null;
}): Promise<Response> {
  const { cloudName, apiKey, apiSecret } = config.cloudinary;
  if (!cloudName || !apiKey || !apiSecret) {
    throw new AppError(
      "Cloudinary storage is not configured on the server",
      500,
      "CLOUDINARY_NOT_CONFIGURED"
    );
  }

  const resourceType: CloudinaryResourceType =
    input.resourceType === "image" ||
    input.resourceType === "video" ||
    input.resourceType === "raw"
      ? input.resourceType
      : "raw";

  const timestamp = Math.floor(Date.now() / 1000);
  const deliveryType = "authenticated";
  const signature = signCloudinaryParams(
    {
      public_id: input.publicId,
      timestamp,
      type: deliveryType,
    },
    apiSecret
  );

  const queryParams = new URLSearchParams({
    api_key: apiKey,
    public_id: input.publicId,
    timestamp: String(timestamp),
    type: deliveryType,
    signature,
  });

  const downloadUrl = `https://api.cloudinary.com/v1_1/${encodeURIComponent(
    cloudName
  )}/${resourceType}/download?${queryParams.toString()}`;

  const response = await fetch(downloadUrl);
  if (!response.ok) {
    // Drain the body so the connection can be reused/closed cleanly.
    await response.text().catch(() => "");
    throw new AppError(
      `Failed to retrieve attachment (${response.status})`,
      response.status === 404 ? 404 : 502,
      response.status === 404 ? "ATTACHMENT_NOT_FOUND" : "CLOUDINARY_DOWNLOAD_FAILED"
    );
  }

  return response;
}

export async function fetchAttachmentFromCloudinary(input: {
  publicId: string;
  resourceType?: string | null;
}): Promise<Buffer> {
  const response = await openAttachmentFromCloudinary(input);
  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

export interface SignedAttachmentTokenPayload {
  conversationId: string;
  senderId: string;
  fileName: string;
  mimeType: string;
  byteSize: number;
  cloudinaryPublicId: string;
  cloudinaryUrl: string;
  cloudinaryResourceType: CloudinaryResourceType;
  exp: number;
}

export function createAttachmentUploadToken(
  payload: Omit<SignedAttachmentTokenPayload, "exp">,
  ttlSeconds = 900
): string {
  const full: SignedAttachmentTokenPayload = {
    ...payload,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  };
  const encoded = Buffer.from(JSON.stringify(full), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", config.jwt.secret)
    .update(encoded)
    .digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyAttachmentUploadToken(
  token: string,
  expectedConversationId: string,
  expectedSenderId: string
): SignedAttachmentTokenPayload {
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new AppError("Invalid attachment token", 400, "INVALID_ATTACHMENT_TOKEN");
  }
  const [encoded, providedSig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", config.jwt.secret)
    .update(encoded)
    .digest("base64url");

  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");
  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    throw new AppError("Invalid attachment token", 400, "INVALID_ATTACHMENT_TOKEN");
  }

  let parsed: SignedAttachmentTokenPayload;
  try {
    parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8")
    ) as SignedAttachmentTokenPayload;
  } catch {
    throw new AppError("Invalid attachment token", 400, "INVALID_ATTACHMENT_TOKEN");
  }

  if (
    !parsed ||
    parsed.conversationId !== expectedConversationId ||
    parsed.senderId !== expectedSenderId ||
    typeof parsed.exp !== "number" ||
    parsed.exp < Math.floor(Date.now() / 1000)
  ) {
    throw new AppError(
      "Attachment upload token expired or does not match conversation",
      400,
      "INVALID_ATTACHMENT_TOKEN"
    );
  }

  return parsed;
}

export async function uploadPublicImageToCloudinary(input: {
  buffer: Buffer;
  fileName: string;
  mimeType: string;
  folder: string;
  publicId: string;
}): Promise<CloudinaryUploadResult> {
  const { cloudName, apiKey, apiSecret } = config.cloudinary;
  if (!cloudName || !apiKey || !apiSecret) {
    throw new AppError(
      "Cloudinary storage is not configured on the server",
      500,
      "CLOUDINARY_NOT_CONFIGURED"
    );
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const deliveryType = "upload";

  const signature = signCloudinaryParams(
    {
      folder: input.folder,
      public_id: input.publicId,
      timestamp,
      type: deliveryType,
    },
    apiSecret
  );

  const form = new FormData();
  const blob = new Blob([new Uint8Array(input.buffer)], {
    type: input.mimeType || "image/jpeg",
  });
  form.append("file", blob, input.fileName || input.publicId);
  form.append("api_key", apiKey);
  form.append("timestamp", String(timestamp));
  form.append("signature", signature);
  form.append("folder", input.folder);
  form.append("public_id", input.publicId);
  form.append("type", deliveryType);

  const endpoint = `https://api.cloudinary.com/v1_1/${encodeURIComponent(
    cloudName
  )}/image/upload`;

  const response = await fetchWithTimeout(
    endpoint,
    {
      method: "POST",
      body: form,
    },
    CLOUDINARY_UPLOAD_TIMEOUT_MS
  );

  if (!response.ok) {
    const errText = await response.text().catch(() => "");
    throw new AppError(
      `Cloudinary upload failed (${response.status})${errText ? `: ${errText.slice(0, 160)}` : ""}`,
      502,
      "CLOUDINARY_UPLOAD_FAILED"
    );
  }

  const payload = (await response.json()) as {
    public_id?: string;
    secure_url?: string;
    bytes?: number;
  };

  if (!payload.public_id || !payload.secure_url) {
    throw new AppError(
      "Cloudinary returned an incomplete upload response",
      502,
      "CLOUDINARY_UPLOAD_FAILED"
    );
  }

  return {
    publicId: payload.public_id,
    secureUrl: payload.secure_url,
    resourceType: "image",
    bytes: Number(payload.bytes ?? input.buffer.length),
  };
}

export async function deleteCloudinaryAsset(
  publicId: string,
  resourceType: CloudinaryResourceType = "image",
  deliveryType: "upload" | "authenticated" = "upload"
): Promise<void> {
  const { cloudName, apiKey, apiSecret } = config.cloudinary;
  if (!cloudName || !apiKey || !apiSecret || !publicId) return;

  try {
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = signCloudinaryParams(
      {
        invalidate: "true",
        public_id: publicId,
        timestamp,
        type: deliveryType,
      },
      apiSecret
    );

    const form = new FormData();
    form.append("public_id", publicId);
    form.append("api_key", apiKey);
    form.append("timestamp", String(timestamp));
    form.append("signature", signature);
    form.append("type", deliveryType);
    form.append("invalidate", "true");

    const endpoint = `https://api.cloudinary.com/v1_1/${encodeURIComponent(
      cloudName
    )}/${resourceType}/destroy`;

    const response = await fetchWithTimeout(
      endpoint,
      {
        method: "POST",
        body: form,
      },
      CLOUDINARY_DESTROY_TIMEOUT_MS
    );

    if (!response.ok) {
      const bodyText = await response.text().catch(() => "");
      console.error("[Cloudinary] Asset deletion failed:", {
        publicId,
        resourceType,
        deliveryType,
        status: response.status,
        body: bodyText.slice(0, 200),
      });
      return;
    }

    const payload = (await response.json().catch(() => null)) as {
      result?: string;
      error?: { message?: string };
    } | null;
    if (payload?.error?.message) {
      console.error("[Cloudinary] Asset deletion error:", {
        publicId,
        resourceType,
        deliveryType,
        error: payload.error.message,
      });
    }
  } catch (err) {
    console.error("[Cloudinary] Asset deletion threw:", {
      publicId,
      resourceType,
      deliveryType,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

export interface SignedAvatarUploadAuth {
  uploadUrl: string;
  cloudName: string;
  apiKey: string;
  timestamp: number;
  signature: string;
  folder: string;
  publicId: string;
  deliveryType: "upload";
}

export function createSignedAvatarUploadAuth(
  userId: string
): SignedAvatarUploadAuth {
  const { cloudName, apiKey, apiSecret } = config.cloudinary;
  if (!cloudName || !apiKey || !apiSecret) {
    throw new AppError(
      "Cloudinary storage is not configured on the server",
      500,
      "CLOUDINARY_NOT_CONFIGURED"
    );
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const deliveryType = "upload" as const;
  const folder = `callink/avatars/${userId}`;
  const publicId = crypto.randomUUID();

  const signature = signCloudinaryParams(
    {
      folder,
      public_id: publicId,
      timestamp,
      type: deliveryType,
    },
    apiSecret
  );

  return {
    uploadUrl: `https://api.cloudinary.com/v1_1/${encodeURIComponent(
      cloudName
    )}/image/upload`,
    cloudName,
    apiKey,
    timestamp,
    signature,
    folder,
    publicId,
    deliveryType,
  };
}

export interface SignedStatusMediaUploadAuth {
  uploadUrl: string;
  cloudName: string;
  apiKey: string;
  timestamp: number;
  signature: string;
  folder: string;
  publicId: string;
  deliveryType: "upload";
  uploadToken: string;
}

export type SignedVideoStatusUploadAuth = SignedStatusMediaUploadAuth;
export type SignedAudioStatusUploadAuth = SignedStatusMediaUploadAuth;

interface SignedStatusMediaTokenPayload {
  userId: string;
  publicId: string;
  folder: string;
  mimeType: string;
  maxBytes: number;
  mediaKind?: "video" | "audio" | "video_preview";
  exp: number;
}

function createSignedStatusMediaUploadAuth(input: {
  userId: string;
  mimeType: string;
  maxBytes: number;
  mediaKind: "video" | "audio";
}): SignedStatusMediaUploadAuth {
  const { cloudName, apiKey, apiSecret } = config.cloudinary;
  if (!cloudName || !apiKey || !apiSecret) {
    throw new AppError(
      "Cloudinary storage is not configured on the server",
      500,
      "CLOUDINARY_NOT_CONFIGURED"
    );
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const folder = `callink/statuses/${input.userId}`;
  const publicId = crypto.randomUUID();
  const deliveryType = "upload" as const;

  const signature = signCloudinaryParams(
    {
      folder,
      public_id: publicId,
      timestamp,
      type: deliveryType,
    },
    apiSecret
  );

  const tokenPayload: SignedStatusMediaTokenPayload = {
    userId: input.userId,
    publicId,
    folder,
    mimeType: input.mimeType,
    maxBytes: input.maxBytes,
    mediaKind: input.mediaKind,
    exp: timestamp + 15 * 60,
  };
  const encoded = Buffer.from(JSON.stringify(tokenPayload), "utf8").toString(
    "base64url"
  );
  const tokenSig = crypto
    .createHmac("sha256", config.jwt.secret)
    .update(encoded)
    .digest("base64url");

  return {
    uploadUrl: `https://api.cloudinary.com/v1_1/${encodeURIComponent(
      cloudName
    )}/video/upload`,
    cloudName,
    apiKey,
    timestamp,
    signature,
    folder,
    publicId,
    deliveryType,
    uploadToken: `${encoded}.${tokenSig}`,
  };
}

function verifySignedStatusMediaToken(
  token: string,
  expectedUserId: string,
  expectedKind: "video" | "audio" | "video_preview"
): SignedStatusMediaTokenPayload {
  const errorCode =
    expectedKind === "audio"
      ? "INVALID_AUDIO_UPLOAD_TOKEN"
      : expectedKind === "video_preview"
        ? "INVALID_VIDEO_PREVIEW_TOKEN"
        : "INVALID_VIDEO_UPLOAD_TOKEN";
  const parts = token.split(".");
  if (parts.length !== 2) {
    throw new AppError(
      `Invalid ${expectedKind} upload authorization token`,
      400,
      errorCode
    );
  }

  const [encoded, providedSig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", config.jwt.secret)
    .update(encoded)
    .digest("base64url");

  const bufA = Buffer.from(providedSig, "utf8");
  const bufB = Buffer.from(expectedSig, "utf8");
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    throw new AppError(
      `Invalid ${expectedKind} upload authorization token`,
      400,
      errorCode
    );
  }

  let parsed: SignedStatusMediaTokenPayload;
  try {
    parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8")
    ) as SignedStatusMediaTokenPayload;
  } catch {
    throw new AppError(
      `Invalid ${expectedKind} upload authorization token`,
      400,
      errorCode
    );
  }

  const kindMatches =
    parsed?.mediaKind === expectedKind ||
    (expectedKind === "video" && parsed?.mediaKind === undefined);
  if (
    !parsed ||
    !kindMatches ||
    parsed.userId !== expectedUserId ||
    typeof parsed.exp !== "number" ||
    parsed.exp < Math.floor(Date.now() / 1000)
  ) {
    throw new AppError(
      `${
        expectedKind === "audio"
          ? "Audio"
          : expectedKind === "video_preview"
            ? "Video preview"
            : "Video"
      } upload authorization expired or invalid`,
      400,
      errorCode
    );
  }

  return parsed;
}

/**
 * Mints a user-bound HMAC upload token for a B2 video preview WebP object
 * without requiring Cloudinary configuration.
 */
export function createSignedVideoPreviewUploadAuth(input: {
  userId: string;
  maxBytes: number;
}): {
  folder: string;
  publicId: string;
  uploadToken: string;
} {
  const timestamp = Math.floor(Date.now() / 1000);
  const folder = `qmeet/statuses/${input.userId}`;
  const publicId = `${crypto.randomUUID()}-preview.webp`;

  const tokenPayload: SignedStatusMediaTokenPayload = {
    userId: input.userId,
    publicId,
    folder,
    mimeType: "image/webp",
    maxBytes: input.maxBytes,
    mediaKind: "video_preview",
    exp: timestamp + 15 * 60,
  };
  const encoded = Buffer.from(JSON.stringify(tokenPayload), "utf8").toString(
    "base64url"
  );
  const tokenSig = crypto
    .createHmac("sha256", config.jwt.secret)
    .update(encoded)
    .digest("base64url");

  return {
    folder,
    publicId,
    uploadToken: `${encoded}.${tokenSig}`,
  };
}

export function verifySignedVideoPreviewToken(
  token: string,
  expectedUserId: string
): SignedStatusMediaTokenPayload {
  return verifySignedStatusMediaToken(token, expectedUserId, "video_preview");
}

export function createSignedVideoStatusUploadAuth(input: {
  userId: string;
  mimeType: string;
  maxBytes: number;
}): SignedVideoStatusUploadAuth {
  return createSignedStatusMediaUploadAuth({ ...input, mediaKind: "video" });
}

export function verifySignedVideoStatusToken(
  token: string,
  expectedUserId: string
): SignedStatusMediaTokenPayload {
  return verifySignedStatusMediaToken(token, expectedUserId, "video");
}

export function createSignedAudioStatusUploadAuth(input: {
  userId: string;
  mimeType: string;
  maxBytes: number;
}): SignedAudioStatusUploadAuth {
  return createSignedStatusMediaUploadAuth({ ...input, mediaKind: "audio" });
}

export function verifySignedAudioStatusToken(
  token: string,
  expectedUserId: string
): SignedStatusMediaTokenPayload {
  return verifySignedStatusMediaToken(token, expectedUserId, "audio");
}

export interface SignedDirectAttachmentUploadAuth {
  uploadUrl: string;
  cloudName: string;
  apiKey: string;
  timestamp: number;
  signature: string;
  folder: string;
  publicId: string;
  deliveryType: "authenticated";
  uploadToken: string;
  maxBytes: number;
}

interface SignedDirectAttachmentTokenPayload {
  conversationId: string;
  senderId: string;
  fileName: string;
  mimeType: string;
  maxBytes: number;
  publicId: string;
  folder: string;
  exp: number;
}

/**
 * Mirrors createSignedVideoStatusUploadAuth for message attachments: the
 * browser uploads bytes directly to Cloudinary (here `raw/upload` with
 * authenticated delivery, since the payload is E2EE ciphertext), and the
 * finalize step verifies the resulting publicId/URL before an
 * attachmentToken is minted.
 */
export function createSignedDirectAttachmentUploadAuth(input: {
  conversationId: string;
  senderId: string;
  fileName: string;
  mimeType: string;
  maxBytes: number;
}): SignedDirectAttachmentUploadAuth {
  const { cloudName, apiKey, apiSecret } = config.cloudinary;
  if (!cloudName || !apiKey || !apiSecret) {
    throw new AppError(
      "Cloudinary storage is not configured on the server",
      500,
      "CLOUDINARY_NOT_CONFIGURED"
    );
  }

  const timestamp = Math.floor(Date.now() / 1000);
  const folder = `callink/attachments/${input.conversationId}`;
  const publicId = crypto.randomUUID();
  const deliveryType = "authenticated" as const;

  const signature = signCloudinaryParams(
    {
      folder,
      public_id: publicId,
      timestamp,
      type: deliveryType,
    },
    apiSecret
  );

  const tokenPayload: SignedDirectAttachmentTokenPayload = {
    conversationId: input.conversationId,
    senderId: input.senderId,
    fileName: input.fileName,
    mimeType: input.mimeType,
    maxBytes: input.maxBytes,
    publicId,
    folder,
    exp: timestamp + 15 * 60,
  };
  const encoded = Buffer.from(JSON.stringify(tokenPayload), "utf8").toString(
    "base64url"
  );
  const tokenSig = crypto
    .createHmac("sha256", config.jwt.secret)
    .update(encoded)
    .digest("base64url");

  return {
    uploadUrl: `https://api.cloudinary.com/v1_1/${encodeURIComponent(
      cloudName
    )}/raw/upload`,
    cloudName,
    apiKey,
    timestamp,
    signature,
    folder,
    publicId,
    deliveryType,
    uploadToken: `${encoded}.${tokenSig}`,
    maxBytes: input.maxBytes,
  };
}

export function verifySignedDirectAttachmentToken(
  token: string,
  expectedConversationId: string,
  expectedSenderId: string
): SignedDirectAttachmentTokenPayload {
  const parts = token.split(".");
  if (parts.length !== 2) {
    throw new AppError(
      "Invalid attachment upload authorization token",
      400,
      "INVALID_ATTACHMENT_UPLOAD_TOKEN"
    );
  }

  const [encoded, providedSig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", config.jwt.secret)
    .update(encoded)
    .digest("base64url");

  const bufA = Buffer.from(providedSig, "utf8");
  const bufB = Buffer.from(expectedSig, "utf8");
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    throw new AppError(
      "Invalid attachment upload authorization token",
      400,
      "INVALID_ATTACHMENT_UPLOAD_TOKEN"
    );
  }

  let parsed: SignedDirectAttachmentTokenPayload;
  try {
    parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf8")
    ) as SignedDirectAttachmentTokenPayload;
  } catch {
    throw new AppError(
      "Invalid attachment upload authorization token",
      400,
      "INVALID_ATTACHMENT_UPLOAD_TOKEN"
    );
  }

  if (
    !parsed ||
    parsed.conversationId !== expectedConversationId ||
    parsed.senderId !== expectedSenderId ||
    typeof parsed.exp !== "number" ||
    parsed.exp < Math.floor(Date.now() / 1000)
  ) {
    throw new AppError(
      "Attachment upload authorization expired or invalid",
      400,
      "INVALID_ATTACHMENT_UPLOAD_TOKEN"
    );
  }

  return parsed;
}
