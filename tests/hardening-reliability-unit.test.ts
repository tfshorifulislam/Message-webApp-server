import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockQuery = vi.fn();

vi.mock("../src/config/database", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  withTransaction: vi.fn(),
}));

import {
  EXPO_PUSH_TIMEOUT_MS,
  processPushDeliveryJobs,
} from "../src/modules/notifications/push.service";
import { cleanupStaleCallsOnStartup } from "../src/modules/calls/calls.service";
import { getNextDhakaMidnightIso } from "../src/modules/statuses/statuses.service";
import { PostgresRateLimitStore } from "../src/middleware/postgres-rate-limit.store";

describe("Hardening: Push Timeout, Stale Calls, Timezone, and PG Rate Limit Store", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  it("aborts Expo push requests after 10s timeout and schedules retry", async () => {
    vi.useFakeTimers();
    expect(EXPO_PUSH_TIMEOUT_MS).toBe(10_000);

    // 1. reclaimStaleSendingJobs
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // 2. claimDueJobs
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: "job-1",
          user_id: "u1",
          token: "ExponentPushToken[abc]",
          payload: { title: "Hi", body: "Test" },
          attempts: 1,
          created_at: new Date(),
        },
      ],
    });
    // 3. scheduleJobRetry
    mockQuery.mockResolvedValueOnce({ rows: [] });
    // 4. cleanupTerminalJobs
    mockQuery.mockResolvedValueOnce({ rows: [] });

    globalThis.fetch = vi.fn((_url, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    }) as unknown as typeof fetch;

    const promise = processPushDeliveryJobs();
    await vi.advanceTimersByTimeAsync(10_000);
    await promise;

    expect(mockQuery).toHaveBeenCalledTimes(4);
    expect(String(mockQuery.mock.calls[2][0])).toContain(
      "SET status = 'pending'"
    );
    expect(String(mockQuery.mock.calls[2][1][1])).toContain("timed out");
  });

  it("cleans up stale ringing/accepted calls on startup", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: "call-1" }, { id: "call-2" }] })
      .mockResolvedValueOnce({ rows: [] });

    const count = await cleanupStaleCallsOnStartup();
    expect(count).toBe(2);
    expect(String(mockQuery.mock.calls[0][0])).toContain(
      "SET status = 'failed'"
    );
    expect(String(mockQuery.mock.calls[1][0])).toContain(
      "UPDATE call_participants"
    );
  });

  it("computes next Asia/Dhaka midnight consistently in UTC", () => {
    // 2026-12-23T20:08:42Z is 2026-12-24 02:08:42 Asia/Dhaka
    // Next Dhaka midnight is 2026-12-25 00:00:00+06:00 = 2026-12-24T18:00:00.000Z
    expect(
      getNextDhakaMidnightIso(new Date("2026-12-23T20:08:42.000Z"))
    ).toBe("2026-12-24T18:00:00.000Z");

    // 2026-12-24T17:59:59Z is 2026-12-24 23:59:59 Asia/Dhaka
    // Next Dhaka midnight is 2026-12-24T18:00:00.000Z
    expect(
      getNextDhakaMidnightIso(new Date("2026-12-24T17:59:59.000Z"))
    ).toBe("2026-12-24T18:00:00.000Z");
  });

  it("uses key prefixes in PostgresRateLimitStore for isolated counters", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [] }) // ensureTable
      .mockResolvedValueOnce({
        rows: [{ total_hits: 3, reset_time: new Date("2026-12-24T03:00:00Z") }],
      });

    const store = new PostgresRateLimitStore("rl:auth:");
    const res = await store.increment("1.2.3.4");
    expect(res.totalHits).toBe(3);
    expect(mockQuery.mock.calls[1][1][0]).toBe("rl:auth:1.2.3.4");
  });
});
