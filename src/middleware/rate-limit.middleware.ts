import type { NextFunction, Request, RequestHandler, Response } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { PostgresRateLimitStore } from "./postgres-rate-limit.store";

export const apiRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: "RATE_LIMIT_EXCEEDED",
      message: "Too many requests, please try again later",
    },
  },
});

export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: {
      code: "AUTH_RATE_LIMIT_EXCEEDED",
      message: "Too many authentication attempts, please try again later",
    },
  },
});

export const FRIENDSHIP_REQUEST_HOURLY_LIMIT = 30;
export const FRIENDSHIP_REQUEST_WEEKLY_LIMIT = 70;
export const FRIENDSHIP_REQUEST_HOURLY_WINDOW_MS = 60 * 60 * 1000;
export const FRIENDSHIP_REQUEST_WEEKLY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export const FRIENDSHIP_HOURLY_COUNTER_PREFIX = "friendship-requests:hourly:";
export const FRIENDSHIP_WEEKLY_COUNTER_PREFIX = "friendship-requests:weekly:";

/**
 * Key by the authenticated user (set by the authenticate middleware, which
 * must run before this limiter). The user id — never a shared public IP —
 * is the primary key, so limits are independent per user. The IP fallback
 * only exists defensively for requests that somehow reach the limiter
 * without an authenticated user; the friendships router rejects those with
 * 401 in `authenticate` first.
 */
function friendshipRequestKeyGenerator(req: Request): string {
  const userId = (req as Request & { user?: { id?: string } }).user?.id;
  if (userId) {
    return userId;
  }
  return ipKeyGenerator(req.ip ?? "127.0.0.1");
}

export interface FriendshipRequestRateLimitOptions {
  hourlyWindowMs?: number;
  hourlyMax?: number;
  weeklyWindowMs?: number;
  weeklyMax?: number;
  hourlyStore?: PostgresRateLimitStore;
  weeklyStore?: PostgresRateLimitStore;
}

/**
 * Two independent fixed-window limiters for Mutual request creation,
 * backed by the shared PostgreSQL store (see PostgresRateLimitStore):
 *  - hourly: 30 requests / 1 hour per authenticated user
 *  - weekly: 70 requests / 7 days per authenticated user
 *
 * The hourly limiter runs first; whichever limit is hit first returns its
 * own 429 code/message. Attempt counting happens per authenticated user,
 * so one user hitting a limit never affects another user.
 */
export function createFriendshipRequestRateLimiter(
  options: FriendshipRequestRateLimitOptions = {}
): RequestHandler {
  const hourlyMax = options.hourlyMax ?? FRIENDSHIP_REQUEST_HOURLY_LIMIT;
  const weeklyMax = options.weeklyMax ?? FRIENDSHIP_REQUEST_WEEKLY_LIMIT;

  const hourlyLimiter = rateLimit({
    windowMs: options.hourlyWindowMs ?? FRIENDSHIP_REQUEST_HOURLY_WINDOW_MS,
    max: hourlyMax,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: friendshipRequestKeyGenerator,
    store:
      options.hourlyStore ??
      new PostgresRateLimitStore(FRIENDSHIP_HOURLY_COUNTER_PREFIX),
    message: {
      success: false,
      error: {
        code: "FRIENDSHIP_REQUEST_HOURLY_LIMIT_EXCEEDED",
        message: `Too many mutual requests: hourly limit of ${hourlyMax} requests per hour reached. Please try again later.`,
      },
    },
  });

  const weeklyLimiter = rateLimit({
    windowMs: options.weeklyWindowMs ?? FRIENDSHIP_REQUEST_WEEKLY_WINDOW_MS,
    max: weeklyMax,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: friendshipRequestKeyGenerator,
    store:
      options.weeklyStore ??
      new PostgresRateLimitStore(FRIENDSHIP_WEEKLY_COUNTER_PREFIX),
    message: {
      success: false,
      error: {
        code: "FRIENDSHIP_REQUEST_WEEKLY_LIMIT_EXCEEDED",
        message: `Too many mutual requests: weekly limit of ${weeklyMax} requests per 7 days reached. Please try again later.`,
      },
    },
  });

  return (req: Request, res: Response, next: NextFunction) => {
    hourlyLimiter(req, res, (error?: unknown) => {
      if (error) {
        next(error);
        return;
      }
      if (res.headersSent) {
        return;
      }
      weeklyLimiter(req, res, next);
    });
  };
}

// Applied to POST /friendships/requests after `authenticate`
// (see friendships.routes.ts), so req.user.id is always available here.
export const friendshipRequestRateLimiter =
  createFriendshipRequestRateLimiter();

export const ACTIVITY_HEARTBEAT_WINDOW_MS = 60 * 1000;
export const ACTIVITY_HEARTBEAT_LIMIT_PER_WINDOW = 30;

export interface ActivityHeartbeatRateLimitOptions {
  windowMs?: number;
  max?: number;
}

/**
 * Per-user limiter for monetization activity heartbeats. Legitimate
 * foreground clients heartbeat every ~30s (2/min); 30/min leaves ample
 * retry headroom while bounding how often any one account can touch
 * the session ledger. Keyed by authenticated user id (the limiter runs
 * after `authenticate`), never by a shared public IP.
 */
export function createActivityHeartbeatRateLimiter(
  options: ActivityHeartbeatRateLimitOptions = {}
): RequestHandler {
  return rateLimit({
    windowMs: options.windowMs ?? ACTIVITY_HEARTBEAT_WINDOW_MS,
    max: options.max ?? ACTIVITY_HEARTBEAT_LIMIT_PER_WINDOW,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: friendshipRequestKeyGenerator,
    message: {
      success: false,
      error: {
        code: "ACTIVITY_HEARTBEAT_RATE_LIMIT_EXCEEDED",
        message: "Too many activity heartbeats, please try again later",
      },
    },
  });
}

export const activityHeartbeatRateLimiter =
  createActivityHeartbeatRateLimiter();
