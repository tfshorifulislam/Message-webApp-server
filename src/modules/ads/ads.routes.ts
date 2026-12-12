import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  cancelAdCampaignHandler,
  createAdCampaignHandler,
  getAdCampaignHandler,
  getSponsoredFeedHandler,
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
  sponsoredFeedQuerySchema,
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
  validate({
    params: adCampaignIdParamSchema,
    body: updateAdCampaignSchema,
  }),
  updateAdCampaignHandler
);

router.delete(
  "/campaigns/:campaignId",
  validate({ params: adCampaignIdParamSchema }),
  cancelAdCampaignHandler
);

router.get(
  "/feed",
  validate({ query: sponsoredFeedQuerySchema }),
  getSponsoredFeedHandler
);

router.post(
  "/impressions",
  validate({ body: adEventSchema }),
  recordAdImpressionHandler
);

router.post("/clicks", validate({ body: adEventSchema }), recordAdClickHandler);

export default router;
