import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  getContactsHandler,
  getMe,
  getUserByUsernameHandler,
  searchUsersHandler,
  updateMe,
} from "./users.controller";
import {
  searchUsersQuerySchema,
  updateProfileSchema,
  usernameParamSchema,
} from "./users.validation";

const router = Router();

router.use(authenticate);

router.get("/me", getMe);
router.patch("/me", validate({ body: updateProfileSchema }), updateMe);
router.get("/search", validate({ query: searchUsersQuerySchema }), searchUsersHandler);
router.get("/contacts", getContactsHandler);
router.get("/:username", validate({ params: usernameParamSchema }), getUserByUsernameHandler);

export default router;
