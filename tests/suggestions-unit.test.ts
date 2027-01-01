import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/config/database", () => ({
  query: vi.fn(),
}));

import { query } from "../src/config/database";
import {
  getSuggestedFollows,
  invalidateSuggestionCache,
} from "../src/modules/follows/suggestions.service";

describe("getSuggestedFollows", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("executes one query on first request", async () => {
    (query as any).mockResolvedValue({ rows: [{ id: "u1", username: "u1", name: "U1", avatar_url: null, is_verified: false, verified_until: null }] });
    const r = await getSuggestedFollows("viewer", 12);
    expect(query).toHaveBeenCalledTimes(1);
    expect(r).toHaveLength(1);
  });

  it("cache hit executes zero queries", async () => {
    (query as any).mockResolvedValue({ rows: [] });
    await getSuggestedFollows("viewer2", 12);
    const before = (query as any).mock.calls.length;
    await getSuggestedFollows("viewer2", 12);
    expect((query as any).mock.calls.length).toBe(before);
  });

  it("concurrent requests execute one query", async () => {
    let resolve: any;
    (query as any).mockImplementation(() => new Promise((res) => { resolve = res; }));
    const p1 = getSuggestedFollows("viewer3", 12);
    const p2 = getSuggestedFollows("viewer3", 12);
    resolve({ rows: [] });
    await Promise.all([p1, p2]);
    expect((query as any).mock.calls.length).toBe(1);
  });

  it("slices by limit", async () => {
    (query as any).mockResolvedValue({ rows: [
      { id: "a", username: "a", name: "A", avatar_url: null, is_verified: false, verified_until: null },
      { id: "b", username: "b", name: "B", avatar_url: null, is_verified: false, verified_until: null },
    ] });
    const r = await getSuggestedFollows("viewer4", 1);
    expect(r).toHaveLength(1);
  });

  it("clears inflight on failure and allows retry", async () => {
    (query as any).mockRejectedValueOnce(new Error("boom"));
    await expect(getSuggestedFollows("viewer5", 12)).rejects.toThrow("boom");
    (query as any).mockResolvedValue({ rows: [] });
    await expect(getSuggestedFollows("viewer5", 12)).resolves.toBeDefined();
    expect((query as any).mock.calls.length).toBe(2);
  });

  it("clears cache and inflight on invalidation", async () => {
    (query as any).mockResolvedValue({ rows: [] });
    await getSuggestedFollows("viewer6", 12);
    invalidateSuggestionCache("viewer6");
    await getSuggestedFollows("viewer6", 12);
    expect((query as any).mock.calls.length).toBe(2);
  });

  it("excludes blocked relationships in either direction", async () => {
    (query as any).mockResolvedValue({ rows: [] });
    await getSuggestedFollows("viewer7", 12);
    const sql: string = (query as any).mock.calls[0][0];
    expect(sql).toContain("status = 'blocked'");
    expect(sql).toContain("user_one_id = LEAST($1::uuid, u.id)");
    expect(sql).toContain("user_two_id = GREATEST($1::uuid, u.id)");
    expect(sql).not.toContain("pair_key");
  });
});