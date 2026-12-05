import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  blockUserHandler,
  getBlockedUsersHandler,
  getContactsHandler,
  getMe,
  getUserByUsernameHandler,
  searchUsersHandler,
  unblockUserHandler,
  updateMe,
} from "./users.controller";
import {
  searchUsersQuerySchema,
  updateProfileSchema,
  userIdParamSchema,
  usernameParamSchema,
} from "./users.validation";

const router = Router();

router.use(authenticate);

router.get("/me", getMe);
router.patch("/me", validate({ body: updateProfileSchema }), updateMe);
router.get("/search", validate({ query: searchUsersQuerySchema }), searchUsersHandler);
router.get("/contacts", getContactsHandler);
router.get("/blocked", getBlockedUsersHandler);
router.post("/:userId/block", validate({ params: userIdParamSchema }), blockUserHandler);
router.delete("/:userId/block", validate({ params: userIdParamSchema }), unblockUserHandler);
router.get("/:username", validate({ params: usernameParamSchema }), getUserByUsernameHandler);

export default router;
