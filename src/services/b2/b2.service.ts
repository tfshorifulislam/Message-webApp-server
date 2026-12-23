import crypto from "crypto";
import path from "path";
import { config } from "../../config";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { getB2Client } from "./b2.client";
import { B2StorageError, getB2Config, isB2Configured } from "./b2.config";
import type {
  B2DeleteResult,
  B2DownloadResult,
  B2MediaCategory,
  B2SignedUrlOptions,
  B2UploadInput,
  B2UploadResult,
} from "./b2.types";

const DEFAULT_SIGNED_URL_EXPIRES_SECONDS = 3600;
const MAX_SIGNED_URL_EXPIRES_SECONDS = 604800; // 7 days

const MIME_EXTENSION_MAP: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/aac": "aac",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/webm": "weba",
};

function resolveExtension(contentType: string, fileName?: string): string {
  const normalizedMime = contentType.split(";")[0].trim().toLowerCase();
  if (MIME_EXTENSION_MAP[normalizedMime]) {
    return MIME_EXTENSION_MAP[normalizedMime];
  }
  if (fileName) {
    const ext = path.extname(fileName).replace(/^\./, "").toLowerCase();
    if (ext && /^[a-z0-9]{1,10}$/.test(ext)) {
      return ext;
    }
  }
  return "bin";
}

function buildObjectKey(
  category: B2MediaCategory,
  input: B2UploadInput
): string {
  if (input.key && input.key.trim().length > 0) {
    return input.key.trim().replace(/^\/+/, "");
  }
  const folder = input.folder
    ? input.folder.trim().replace(/^\/+|\/+$/g, "")
    : `${category}s`;
  const ext = resolveExtension(input.contentType, input.fileName);
  return `${folder}/${crypto.randomUUID()}.${ext}`;
}

function assertValidUploadInput(
  category: B2MediaCategory,
  input: B2UploadInput
): void {
  if (!input.body || input.body.byteLength === 0) {
    throw new B2StorageError(
      `Cannot upload empty ${category} file`,
      "B2_EMPTY_FILE"
    );
  }
  if (!input.contentType || !input.contentType.trim()) {
    throw new B2StorageError(
      `Missing contentType for ${category} upload`,
      "B2_MISSING_CONTENT_TYPE"
    );
  }
  const normalizedMime = input.contentType.split(";")[0].trim().toLowerCase();
  if (!normalizedMime.startsWith(`${category}/`)) {
    throw new B2StorageError(
      `Invalid contentType "${input.contentType}" for ${category} upload`,
      "B2_INVALID_CONTENT_TYPE"
    );
  }
}

