import { describe, expect, it } from "vitest";

import {
  listAdCampaignsQuerySchema,
  myAdPostsQuerySchema,
  sponsoredFeedQuerySchema,
} from "../src/modules/ads/ads.validation";

describe("Ads & Run Ad Pagination Limit Clamping (unit)", () => {
  it("clamps limit values > 10 (e.g. 20, 30) safely to 10 instead of failing", () => {
    expect(myAdPostsQuerySchema.parse({ page: 1, limit: 30 })).toEqual({
      page: 1,
      limit: 10,
    });
    expect(myAdPostsQuerySchema.parse({ page: 2, limit: 20 })).toEqual({
      page: 2,
      limit: 10,
    });
    expect(listAdCampaignsQuerySchema.parse({ page: 1, limit: 30 })).toEqual({
      page: 1,
      limit: 10,
    });
    expect(sponsoredFeedQuerySchema.parse({ limit: 25 })).toEqual({
      limit: 10,
    });
  });

  it("preserves valid limits <= 10 and defaults to 10", () => {
    expect(myAdPostsQuerySchema.parse({})).toEqual({ page: 1, limit: 10 });
    expect(myAdPostsQuerySchema.parse({ page: 1, limit: 5 })).toEqual({
      page: 1,
      limit: 5,
    });
    expect(myAdPostsQuerySchema.safeParse({ limit: 0 }).success).toBe(false);
  });
});
