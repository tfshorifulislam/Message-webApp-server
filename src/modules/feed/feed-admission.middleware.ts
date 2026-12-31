import type { NextFunction, Request, Response } from "express";

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export interface FeedAdmissionOptions {
  maxConcurrent?: number;
  maxWaiting?: number;
}

interface Waiter {
  cancelled: boolean;
  grant: () => void;
}

/**
 * Bounded route-level admission gate for `GET /api/feed`.
 *
 * Mounted BEFORE `authenticate` and `feedReadRateLimiter` so bursts of
 * concurrent feed requests do not simultaneously flood the 15-connection
 * PostgreSQL pool with auth/rate-limit/feed queries or retain candidate
 * arrays in RAM while queued. Excess waiters above `maxWaiting` fail fast
 * with HTTP 503 + `Retry-After: 1` instead of growing an unbounded queue.
 */
export function createFeedAdmissionMiddleware(
  options: FeedAdmissionOptions = {}
) {
  const maxConcurrent =
    options.maxConcurrent ??
    parsePositiveInt(process.env.FEED_MAX_CONCURRENT_REQUESTS, 8);
  const maxWaiting =
    options.maxWaiting ??
    parsePositiveInt(process.env.FEED_MAX_WAITING_QUEUE, 150);

  let active = 0;
  const waitQueue: Waiter[] = [];

  const grantNext = () => {
    while (active < maxConcurrent && waitQueue.length > 0) {
      const waiter = waitQueue.shift();
      if (waiter && !waiter.cancelled) {
        waiter.grant();
        return;
      }
    }
  };

  const attachRelease = (res: Response) => {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      active = Math.max(0, active - 1);
      grantNext();
    };
    res.once("finish", release);
    res.once("close", release);
  };

  const middleware = (req: Request, res: Response, next: NextFunction) => {
    if (active < maxConcurrent) {
      active += 1;
      attachRelease(res);
      next();
      return;
    }

    if (waitQueue.length >= maxWaiting) {
      res.setHeader("Retry-After", "1");
      res.status(503).json({
        success: false,
        error: {
          code: "FEED_OVERLOADED",
          message: "Feed is temporarily busy, please retry shortly",
        },
      });
      return;
    }

    const waiter: Waiter = {
      cancelled: false,
      grant: () => {
        req.off("close", onDisconnectBeforeGrant);
        if (res.writableEnded || req.destroyed) {
          grantNext();
          return;
        }
        active += 1;
        attachRelease(res);
        next();
      },
    };

    const onDisconnectBeforeGrant = () => {
      waiter.cancelled = true;
      const idx = waitQueue.indexOf(waiter);
      if (idx !== -1) waitQueue.splice(idx, 1);
    };

    req.once("close", onDisconnectBeforeGrant);
    waitQueue.push(waiter);
  };

  return Object.assign(middleware, {
    getStats: () => ({
      active,
      waiting: waitQueue.length,
      maxConcurrent,
      maxWaiting,
    }),
  });
}

export const feedAdmissionGate = createFeedAdmissionMiddleware();
