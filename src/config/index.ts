import dotenv from "dotenv";
import path from "path";

dotenv.config({
  path: path.join(process.cwd(), ".env"),
});

function getRequiredEnv(name: string, fallbackName?: string): string {
  const value = process.env[name] || (fallbackName ? process.env[fallbackName] : undefined);
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parseUrlList(value: string | undefined): string[] {
  if (!value) return [];
  return Array.from(
    new Set(
      value
        .split(/[\s,]+/)
        .map((item) => item.trim())
        .filter(Boolean)
    )
  );
}

const DEFAULT_STUN_SERVERS = [
  "stun:stun.l.google.com:19302",
  "stun:stun1.l.google.com:19302",
  "stun:stun.cloudflare.com:3478",
];

const configuredStunServerUrls = parseUrlList(
  process.env.STUN_SERVER_URLS || process.env.STUN_SERVER_URL
);
const stunServerUrls =
  configuredStunServerUrls.length > 0
    ? configuredStunServerUrls
    : DEFAULT_STUN_SERVERS;
const turnServerUrls = parseUrlList(
  process.env.TURN_SERVER_URLS ||
    process.env.TURN_URLS ||
    process.env.TURN_SERVER_URL ||
    process.env.TURN_URL
);

const nodeEnv = process.env.NODE_ENV || "development";
const isProduction = nodeEnv === "production";
const backendUrl = (process.env.BACKEND_URL || "http://localhost:8000").replace(/\/+$/, "");
const frontendUrl = (process.env.FRONTEND_URL || "http://localhost:3000").replace(/\/+$/, "");
const googleCallbackPath = "/api/auth/google/callback";
const googleCallbackUrl = (
  process.env.GOOGLE_CALLBACK_URL ||
  `${isProduction ? frontendUrl : backendUrl}${googleCallbackPath}`
).replace(/\/+$/, "");

export const config = {
  nodeEnv,
  isProduction,
  port: Number(process.env.PORT) || 8000,
  databaseUrl: getRequiredEnv("DATABASE_URL_POOLED", "DATABASE_URL"),
  google: {
    clientId: getRequiredEnv("GOOGLE_CLIENT_ID"),
    clientSecret: getRequiredEnv("GOOGLE_CLIENT_SECRET"),
    callbackPath: googleCallbackPath,
    callbackUrl: googleCallbackUrl,
  },
  backendUrl,
  frontendUrl,
  jwt: {
    secret: getRequiredEnv("JWT_SECRET"),
    expiresIn: process.env.JWT_EXPIRES_IN || "7d",
  },
  cookie: {
    authName: "callink_token",
    oauthStateName: "callink_oauth_state",
    csrfName: "callink_csrf",
  },
  webrtc: {
    stunServerUrls,
    turnServerUrls,
    // Backward-compatible single-value aliases.
    stunServerUrl: stunServerUrls[0] ?? "",
    turnServerUrl: turnServerUrls[0] ?? "",
    turnUsername: process.env.TURN_USERNAME || "",
    turnCredential: process.env.TURN_CREDENTIAL || "",
    // When set, short-lived TURN credentials are derived from this shared
    // secret (coturn `static-auth-secret` / TURN REST API).
    turnSecret: process.env.TURN_SECRET || "",
    turnCredentialTtlSeconds:
      Number(process.env.TURN_CREDENTIAL_TTL_SECONDS) || 3600,
  },
  livekit: {
    apiKey: (process.env.LIVEKIT_API_KEY || "").trim(),
    apiSecret: (process.env.LIVEKIT_API_SECRET || "").trim(),
    url: (process.env.LIVEKIT_URL || "").trim().replace(/\/+$/, ""),
  },
  livekitDirect: {
    apiKey: (process.env.LIVEKIT_API_KEY_1 || "").trim(),
    apiSecret: (process.env.LIVEKIT_API_SECRET_1 || "").trim(),
    url: (process.env.LIVEKIT_URL_1 || "").trim().replace(/\/+$/, ""),
  },
  cloudinary: {
    cloudName: (process.env.CLOUDINARY_CLOUD_NAME || "").trim(),
    apiKey: (process.env.CLOUDINARY_API_KEY || "").trim(),
    apiSecret: (process.env.CLOUDINARY_API_SECRET || "").trim(),
  },
  workerMediaUrl: (
    process.env.WORKER_MEDIA_URL ||
    "https://qmeet-media.tfshorifulislam.workers.dev/"
  ).replace(/\/+$/, ""),
} as const;

export default config;
