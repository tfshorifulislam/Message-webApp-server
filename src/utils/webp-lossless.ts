import sharp from "sharp";
import { AppError } from "./app-error";

const SUPPORTED_SHARP_FORMATS = new Set([
  "jpeg",
  "png",
  "webp",
  "gif",
  "heif",
]);

export interface LosslessWebpResult {
  buffer: Buffer;
  contentType: "image/webp";
  extension: "webp";
  width: number;
  height: number;
  sizeBytes: number;
  pages: number;
}

/**
 * Converts an uploaded image buffer into Lossless WebP without resizing or
 * lossy compression. Validates actual image content rather than trusting
 * client-supplied MIME headers.
 */
export async function convertToLosslessWebp(
  inputBuffer: Buffer,
  options: { maxOutputBytes: number }
): Promise<LosslessWebpResult> {
  if (!Buffer.isBuffer(inputBuffer) || inputBuffer.byteLength === 0) {
    throw new AppError("Image file cannot be empty", 400, "EMPTY_IMAGE_FILE");
  }

  let metadata: sharp.Metadata;
  try {
    metadata = await sharp(inputBuffer, {
      animated: true,
      limitInputPixels: 100_000_000,
    }).metadata();
  } catch {
    throw new AppError(
      "Invalid or corrupted image file",
      400,
      "INVALID_IMAGE_FILE"
    );
  }

  if (!metadata.format || !SUPPORTED_SHARP_FORMATS.has(metadata.format)) {
    throw new AppError(
      "Unsupported image format. Allowed: JPEG, PNG, WebP, GIF, HEIC.",
      400,
      "UNSUPPORTED_STATUS_IMAGE_TYPE"
    );
  }

  const isAnimated = (metadata.pages ?? 1) > 1;

  let outputBuffer: Buffer;
  try {
    const pipeline = isAnimated
      ? sharp(inputBuffer, { animated: true, limitInputPixels: 100_000_000 })
      : sharp(inputBuffer, { limitInputPixels: 100_000_000 }).rotate();

    outputBuffer = await pipeline
      .webp({
        lossless: true,
        effort: 4,
      })
      .toBuffer();
  } catch {
    throw new AppError(
      isAnimated
        ? "Animated image format could not be processed"
        : "Failed to process image file",
      400,
      isAnimated ? "UNSUPPORTED_ANIMATED_IMAGE" : "INVALID_IMAGE_FILE"
    );
  }

  let outMeta: sharp.Metadata;
  try {
    outMeta = await sharp(outputBuffer, { animated: true }).metadata();
  } catch {
    throw new AppError(
      "Converted image verification failed",
      500,
      "IMAGE_PROCESSING_FAILED"
    );
  }

  if (isAnimated && (outMeta.pages ?? 1) <= 1) {
    throw new AppError(
      "Animated image could not preserve animation",
      400,
      "UNSUPPORTED_ANIMATED_IMAGE"
    );
  }

  if (outputBuffer.byteLength > options.maxOutputBytes) {
    const limitMb = Math.round(options.maxOutputBytes / (1024 * 1024));
    throw new AppError(
      `Converted image exceeds maximum size of ${limitMb} MB`,
      413,
      "STATUS_IMAGE_TOO_LARGE"
    );
  }

  const rawWidth = outMeta.width ?? metadata.width ?? 0;
  const rawHeight = outMeta.pageHeight ?? outMeta.height ?? metadata.height ?? 0;

  return {
    buffer: outputBuffer,
    contentType: "image/webp",
    extension: "webp",
    width: rawWidth,
    height: rawHeight,
    sizeBytes: outputBuffer.byteLength,
    pages: outMeta.pages ?? 1,
  };
}
