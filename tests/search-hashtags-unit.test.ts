import { describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";

import {
  extractHashtags,
  syncStatusHashtags,
} from "../src/modules/statuses/hashtags.helper";
import {
  hashtagParamSchema,
  unifiedSearchQuerySchema,
} from "../src/modules/search/search.validation";

describe("Hashtag Extraction & Sync (unit)", () => {
  it("extracts, lowercases, and deduplicates hashtags", () => {
    expect(
      extractHashtags("Hello #Nature #travel #NATURE #Photography_1!")
    ).toEqual(["nature", "travel", "photography_1"]);
    expect(extractHashtags("no hashtags here or email foo#bar")).toEqual([]);
    expect(extractHashtags(null)).toEqual([]);
  });

  it("syncs hashtags in bulk inside a transaction with ON CONFLICT DO NOTHING", async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const mockClient = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return { rows: [], rowCount: 0 };
      }),
    } as unknown as PoolClient;

    await syncStatusHashtags(mockClient, "status-1", "Sunny #Nature #Travel");
    expect(calls).toHaveLength(3);
    expect(calls[0].sql).toContain("DELETE FROM status_hashtags");
    expect(calls[1].sql).toContain("INSERT INTO hashtags");
    expect(calls[1].sql).toContain("ON CONFLICT (name) DO NOTHING");
    expect(calls[1].params[0]).toEqual(["nature", "travel"]);
    expect(calls[2].sql).toContain("INSERT INTO status_hashtags");
  });

  it("validates unified search and hashtag params with limit <= 20", () => {
    expect(
      unifiedSearchQuerySchema.safeParse({
        q: "#Nature",
        type: "posts",
        page: 1,
        limit: 20,
      }).success
    ).toBe(true);
    expect(
      unifiedSearchQuerySchema.safeParse({ q: "", type: "top" }).success
    ).toBe(false);
    expect(
      unifiedSearchQuerySchema.safeParse({ q: "a", limit: 21 }).success
    ).toBe(false);
    expect(hashtagParamSchema.safeParse({ tag: "nature" }).success).toBe(true);
  });
});
