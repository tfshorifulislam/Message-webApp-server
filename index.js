/**
 * qmeet-media Cloudflare Worker
 *
 * Proxies private Backblaze B2 (S3-compatible) media objects through an
 * authenticated, short-lived JWT. The backend signs URLs like:
 *
 *   https://<worker>/<encodedKey>?token=<jwt>
 *
 * where the JWT carries `{ sub, key, purpose: "media", exp }`.
 *
 * Responsibilities:
 *   1. Validate the JWT (exp present + not expired, purpose === "media",
 *      key matches the requested URL path, signature valid).
 *   2. Cache immutable media by object key only after successful JWT
 *      validation; never cache errors, invalid JWT responses, or missing
 *      B2 objects.
 *   3. Sign a GET request to B2 with AWS SigV4 and stream the object body
 *      straight back to the client (no arrayBuffer() buffering).
 *   4. Return Cache-Control: private, no-store for unauthenticated/error
 *      responses; public, max-age=3600 for cached full-object responses.
 *
 * Cloudflare Workers compatibility notes:
 *   - The `Host` header is FORBIDDEN to set manually in `fetch()`. It is
 *     derived automatically from the request URL. For SigV4 we therefore
 *     derive the host from the same URL we are signing and fetching, so the
 *     signed host always matches the transmitted host.
 *   - No `@aws-sdk` or `jsonwebtoken` — everything is implemented with the
 *     Worker Web Crypto API so it runs unbundled.
 */

const B2_ENDPOINT = "https://s3.eu-central-003.backblazeb2.com";
const B2_REGION = "eu-central-003";
const B2_BUCKET_NAME = "qmeet-media";
const SIGV4_SERVICE = "s3";
const VIDEO_PREVIEW_SUFFIX = "-preview.webp";
const MEDIA_CACHE_CONTROL = "public, max-age=3600";
const PREVIEW_CACHE_CONTROL = "public, max-age=31536000, immutable";

function isVideoPreviewKey(key) {
  return (
    typeof key === "string" &&
    key.startsWith("qmeet/statuses/") &&
    key.endsWith(VIDEO_PREVIEW_SUFFIX)
  );
}

const EMPTY_BODY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/* ------------------------------------------------------------------ */
/* Encoding helpers                                                   */
/* ------------------------------------------------------------------ */

