import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import { getReelsHandler } from "../feed/feed.controller";
import { reelsQuerySchema } from "../feed/feed.validation";

const router = Router();
router.use(authenticate);

router.get("/", validate({ query: reelsQuerySchema }), getReelsHandler);

export default router;
