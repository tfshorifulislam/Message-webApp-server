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
  databaseUrl: getRequiredEnv("DATABASE_URL", "DATABASE_URL_POOLED"),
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
    stunServerUrl: process.env.STUN_SERVER_URL || "stun:stun.l.google.com:19302",
    turnServerUrl: process.env.TURN_SERVER_URL || "",
    turnUsername: process.env.TURN_USERNAME || "",
    turnCredential: process.env.TURN_CREDENTIAL || "",
  },
  livekit: {
    apiKey: (process.env.LIVEKIT_API_KEY || "").trim(),
    apiSecret: (process.env.LIVEKIT_API_SECRET || "").trim(),
    url: (process.env.LIVEKIT_URL || "").trim().replace(/\/+$/, ""),
  },
} as const;

export default config;
