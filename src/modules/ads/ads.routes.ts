import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import {
  adCampaignMutationRateLimiter,
  adEventRateLimiter,
} from "../../middleware/rate-limit.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  cancelAdCampaignHandler,
  createAdCampaignHandler,
  getAdCampaignHandler,
  listMyAdCampaignsHandler,
  listMyAdPostsHandler,
  recordAdClickHandler,
  recordAdImpressionHandler,
  updateAdCampaignHandler,
} from "./ads.controller";
import {
  adCampaignIdParamSchema,
  adEventSchema,
  createAdCampaignSchema,
  listAdCampaignsQuerySchema,
  myAdPostsQuerySchema,
  updateAdCampaignSchema,
} from "./ads.validation";

const router = Router();

router.use(authenticate);

router.get(
  "/my-posts",
  validate({ query: myAdPostsQuerySchema }),
  listMyAdPostsHandler
);

router.post(
  "/campaigns",
  adCampaignMutationRateLimiter,
  validate({ body: createAdCampaignSchema }),
  createAdCampaignHandler
);

router.get(
  "/campaigns",
  validate({ query: listAdCampaignsQuerySchema }),
  listMyAdCampaignsHandler
);

router.get(
  "/campaigns/:campaignId",
  validate({ params: adCampaignIdParamSchema }),
  getAdCampaignHandler
);

router.patch(
  "/campaigns/:campaignId",
  adCampaignMutationRateLimiter,
  validate({
    params: adCampaignIdParamSchema,
    body: updateAdCampaignSchema,
  }),
  updateAdCampaignHandler
);

router.delete(
  "/campaigns/:campaignId",
  adCampaignMutationRateLimiter,
  validate({ params: adCampaignIdParamSchema }),
  cancelAdCampaignHandler
);

router.post(
  "/impressions",
  adEventRateLimiter,
  validate({ body: adEventSchema }),
  recordAdImpressionHandler
);

router.post(
  "/clicks",
  adEventRateLimiter,
  validate({ body: adEventSchema }),
  recordAdClickHandler
);

export default router;
