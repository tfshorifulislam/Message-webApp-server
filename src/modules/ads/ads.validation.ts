import { z } from "zod";
import { MAX_AD_BUDGET } from "./ads.service";

export const adCampaignIdParamSchema = z.object({
  campaignId: z.string().uuid("Invalid campaign ID"),
});

// Budget is in BDT units. The ৳100 minimum is enforced by the ads
// service (inside the wallet-charging transaction) so it can return
// its exact API error message; validation here bounds type/range only.
const budgetSchema = z
  .number()
  .int("Budget must be a whole number")
  .max(MAX_AD_BUDGET, `Budget must be at most ৳${MAX_AD_BUDGET}`);

export const createAdCampaignSchema = z.object({
  postId: z.string().uuid("Invalid post ID"),
  budget: budgetSchema,
  startAt: z.string().datetime("Invalid start date"),
  endAt: z.string().datetime("Invalid end date"),
});

export const updateAdCampaignSchema = z
  .object({
    status: z.enum(["active", "paused", "rejected"]).optional(),
    budget: budgetSchema.optional(),
    endAt: z.string().datetime("Invalid end date").optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: "At least one field is required",
  });

export const adEventSchema = z.object({
  campaignId: z.string().uuid("Invalid campaign ID"),
  postId: z.string().uuid("Invalid post ID"),
});

const clampedAdLimitSchema = z.coerce
  .number()
  .int()
  .min(1)
  .optional()
  .default(10)
  .transform((value) => Math.min(value, 10));

export const listAdCampaignsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: clampedAdLimitSchema,
});

export const myAdPostsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: clampedAdLimitSchema,
});

export const sponsoredFeedQuerySchema = z.object({
  limit: clampedAdLimitSchema,
  type: z.enum(["text", "image", "video", "audio"]).optional(),
});
