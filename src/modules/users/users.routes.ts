import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import {
  mediaUploadRateLimiter,
  profileUpdateRateLimiter,
  searchRateLimiter,
} from "../../middleware/rate-limit.middleware";
import { validate } from "../../middleware/validate.middleware";
import { authorizeAvatarUploadHandler, blockUserHandler, getBlockedUsersHandler, getContactsHandler, getMe, getUserByUsernameHandler, registerPushTokenHandler, reportUserHandler, searchUsersHandler, unblockUserHandler, unregisterPushTokenHandler, updateMe, updateMySettingsHandler, } from "./users.controller";
import { registerPushTokenSchema, reportUserSchema, searchUsersQuerySchema, unregisterPushTokenSchema, updateProfileSchema, updateUserSettingsSchema, userIdParamSchema, usernameParamSchema, } from "./users.validation";

const router = Router();

router.use(authenticate);

router.get("/me", getMe);
router.patch("/me", profileUpdateRateLimiter, validate({ body: updateProfileSchema }), updateMe);
router.post("/me/avatar/authorize", mediaUploadRateLimiter, authorizeAvatarUploadHandler);
router.patch("/me/settings", validate({ body: updateUserSettingsSchema }), updateMySettingsHandler);
router.get("/search", searchRateLimiter, validate({ query: searchUsersQuerySchema }), searchUsersHandler);
router.get("/contacts", getContactsHandler);
router.get("/blocked", getBlockedUsersHandler);
router.post("/push-token", validate({ body: registerPushTokenSchema }), registerPushTokenHandler);
router.delete("/push-token", validate({ body: unregisterPushTokenSchema }), unregisterPushTokenHandler);
router.post("/:userId/block", validate({ params: userIdParamSchema }), blockUserHandler);
router.delete("/:userId/block", validate({ params: userIdParamSchema }), unblockUserHandler);
router.post( "/:userId/report", validate({ params: userIdParamSchema, body: reportUserSchema }), reportUserHandler);
router.get("/:username", validate({ params: usernameParamSchema }), getUserByUsernameHandler);

export default router;
