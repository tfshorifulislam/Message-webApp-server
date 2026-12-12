import { z } from "zod";
import { MAX_EXCLUDED_TOPICS, MAX_INTERESTS } from "./feed.ranking";

export const MAX_FEED_LIMIT = 50;
export const MAX_IMPRESSION_BATCH = 100;

export const feedQuerySchema = z.object({
  cursor: z.string().trim().min(1).max(1024).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_FEED_LIMIT).optional().default(20),
  type: z.enum(["text", "image", "video"]).optional(),
});

export const recordImpressionsSchema = z.object({
  postIds: z
    .array(z.string().uuid("Invalid post ID"))
    .min(1, "postIds must not be empty")
    .max(MAX_IMPRESSION_BATCH, `postIds must contain at most ${MAX_IMPRESSION_BATCH} ids`),
});

export const feedPostIdParamSchema = z.object({
  postId: z.string().uuid("Invalid post ID"),
});

const topicListSchema = (maxItems: number, label: string) =>
  z
    .array(z.string().trim().min(1).max(50))
    .max(maxItems, `${label} must contain at most ${maxItems} items`);

export const updateFeedPreferencesSchema = z.object({
  interests: topicListSchema(MAX_INTERESTS, "interests").optional(),
  excludedTopics: topicListSchema(MAX_EXCLUDED_TOPICS, "excludedTopics").optional(),
});
