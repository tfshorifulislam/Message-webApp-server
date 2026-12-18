import type { B2Config } from "./b2.types";

/**
 * Custom error class for Backblaze B2 storage operations.
 */
export class B2StorageError extends Error {
  readonly code: string;
  readonly cause?: unknown;

  constructor(message: string, code = "B2_STORAGE_ERROR", cause?: unknown) {
    super(message);
    this.name = "B2StorageError";
    this.code = code;
    this.cause = cause;
  }
}

function normalizeEndpoint(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }
  return `https://${trimmed}`;
}

/**
 * Reads and validates Backblaze B2 configuration from environment variables.
 * Throws `B2StorageError` if any required variable is missing.
 */
export function getB2Config(): B2Config {
  const keyId = process.env.B2_KEY_ID?.trim();
  const applicationKey = process.env.B2_APPLICATION_KEY?.trim();
  const bucketName = process.env.B2_BUCKET_NAME?.trim();
  const rawEndpoint = process.env.B2_ENDPOINT?.trim();
  const region = process.env.B2_REGION?.trim();

  const missing: string[] = [];
  if (!keyId) missing.push("B2_KEY_ID");
  if (!applicationKey) missing.push("B2_APPLICATION_KEY");
  if (!bucketName) missing.push("B2_BUCKET_NAME");
  if (!rawEndpoint) missing.push("B2_ENDPOINT");
  if (!region) missing.push("B2_REGION");

  if (missing.length > 0) {
    throw new B2StorageError(
      `Missing required Backblaze B2 environment variables: ${missing.join(", ")}`,
      "B2_CONFIG_MISSING"
    );
  }

  return {
    keyId: keyId!,
    applicationKey: applicationKey!,
    bucketName: bucketName!,
    endpoint: normalizeEndpoint(rawEndpoint!),
    region: region!,
  };
}

/**
 * Returns true when all required Backblaze B2 environment variables are set.
 */
export function isB2Configured(): boolean {
  return Boolean(
    process.env.B2_KEY_ID?.trim() &&
      process.env.B2_APPLICATION_KEY?.trim() &&
      process.env.B2_BUCKET_NAME?.trim() &&
      process.env.B2_ENDPOINT?.trim() &&
      process.env.B2_REGION?.trim()
  );
}