function base64UrlToBytes(input) {
  if (typeof input !== "string" || input.length === 0 || !/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new Error("Invalid base64url segment");
  }
  let base64 = input.replace(/-/g, "+").replace(/_/g, "/");
  while (base64.length % 4) {
    base64 += "=";
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function base64UrlDecode(input) {
  return new TextDecoder().decode(base64UrlToBytes(input));
}

function hexEncode(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Percent-decodes a single URL path segment safely.
 * Returns null on malformed encoding so the caller can return HTTP 400
 * instead of throwing an unhandled Worker error.
 */
function safeDecodeURIComponent(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Crypto helpers                                                     */
/* ------------------------------------------------------------------ */

async function sha256(data) {
  const buf =
    typeof data === "string" ? new TextEncoder().encode(data) : data;
  const hash = await crypto.subtle.digest("SHA-256", buf);
  return new Uint8Array(hash);
}

async function hmacSha256(key, data) {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", cryptoKey, data);
  return new Uint8Array(sig);
}

/* ------------------------------------------------------------------ */
/* JWT verification (HS256)                                           */
/* ------------------------------------------------------------------ */

class JwtValidationError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

/**
 * Verifies a media JWT and returns its payload.
 *
 * Required claims:
 *   - exp: numeric, strictly in the future
 *   - purpose: exactly "media"
 *   - key: string matching the requested object path
 * Signature: HS256 over header.payload using JWT_SECRET.
 *
 * Throws JwtValidationError on any invalidity.
 */
async function verifyMediaJwt(token, secret) {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new JwtValidationError("missing-secret", "JWT secret not configured");
  }
  if (typeof token !== "string" || token.length === 0) {
    throw new JwtValidationError("malformed", "Invalid token format");
  }

  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    throw new JwtValidationError("malformed", "Invalid token format");
  }

  const [headerB64, payloadB64, signatureB64] = parts;

  let header, payload;
  try {
    header = JSON.parse(base64UrlDecode(headerB64));
    payload = JSON.parse(base64UrlDecode(payloadB64));
  } catch {
    throw new JwtValidationError("malformed", "Invalid token encoding");
  }

  if (
    !header ||
    typeof header !== "object" ||
    !payload ||
    typeof payload !== "object"
  ) {
    throw new JwtValidationError("malformed", "Invalid token structure");
  }

  if (header.alg !== "HS256") {
    throw new JwtValidationError("unsupported-alg", "Unsupported token algorithm");
  }

  const now = Math.floor(Date.now() / 1000);
  if (payload.nbf !== undefined) {
    if (
      typeof payload.nbf !== "number" ||
      !Number.isFinite(payload.nbf) ||
      payload.nbf > now
    ) {
      throw new JwtValidationError("not-yet-valid", "Token not yet valid");
    }
  }

  // exp must be a number and must not be expired.
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    throw new JwtValidationError("missing-exp", "Missing or invalid exp claim");
  }
  if (payload.exp <= now) {
    throw new JwtValidationError("expired", "Token expired");
  }

  // purpose must be exactly "media".
  if (payload.purpose !== "media") {
    throw new JwtValidationError("invalid-purpose", "Invalid token purpose");
  }

  // key must be a non-empty string.
  if (typeof payload.key !== "string" || payload.key.length === 0) {
    throw new JwtValidationError("missing-key", "Missing or invalid key claim");
  }

  // Verify HS256 signature.
  let signature;
  try {
    signature = base64UrlToBytes(signatureB64);
  } catch {
    throw new JwtValidationError("malformed", "Invalid token signature encoding");
  }
  const signingInput = new TextEncoder().encode(
    `${headerB64}.${payloadB64}`
  );
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const valid = await crypto.subtle.verify("HMAC", key, signature, signingInput);
  if (!valid) {
    throw new JwtValidationError("bad-signature", "Invalid token signature");
  }

  return payload;
}

/**
 * Parses a single HTTP `Range: bytes=...` header against a known total byte length.
 * Returns null if the header is missing, malformed, or multi-range (caller falls
 * back to B2). Returns `{ unsatisifiable: true }` when the range falls outside
 * `[0, totalLength - 1]`.
 */
function parseByteRange(rangeHeader, totalLength) {
  if (
    typeof rangeHeader !== "string" ||
    !Number.isFinite(totalLength) ||
    totalLength <= 0
  ) {
    return null;
  }
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=") || trimmed.includes(",")) {
    return null;
  }
  const spec = trimmed.slice(6).trim();
  const dashIdx = spec.indexOf("-");
  if (dashIdx === -1) return null;

  const startStr = spec.slice(0, dashIdx).trim();
  const endStr = spec.slice(dashIdx + 1).trim();

  if (startStr === "" && endStr === "") return null;

  if (startStr === "") {
    if (!/^\d+$/.test(endStr)) return null;
    const suffixLength = Number(endStr);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) {
      return { unsatisfiable: true };
    }
    const start = Math.max(0, totalLength - suffixLength);
    return { start, end: totalLength - 1, unsatisfiable: false };
  }

  if (!/^\d+$/.test(startStr)) return null;
  const start = Number(startStr);
  if (!Number.isFinite(start) || start < 0 || start >= totalLength) {
    return { unsatisfiable: true };
  }

  if (endStr === "") {
    return { start, end: totalLength - 1, unsatisfiable: false };
  }

  if (!/^\d+$/.test(endStr)) return null;
  const rawEnd = Number(endStr);
  if (!Number.isFinite(rawEnd) || rawEnd < start) {
    return { unsatisfiable: true };
  }
  const end = Math.min(rawEnd, totalLength - 1);
  return { start, end, unsatisfiable: false };
}

/**
 * Slices a ReadableStream to emit only bytes in `[start, end]` (inclusive)
 * without buffering the entire object into memory.
 */
