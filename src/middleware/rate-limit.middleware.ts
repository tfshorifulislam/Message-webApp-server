import type { Request } from "express";
import rateLimit, { ipKeyGenerator } from "express-rate-limit";
import { PostgresRateLimitStore } from "./postgres-rate-limit.store";

// Global API limiter stays in-memory to avoid a database write on every request.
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

// Auth endpoints use the shared PostgreSQL store so limits hold across restarts/instances.
export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  store: new PostgresRateLimitStore("rl:auth:"),
  keyGenerator: (req: Request): string => ipKeyGenerator(req.ip || "unknown"),
  message: {
    success: false,
    error: {
      code: "AUTH_RATE_LIMIT_EXCEEDED",
      message: "Too many authentication attempts, please try again later",
    },
  },
});

export interface UserRateLimiterOptions {
  keyPrefix: string;
  windowMs: number;
  max: number;
  code?: string;
  message?: string;
  useMemoryStore?: boolean;
}

/**
 * Reusable per-user rate limiter.
 * Must be mounted after `authenticate` so `req.user.id` is populated.
 * Uses PostgreSQL by default, or in-memory store when `useMemoryStore` is true.
 */
export function createUserRateLimiter(options: UserRateLimiterOptions) {
  return rateLimit({
    windowMs: options.windowMs,
    max: options.max,
    standardHeaders: true,
    legacyHeaders: false,
    ...(options.useMemoryStore
      ? {}
      : {
          passOnStoreError: true,
          store: new PostgresRateLimitStore(options.keyPrefix),
        }),
    keyGenerator: (req: Request): string => {
      if (req.user?.id) {
        return `user:${req.user.id}`;
      }
      return `ip:${ipKeyGenerator(req.ip || "unknown")}`;
    },
    message: {
      success: false,
      error: {
        code: options.code ?? "RATE_LIMIT_EXCEEDED",
        message:
          options.message ??
          "Too many requests for this action, please try again later",
      },
    },
  });
}

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;
const ONE_MINUTE_MS = 60 * 1000;

export const walletDepositRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:wallet-deposit:",
  windowMs: FIFTEEN_MINUTES_MS,
  max: 15,
  message: "Too many deposit requests, please try again later",
});

export const walletWithdrawalRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:wallet-withdrawal:",
  windowMs: FIFTEEN_MINUTES_MS,
  max: 10,
  message: "Too many withdrawal requests, please try again later",
});

export const subscriptionPurchaseRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:subscription-purchase:",
  windowMs: FIFTEEN_MINUTES_MS,
  max: 10,
  message: "Too many subscription purchase attempts, please try again later",
});

export const verificationPaymentRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:verification-payment:",
  windowMs: FIFTEEN_MINUTES_MS,
  max: 25,
  message: "Too many verification payment requests, please try again later",
});

export const adCampaignMutationRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:ad-campaign:",
  windowMs: FIFTEEN_MINUTES_MS,
  max: 30,
  message: "Too many ad campaign changes, please try again later",
});

export const adEventRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:ad-event:",
  windowMs: ONE_MINUTE_MS,
  max: 120,
  message: "Too many ad event requests, please slow down",
});

export const profileUpdateRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:profile-update:",
  windowMs: FIFTEEN_MINUTES_MS,
  max: 5,
  code: "PROFILE_UPDATE_RATE_LIMIT_EXCEEDED",
  message: "Too many profile update requests, please try again later",
});

export const postCreateRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:post-create:",
  windowMs: FIFTEEN_MINUTES_MS,
  max: 5,
  code: "POST_CREATE_RATE_LIMIT_EXCEEDED",
  message: "Too many post creation requests, please try again later",
});

export const postSaveRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:post-save:",
  windowMs: ONE_MINUTE_MS,
  max: 30,
  code: "SAVE_RATE_LIMIT_EXCEEDED",
  message: "Too many save requests, please slow down",
});

export const postRepostRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:post-repost:",
  windowMs: ONE_MINUTE_MS,
  max: 30,
  code: "REPOST_RATE_LIMIT_EXCEEDED",
  message: "Too many repost requests, please slow down",
});

export const pollVoteRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:poll-vote:",
  windowMs: ONE_MINUTE_MS,
  max: 30,
  code: "POLL_VOTE_RATE_LIMIT_EXCEEDED",
  message: "Too many vote requests, please slow down",
});

export const searchRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:search:",
  windowMs: ONE_MINUTE_MS,
  max: 15,
  code: "SEARCH_RATE_LIMIT_EXCEEDED",
  message: "Too many search requests, please slow down",
});

export const messageSendRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:message-send:",
  windowMs: ONE_MINUTE_MS,
  max: 30,
  code: "MESSAGE_SEND_RATE_LIMIT_EXCEEDED",
  message: "Too many message requests, please slow down",
});

export const mediaUploadRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:media-upload:",
  windowMs: FIFTEEN_MINUTES_MS,
  max: 5,
  code: "MEDIA_UPLOAD_RATE_LIMIT_EXCEEDED",
  message: "Too many media upload requests, please try again later",
});

export const feedReadRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:feed-read:",
  windowMs: ONE_MINUTE_MS,
  max: 60,
  useMemoryStore: true,
  code: "FEED_RATE_LIMIT_EXCEEDED",
  message: "Too many feed requests, please slow down",
});

export const spaceCreateRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:space-create:",
  windowMs: FIFTEEN_MINUTES_MS,
  max: 10,
  code: "SPACE_CREATE_RATE_LIMIT_EXCEEDED",
  message: "Too many Space creation requests, please try again later",
});

export const FOLLOW_RATE_LIMIT_MAX = 5;
export const FOLLOW_RATE_LIMIT_WINDOW_MS = ONE_MINUTE_MS;

export const followRateLimiter = rateLimit({
  windowMs: FOLLOW_RATE_LIMIT_WINDOW_MS,
  max: FOLLOW_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  passOnStoreError: true,
  store: new PostgresRateLimitStore("rl:user:follow:"),
  keyGenerator: (req: Request): string => {
    if (req.user?.id) {
      return `user:${req.user.id}`;
    }
    return `ip:${ipKeyGenerator(req.ip || "unknown")}`;
  },
  handler: (req: Request, res) => {
    const resetTime = (
      req as Request & { rateLimit?: { resetTime?: Date } }
    ).rateLimit?.resetTime;
    const retryAfterSeconds = resetTime
      ? Math.max(1, Math.ceil((resetTime.getTime() - Date.now()) / 1000))
      : Math.ceil(FOLLOW_RATE_LIMIT_WINDOW_MS / 1000);
    res.setHeader("Retry-After", String(retryAfterSeconds));
    res.status(429).json({
      success: false,
      error: {
        code: "FOLLOW_RATE_LIMIT_EXCEEDED",
        message: "Too many follow requests, please try again later",
        retryAfterSeconds,
      },
    });
  },
});

