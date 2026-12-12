import { z } from "zod";
import { MAX_AD_BUDGET, MIN_AD_BUDGET } from "./ads.service";

export const adCampaignIdParamSchema = z.object({
  campaignId: z.string().uuid("Invalid campaign ID"),
});

export const createAdCampaignSchema = z.object({
  postId: z.string().uuid("Invalid post ID"),
  budget: z
    .number()
    .int("Budget must be a whole number of impressions")
    .min(MIN_AD_BUDGET, `Budget must be at least ${MIN_AD_BUDGET} impressions`)
    .max(MAX_AD_BUDGET, `Budget must be at most ${MAX_AD_BUDGET} impressions`),
  startAt: z.string().datetime("Invalid start date"),
  endAt: z.string().datetime("Invalid end date"),
});

export const updateAdCampaignSchema = z
  .object({
    status: z.enum(["active", "paused", "rejected"]).optional(),
    budget: z
      .number()
      .int("Budget must be a whole number of impressions")
      .min(MIN_AD_BUDGET, `Budget must be at least ${MIN_AD_BUDGET} impressions`)
      .max(MAX_AD_BUDGET, `Budget must be at most ${MAX_AD_BUDGET} impressions`)
      .optional(),
    endAt: z.string().datetime("Invalid end date").optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one field is required",
  });

export const adEventSchema = z.object({
  campaignId: z.string().uuid("Invalid campaign ID"),
  postId: z.string().uuid("Invalid post ID"),
});

export const listAdCampaignsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
});

export const myAdPostsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(50).optional().default(20),
});

export const sponsoredFeedQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(20).optional().default(5),
  type: z.enum(["text", "image", "video"]).optional(),
});
