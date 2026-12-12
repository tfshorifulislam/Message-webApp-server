import { z } from "zod";

export const dashboardInsightsQuerySchema = z.object({
  from: z.string().trim().min(1).max(64).optional(),
  to: z.string().trim().min(1).max(64).optional(),
});
