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

export function signMediaToken(payload: { sub: string; key: string }): string {
  return jwt.sign({ ...payload, purpose: "media" }, config.jwt.secret, {
    expiresIn: "5m",
  });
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
