import { z } from "zod";

export const searchTypeEnum = z.enum(["top", "people", "posts", "hashtags"]);

export const unifiedSearchQuerySchema = z.object({
  q: z
    .string()
    .trim()
    .min(1, "Search query is required")
    .max(100, "Search query cannot exceed 100 characters"),
  type: searchTypeEnum.optional().default("top"),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(20).optional().default(20),
});

export const hashtagParamSchema = z.object({
  tag: z
    .string()
    .trim()
    .min(1, "Hashtag is required")
    .max(65, "Hashtag cannot exceed 64 characters"),
});

export const hashtagPostsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(20).optional().default(20),
});
