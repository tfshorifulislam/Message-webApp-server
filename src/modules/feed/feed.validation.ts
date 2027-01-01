import { z } from "zod";
import { MAX_EXCLUDED_TOPICS, MAX_INTERESTS } from "./feed.ranking";

export const MAX_FEED_LIMIT = 50;

export const feedQuerySchema = z.object({
  cursor: z.string().trim().min(1).max(1024).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_FEED_LIMIT).optional().default(20),
  type: z.enum(["text", "image", "video", "audio", "poll"]).optional(),
  filter: z.enum(["discover", "following"]).optional(),
  seed: z.string().trim().min(1).max(64).optional(),
});

export const feedPostIdParamSchema = z.object({
  postId: z.string().uuid("Invalid post ID"),
});

export const reelsQuerySchema = z.object({
  cursor: z.string().trim().min(1).max(1024).optional(),
  limit: z.coerce.number().int().min(1).max(10).optional().default(10),
  seed: z.string().trim().min(1).max(64).optional(),
});

export type ReelsQuery = z.infer<typeof reelsQuerySchema>;

const topicListSchema = (maxItems: number, label: string) =>
  z
    .array(z.string().trim().min(1).max(50))
    .max(maxItems, `${label} must contain at most ${maxItems} items`);

export const updateFeedPreferencesSchema = z.object({
  interests: topicListSchema(MAX_INTERESTS, "interests").optional(),
  excludedTopics: topicListSchema(MAX_EXCLUDED_TOPICS, "excludedTopics").optional(),
});

export const feedFeedbackBodySchema = z.object({
  feedbackType: z.enum(["not_interested", "show_more", "show_less"]),
});
