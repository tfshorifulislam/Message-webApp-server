import { beforeEach, describe, expect, it, vi } from "vitest";

const mockQuery = vi.fn();

vi.mock("../src/config/database", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  withTransaction: vi.fn(),
}));

import {
  getMonetizationEligibility,
  REQUIRED_ACCOUNT_AGE_DAYS,
  REQUIRED_FOLLOWERS,
} from "../src/modules/monetization/monetization.service";

describe("Monetization Eligibility Criteria (unit)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("requires 100 followers, 90-day account age, and verified account without reels check", async () => {
    expect(REQUIRED_FOLLOWERS).toBe(100);
    expect(REQUIRED_ACCOUNT_AGE_DAYS).toBe(90);

    const oldDate = new Date(Date.now() - 95 * 24 * 60 * 60 * 1000);
    const futureVerified = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    mockQuery
      .mockResolvedValueOnce({ rows: [{ count: "100" }] })
      .mockResolvedValueOnce({
        rows: [{ created_at: oldDate, verified_until: futureVerified }],
      })
      .mockResolvedValueOnce({ rows: [] });

    const res = await getMonetizationEligibility("user-1");
    expect(res.eligible).toBe(true);
    expect(res.followers).toBe(100);
    expect(res.requiredFollowers).toBe(100);
    expect(res.requiredAccountAgeDays).toBe(90);
    expect(res.isVerified).toBe(true);
    expect(res.criteria).toHaveLength(3);
    expect(res.criteria.map((c) => c.key)).toEqual([
      "followers",
      "account_age",
      "verified",
    ]);
    expect(mockQuery).toHaveBeenCalledTimes(3);
  });

  it("marks user ineligible when followers < 100, age < 90 days, or unverified", async () => {
    const recentDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);

    mockQuery
      .mockResolvedValueOnce({ rows: [{ count: "99" }] })
      .mockResolvedValueOnce({
        rows: [{ created_at: recentDate, verified_until: null }],
      })
      .mockResolvedValueOnce({ rows: [] });

    const res = await getMonetizationEligibility("user-2");
    expect(res.eligible).toBe(false);
    expect(res.criteria).toEqual([
      {
        key: "followers",
        label: "100 Followers",
        current: 99,
        required: 100,
        met: false,
      },
      {
        key: "account_age",
        label: "90-Day-Old Account",
        current: 40,
        required: 90,
        met: false,
      },
      {
        key: "verified",
        label: "Verified Account",
        current: 0,
        required: 1,
        met: false,
      },
    ]);
  });
});