async function uploadMedia(
  category: B2MediaCategory,
  input: B2UploadInput
): Promise<B2UploadResult> {
  assertValidUploadInput(category, input);

  const cfg = getB2Config();
  const client = getB2Client();
  const key = buildObjectKey(category, input);

  try {
    const response = await client.send(
      new PutObjectCommand({
        Bucket: cfg.bucketName,
        Key: key,
        Body: input.body,
        ContentType: input.contentType,
        Metadata: input.metadata,
      })
    );

    return {
      key,
      bucket: cfg.bucketName,
      contentType: input.contentType,
      sizeBytes: input.body.byteLength,
      etag: response.ETag?.replace(/"/g, ""),
      url: getPublicFileUrl(key),
    };
  } catch (err) {
    if (err instanceof B2StorageError) throw err;
    throw new B2StorageError(
      `Failed to upload ${category} to Backblaze B2: ${err instanceof Error ? err.message : String(err)}`,
      "B2_UPLOAD_FAILED",
      err
    );
  }
}

/**
 * Uploads an image file to Backblaze B2.
 */
export async function uploadImage(
  input: B2UploadInput
): Promise<B2UploadResult> {
  return uploadMedia("image", input);
}

/**
 * Uploads a video file to Backblaze B2.
 */
export async function uploadVideo(
  input: B2UploadInput
): Promise<B2UploadResult> {
  return uploadMedia("video", input);
}

/**
 * Uploads an audio file to Backblaze B2.
 */
export async function uploadAudio(
  input: B2UploadInput
): Promise<B2UploadResult> {
  return uploadMedia("audio", input);
}

/**
 * Downloads/reads a file from Backblaze B2 as a Buffer.
 */
export async function downloadFile(key: string): Promise<B2DownloadResult> {
  const cleanKey = key.trim().replace(/^\/+/, "");
  if (!cleanKey) {
    throw new B2StorageError("Object key cannot be empty", "B2_INVALID_KEY");
  }

  const cfg = getB2Config();
  const client = getB2Client();

  try {
    const response = await client.send(
      new GetObjectCommand({
        Bucket: cfg.bucketName,
        Key: cleanKey,
      })
    );

    if (!response.Body) {
      throw new B2StorageError(
        `Empty response body for key "${cleanKey}"`,
        "B2_EMPTY_RESPONSE"
      );
    }

    const bytes = await response.Body.transformToByteArray();

    return {
      key: cleanKey,
      bucket: cfg.bucketName,
      body: Buffer.from(bytes),
      contentType: response.ContentType,
      contentLength: response.ContentLength,
      etag: response.ETag?.replace(/"/g, ""),
      metadata: response.Metadata,
    };
  } catch (err) {
    if (err instanceof B2StorageError) throw err;
    throw new B2StorageError(
      `Failed to download file "${cleanKey}" from Backblaze B2: ${err instanceof Error ? err.message : String(err)}`,
      "B2_DOWNLOAD_FAILED",
      err
    );
  }
}

/**
 * Deletes a file from Backblaze B2.
 */
export async function deleteFile(key: string): Promise<B2DeleteResult> {
  const cleanKey = key.trim().replace(/^\/+/, "");
  if (!cleanKey) {
    throw new B2StorageError("Object key cannot be empty", "B2_INVALID_KEY");
  }

  const cfg = getB2Config();
  const client = getB2Client();

  try {
    await client.send(
      new DeleteObjectCommand({
        Bucket: cfg.bucketName,
        Key: cleanKey,
      })
    );

    return {
      key: cleanKey,
      bucket: cfg.bucketName,
      deleted: true,
    };
  } catch (err) {
    if (err instanceof B2StorageError) throw err;
    throw new B2StorageError(
      `Failed to delete file "${cleanKey}" from Backblaze B2: ${err instanceof Error ? err.message : String(err)}`,
      "B2_DELETE_FAILED",
      err
    );
  }
}

/**
 * Builds the direct S3-compatible URL for a file in the configured B2 bucket.
 * Note: Direct URLs only work without signing if the bucket is public.
 */
export function getPublicFileUrl(key: string): string {
  const cleanKey = key.trim().replace(/^\/+/, "");
  if (!cleanKey) {
    throw new B2StorageError("Object key cannot be empty", "B2_INVALID_KEY");
  }
  const cfg = getB2Config();
  const encodedKey = cleanKey
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${cfg.endpoint}/${encodeURIComponent(cfg.bucketName)}/${encodedKey}`;
}

/**
 * Builds a Cloudflare Worker proxy URL for a B2 object key.
 * The Worker fetches from the private B2 bucket using its own credentials.
 */
export function getWorkerFileUrl(key: string): string {
  const cleanKey = key.trim().replace(/^\/+/, "");
  if (!cleanKey) {
    throw new B2StorageError("Object key cannot be empty", "B2_INVALID_KEY");
  }
  const encodedKey = cleanKey
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${config.workerMediaUrl}/${encodedKey}`;
}

const B2_HOST_REGEX = /^(?:s3\.[a-z0-9-]+\.backblazeb2\.com|f\d+\.backblazeb2\.com)$/i;

/**
 * Validates that a URL is a canonical HTTPS Backblaze B2 URL for this bucket
 * (when B2 is configured) or a genuine Backblaze B2 S3/friendly host (when
 * unconfigured in unit tests). Never trusts arbitrary substring matches.
 */
export function isValidB2MediaUrl(
  rawUrl: string,
  expectedKey?: string
): boolean {
  if (!rawUrl || typeof rawUrl !== "string") {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }

  // Reject raw path-traversal segments before URL normalization collapses them.
  const rawPathBeforeNormalization = rawUrl
    .trim()
    .replace(/^[a-z]+:\/\/[^/?#]*/i, "")
    .split(/[?#]/)[0];
  if (
    rawPathBeforeNormalization
      .split("/")
      .some((seg) => seg === "." || seg === ".." || seg === "%2e%2e" || seg === "%2E%2E")
  ) {
    return false;
  }

  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return false;
  }

  const rawSegments = parsed.pathname.split("/").filter(Boolean);
  if (rawSegments.length < 2) {
    return false;
  }

  let decodedSegments: string[];
  try {
    decodedSegments = rawSegments.map((seg) => decodeURIComponent(seg));
  } catch {
    return false;
  }

  if (decodedSegments.some((seg) => seg === "." || seg === ".." || seg === "")) {
    return false;
  }

  const normalizedExpectedKey = expectedKey
    ? expectedKey.trim().replace(/^\/+/, "")
    : undefined;

  if (isB2Configured()) {
    const cfg = getB2Config();
    let endpointUrl: URL;
    try {
      endpointUrl = new URL(cfg.endpoint);
    } catch {
      return false;
    }

    if (parsed.origin !== endpointUrl.origin) {
      return false;
    }

    const [bucketSegment, ...keySegments] = decodedSegments;
    if (bucketSegment !== cfg.bucketName || keySegments.length === 0) {
      return false;
    }

    const objectKey = keySegments.join("/");
    if (normalizedExpectedKey && objectKey !== normalizedExpectedKey) {
      return false;
    }
    return true;
  }

  if (!B2_HOST_REGEX.test(parsed.hostname)) {
    return false;
  }

  if (normalizedExpectedKey) {
    const objectKey = decodedSegments.slice(1).join("/");
    return objectKey === normalizedExpectedKey;
  }

  return true;
}

/**
 * Generates a pre-signed (authorized) download URL for private or public B2 objects.
 */
export async function getSignedDownloadUrl(
  key: string,
  options: B2SignedUrlOptions = {}
): Promise<string> {
  const cleanKey = key.trim().replace(/^\/+/, "");
  if (!cleanKey) {
    throw new B2StorageError("Object key cannot be empty", "B2_INVALID_KEY");
  }

  const expiresIn =
    options.expiresInSeconds ?? DEFAULT_SIGNED_URL_EXPIRES_SECONDS;
  if (
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0 ||
    expiresIn > MAX_SIGNED_URL_EXPIRES_SECONDS
  ) {
    throw new B2StorageError(
      `expiresInSeconds must be between 1 and ${MAX_SIGNED_URL_EXPIRES_SECONDS}`,
      "B2_INVALID_EXPIRY"
    );
  }

  const cfg = getB2Config();
  const client = getB2Client();

  try {
    const command = new GetObjectCommand({
      Bucket: cfg.bucketName,
      Key: cleanKey,
    });
    return await getSignedUrl(client, command, { expiresIn });
  } catch (err) {
    if (err instanceof B2StorageError) throw err;
    throw new B2StorageError(
      `Failed to generate signed URL for "${cleanKey}": ${err instanceof Error ? err.message : String(err)}`,
      "B2_SIGNED_URL_FAILED",
      err
    );
  }
}

/**
 * Generates a pre-signed PUT URL for direct client uploads to Backblaze B2.
 */
export async function getSignedUploadUrl(
  key: string,
  contentType: string,
  options: B2SignedUrlOptions = {}
): Promise<string> {
  const cleanKey = key.trim().replace(/^\/+/, "");
  if (!cleanKey) {
    throw new B2StorageError("Object key cannot be empty", "B2_INVALID_KEY");
  }

  const expiresIn =
    options.expiresInSeconds ?? DEFAULT_SIGNED_URL_EXPIRES_SECONDS;
  if (
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0 ||
    expiresIn > MAX_SIGNED_URL_EXPIRES_SECONDS
  ) {
    throw new B2StorageError(
      `expiresInSeconds must be between 1 and ${MAX_SIGNED_URL_EXPIRES_SECONDS}`,
      "B2_INVALID_EXPIRY"
    );
  }

  const cfg = getB2Config();
  const client = getB2Client();

  try {
    const command = new PutObjectCommand({
      Bucket: cfg.bucketName,
      Key: cleanKey,
      ContentType: contentType,
    });
    return await getSignedUrl(client, command, { expiresIn });
  } catch (err) {
    if (err instanceof B2StorageError) throw err;
    throw new B2StorageError(
      `Failed to generate signed upload URL for "${cleanKey}": ${err instanceof Error ? err.message : String(err)}`,
      "B2_SIGNED_URL_FAILED",
      err
    );
  }
}
