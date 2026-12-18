export type B2MediaCategory = "image" | "video" | "audio";

export interface B2Config {
  keyId: string;
  applicationKey: string;
  bucketName: string;
  endpoint: string;
  region: string;
}

export interface B2UploadInput {
  /** File contents as a Buffer or Uint8Array. */
  body: Buffer | Uint8Array;
  /** MIME type of the file (e.g. "image/jpeg", "video/mp4", "audio/mpeg"). */
  contentType: string;
  /**
   * Optional object key (path) in the bucket.
   * When omitted, a unique key is generated under `<category>/<uuid>.<ext>`.
   */
  key?: string;
  /** Optional folder prefix used when auto-generating a key. */
  folder?: string;
  /** Optional original filename used to infer extension when `key` is omitted. */
  fileName?: string;
  /** Optional custom metadata stored on the S3 object. */
  metadata?: Record<string, string>;
}

export interface B2UploadResult {
  key: string;
  bucket: string;
  contentType: string;
  sizeBytes: number;
  etag?: string;
  url: string;
}

export interface B2DownloadResult {
  key: string;
  bucket: string;
  body: Buffer;
  contentType?: string;
  contentLength?: number;
  etag?: string;
  metadata?: Record<string, string>;
}

export interface B2DeleteResult {
  key: string;
  bucket: string;
  deleted: boolean;
}

export interface B2SignedUrlOptions {
  /** Expiration time in seconds (default: 3600, max: 604800 / 7 days). */
  expiresInSeconds?: number;
}
