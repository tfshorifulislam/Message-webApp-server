import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { authRateLimiter } from "../../middleware/rate-limit.middleware";
import {
  getCurrentAuthUser,
  handleGoogleCallback,
  initiateGoogleAuth,
  logout,
} from "./auth.controller";

const router = Router();

router.get("/google", authRateLimiter, initiateGoogleAuth);
router.get("/google/callback", authRateLimiter, handleGoogleCallback);
router.post("/logout", logout);
router.get("/me", authenticate, getCurrentAuthUser);

export default router;
