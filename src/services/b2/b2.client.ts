import { S3Client } from "@aws-sdk/client-s3";
import { getB2Config } from "./b2.config";

let cachedClient: S3Client | null = null;
let cachedSignature: string | null = null;

/**
 * Returns a lazily initialized S3Client configured for Backblaze B2's
 * S3-compatible API. Re-initializes if B2 environment variables change.
 */
export function getB2Client(): S3Client {
  const cfg = getB2Config();
  const signature = `${cfg.endpoint}|${cfg.region}|${cfg.keyId}|${cfg.applicationKey}`;

  if (!cachedClient || cachedSignature !== signature) {
    cachedClient = new S3Client({
      endpoint: cfg.endpoint,
      region: cfg.region,
      credentials: {
        accessKeyId: cfg.keyId,
        secretAccessKey: cfg.applicationKey,
      },
      // Backblaze B2 S3-compatible API works reliably with path-style addressing
      forcePathStyle: true,
    });
    cachedSignature = signature;
  }

  return cachedClient;
}

/**
 * Resets the cached S3Client instance (useful in tests).
 */
export function resetB2Client(): void {
  cachedClient = null;
  cachedSignature = null;
}
