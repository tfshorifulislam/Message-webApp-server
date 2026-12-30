import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockQuery, mockDeleteExpiredMessages, mockDestroyExpiredAssets } = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockDeleteExpiredMessages: vi.fn(),
  mockDestroyExpiredAssets: vi.fn(),
}));

vi.mock("../src/config/database", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  withTransaction: vi.fn(),
  pool: { query: (...args: unknown[]) => mockQuery(...args) },
}));

vi.mock("../src/modules/messages/messages.service", () => ({
  deleteExpiredMessages: (...args: unknown[]) => mockDeleteExpiredMessages(...args),
  destroyExpiredMessageAssets: (...args: unknown[]) => mockDestroyExpiredAssets(...args),
}));

vi.mock("../src/sockets/io", () => ({
  getSocketIO: () => null,
}));

import {
  DISAPPEARING_CLEANUP_DEFAULT_INTERVAL_MS,
  runDisappearingCleanupOnce,
  startDisappearingCleanupJob,
  stopDisappearingCleanupJob,
} from "../src/modules/messages/disappearing-cleanup";
import {
  enqueuePushJobs,
  PUSH_DELIVERY_FALLBACK_INTERVAL_MS,
  processPushDeliveryJobs,
  startPushDeliveryWorker,
  stopPushDeliveryWorker,
} from "../src/modules/notifications/push.service";

