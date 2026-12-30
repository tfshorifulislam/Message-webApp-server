import { z } from "zod";
import {
  MAX_POLL_OPTIONS,
  MAX_POLL_OPTION_LENGTH,
  MAX_POLL_QUESTION_LENGTH,
  MIN_POLL_OPTIONS,
  POLL_ALLOWED_DURATIONS_HOURS,
} from "./polls.types";

export const pollIdParamSchema = z.object({
  pollId: z.string().uuid("Invalid poll ID"),
});

export const createPollSchema = z.object({
  question: z
    .string()
    .trim()
    .min(1, "Poll question cannot be empty")
    .max(
      MAX_POLL_QUESTION_LENGTH,
      `Poll question cannot exceed ${MAX_POLL_QUESTION_LENGTH} characters`
    ),
  options: z
    .array(
      z
        .string()
        .trim()
        .min(1, "Poll option cannot be empty")
        .max(
          MAX_POLL_OPTION_LENGTH,
          `Poll option cannot exceed ${MAX_POLL_OPTION_LENGTH} characters`
        )
    )
    .min(MIN_POLL_OPTIONS, `A poll must have at least ${MIN_POLL_OPTIONS} options`)
    .max(MAX_POLL_OPTIONS, `A poll can have at most ${MAX_POLL_OPTIONS} options`),
  durationHours: z
    .number()
    .int()
    .refine(
      (val): val is (typeof POLL_ALLOWED_DURATIONS_HOURS)[number] =>
        (POLL_ALLOWED_DURATIONS_HOURS as readonly number[]).includes(val),
      "Duration must be 1, 24, 72, or 168 hours"
    )
    .optional()
    .default(24),
  spaceId: z.string().uuid("Invalid space ID").nullable().optional(),
});

export const votePollSchema = z.object({
  optionId: z.string().uuid("Invalid poll option ID"),
});
