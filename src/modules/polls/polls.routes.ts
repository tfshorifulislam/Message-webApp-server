import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import {
  pollVoteRateLimiter,
  postCreateRateLimiter,
} from "../../middleware/rate-limit.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  closePollHandler,
  createPollHandler,
  getPollByIdHandler,
  getPollResultsHandler,
  voteOnPollHandler,
} from "./polls.controller";
import {
  createPollSchema,
  pollIdParamSchema,
  votePollSchema,
} from "./polls.validation";

const router = Router();
router.use(authenticate);

router.post(
  "/",
  postCreateRateLimiter,
  validate({ body: createPollSchema }),
  createPollHandler
);

router.get(
  "/:pollId",
  validate({ params: pollIdParamSchema }),
  getPollByIdHandler
);

router.get(
  "/:pollId/results",
  validate({ params: pollIdParamSchema }),
  getPollResultsHandler
);

router.post(
  "/:pollId/vote",
  pollVoteRateLimiter,
  validate({ params: pollIdParamSchema, body: votePollSchema }),
  voteOnPollHandler
);

router.post(
  "/:pollId/close",
  validate({ params: pollIdParamSchema }),
  closePollHandler
);

export default router;
