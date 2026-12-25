import jwt, { SignOptions } from "jsonwebtoken";
import config from "../config";
import { AppError } from "./app-error";

export interface JwtPayload {
  sub: string;
  email: string;
  purpose?: "auth" | "socket";
}

export function signAuthToken(payload: Omit<JwtPayload, "purpose">): string {
  const options: SignOptions = {
    expiresIn: config.jwt.expiresIn as SignOptions["expiresIn"],
  };

  return jwt.sign({ ...payload, purpose: "auth" }, config.jwt.secret, options);
}

export function signSocketToken(payload: Omit<JwtPayload, "purpose">): string {
  return jwt.sign({ ...payload, purpose: "socket" }, config.jwt.secret, {
    expiresIn: "2m",
  });
}

export const MEDIA_TOKEN_TTL_SECONDS = 3600;
export const MEDIA_TOKEN_BUCKET_SECONDS = 1800;

export interface SignMediaTokenOptions {
  expiresInSeconds?: number;
  nowSeconds?: number;
  bucketSeconds?: number;
}

export function signMediaToken(
  payload: { sub: string; key: string },
  options: SignMediaTokenOptions = {}
): string {
  const cleanKey = payload.key.trim().replace(/^\/+/, "");
  const nowSeconds =
    typeof options.nowSeconds === "number" && Number.isFinite(options.nowSeconds)
      ? Math.floor(options.nowSeconds)
      : Math.floor(Date.now() / 1000);
  const ttlSeconds =
    typeof options.expiresInSeconds === "number" &&
    Number.isFinite(options.expiresInSeconds) &&
    options.expiresInSeconds > 0
      ? Math.floor(options.expiresInSeconds)
      : MEDIA_TOKEN_TTL_SECONDS;
  const bucketSeconds =
    typeof options.bucketSeconds === "number" &&
    Number.isFinite(options.bucketSeconds) &&
    options.bucketSeconds > 0
      ? Math.floor(options.bucketSeconds)
      : options.expiresInSeconds !== undefined
        ? 1
        : MEDIA_TOKEN_BUCKET_SECONDS;

  const exp =
    bucketSeconds > 1
      ? Math.floor(nowSeconds / bucketSeconds) * bucketSeconds +
        bucketSeconds +
        ttlSeconds
      : nowSeconds + ttlSeconds;

  return jwt.sign(
    {
      sub: payload.sub,
      key: cleanKey,
      purpose: "media",
      exp,
    },
    config.jwt.secret,
    {
      algorithm: "HS256",
      noTimestamp: true,
    }
  );
}

function verifyTokenInternal(
  token: string,
  allowedPurposes: ReadonlySet<"auth" | "socket">
): JwtPayload {
  try {
    const decoded = jwt.verify(token, config.jwt.secret);
    if (typeof decoded === "string" || !decoded.sub || !decoded.email) {
      throw new AppError("Invalid authentication token", 401, "INVALID_TOKEN");
    }

    const purpose =
      decoded.purpose === "socket"
        ? "socket"
        : decoded.purpose === undefined || decoded.purpose === "auth"
          ? "auth"
          : null;

    if (!purpose || !allowedPurposes.has(purpose)) {
      throw new AppError("Invalid authentication token", 401, "INVALID_TOKEN");
    }

    return {
      sub: String(decoded.sub),
      email: String(decoded.email),
      purpose,
    };
  } catch (error) {
    if (error instanceof AppError) {
      throw error;
    }
    if (error instanceof jwt.TokenExpiredError) {
      throw new AppError("Authentication token has expired", 401, "TOKEN_EXPIRED");
    }
    throw new AppError("Invalid authentication token", 401, "INVALID_TOKEN");
  }
}

export function verifyAuthToken(token: string): JwtPayload {
  return verifyTokenInternal(token, new Set(["auth"]));
}

export function verifySocketToken(token: string): JwtPayload {
  return verifyTokenInternal(token, new Set(["auth", "socket"]));
}
