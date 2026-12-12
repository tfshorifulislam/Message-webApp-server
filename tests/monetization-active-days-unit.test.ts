import { describe, expect, it } from "vitest";
import {
  splitCreditedInterval,
} from "../src/modules/monetization/monetization.service";
import {
  activityHeartbeatSchema,
  endActivitySessionSchema,
} from "../src/modules/monetization/monetization.validation";

const SESSION_ID = "123e4567-e89b-12d3-a456-426614174000";

describe("splitCreditedInterval (UTC day bucketing)", () => {
  it("credits a single day when the interval does not cross UTC midnight", () => {
    expect(
      splitCreditedInterval(new Date("2026-01-02T12:00:00.000Z"), 3600)
    ).toEqual([{ date: "2026-01-02", seconds: 3600 }]);
  });

  it("splits an interval straddling UTC midnight between both days", () => {
    expect(
      splitCreditedInterval(new Date("2026-01-02T00:00:30.000Z"), 60)
    ).toEqual([
      { date: "2026-01-01", seconds: 30 },
      { date: "2026-01-02", seconds: 30 },
    ]);
  });

  it("credits an interval ending exactly at UTC midnight to the ending day", () => {
    // Interval is [end - credited, end): all 60s fall on Jan 1.
    expect(
      splitCreditedInterval(new Date("2026-01-02T00:00:00.000Z"), 60)
    ).toEqual([{ date: "2026-01-01", seconds: 60 }]);
  });

  it("returns no allocation for zero or negative credit", () => {
    const end = new Date("2026-01-02T00:00:30.000Z");
    expect(splitCreditedInterval(end, 0)).toEqual([]);
    expect(splitCreditedInterval(end, -120)).toEqual([]);
  });

  it("preserves the total credited seconds across a split", () => {
    const allocations = splitCreditedInterval(
      new Date("2026-01-02T00:10:00.000Z"),
      3600
    );
    expect(
      allocations.reduce((sum, allocation) => sum + allocation.seconds, 0)
    ).toBe(3600);
    expect(allocations).toHaveLength(2);
  });
});

describe("activity heartbeat validation (no client-claimed time)", () => {
  it("accepts sessionId + increasing sequence (+ optional interactive flag)", () => {
    expect(
      activityHeartbeatSchema.parse({ sessionId: SESSION_ID, sequence: 1 })
    ).toEqual({ sessionId: SESSION_ID, sequence: 1 });
    expect(
      activityHeartbeatSchema.parse({
        sessionId: SESSION_ID,
        sequence: 2,
        interactive: false,
      })
    ).toEqual({ sessionId: SESSION_ID, sequence: 2, interactive: false });
  });

  it("rejects client-claimed durations instead of trusting them", () => {
    expect(() =>
      activityHeartbeatSchema.parse({
        sessionId: SESSION_ID,
        sequence: 1,
        durationSeconds: 3600,
      })
    ).toThrow();
    expect(() =>
      activityHeartbeatSchema.parse({
        sessionId: SESSION_ID,
        sequence: 1,
        timestamp: Date.now(),
      })
    ).toThrow();
  });

  it("rejects non-increasing or malformed sequences", () => {
    expect(() =>
      activityHeartbeatSchema.parse({ sessionId: SESSION_ID, sequence: 0 })
    ).toThrow();
    expect(() =>
      activityHeartbeatSchema.parse({ sessionId: SESSION_ID, sequence: 1.5 })
    ).toThrow();
    expect(() => activityHeartbeatSchema.parse({ sequence: 1 })).toThrow();
  });

  it("allows ending a session without a sequence", () => {
    expect(endActivitySessionSchema.parse({ sessionId: SESSION_ID })).toEqual({
      sessionId: SESSION_ID,
    });
  });
});
