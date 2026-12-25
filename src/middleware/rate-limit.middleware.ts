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
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  store: new PostgresRateLimitStore("rl:auth:"),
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
}

/**
 * Reusable PostgreSQL-backed per-user rate limiter.
 * Must be mounted after `authenticate` so `req.user.id` is populated.
 * Stores only `keyPrefix + "user:" + userId` (never request bodies or payment data).
 */
export function createUserRateLimiter(options: UserRateLimiterOptions) {
  return rateLimit({
    windowMs: options.windowMs,
    max: options.max,
    standardHeaders: true,
    legacyHeaders: false,
    passOnStoreError: true,
    store: new PostgresRateLimitStore(options.keyPrefix),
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

export const statusViewsBatchRateLimiter = createUserRateLimiter({
  keyPrefix: "rl:user:status-views:",
  windowMs: ONE_MINUTE_MS,
  max: 60,
  message: "Too many view tracking requests, please slow down",
});

