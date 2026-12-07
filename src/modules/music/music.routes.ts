import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  getMusicTrackByIdHandler,
  listMusicTracksHandler,
} from "./music.controller";
import {
  listMusicTracksQuerySchema,
  musicTrackIdParamSchema,
} from "./music.validation";

const router = Router();
router.use(authenticate);

router.get(
  "/",
  validate({ query: listMusicTracksQuerySchema }),
  listMusicTracksHandler
);

router.get(
  "/:trackId",
  validate({ params: musicTrackIdParamSchema }),
  getMusicTrackByIdHandler
);

export default router;
