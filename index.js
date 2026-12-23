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
 *   2. Sign a GET request to B2 with AWS SigV4 and stream the object body
 *      straight back to the client (no arrayBuffer() buffering).
 *   3. Return Cache-Control: private, no-store.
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

const EMPTY_BODY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/* ------------------------------------------------------------------ */
/* Encoding helpers                                                   */
/* ------------------------------------------------------------------ */

function base64UrlDecode(input) {
  let base64 = input.replace(/-/g, "+").replace(/_/g, "/");
  while (base64.length % 4) {
    base64 += "=";
  }
  return atob(base64);
}

function base64UrlToBytes(input) {
  const binary = atob(
    input.replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "")
  );
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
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

/**
 * Verifies a media JWT and returns its payload.
 *
 * Required claims:
 *   - exp: numeric, strictly in the future
 *   - purpose: exactly "media"
 *   - key: string matching the requested object path
 * Signature: HS256 over header.payload using JWT_SECRET.
 *
 * Throws on any invalidity.
 */
async function verifyMediaJwt(token, secret) {
  const parts = token.split(".");
  if (parts.length !== 3) {
    throw new Error("Invalid token format");
  }

  const [headerB64, payloadB64, signatureB64] = parts;

  let header, payload;
  try {
    header = JSON.parse(base64UrlDecode(headerB64));
    payload = JSON.parse(base64UrlDecode(payloadB64));
  } catch {
    throw new Error("Invalid token encoding");
  }

  if (header.alg !== "HS256") {
    throw new Error("Unsupported token algorithm");
  }

  // exp must be a number and must not be expired.
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    throw new Error("Missing or invalid exp claim");
  }
  const now = Math.floor(Date.now() / 1000);
  if (payload.exp <= now) {
    throw new Error("Token expired");
  }

  // purpose must be exactly "media".
  if (payload.purpose !== "media") {
    throw new Error("Invalid token purpose");
  }

  // key must be a string.
  if (typeof payload.key !== "string" || payload.key.length === 0) {
    throw new Error("Missing or invalid key claim");
  }

  // Verify HS256 signature.
  const signingInput = new TextEncoder().encode(
    `${headerB64}.${payloadB64}`
  );
  const signature = base64UrlToBytes(signatureB64);
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const valid = await crypto.subtle.verify("HMAC", key, signature, signingInput);
  if (!valid) {
    throw new Error("Invalid token signature");
  }

  return payload;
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

  // Only GET is supported.
  if (request.method !== "GET") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "GET", "Cache-Control": "private, no-store" },
    });
  }

  // The object key lives in the path, segment-by-segment URL-encoded.
  const pathKey = url.pathname.slice(1); // strip leading "/"
  if (!pathKey) {
    return new Response("Missing object key", {
      status: 400,
      headers: { "Cache-Control": "private, no-store" },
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
    return new Response("Invalid URL encoding", {
      status: 400,
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  // Token is mandatory.
  const token = url.searchParams.get("token");
  if (!token) {
    return new Response("Missing token", {
      status: 401,
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  // Validate JWT.
  let payload;
  try {
    payload = await verifyMediaJwt(token, env.JWT_SECRET);
  } catch {
    return new Response("Invalid or expired token", {
      status: 401,
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  // B2 object key security.
  const KEY_PREFIX = "qmeet/statuses/";
  if (
    typeof payload.key !== "string" ||
    !payload.key.startsWith(KEY_PREFIX)
  ) {
    return new Response("Forbidden key prefix", {
      status: 403,
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  // Reject path traversal, empty segments, and null bytes in the token key.
  const keySegments = payload.key.split("/");
  if (
    keySegments.includes("..") ||
    keySegments.includes("") ||
    payload.key.includes("\0")
  ) {
    return new Response("Invalid object key", {
      status: 400,
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  // The decoded URL path must exactly match the token-embedded key.
  if (payload.key !== key) {
    return new Response("Token key mismatch", {
      status: 403,
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  // Build the B2 (S3-compatible) GET URL: /<bucket>/<key>
  const b2Url = `${B2_ENDPOINT}/${B2_BUCKET_NAME}/${pathKey}`;

  // Forward the client Range header (e.g. video seeking) and include it in
  // the SigV4 signature so the request remains valid.
  const rangeHeader = request.headers.get("Range");
  const extraSignedHeaders = rangeHeader
    ? [["range", rangeHeader]]
    : [];

  // SigV4-sign the outgoing request.
  const signHeaders = await signV4Get(
    b2Url,
    env.B2_KEY_ID,
    env.B2_APPLICATION_KEY,
    B2_REGION,
    SIGV4_SERVICE,
    extraSignedHeaders
  );

  // Fetch from B2. Do NOT read the body into memory — pass the ReadableStream
  // straight through to the client response.
  let b2Response;
  try {
    b2Response = await fetch(b2Url, {
      method: "GET",
      headers: signHeaders,
      // `redirect: manual` avoids following B2 redirects that could leak
      // credentials to a different host.
      redirect: "manual",
    });
  } catch {
    return new Response("Upstream fetch failed", {
      status: 502,
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  // Preserve B2 response status (including 206 Partial Content).
  if (!b2Response.ok) {
    return new Response("Object not found", {
      status: b2Response.status >= 400 ? b2Response.status : 502,
      headers: { "Cache-Control": "private, no-store" },
    });
  }

  // Forward selected B2 response headers when present.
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
  forwardHeaders["Cache-Control"] = "private, no-store";

  // Stream B2's response body directly to the client (no arrayBuffer()).
  return new Response(b2Response.body, {
    status: b2Response.status,
    headers: forwardHeaders,
  });
}

export default {
  fetch: handleRequest,
};
