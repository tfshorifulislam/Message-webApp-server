import { Router } from "express";
import adsRoutes from "../modules/ads/ads.routes";
import authRoutes from "../modules/auth/auth.routes";
import commentsRoutes from "../modules/comments/comments.routes";
import { callsRouter, conversationCallsRouter } from "../modules/calls/calls.routes";
import dashboardRoutes from "../modules/dashboard/dashboard.routes";
import monetizationRoutes from "../modules/monetization/monetization.routes";
import subscriptionRoutes from "../modules/subscription/subscription.routes";
import walletRoutes from "../modules/wallet/wallet.routes";
import conversationsRoutes from "../modules/conversations/conversations.routes";
import e2eeRoutes from "../modules/e2ee/e2ee.routes";
import followsRoutes from "../modules/follows/follows.routes";
import feedRoutes from "../modules/feed/feed.routes";
import reelsRoutes from "../modules/reels/reels.routes";
import notificationsRoutes from "../modules/notifications/notifications.routes";
import pollsRoutes from "../modules/polls/polls.routes";
import {
  conversationMessagesRouter,
  messagesRouter,
} from "../modules/messages/messages.routes";
import statusesRoutes from "../modules/statuses/statuses.routes";
import spacesRoutes from "../modules/spaces/spaces.routes";
import searchRoutes from "../modules/search/search.routes";
import usersRoutes from "../modules/users/users.routes";

const router = Router();

router.use("/auth", authRoutes);
router.use("/users", usersRoutes);
router.use("/conversations", conversationsRoutes);
router.use("/conversations", conversationMessagesRouter);
router.use("/conversations", conversationCallsRouter);
router.use("/messages", messagesRouter);
router.use("/calls", callsRouter);
router.use("/e2ee", e2eeRoutes);
router.use("/follows", followsRoutes);
router.use("/feed", feedRoutes);
router.use("/reels", reelsRoutes);
router.use("/dashboard", dashboardRoutes);
router.use("/ads", adsRoutes);
router.use("/monetization", monetizationRoutes);
router.use("/subscription", subscriptionRoutes);
router.use("/wallet", walletRoutes);
router.use("/notifications", notificationsRoutes);
router.use("/polls", pollsRoutes);
router.use("/statuses", statusesRoutes);
router.use("/spaces", spacesRoutes);
router.use("/search", searchRoutes);
router.use("/posts", commentsRoutes);

export default router;
