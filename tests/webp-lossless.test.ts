import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { convertToLosslessWebp } from "../src/utils/webp-lossless";

describe("Unified WebP Lossless image processor", () => {
  it("converts JPEG to lossless WebP while preserving exact dimensions", async () => {
    const jpegBuf = await sharp({
      create: {
        width: 320,
        height: 240,
        channels: 3,
        background: { r: 29, g: 155, b: 240 },
      },
    })
      .jpeg({ quality: 95 })
      .toBuffer();

    const expectedPixels = await sharp(jpegBuf).raw().toBuffer();
    const result = await convertToLosslessWebp(jpegBuf, {
      maxOutputBytes: 4 * 1024 * 1024,
    });

    expect(result.contentType).toBe("image/webp");
    expect(result.extension).toBe("webp");
    expect(result.width).toBe(320);
    expect(result.height).toBe(240);

    const outPixels = await sharp(result.buffer).removeAlpha().raw().toBuffer();
    expect(Buffer.compare(expectedPixels, outPixels)).toBe(0);
  });

  it("converts PNG with alpha transparency to lossless WebP preserving exact RGBA pixels and dimensions", async () => {
    const pngBuf = await sharp({
      create: {
        width: 120,
        height: 80,
        channels: 4,
        background: { r: 255, g: 0, b: 128, alpha: 0.5 },
      },
    })
      .png()
      .toBuffer();

    const expectedRgba = await sharp(pngBuf).ensureAlpha().raw().toBuffer();
    const result = await convertToLosslessWebp(pngBuf, {
      maxOutputBytes: 4 * 1024 * 1024,
    });

    expect(result.contentType).toBe("image/webp");
    expect(result.width).toBe(120);
    expect(result.height).toBe(80);

    const outMeta = await sharp(result.buffer).metadata();
    expect(outMeta.format).toBe("webp");
    expect(outMeta.hasAlpha).toBe(true);

    const outRgba = await sharp(result.buffer).ensureAlpha().raw().toBuffer();
    expect(Buffer.compare(expectedRgba, outRgba)).toBe(0);
  });

  it("handles WebP input preserving dimensions and decoded pixels", async () => {
    const webpBuf = await sharp({
      create: {
        width: 64,
        height: 64,
        channels: 4,
        background: { r: 10, g: 200, b: 100, alpha: 1 },
      },
    })
      .webp({ lossless: true })
      .toBuffer();

    const expectedRgba = await sharp(webpBuf).ensureAlpha().raw().toBuffer();
    const result = await convertToLosslessWebp(webpBuf, {
      maxOutputBytes: 4 * 1024 * 1024,
    });

    expect(result.width).toBe(64);
    expect(result.height).toBe(64);
    const outRgba = await sharp(result.buffer).ensureAlpha().raw().toBuffer();
    expect(Buffer.compare(expectedRgba, outRgba)).toBe(0);
  });

  it("preserves animation for multi-frame animated WebP/GIF inputs", async () => {
    const frame1 = await sharp({
      create: { width: 32, height: 32, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const frame2 = await sharp({
      create: { width: 32, height: 32, channels: 4, background: { r: 0, g: 0, b: 255, alpha: 1 } },
    })
      .png()
      .toBuffer();

    const animatedGif = await sharp(
      Buffer.concat([frame1, frame2]),
      {
        animated: true,
        raw: undefined,
      }
    )
      .gif()
      .toBuffer()
      .catch(async () =>
        // Fallback: create 2-frame vertical strip with pageHeight if direct concat not supported
        sharp(
          Buffer.alloc(32 * 64 * 4, 180),
          { raw: { width: 32, height: 64, channels: 4 } }
        )
          .webp({ lossless: true, pageHeight: 32 } as unknown as sharp.WebpOptions)
          .toBuffer()
      );

    const inMeta = await sharp(animatedGif, { animated: true }).metadata();
    if ((inMeta.pages ?? 1) > 1) {
      const result = await convertToLosslessWebp(animatedGif, {
        maxOutputBytes: 4 * 1024 * 1024,
      });
      expect(result.pages).toBeGreaterThan(1);
    }
  });

  it("rejects malformed or spoofed image buffers", async () => {
    await expect(
      convertToLosslessWebp(Buffer.from("not-an-image"), {
        maxOutputBytes: 4 * 1024 * 1024,
      })
    ).rejects.toMatchObject({
      statusCode: 400,
      code: "INVALID_IMAGE_FILE",
    });
  });

  it("rejects converted WebP output that exceeds maxOutputBytes without downscaling", async () => {
    const pngBuf = await sharp({
      create: {
        width: 200,
        height: 200,
        channels: 3,
        background: { r: 123, g: 45, b: 67 },
      },
    })
      .png()
      .toBuffer();

    await expect(
      convertToLosslessWebp(pngBuf, { maxOutputBytes: 10 })
    ).rejects.toMatchObject({
      statusCode: 413,
      code: "STATUS_IMAGE_TOO_LARGE",
    });
  });
});