describe("Phase 1 Background Workers Optimization (10-min fallback & event-driven push)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    delete process.env.DISAPPEARING_CLEANUP_INTERVAL_MS;
    delete process.env.PUSH_DELIVERY_INTERVAL_MS;
  });

  afterEach(() => {
    stopPushDeliveryWorker();
    stopDisappearingCleanupJob();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("uses 10-minute default fallback intervals for both workers", () => {
    expect(DISAPPEARING_CLEANUP_DEFAULT_INTERVAL_MS).toBe(600_000);
    expect(PUSH_DELIVERY_FALLBACK_INTERVAL_MS).toBe(600_000);

    mockDeleteExpiredMessages.mockResolvedValue([]);
    mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });

    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    startDisappearingCleanupJob();
    startPushDeliveryWorker();

    const intervals = setIntervalSpy.mock.calls.map((c) => c[1]);
    expect(intervals).toContain(600_000);
    expect(intervals.filter((ms) => ms === 600_000)).toHaveLength(2);
  });

  it("triggers disappearing cleanup at 10-minute fallback and prevents overlapping runs", async () => {
    let resolveFirst!: (val: Array<{ messageId: string; conversationId: string }>) => void;
    const firstPromise = new Promise<Array<{ messageId: string; conversationId: string }>>((r) => {
      resolveFirst = r;
    });
    mockDeleteExpiredMessages.mockReturnValueOnce(firstPromise);

    const p1 = runDisappearingCleanupOnce();
    const p2 = runDisappearingCleanupOnce(); // overlapping call

    expect(await p2).toBe(0);
    expect(mockDeleteExpiredMessages).toHaveBeenCalledTimes(1);

    resolveFirst([{ messageId: "m1", conversationId: "c1" }]);
    expect(await p1).toBe(1);

    // Fallback timer fires after 10 minutes
    mockDeleteExpiredMessages.mockResolvedValue([]);
    startDisappearingCleanupJob();
    expect(mockDeleteExpiredMessages).toHaveBeenCalledTimes(2); // startup sweep

    await vi.advanceTimersByTimeAsync(599_999);
    expect(mockDeleteExpiredMessages).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1);
    expect(mockDeleteExpiredMessages).toHaveBeenCalledTimes(3);
  });

  it("kicks push worker immediately on enqueue and drains jobs enqueued mid-run without overlap", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ data: [{ status: "ok", id: "t1" }] }),
      }))
    );

    let claimCalls = 0;
    let releaseFirstClaim!: () => void;
    const firstClaimGate = new Promise<void>((r) => {
      releaseFirstClaim = r;
    });

    mockQuery.mockImplementation(async (sql: string) => {
      const norm = sql.replace(/\s+/g, " ").trim();
      if (norm.startsWith("INSERT INTO push_delivery_jobs")) {
        return { rows: [], rowCount: 1 };
      }
      if (norm.includes("WITH claimed")) {
        claimCalls += 1;
        if (claimCalls === 1) {
          await firstClaimGate;
          return {
            rows: [
              {
                id: "job-1",
                user_id: "u1",
                token: "ExponentPushToken[abc]",
                payload: { title: "QMeet", body: "msg 1" },
                attempts: 0,
              },
            ],
          };
        }
        if (claimCalls === 2) {
          // Second pass triggered by rerunRequested drains job-2 immediately
          return {
            rows: [
              {
                id: "job-2",
                user_id: "u1",
                token: "ExponentPushToken[abc]",
                payload: { title: "QMeet", body: "msg 2" },
                attempts: 0,
              },
            ],
          };
        }
        return { rows: [] };
      }
      return { rows: [], rowCount: 0 };
    });

    // Event-driven kick on enqueue
    await enqueuePushJobs([
      {
        userId: "u1",
        token: "ExponentPushToken[abc]",
        payload: { title: "QMeet", body: "msg 1" },
      },
    ]);

    // While run 1 is still in flight, enqueue job-2 -> sets rerunRequested, does not overlap
    await enqueuePushJobs([
      {
        userId: "u1",
        token: "ExponentPushToken[abc]",
        payload: { title: "QMeet", body: "msg 2" },
      },
    ]);
    expect(claimCalls).toBe(1);

    releaseFirstClaim();
    // Allow microtasks to drain the rerun pass
    await vi.advanceTimersByTimeAsync(0);
    await processPushDeliveryJobs();

    // Both job-1 and job-2 were claimed & delivered without waiting 10 minutes
    expect(claimCalls).toBeGreaterThanOrEqual(2);
  });

  it("runs push worker on 10-minute fallback timer", async () => {
    mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    startPushDeliveryWorker();

    // Startup drain settles
    await vi.advanceTimersByTimeAsync(0);
    const initialCalls = mockQuery.mock.calls.length;
    expect(initialCalls).toBeGreaterThan(0);

    await vi.advanceTimersByTimeAsync(599_999);
    expect(mockQuery.mock.calls.length).toBe(initialCalls);

    await vi.advanceTimersByTimeAsync(1);
    expect(mockQuery.mock.calls.length).toBeGreaterThan(initialCalls);
  });

  it("schedules event-driven retry timer near due time, keeps earliest deadline, and clears timers on shutdown", async () => {
    // 1st attempt: transient error with attempts=1 -> backoffSeconds(1) = 30s
    // Also include attempts=2 (120s) after attempts=0 (15s) to verify earlier deadline wins & later is ignored
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { status: "error", details: { error: "MessageRateExceeded" } },
            { status: "error", details: { error: "MessageRateExceeded" } },
          ],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: [{ status: "ok", id: "t-retry" }] }),
      });
    vi.stubGlobal("fetch", fetchMock);

    let claimCall = 0;
    mockQuery.mockImplementation(async (sql: string) => {
      const norm = sql.replace(/\s+/g, " ").trim();
      if (norm.includes("WITH claimed")) {
        claimCall += 1;
        if (claimCall === 1) {
          return {
            rows: [
              // attempts=2 -> 60s backoff, then attempts=1 -> 30s (earlier!)
              { id: "r1", user_id: "u1", token: "ExponentPushToken[1]", payload: { body: "1" }, attempts: 2 },
              { id: "r2", user_id: "u1", token: "ExponentPushToken[2]", payload: { body: "2" }, attempts: 1 },
            ],
          };
        }
        if (claimCall === 2) {
          return {
            rows: [
              { id: "r2", user_id: "u1", token: "ExponentPushToken[2]", payload: { body: "2" }, attempts: 1 },
            ],
          };
        }
        return { rows: [] };
      }
      return { rows: [], rowCount: 0 };
    });

    startPushDeliveryWorker();
    await vi.advanceTimersByTimeAsync(0);
    expect(claimCall).toBe(1);

    // Should NOT run at 29.9s, SHOULD run at 30s (earliest retry), well before 10m fallback
    await vi.advanceTimersByTimeAsync(29_999);
    expect(claimCall).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(claimCall).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Now test shutdown clears any scheduled retry & fallback timers
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");

    // Trigger another transient failure to arm retryTimer
    claimCall = 0;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        data: [
          { status: "error", details: { error: "MessageRateExceeded" } },
          { status: "error", details: { error: "MessageRateExceeded" } },
        ],
      }),
    });
    await processPushDeliveryJobs();
    stopPushDeliveryWorker();

    expect(clearTimeoutSpy).toHaveBeenCalled();
    expect(clearIntervalSpy).toHaveBeenCalled();

    // Advancing 10 minutes after stopPushDeliveryWorker should not run any worker queries
    const callsAfterStop = mockQuery.mock.calls.length;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(mockQuery.mock.calls.length).toBe(callsAfterStop);
  });
});
