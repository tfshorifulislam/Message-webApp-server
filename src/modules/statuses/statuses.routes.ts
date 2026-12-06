import express, { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  createImageStatusHandler,
  createTextStatusHandler,
  deleteStatusHandler,
  getStatusByIdHandler,
  getStatusImageHandler,
  listMyStatusesHandler,
  listPublicStatusesHandler,
  shareStatusHandler,
} from "./statuses.controller";
import {
  createTextStatusSchema,
  listStatusesQuerySchema,
  shareStatusSchema,
  statusIdParamSchema,
  uploadImageStatusQuerySchema,
} from "./statuses.validation";

const router = Router();
router.use(authenticate);

router.get(
  "/",
  validate({ query: listStatusesQuerySchema }),
  listPublicStatusesHandler
);

router.get("/me", listMyStatusesHandler);

router.post(
  "/",
  validate({ body: createTextStatusSchema }),
  createTextStatusHandler
);

router.post(
  "/image",
  express.raw({
    type: ["image/*"],
    limit: "11mb",
  }),
  validate({ query: uploadImageStatusQuerySchema }),
  createImageStatusHandler
);

router.get(
  "/:statusId",
  validate({ params: statusIdParamSchema }),
  getStatusByIdHandler
);

router.get(
  "/:statusId/image",
  validate({ params: statusIdParamSchema }),
  getStatusImageHandler
);

router.delete(
  "/:statusId",
  validate({ params: statusIdParamSchema }),
  deleteStatusHandler
);

router.post(
  "/:statusId/share",
  validate({ params: statusIdParamSchema, body: shareStatusSchema }),
  shareStatusHandler
);

export default router;
