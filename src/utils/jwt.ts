import jwt, { SignOptions } from "jsonwebtoken";
import config from "../config";
import { AppError } from "./app-error";

export interface JwtPayload {
  sub: string;
  email: string;
}

export function signAuthToken(payload: JwtPayload): string {
  const options: SignOptions = {
    expiresIn: config.jwt.expiresIn as SignOptions["expiresIn"],
  };

  return jwt.sign(payload, config.jwt.secret, options);
}

export function verifyAuthToken(token: string): JwtPayload {
  try {
    const decoded = jwt.verify(token, config.jwt.secret);
    if (typeof decoded === "string" || !decoded.sub || !decoded.email) {
      throw new AppError("Invalid authentication token", 401, "INVALID_TOKEN");
    }

    return {
      sub: String(decoded.sub),
      email: String(decoded.email),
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
