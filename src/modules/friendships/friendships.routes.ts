import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware";
import { friendshipRequestRateLimiter } from "../../middleware/rate-limit.middleware";
import { validate } from "../../middleware/validate.middleware";
import {
  acceptFriendshipRequestHandler,
  cancelFriendshipRequestHandler,
  getFriendshipStatusHandler,
  getUnreadIncomingFriendshipRequestsCountHandler,
  listIncomingFriendshipRequestsHandler,
  listMutualFriendsHandler,
  listOutgoingFriendshipRequestsHandler,
  markFriendshipRequestAsReadHandler,
  rejectFriendshipRequestHandler,
  sendFriendshipRequestHandler,
  unmutualFriendshipHandler,
} from "./friendships.controller";
import {
  friendshipRequestIdParamSchema,
  friendshipUserIdParamSchema,
  listFriendshipsQuerySchema,
  sendFriendshipRequestSchema,
} from "./friendships.validation";

const router = Router();

router.use(authenticate);

// Mutual friends of the authenticated user
router.get(
  "/",
  validate({ query: listFriendshipsQuerySchema }),
  listMutualFriendsHandler
);

// Send a Mutual request (acting user is always the authenticated user).
// `authenticate` (router.use above) runs first; the rate limiters then key
// on the authenticated user id: 30/hour and 70/7days per user, backed by
// the shared PostgreSQL store.
router.post(
  "/requests",
  friendshipRequestRateLimiter,
  validate({ body: sendFriendshipRequestSchema }),
  sendFriendshipRequestHandler
);

// Incoming / outgoing pending Mutual requests
router.get(
  "/requests/incoming",
  validate({ query: listFriendshipsQuerySchema }),
  listIncomingFriendshipRequestsHandler
);
// Authoritative unread incoming count (bottom-nav Mutual badge) and the
// per-request read stamp (recipient_read_at, migration 022).
router.get(
  "/requests/incoming/unread-count",
  getUnreadIncomingFriendshipRequestsCountHandler
);
router.post(
  "/requests/:requestId/read",
  validate({ params: friendshipRequestIdParamSchema }),
  markFriendshipRequestAsReadHandler
);
router.get(
  "/requests/outgoing",
  validate({ query: listFriendshipsQuerySchema }),
  listOutgoingFriendshipRequestsHandler
);

// Recipient accepts / rejects; sender cancels
router.post(
  "/requests/:requestId/accept",
  validate({ params: friendshipRequestIdParamSchema }),
  acceptFriendshipRequestHandler
);
router.post(
  "/requests/:requestId/reject",
  validate({ params: friendshipRequestIdParamSchema }),
  rejectFriendshipRequestHandler
);
router.post(
  "/requests/:requestId/cancel",
  validate({ params: friendshipRequestIdParamSchema }),
  cancelFriendshipRequestHandler
);

// Relationship status between the authenticated user and another user
router.get(
  "/status/:userId",
  validate({ params: friendshipUserIdParamSchema }),
  getFriendshipStatusHandler
);

// Unmutual an existing mutual friend
router.delete(
  "/:userId",
  validate({ params: friendshipUserIdParamSchema }),
  unmutualFriendshipHandler
);

export default router;