function sliceReadableStream(stream, start, end) {
  const reader = stream.getReader();
  let offset = 0;

  return new ReadableStream({
    async pull(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          const chunkStart = offset;
          const chunkEnd = offset + value.byteLength - 1;
          offset += value.byteLength;

          if (chunkEnd < start) {
            continue;
          }
          if (chunkStart > end) {
            await reader.cancel().catch(() => {});
            controller.close();
            return;
          }

          const sliceFrom = Math.max(0, start - chunkStart);
          const sliceTo = Math.min(value.byteLength, end - chunkStart + 1);
          controller.enqueue(value.subarray(sliceFrom, sliceTo));

          if (chunkEnd >= end) {
            controller.close();
            void reader.cancel().catch(() => {});
            return;
          }
          return;
        }
      } catch (err) {
        controller.error(err);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}




/* ------------------------------------------------------------------ */
/* AWS SigV4 signing for S3-compatible GET                            */
/* ------------------------------------------------------------------ */

/**
 * Produces the SigV4 Authorization header values for a GET request with
 * no body to an S3-compatible endpoint.
 *
 * `extraSignedHeaders` (array of [name, value]) are headers that are both
 * signed and included in the outgoing request, e.g. `Range`. They are
 * appended to the canonical headers and signed-headers list so the
 * signature remains valid when forwarded to B2.
 *
 * IMPORTANT (Cloudflare Workers): the `Host` header cannot be set
 * manually in `fetch()` — it is derived automatically from the request
 * URL. We therefore derive `host` from the same URL we sign and fetch,
 * guaranteeing the signed host matches the transmitted host. We do NOT
 * add `host` to the outgoing `headers` object.
 */
async function signV4Get(
  requestUrl,
  accessKey,
  secretKey,
  region,
  service,
  extraSignedHeaders = []
) {
  const url = new URL(requestUrl);
  const host = url.hostname;
  const path = url.pathname;
  const query = url.search; // includes leading "?"

  const now = new Date();
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
  const dateStamp = amzDate.slice(0, 8);

  // Collect all headers to be signed, normalize names to lowercase, then
  // sort alphabetically by header name. This single sorted list is used to
  // build both canonicalHeaders and signedHeaders so they stay in sync.
  const headerEntries = [
    ["host", host],
    ["x-amz-content-sha256", EMPTY_BODY_SHA256],
    ["x-amz-date", amzDate],
    ...extraSignedHeaders.map(([name, value]) => [name.toLowerCase(), value]),
  ];
  headerEntries.sort((a, b) => a[0].localeCompare(b[0]));

  const canonicalHeaders = headerEntries
    .map(([name, value]) => `${name}:${value}`)
    .join("\n");
  const signedHeaders = headerEntries.map(([name]) => name).join(";");

  const canonicalRequest = [
    "GET",
    path,
    query,
    canonicalHeaders,
    "", // blank line separates CanonicalHeaders from SignedHeaders
    signedHeaders,
    EMPTY_BODY_SHA256,
  ].join("\n");

  const hashedCanonicalRequest = hexEncode(await sha256(canonicalRequest));

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    hashedCanonicalRequest,
  ].join("\n");

  // Derive the signing key.
  const kDate = await hmacSha256(
    new TextEncoder().encode(`AWS4${secretKey}`),
    new TextEncoder().encode(dateStamp)
  );
  const kRegion = await hmacSha256(kDate, new TextEncoder().encode(region));
  const kService = await hmacSha256(
    kRegion,
    new TextEncoder().encode(service)
  );
  const kSigning = await hmacSha256(
    kService,
    new TextEncoder().encode("aws4_request")
  );

  const signature = hexEncode(
    await hmacSha256(kSigning, new TextEncoder().encode(stringToSign))
  );

  const authorizationHeader = [
    `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}`,
    `SignedHeaders=${signedHeaders}`,
    `Signature=${signature}`,
  ].join(", ");

  // Build outgoing headers from the same sorted entries used for signing,
  // excluding `host` (set automatically by fetch from the request URL). This
  // guarantees the transmitted headers exactly match the signed values.
  const outgoingHeaders = {
    "x-amz-date": amzDate,
    "x-amz-content-sha256": EMPTY_BODY_SHA256,
    authorization: authorizationHeader,
  };
  for (const [name, value] of headerEntries) {
    if (name === "host") continue;
    outgoingHeaders[name] = value;
  }

  return outgoingHeaders;
}

/* ------------------------------------------------------------------ */
/* Request handler                                                    */
/* ------------------------------------------------------------------ */

async function handleRequest(request, env) {
  const url = new URL(request.url);
  let b2Fetched = false;
  const b2Endpoint = (env?.B2_ENDPOINT || B2_ENDPOINT).replace(/\/+$/, "");
  const b2Region = env?.B2_REGION || B2_REGION;
  const b2BucketName = env?.B2_BUCKET_NAME || B2_BUCKET_NAME;

  // Only GET and HEAD are supported.
  if (request.method !== "GET" && request.method !== "HEAD") {
    console.log(
      `[media-diag] cache BYPASS method=${request.method} b2Fetched=${b2Fetched}`
    );
    return new Response("Method not allowed", {
      status: 405,
      headers: {
        Allow: "GET, HEAD",
        "Cache-Control": "private, no-store",
        "X-QMeet-Cache": "BYPASS",
      },
    });
  }

  if (!env || typeof env.JWT_SECRET !== "string" || env.JWT_SECRET.length === 0) {
    console.log(
      `[media-diag] cache BYPASS missing-jwt-secret b2Fetched=${b2Fetched}`
    );
    return new Response("Server configuration error", {
      status: 500,
      headers: { "Cache-Control": "private, no-store", "X-QMeet-Cache": "BYPASS" },
    });
  }

  // The object key lives in the path, segment-by-segment URL-encoded.
  const pathKey = url.pathname.slice(1); // strip leading "/"
  if (!pathKey) {
    console.log(
      `[media-diag] cache BYPASS missing-key b2Fetched=${b2Fetched}`
    );
    return new Response("Missing object key", {
      status: 400,
      headers: { "Cache-Control": "private, no-store", "X-QMeet-Cache": "BYPASS" },
    });
  }

  // Decode each segment safely inside a try/catch so malformed percent
  // encoding always returns HTTP 400 instead of an unhandled Worker error.
  let key;
  try {
    key = pathKey
      .split("/")
      .map((segment) => {
        const decoded = safeDecodeURIComponent(segment);
        if (decoded === null) {
          throw new Error("Invalid URL encoding");
        }
        return decoded;
      })
      .join("/");
  } catch {
    console.log(
      `[media-diag] cache BYPASS invalid-encoding b2Fetched=${b2Fetched}`
    );
    return new Response("Invalid URL encoding", {
      status: 400,
      headers: { "Cache-Control": "private, no-store", "X-QMeet-Cache": "BYPASS" },
    });
  }

  // Token is mandatory.
  const token = url.searchParams.get("token");
  if (!token) {
    console.log(
      `[media-diag] cache BYPASS missing-token b2Fetched=${b2Fetched}`
    );
    return new Response("Missing token", {
      status: 401,
      headers: { "Cache-Control": "private, no-store", "X-QMeet-Cache": "BYPASS" },
    });
  }

  // Validate JWT (always before any cache access).
  let payload;
  try {
    payload = await verifyMediaJwt(token, env.JWT_SECRET);
  } catch (err) {
    const reason =
      err instanceof JwtValidationError ? err.reason : "invalid";
    console.log(
      `[media-diag] cache BYPASS invalid-jwt reason=${reason} b2Fetched=${b2Fetched}`
    );
    return new Response("Invalid or expired token", {
      status: 401,
      headers: { "Cache-Control": "private, no-store", "X-QMeet-Cache": "BYPASS" },
    });
  }

  // B2 object key security.
  const ALLOWED_KEY_PREFIXES = ["qmeet/statuses/", "qmeet/voice-comments/"];
  if (
    typeof payload.key !== "string" ||
    !ALLOWED_KEY_PREFIXES.some((prefix) => payload.key.startsWith(prefix))
  ) {
    return new Response("Forbidden key prefix", {
      status: 403,
      headers: { "Cache-Control": "private, no-store", "X-QMeet-Cache": "BYPASS" },
    });
  }

  // Reject path traversal, dot segments, empty segments, and null bytes in the token key.
  const keySegments = payload.key.split("/");
  if (
    keySegments.includes("..") ||
    keySegments.includes(".") ||
    keySegments.includes("") ||
    payload.key.includes("\0")
  ) {
    console.log(
      `[media-diag] cache BYPASS invalid-key b2Fetched=${b2Fetched}`
    );
    return new Response("Invalid object key", {
      status: 400,
      headers: { "Cache-Control": "private, no-store", "X-QMeet-Cache": "BYPASS" },
    });
  }

  // The decoded URL path must exactly match the token-embedded key.
  if (payload.key !== key) {
    console.log(
      `[media-diag] cache BYPASS key-mismatch b2Fetched=${b2Fetched}`
    );
    return new Response("Token key mismatch", {
      status: 403,
      headers: { "Cache-Control": "private, no-store", "X-QMeet-Cache": "BYPASS" },
    });
  }

  // HEAD requests bypass cache — fetch headers only from B2.
  if (request.method === "HEAD") {
    const b2Url = `${b2Endpoint}/${b2BucketName}/${pathKey}`;
    const signHeaders = await signV4Get(
      b2Url,
      env.B2_KEY_ID,
      env.B2_APPLICATION_KEY,
      b2Region,
      SIGV4_SERVICE
    );
    let headResponse;
    try {
      b2Fetched = true;
      headResponse = await fetch(b2Url, {
        method: "HEAD",
        headers: signHeaders,
        redirect: "manual",
      });
    } catch {
      return new Response("Upstream fetch failed", {
        status: 502,
        headers: { "Cache-Control": "private, no-store", "X-QMeet-Cache": "BYPASS" },
      });
    }
    if (!headResponse.ok) {
      return new Response("Object not found", {
        status: headResponse.status >= 400 ? headResponse.status : 502,
        headers: { "Cache-Control": "private, no-store", "X-QMeet-Cache": "BYPASS" },
      });
    }
    const forwardHeaders = {};
    for (const h of [
      "Content-Range",
      "Accept-Ranges",
      "Content-Length",
      "Content-Type",
      "ETag",
    ]) {
      const value = headResponse.headers.get(h);
      if (value !== null) forwardHeaders[h] = value;
    }
    forwardHeaders["Cache-Control"] = "private, no-store";
    forwardHeaders["X-QMeet-Cache"] = "BYPASS";
    console.log(
      `[media-diag] cache BYPASS key=${key} method=HEAD b2Fetched=${b2Fetched}`
    );
    return new Response(null, {
      status: headResponse.status,
      headers: forwardHeaders,
    });
  }

  // GET requests: check Range header.
  const isPreview = isVideoPreviewKey(key);
  const cacheControlValue = isPreview
    ? PREVIEW_CACHE_CONTROL
    : MEDIA_CACHE_CONTROL;
  const rangeHeader = request.headers.get("Range");
  const isRangeRequest = rangeHeader !== null;

  // Cache lookup: after JWT validation, key-based only (token stripped).
  // If the full 200 object is already cached, we can serve both full GETs and
  // byte-range GETs directly from Cloudflare Cache without touching B2.
  let cachedResponse = null;
  const cacheUrl = `${url.origin}${url.pathname}`;
  const cacheRequest = new Request(cacheUrl, { method: "GET" });
  try {
    cachedResponse = await caches.default.match(cacheRequest);
  } catch {
    // Cache lookup failure is non-fatal; proceed to B2.
  }

  if (cachedResponse) {
    if (!isRangeRequest) {
      const headers = new Headers(cachedResponse.headers);
      headers.set("X-QMeet-Cache", "HIT");
      headers.set("Cache-Control", cacheControlValue);
      if (isPreview) {
        headers.set("Content-Type", "image/webp");
      }
      if (!headers.has("Accept-Ranges")) {
        headers.set("Accept-Ranges", "bytes");
      }
      console.log(
        `[media-diag] cache HIT key=${key} preview=${isPreview} b2Fetched=${b2Fetched}`
      );
      return new Response(cachedResponse.body, {
        status: cachedResponse.status,
        headers: headers,
      });
    }

    const totalLengthRaw = cachedResponse.headers.get("Content-Length");
    const totalLength = totalLengthRaw ? Number(totalLengthRaw) : NaN;
    const parsedRange = parseByteRange(rangeHeader, totalLength);

    if (parsedRange && parsedRange.unsatisfiable) {
      void cachedResponse.body?.cancel?.().catch(() => {});
      console.log(
        `[media-diag] cache HIT key=${key} range=416 b2Fetched=${b2Fetched}`
      );
      return new Response("Requested range not satisfiable", {
        status: 416,
        headers: {
          "Content-Range": `bytes */${totalLength}`,
          "Cache-Control": "private, no-store",
          "X-QMeet-Cache": "HIT",
        },
      });
    }

    if (parsedRange && cachedResponse.body) {
      const { start, end } = parsedRange;
      const slicedBody = sliceReadableStream(cachedResponse.body, start, end);
      const headers = new Headers(cachedResponse.headers);
      headers.set("Content-Range", `bytes ${start}-${end}/${totalLength}`);
      headers.set("Content-Length", String(end - start + 1));
      headers.set("Accept-Ranges", "bytes");
      headers.set("Cache-Control", cacheControlValue);
      headers.set("X-QMeet-Cache", "HIT");
      console.log(
        `[media-diag] cache HIT key=${key} range=true b2Fetched=${b2Fetched}`
      );
      return new Response(slicedBody, {
        status: 206,
        headers,
      });
    }

    // Multi-range or missing Content-Length in cached entry: close stream and fall back to B2.
    void cachedResponse.body?.cancel?.().catch(() => {});
  }

  // Cache MISS or unservable Range: fetch from B2.
  if (!isRangeRequest) {
    console.log(
      `[media-diag] cache MISS key=${key} b2Fetched=${b2Fetched}`
    );
  } else {
    console.log(
      `[media-diag] cache BYPASS key=${key} range=true b2Fetched=${b2Fetched}`
    );
  }

  const b2Url = `${b2Endpoint}/${b2BucketName}/${pathKey}`;
  const extraSignedHeaders = isRangeRequest
    ? [["range", rangeHeader]]
    : [];

  // SigV4-sign the outgoing request.
  const signHeaders = await signV4Get(
    b2Url,
    env.B2_KEY_ID,
    env.B2_APPLICATION_KEY,
    b2Region,
    SIGV4_SERVICE,
    extraSignedHeaders
  );

  // Fetch from B2. Do NOT read the body into memory — pass the ReadableStream
  // straight through to the client response.
  let b2Response;
  try {
    b2Fetched = true;
    b2Response = await fetch(b2Url, {
      method: "GET",
      headers: signHeaders,
      // `redirect: manual` avoids following B2 redirects that could leak
      // credentials to a different host.
      redirect: "manual",
    });
  } catch {
    console.log(
      `[media-diag] cache BYPASS b2-fetch-error key=${key} b2Fetched=${b2Fetched}`
    );
    return new Response("Upstream fetch failed", {
      status: 502,
      headers: {
        "Cache-Control": "private, no-store",
        "X-QMeet-Cache": isRangeRequest ? "BYPASS" : "MISS",
      },
    });
  }

  // Do not cache errors or missing B2 objects.
  if (!b2Response.ok) {
    console.log(
      `[media-diag] cache BYPASS b2-status-${b2Response.status} key=${key} b2Fetched=${b2Fetched}`
    );
    return new Response("Object not found", {
      status: b2Response.status >= 400 ? b2Response.status : 502,
      headers: {
        "Cache-Control": "private, no-store",
        "X-QMeet-Cache": isRangeRequest ? "BYPASS" : "MISS",
      },
    });
  }

  // Build response headers forwarded from B2 when present.
  const forwardHeaders = {};
  for (const h of [
    "Content-Range",
    "Accept-Ranges",
    "Content-Length",
    "Content-Type",
    "ETag",
  ]) {
    const value = b2Response.headers.get(h);
    if (value !== null) {
      forwardHeaders[h] = value;
    }
  }

  const isCacheable = b2Response.status === 200 && !isRangeRequest;

  if (isCacheable) {
    forwardHeaders["Cache-Control"] = cacheControlValue;
    if (isPreview) {
      forwardHeaders["Content-Type"] = "image/webp";
    }
    if (!forwardHeaders["Accept-Ranges"]) {
      forwardHeaders["Accept-Ranges"] = "bytes";
    }
    forwardHeaders["X-QMeet-Cache"] = "MISS";

    // Clone for cache storage before consuming the body for the client.
    // Each request has its own b2Response from its own fetch(), so
    // concurrent misses do not share or corrupt streams.
    const cacheResponse = b2Response.clone();
    const cacheHeaders = new Headers(cacheResponse.headers);
    cacheHeaders.set("Cache-Control", cacheControlValue);
    if (isPreview) {
      cacheHeaders.set("Content-Type", "image/webp");
    }
    if (!cacheHeaders.has("Accept-Ranges")) {
      cacheHeaders.set("Accept-Ranges", "bytes");
    }
    cacheHeaders.delete("X-QMeet-Cache");

    try {
      await caches.default.put(
        cacheRequest,
        new Response(cacheResponse.body, {
          status: cacheResponse.status,
          headers: cacheHeaders,
        })
      );
    } catch {
      // Cache put failure is non-fatal; client still gets the response.
    }

    return new Response(b2Response.body, {
      status: b2Response.status,
      headers: forwardHeaders,
    });
  }

  // Range request on cache MISS: BYPASS, never cache partial content.
  forwardHeaders["Cache-Control"] = "private, no-store";
  forwardHeaders["X-QMeet-Cache"] = "BYPASS";
  console.log(
    `[media-diag] cache BYPASS key=${key} range=true b2Fetched=${b2Fetched}`
  );
  return new Response(b2Response.body, {
    status: b2Response.status,
    headers: forwardHeaders,
  });
}

export default {
  fetch: handleRequest,
};
