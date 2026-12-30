import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const JWT_SECRET = "test-jwt-secret-for-cache-tests";
const B2_KEY_ID = "test-b2-key-id";
const B2_APPLICATION_KEY = "test-b2-app-key";
const WORKER_HOST = "https://qmeet-media.tfshorifulislam.workers.dev";
const TEST_KEY = "qmeet/statuses/image-123.png";

const cacheStore = new Map<string, Response>();
let mockFetch: ReturnType<typeof vi.fn>;

function base64UrlEncode(data: string | Buffer): string {
  const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  return buffer
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function signTestJwt(payload: Record<string, unknown>, secret: string): string {
  const header = { alg: "HS256", typ: "JWT" };
  const headerB64 = base64UrlEncode(JSON.stringify(header));
  const payloadB64 = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${headerB64}.${payloadB64}`;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const crypto = require("crypto");
  const signature = crypto.createHmac("sha256", secret).update(signingInput).digest();
  const signatureB64 = base64UrlEncode(signature);
  return `${signingInput}.${signatureB64}`;
}

function makeRequest(
  path: string,
  token: string,
  method = "GET",
  extraHeaders: Record<string, string> = {}
): Request {
  const url = `${WORKER_HOST}/${path}?token=${encodeURIComponent(token)}`;
  return new Request(url, { method, headers: extraHeaders });
}

function validToken(key: string = TEST_KEY): string {
  const now = Math.floor(Date.now() / 1000);
  return signTestJwt(
    { sub: "user-1", key, purpose: "media", exp: now + 300 },
    JWT_SECRET
  );
}

function expiredToken(key: string = TEST_KEY): string {
  const now = Math.floor(Date.now() / 1000);
  return signTestJwt(
    { sub: "user-1", key, purpose: "media", exp: now - 300 },
    JWT_SECRET
  );
}

function invalidPurposeToken(key: string = TEST_KEY): string {
  const now = Math.floor(Date.now() / 1000);
  return signTestJwt(
    { sub: "user-1", key, purpose: "auth", exp: now + 300 },
    JWT_SECRET
  );
}

function wrongKeyToken(expectedKey: string): string {
  const now = Math.floor(Date.now() / 1000);
  return signTestJwt(
    { sub: "user-1", key: "qmeet/statuses/other.png", purpose: "media", exp: now + 300 },
    JWT_SECRET
  );
}

function mockB2Success(
  status = 200,
  body: BodyInit = Buffer.from("fake-image-bytes"),
  extraHeaders: Record<string, string> = {}
) {
  mockFetch.mockResolvedValueOnce(
    new Response(body, {
      status,
      headers: {
        "Content-Type": "image/png",
        ETag: '"abc123"',
        "Content-Length": String(
          typeof body === "string" ? Buffer.byteLength(body) : (body as Buffer).length
        ),
        ...extraHeaders,
      },
    })
  );
}

function mockB2NotFound() {
  mockFetch.mockResolvedValueOnce(
    new Response("Not Found", {
      status: 404,
      headers: { "Content-Type": "text/plain" },
    })
  );
}

function mockB2FetchError() {
  mockFetch.mockRejectedValueOnce(new Error("network error"));
}

beforeEach(() => {
  cacheStore.clear();

  mockFetch = vi.fn();

  Object.defineProperty(globalThis, "caches", {
    value: {
      default: {
        match: vi.fn(async (request: Request) => {
          const hit = cacheStore.get(request.url);
          return hit ? hit.clone() : null;
        }),
        put: vi.fn(async (request: Request, response: Response) => {
          cacheStore.set(request.url, response.clone());
        }),
      },
    },
    writable: true,
    configurable: true,
  });

  vi.stubGlobal("fetch", mockFetch as unknown as typeof globalThis.fetch);

  process.env.JWT_SECRET = JWT_SECRET;
  process.env.B2_KEY_ID = B2_KEY_ID;
  process.env.B2_APPLICATION_KEY = B2_APPLICATION_KEY;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.JWT_SECRET;
  delete process.env.B2_KEY_ID;
  delete process.env.B2_APPLICATION_KEY;
});

import * as workerModule from "../index.js";

const workerDefault = (workerModule as unknown as { default?: { fetch: unknown } }).default;
const { fetch: handleFetch } = workerDefault ?? (workerModule as unknown as { fetch: unknown });

const env = {
  JWT_SECRET,
  B2_KEY_ID,
  B2_APPLICATION_KEY,
};

describe("qmeet-media Worker", () => {
  describe("JWT validation", () => {
    it("returns 401 for missing token", async () => {
      const req = new Request(`${WORKER_HOST}/${TEST_KEY}`, { method: "GET" });
      const res = await handleFetch(req, env);
      expect(res.status).toBe(401);
      expect(res.headers.get("X-QMeet-Cache")).toBe("BYPASS");
    });

    it("returns 401 for invalid JWT signature", async () => {
      const req = makeRequest(TEST_KEY, "invalid.token.here");
      const res = await handleFetch(req, env);
      expect(res.status).toBe(401);
      expect(res.headers.get("X-QMeet-Cache")).toBe("BYPASS");
    });

    it("returns 401 for expired JWT", async () => {
      const req = makeRequest(TEST_KEY, expiredToken());
      const res = await handleFetch(req, env);
      expect(res.status).toBe(401);
      expect(res.headers.get("X-QMeet-Cache")).toBe("BYPASS");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("returns 401 for wrong purpose", async () => {
      const req = makeRequest(TEST_KEY, invalidPurposeToken());
      const res = await handleFetch(req, env);
      expect(res.status).toBe(401);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("returns 403 for key mismatch between URL and token", async () => {
      const req = makeRequest(TEST_KEY, wrongKeyToken("other"));
      const res = await handleFetch(req, env);
      expect(res.status).toBe(403);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("rejects key not starting with qmeet/statuses/", async () => {
      const badKeyToken = signTestJwt(
        { sub: "user-1", key: "avatars/profile.png", purpose: "media", exp: Math.floor(Date.now() / 1000) + 300 },
        JWT_SECRET
      );
      const req = makeRequest("avatars/profile.png", badKeyToken);
      const res = await handleFetch(req, env);
      expect(res.status).toBe(403);
    });
  });

  describe("Cache MISS (first request)", () => {
    it("fetches from B2, caches, and returns MISS for valid JWT", async () => {
      mockB2Success();

      const req = makeRequest(TEST_KEY, validToken());
      const res = await handleFetch(req, env);

      expect(res.status).toBe(200);
      expect(res.headers.get("X-QMeet-Cache")).toBe("MISS");
      expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600");
      expect(res.headers.get("Content-Type")).toBe("image/png");
      expect(res.headers.get("ETag")).toBe('"abc123"');
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Verify body
      const body = await res.text();
      expect(body).toBe("fake-image-bytes");
    });

    it("does not cache error responses from B2", async () => {
      mockB2NotFound();

      const req = makeRequest(TEST_KEY, validToken());
      const res = await handleFetch(req, env);

      expect(res.status).toBe(404);
      expect(res.headers.get("X-QMeet-Cache")).toBe("MISS");
      expect(cacheStore.size).toBe(0);
    });

    it("does not cache when B2 fetch fails", async () => {
      mockB2FetchError();

      const req = makeRequest(TEST_KEY, validToken());
      const res = await handleFetch(req, env);

      expect(res.status).toBe(502);
      expect(res.headers.get("X-QMeet-Cache")).toBe("MISS");
      expect(cacheStore.size).toBe(0);
    });
  });

  describe("Cache HIT (second request)", () => {
    it("returns HIT from cache without calling B2", async () => {
      // First request: MISS
      mockB2Success();
      const res1 = await handleFetch(makeRequest(TEST_KEY, validToken()), env);
      expect(res1.headers.get("X-QMeet-Cache")).toBe("MISS");
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Second request: HIT
      const res2 = await handleFetch(makeRequest(TEST_KEY, validToken()), env);
      expect(res2.status).toBe(200);
      expect(res2.headers.get("X-QMeet-Cache")).toBe("HIT");
      expect(res2.headers.get("Cache-Control")).toBe("public, max-age=3600");
      expect(res2.headers.get("Content-Type")).toBe("image/png");
      expect(res2.headers.get("ETag")).toBe('"abc123"');
      expect(mockFetch).toHaveBeenCalledTimes(1); // no additional B2 call

      const body = await res2.text();
      expect(body).toBe("fake-image-bytes");
    });

    it("HIT response has same body as original MISS", async () => {
      mockB2Success();
      const res1 = await handleFetch(makeRequest(TEST_KEY, validToken()), env);
      const body1 = await res1.text();

      const res2 = await handleFetch(makeRequest(TEST_KEY, validToken()), env);
      const body2 = await res2.text();

      expect(body2).toBe(body1);
    });
  });

  describe("Range requests bypass cache", () => {
    it("returns 206 with BYPASS for Range requests", async () => {
      mockB2Success(206, Buffer.from("partial-bytes"), {
        "Content-Range": "bytes 0-100/1000",
        "Accept-Ranges": "bytes",
      });

      const req = makeRequest(TEST_KEY, validToken(), "GET", {
        Range: "bytes=0-100",
      });
      const res = await handleFetch(req, env);

      expect(res.status).toBe(206);
      expect(res.headers.get("X-QMeet-Cache")).toBe("BYPASS");
      expect(res.headers.get("Content-Range")).toBe("bytes 0-100/1000");
      expect(mockFetch).toHaveBeenCalled();
      // Verify Range header was forwarded to B2
      const fetchCall = mockFetch.mock.calls[0][0];
      if (typeof fetchCall === "string") {
        expect(fetchCall).toContain(TEST_KEY);
      } else if (fetchCall instanceof Request) {
        expect((fetchCall as Request).headers.get("Range")).toBe("bytes=0-100");
      }
    });

    it("does not cache Range responses", async () => {
      mockB2Success(206, Buffer.from("partial-bytes"), {
        "Content-Range": "bytes 0-100/1000",
      });

      await handleFetch(
        makeRequest(TEST_KEY, validToken(), "GET", { Range: "bytes=0-100" }),
        env
      );
      expect(cacheStore.size).toBe(0);

      // A subsequent non-Range request should still be a MISS (not served stale partial)
      mockB2Success();
      const res2 = await handleFetch(makeRequest(TEST_KEY, validToken()), env);
      expect(res2.headers.get("X-QMeet-Cache")).toBe("MISS");
    });
  });

  describe("HEAD requests bypass cache", () => {
    it("returns headers only with BYPASS for HEAD requests", async () => {
      mockB2Success();

      const req = makeRequest(TEST_KEY, validToken(), "HEAD");
      const res = await handleFetch(req, env);

      expect(res.status).toBe(200);
      expect(res.headers.get("X-QMeet-Cache")).toBe("BYPASS");
      expect(res.headers.get("Content-Type")).toBe("image/png");
      // HEAD response should have no body
      const body = await res.text();
      expect(body).toBe("");
    });

    it("does not cache HEAD responses", async () => {
      mockB2Success();

      await handleFetch(makeRequest(TEST_KEY, validToken(), "HEAD"), env);
      expect(cacheStore.size).toBe(0);

      // Subsequent GET should still be a MISS
      mockB2Success();
      const res2 = await handleFetch(makeRequest(TEST_KEY, validToken()), env);
      expect(res2.headers.get("X-QMeet-Cache")).toBe("MISS");
    });
  });

  describe("Cache key security", () => {
    it("rejects token key mismatch even for cached requests", async () => {
      // Pre-populate cache with a response for the correct key
      mockB2Success();
      await handleFetch(makeRequest(TEST_KEY, validToken()), env);
      expect(cacheStore.size).toBe(1);

  // Request with a different URL key but valid token for a different key
  const wrongKey = "qmeet/statuses/different.png";
  mockB2Success();
  const req = makeRequest(wrongKey, validToken(wrongKey));
  const res = await handleFetch(req, env);

      // Should validate JWT first (key matches token), then check cache
      // Cache key is different path, so it should MISS
      expect(res.status).toBe(200);
      expect(res.headers.get("X-QMeet-Cache")).toBe("MISS");
    });
  });

  describe("405 for unsupported methods", () => {
    it("returns 405 for POST", async () => {
      const req = new Request(`${WORKER_HOST}/${TEST_KEY}?token=${validToken()}`, {
        method: "POST",
      });
      const res = await handleFetch(req, env);
      expect(res.status).toBe(405);
      expect(res.headers.get("X-QMeet-Cache")).toBe("BYPASS");
    });
  });

  describe("JWT hardening & UTF-8 / malformed edge cases", () => {
    it("returns 500 when JWT_SECRET is missing from Worker env", async () => {
      const req = makeRequest(TEST_KEY, validToken());
      const res = await handleFetch(req, { B2_KEY_ID, B2_APPLICATION_KEY });
      expect(res.status).toBe(500);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("returns 401 for wrong secret, alg=none, missing exp, future nbf, and bad base64url", async () => {
      const now = Math.floor(Date.now() / 1000);
      const wrongSecretTok = signTestJwt(
        { sub: "user-1", key: TEST_KEY, purpose: "media", exp: now + 300 },
        "different-secret"
      );
      const algNoneHeader = base64UrlEncode(JSON.stringify({ alg: "none", typ: "JWT" }));
      const validPayload = base64UrlEncode(
        JSON.stringify({ sub: "user-1", key: TEST_KEY, purpose: "media", exp: now + 300 })
      );
      const algNoneTok = `${algNoneHeader}.${validPayload}.sig`;
      const missingExpTok = signTestJwt(
        { sub: "user-1", key: TEST_KEY, purpose: "media" },
        JWT_SECRET
      );
      const futureNbfTok = signTestJwt(
        { sub: "user-1", key: TEST_KEY, purpose: "media", nbf: now + 120, exp: now + 600 },
        JWT_SECRET
      );
      const badB64Tok = "not+valid.base64url!.sig";

      for (const tok of [wrongSecretTok, algNoneTok, missingExpTok, futureNbfTok, badB64Tok]) {
        const res = await handleFetch(makeRequest(TEST_KEY, tok), env);
        expect(res.status).toBe(401);
        expect(res.headers.get("Cache-Control")).toBe("private, no-store");
        expect(res.headers.get("X-QMeet-Cache")).toBe("BYPASS");
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it("verifies UTF-8 object keys encoded segment-by-segment in URL", async () => {
      const utf8Key = "qmeet/statuses/user-1/café-vidéo.mp4";
      const encodedPath = utf8Key
        .split("/")
        .map((seg) => encodeURIComponent(seg))
        .join("/");
      mockB2Success(200, Buffer.from("utf8-video-bytes"));

      const res = await handleFetch(makeRequest(encodedPath, validToken(utf8Key)), env);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("utf8-video-bytes");
    });

    it("rejects traversal and dot segments in token key", async () => {
      const traversalKey = "qmeet/statuses/../secret.png";
      const encodedPath = "qmeet/statuses/%2e%2e/secret.png";
      const res = await handleFetch(
        makeRequest(encodedPath, validToken(traversalKey)),
        env
      );
      expect(res.status).toBe(400);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe("Range requests served from Cloudflare cache on HIT", () => {
    it("serves byte ranges from cached 200 object without fetching B2", async () => {
      const fullPayload = Buffer.from("0123456789ABCDEF");
      mockB2Success(200, fullPayload);

      // First full GET populates cache (MISS -> 1 B2 fetch)
      const missRes = await handleFetch(makeRequest(TEST_KEY, validToken()), env);
      expect(missRes.status).toBe(200);
      expect(missRes.headers.get("X-QMeet-Cache")).toBe("MISS");
      expect(await missRes.text()).toBe("0123456789ABCDEF");
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Second request with Range + different valid token: HIT from cache, 0 extra B2 fetches
      const token2 = signTestJwt(
        { sub: "user-2", key: TEST_KEY, purpose: "media", exp: Math.floor(Date.now() / 1000) + 600 },
        JWT_SECRET
      );
      const rangeRes1 = await handleFetch(
        makeRequest(TEST_KEY, token2, "GET", { Range: "bytes=2-5" }),
        env
      );
      expect(rangeRes1.status).toBe(206);
      expect(rangeRes1.headers.get("X-QMeet-Cache")).toBe("HIT");
      expect(rangeRes1.headers.get("Content-Range")).toBe("bytes 2-5/16");
      expect(rangeRes1.headers.get("Content-Length")).toBe("4");
      expect(await rangeRes1.text()).toBe("2345");
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Open-ended range
      const rangeRes2 = await handleFetch(
        makeRequest(TEST_KEY, validToken(), "GET", { Range: "bytes=10-" }),
        env
      );
      expect(rangeRes2.status).toBe(206);
      expect(rangeRes2.headers.get("X-QMeet-Cache")).toBe("HIT");
      expect(rangeRes2.headers.get("Content-Range")).toBe("bytes 10-15/16");
      expect(await rangeRes2.text()).toBe("ABCDEF");
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Suffix range
      const rangeRes3 = await handleFetch(
        makeRequest(TEST_KEY, validToken(), "GET", { Range: "bytes=-4" }),
        env
      );
      expect(rangeRes3.status).toBe(206);
      expect(rangeRes3.headers.get("Content-Range")).toBe("bytes 12-15/16");
      expect(await rangeRes3.text()).toBe("CDEF");
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Unsatisfiable range returns 416 without touching B2
      const rangeRes416 = await handleFetch(
        makeRequest(TEST_KEY, validToken(), "GET", { Range: "bytes=50-60" }),
        env
      );
      expect(rangeRes416.status).toBe(416);
      expect(rangeRes416.headers.get("Content-Range")).toBe("bytes */16");
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });
  });

  describe("Video preview thumbnails (-preview.webp)", () => {
    const PREVIEW_KEY = "qmeet/statuses/user-1/abc123-preview.webp";

    it("serves immutable WebP preview with long-lived CDN cache without affecting video TTL", async () => {
      mockB2Success(200, Buffer.from("fake-webp-bytes"), {
        "Content-Type": "application/octet-stream",
      });

      const missRes = await handleFetch(
        makeRequest(PREVIEW_KEY, validToken(PREVIEW_KEY)),
        env
      );
      expect(missRes.status).toBe(200);
      expect(missRes.headers.get("X-QMeet-Cache")).toBe("MISS");
      expect(missRes.headers.get("Content-Type")).toBe("image/webp");
      expect(missRes.headers.get("Cache-Control")).toBe(
        "public, max-age=31536000, immutable"
      );
      expect(await missRes.text()).toBe("fake-webp-bytes");

      const hitRes = await handleFetch(
        makeRequest(PREVIEW_KEY, validToken(PREVIEW_KEY)),
        env
      );
      expect(hitRes.status).toBe(200);
      expect(hitRes.headers.get("X-QMeet-Cache")).toBe("HIT");
      expect(hitRes.headers.get("Content-Type")).toBe("image/webp");
      expect(hitRes.headers.get("Cache-Control")).toBe(
        "public, max-age=31536000, immutable"
      );
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // Video objects keep their existing 3600s TTL and separate cache key
      const VIDEO_KEY = "qmeet/statuses/user-1/abc123.mp4";
      mockB2Success(200, Buffer.from("fake-mp4-bytes"), {
        "Content-Type": "video/mp4",
      });
      const videoRes = await handleFetch(
        makeRequest(VIDEO_KEY, validToken(VIDEO_KEY)),
        env
      );
      expect(videoRes.status).toBe(200);
      expect(videoRes.headers.get("Content-Type")).toBe("video/mp4");
      expect(videoRes.headers.get("Cache-Control")).toBe("public, max-age=3600");
    });

    it("enforces JWT validation for preview objects", async () => {
      const res = await handleFetch(
        makeRequest(PREVIEW_KEY, expiredToken(PREVIEW_KEY)),
        env
      );
      expect(res.status).toBe(401);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe("Voice Comment audio delivery (qmeet/voice-comments/)", () => {
    const VOICE_KEY = "qmeet/voice-comments/user-1/voice-comment-123";

    it("authorizes qmeet/voice-comments/ keys and serves 200 and 206 Range with audio/mp4", async () => {
      const audioBytes = Buffer.from("0123456789abcdefghij");
      mockB2Success(200, audioBytes, {
        "Content-Type": "audio/mp4",
        "Accept-Ranges": "bytes",
      });

      const fullRes = await handleFetch(
        makeRequest(VOICE_KEY, validToken(VOICE_KEY)),
        env
      );
      expect(fullRes.status).toBe(200);
      expect(fullRes.headers.get("Content-Type")).toBe("audio/mp4");
      expect(fullRes.headers.get("Accept-Ranges")).toBe("bytes");
      expect(await fullRes.text()).toBe("0123456789abcdefghij");

      // Cached 206 Range request (e.g., Android ExoPlayer / iOS AVPlayer)
      const rangeRes = await handleFetch(
        makeRequest(VOICE_KEY, validToken(VOICE_KEY), "GET", {
          Range: "bytes=0-9",
        }),
        env
      );
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("Content-Type")).toBe("audio/mp4");
      expect(rangeRes.headers.get("Content-Range")).toBe("bytes 0-9/20");
      expect(rangeRes.headers.get("Content-Length")).toBe("10");
      expect(await rangeRes.text()).toBe("0123456789");
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("still rejects unauthorized key prefixes with 403", async () => {
      const badKey = "qmeet/private/secret.m4a";
      const res = await handleFetch(
        makeRequest(badKey, validToken(badKey)),
        env
      );
      expect(res.status).toBe(403);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });
});
