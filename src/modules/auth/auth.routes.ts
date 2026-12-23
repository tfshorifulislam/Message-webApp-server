import { Router } from "express";
import { z } from "zod";
import { authenticate } from "../../middleware/auth.middleware";
import { authRateLimiter } from "../../middleware/rate-limit.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  getCurrentAuthUser,
  getSocketToken,
  handleGoogleCallback,
  handleGoogleMobileAuth,
  initiateGoogleAuth,
  logout,
} from "./auth.controller";

const googleMobileAuthSchema = z.object({
  idToken: z.string().trim().min(1, "Google ID token is required").max(8192),
});

const router = Router();

router.get("/google", authRateLimiter, initiateGoogleAuth);
router.get("/google/callback", authRateLimiter, handleGoogleCallback);
router.post(
  "/google/mobile",
  authRateLimiter,
  validate({ body: googleMobileAuthSchema }),
  handleGoogleMobileAuth
);
router.post("/logout", logout);
router.get("/me", authenticate, getCurrentAuthUser);
router.get("/socket-token", authenticate, getSocketToken);

export default router;
