import { Router } from "express";
import authRoutes from "../modules/auth/auth.routes";
import conversationsRoutes from "../modules/conversations/conversations.routes";
import {
  conversationMessagesRouter,
  messagesRouter,
} from "../modules/messages/messages.routes";
import usersRoutes from "../modules/users/users.routes";

const router = Router();

router.use("/auth", authRoutes);
router.use("/users", usersRoutes);
router.use("/conversations", conversationsRoutes);
router.use("/conversations", conversationMessagesRouter);
router.use("/messages", messagesRouter);

export default router;
