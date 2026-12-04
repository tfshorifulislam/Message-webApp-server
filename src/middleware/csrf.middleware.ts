import crypto from "crypto";
import { NextFunction, Request, Response } from "express";
import config from "../config";
import { AppError } from "../utils/app-error";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function isSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");

  if (bufA.length !== bufB.length) {
    return false;
  }

  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyCsrf(
  req: Request,
  _res: Response,
  next: NextFunction
): void {
  if (SAFE_METHODS.has(req.method.toUpperCase())) {
    next();
    return;
  }

  const hasBearerAuth = req.headers.authorization?.startsWith("Bearer ");
  const hasAuthCookie = Boolean(req.cookies?.[config.cookie.authName]);

  if (!hasAuthCookie || hasBearerAuth) {
    next();
    return;
  }

  const origin = req.headers.origin;
  if (origin && origin !== config.frontendUrl && origin !== config.backendUrl) {
    next(new AppError("Invalid request origin", 403, "CSRF_ORIGIN_MISMATCH"));
    return;
  }

  const csrfCookie = req.cookies?.[config.cookie.csrfName];
  const csrfHeader = req.headers["x-csrf-token"];

  if (
    typeof csrfCookie !== "string" ||
    typeof csrfHeader !== "string" ||
    !csrfCookie ||
    !isSafeStringEqual(csrfCookie, csrfHeader)
  ) {
    next(new AppError("Invalid or missing CSRF token", 403, "CSRF_INVALID"));
    return;
  }

  next();
}
