import { z } from "zod";

export const musicTrackIdParamSchema = z.object({
  trackId: z.string().uuid("Invalid music track ID"),
});

export const listMusicTracksQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  language: z.enum(["Bangla", "Hindi", "English"]).optional(),
  genre: z.string().trim().max(60).optional(),
  mood: z.string().trim().max(60).optional(),
  trending: z
    .union([z.boolean(), z.enum(["true", "false"])])
    .optional()
    .transform((val) => val === true || val === "true"),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(50).optional().default(24),
});
