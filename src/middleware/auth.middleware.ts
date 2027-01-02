import { NextFunction, Request, Response } from "express";
import config from "../config";
import { query } from "../config/database";
import type { AuthenticatedUser } from "../types/auth";
import { AppError } from "../utils/app-error";
import { verifyAuthToken } from "../utils/jwt";

interface UserAuthRow {
  id: string;
  email: string;
  name: string;
  username: string;
  is_active: boolean;
}

export function extractTokenFromRequest(req: Request): string | null {
  const cookieToken = req.cookies?.[config.cookie.authName];
  if (typeof cookieToken === "string" && cookieToken.length > 0) {
    return cookieToken;
  }

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    return token.length > 0 ? token : null;
  }

  return null;
}

export async function authenticate(
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (req.user) {
      next();
      return;
    }

    const token = extractTokenFromRequest(req);
    if (!token) {
      console.warn("[Auth] Missing token", {
        path: req.originalUrl,
        hasCookieHeader: Boolean(req.headers.cookie),
        cookieNames: req.cookies ? Object.keys(req.cookies) : [],
        origin: req.headers.origin ?? null,
      });
      throw new AppError("Authentication required", 401, "UNAUTHORIZED");
    }

    const payload = verifyAuthToken(token);

    const result = await query<UserAuthRow>(
      "SELECT id, email, name, username, is_active FROM users WHERE id = $1",
      [payload.sub]
    );

    const user = result.rows[0];
    if (!user) {
      throw new AppError("Authenticated user no longer exists", 401, "UNAUTHORIZED");
    }

    if (!user.is_active) {
      throw new AppError("User account is inactive", 403, "ACCOUNT_INACTIVE");
    }

    const authenticatedUser: AuthenticatedUser = {
      id: user.id,
      email: user.email,
      name: user.name,
      username: user.username,
    };

    req.user = authenticatedUser;

    if (!config.isProduction || process.env.AUTH_DEBUG_LOGS === "true") {
      console.info("[Auth] Authenticated", {
        path: req.originalUrl,
        via: req.cookies?.[config.cookie.authName] ? "cookie" : "bearer",
        origin: req.headers.origin ?? null,
      });
    }

    next();
  } catch (error) {
    next(error);
  }
}
