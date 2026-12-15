# Callink Backend API & Socket.IO Reference

## Base URL & Authentication

- **Base URL (Local Development):** `http://localhost:8000/api` (Health check at `http://localhost:8000/health`)
- **Base URL (Production):** `${BACKEND_URL}/api`
- **Authentication:**
  - **Cookie Auth:** HTTP-only JWT cookie `callink_token` (set by Google OAuth callback).
  - **Bearer Auth:** `Authorization: Bearer <jwt>` header.
- **CSRF Protection (`verifyCsrf`):**
  - State-changing requests (`POST`, `PATCH`, `PUT`, `DELETE`) authenticated via cookie (without `Authorization: Bearer ...`) require matching `callink_csrf` cookie and `x-csrf-token` request header.
- **Rate Limiting:**
  - Global `/api/*` rate limiter (`apiRateLimiter`).
  - Stricter auth rate limiter (`authRateLimiter`) on `/api/auth/google` and `/api/auth/google/callback`.
- **Standard Error Format:**
  ```json
  {
    "success": false,
    "error": {
      "code": "ERROR_CODE",
      "message": "Human-readable message"
    }
  }
  ```

---

## REST API Endpoints

### System

#### 1. Health Check
- **Method & Route:** `GET /health`
- **Description:** Verifies API and PostgreSQL database connectivity.
- **Authentication:** None
- **Parameters / Body:** None
- **Response (`200 OK`):**
  ```json
  { "success": true, "status": "ok", "database": "connected" }
  ```

---

### Auth (`/api/auth`)

#### 2. Initiate Google OAuth
- **Method & Route:** `GET /api/auth/google`
- **Description:** Starts Google OAuth login flow and redirects to Google consent screen.
- **Authentication:** None
- **Query Parameters:**
  - `redirectUri` (optional, string): Allowed mobile deep link (`callink://`, `exp://`, `exps://`).
- **Response:** `302 Redirect` to Google OAuth URL (sets `callink_oauth_state` cookie).

#### 3. Google OAuth Callback
- **Method & Route:** `GET /api/auth/google/callback`
- **Description:** Handles Google OAuth callback, creates/fetches user, and issues JWT session cookie (or redirects to mobile deep link with `?token=`).
- **Authentication:** None
- **Query Parameters:**
  - `code` (string, required unless `error` present)
  - `state` (string, required, must match `callink_oauth_state` cookie)
  - `error` (string, optional)
- **Response:** `302 Redirect` to `FRONTEND_URL` (sets `callink_token` and `callink_csrf` cookies) or mobile `redirectUri`.

#### 4. Logout
- **Method & Route:** `POST /api/auth/logout`
- **Description:** Clears authentication and CSRF cookies.
- **Authentication:** None (clears cookies if present)
- **Body:** None
- **Response (`200 OK`):**
  ```json
  { "success": true, "message": "Logged out successfully" }
  ```

#### 5. Get Current Authenticated User
- **Method & Route:** `GET /api/auth/me`
- **Description:** Returns the authenticated user's profile and ensures CSRF cookie is set.
- **Authentication:** Required (`callink_token` cookie or `Bearer` JWT)
- **Parameters / Body:** None
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "id": "uuid", "name": "string", "email": "string", "username": "string", "avatarUrl": "string|null", "bio": "string", "online": true, "lastSeen": "ISO8601", "createdAt": "ISO8601" } }
  ```

#### 6. Get Socket Auth Token
- **Method & Route:** `GET /api/auth/socket-token`
- **Description:** Issues a short-lived (`2m`) JWT (`purpose: "socket"`) for Socket.IO handshake authentication.
- **Authentication:** Required
- **Parameters / Body:** None
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "token": "jwt-string" } }
  ```

---

### Users (`/api/users`)

#### 7. Get Own Profile
- **Method & Route:** `GET /api/users/me`
- **Description:** Returns the authenticated user's full profile including privacy/notification settings.
- **Authentication:** Required
- **Parameters / Body:** None
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "id": "uuid", "name": "string", "email": "string", "username": "string", "avatarUrl": "string|null", "bio": "string", "online": true, "lastSeen": "ISO8601", "createdAt": "ISO8601", "settings": { "showLastSeen": true, "showOnlineStatus": true, "showReadReceipts": true, "soundsEnabled": true, "desktopNotifications": true, "previewText": true } } }
  ```

#### 8. Update Own Profile
- **Method & Route:** `PATCH /api/users/me`
- **Description:** Updates the authenticated user's name, username, bio, or avatar URL.
- **Authentication:** Required
- **Body (at least 1 field required):**
  - `name` (string, 1–120 chars, optional)
  - `username` (string, 3–30 chars `[a-z0-9_]`, optional)
  - `bio` (string, max 300 chars, optional)
  - `avatarUrl` (valid URL or `null`, optional)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "...OwnUserProfile" } }
  ```

#### 9. Update Privacy & Notification Settings
- **Method & Route:** `PATCH /api/users/me/settings`
- **Description:** Updates privacy and notification preferences stored in `users.privacy_settings`.
- **Authentication:** Required
- **Body (at least 1 boolean field required):**
  - `showLastSeen` (boolean, optional)
  - `showOnlineStatus` (boolean, optional)
  - `showReadReceipts` (boolean, optional)
  - `soundsEnabled` (boolean, optional)
  - `desktopNotifications` (boolean, optional)
  - `previewText` (boolean, optional)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "showLastSeen": true, "showOnlineStatus": true, "showReadReceipts": true, "soundsEnabled": true, "desktopNotifications": true, "previewText": true } }
  ```

#### 10. Search Users
- **Method & Route:** `GET /api/users/search`
- **Description:** Searches active users by name or username.
- **Authentication:** Required
- **Query Parameters:**
  - `q` (string, max 100 chars, default `""`)
  - `limit` (int 1–50, default `20`)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": [ { "id": "uuid", "name": "string", "username": "string", "avatarUrl": "string|null", "bio": "string", "online": false, "lastSeen": "ISO8601|null" } ] }
  ```

#### 11. Get Recent Contacts
- **Method & Route:** `GET /api/users/contacts`
- **Description:** Returns recent contacts from existing private conversations.
- **Authentication:** Required
- **Parameters / Body:** None
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": [ { "...PublicUser" } ] }
  ```

#### 12. List Blocked Users
- **Method & Route:** `GET /api/users/blocked`
- **Description:** Returns users blocked by the authenticated user.
- **Authentication:** Required
- **Parameters / Body:** None
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": [ { "...PublicUser" } ] }
  ```

#### 13. Register Device Push Token
- **Method & Route:** `POST /api/users/push-token`
- **Description:** Registers an Expo/mobile push notification token for the authenticated user.
- **Authentication:** Required
- **Body:**
  - `token` (string, 10–255 chars, required)
  - `platform` (`"android" | "ios" | "web"`, optional, default `"android"`)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "registered": true } }
  ```

#### 14. Unregister Device Push Token
- **Method & Route:** `DELETE /api/users/push-token`
- **Description:** Removes a push notification token for the authenticated user.
- **Authentication:** Required
- **Body:**
  - `token` (string, 10–255 chars, required)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "removed": true } }
  ```

#### 15. Block User
- **Method & Route:** `POST /api/users/:userId/block`
- **Description:** Blocks target user, updates relationship status to `blocked`, terminates active calls, and emits `relationship:updated`.
- **Authentication:** Required
- **Path Parameters:** `userId` (UUID, required)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "userId": "uuid", "targetUserId": "uuid", "relationshipStatus": "blocked", "requestStatus": "rejected", "blockedBy": "uuid", "conversationIds": ["uuid"] } }
  ```

#### 16. Unblock User
- **Method & Route:** `DELETE /api/users/:userId/block`
- **Description:** Unblocks target user (only if blocked by the requester) and emits `relationship:updated`.
- **Authentication:** Required
- **Path Parameters:** `userId` (UUID, required)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "userId": "uuid", "targetUserId": "uuid", "relationshipStatus": "accepted", "requestStatus": "accepted", "blockedBy": null, "conversationIds": ["uuid"] } }
  ```

#### 17. Report User
- **Method & Route:** `POST /api/users/:userId/report`
- **Description:** Submits a user abuse/spam report into `user_reports`.
- **Authentication:** Required
- **Path Parameters:** `userId` (UUID, required)
- **Body:**
  - `reason` (string, 2–120 chars, required)
  - `details` (string, max 1000 chars, optional)
  - `conversationId` (UUID, optional)
- **Response (`201 Created`):**
  ```json
  { "success": true, "data": { "id": "uuid", "createdAt": "ISO8601" } }
  ```

#### 18. Get User by Username
- **Method & Route:** `GET /api/users/:username`
- **Description:** Fetches a public user profile by username (respecting block state).
- **Authentication:** Required
- **Path Parameters:** `username` (string, 1–50 chars, `@` stripped, required)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "...PublicUser" } }
  ```

---

### Conversations (`/api/conversations`)

#### 19. List Conversations
- **Method & Route:** `GET /api/conversations`
- **Description:** Lists the authenticated user's visible conversations (paginated, ordered by pinned & recent activity).
- **Authentication:** Required
- **Query Parameters:**
  - `search` (string, max 100 chars, optional)
  - `page` (int >= 1, default `1`)
  - `limit` (int 1–50, default `20`)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": [ { "...ConversationSummary" } ], "pagination": { "page": 1, "limit": 20, "total": 1, "totalPages": 1 } }
  ```

#### 20. Create or Get Conversation
- **Method & Route:** `POST /api/conversations`
- **Description:** Creates/retrieves a 1:1 private conversation (with message-request state if new) or creates a new group conversation.
- **Authentication:** Required
- **Body (Private):**
  - `type` (`"private"`, optional)
  - `participantId` (UUID) OR `username` (string)
- **Body (Group):**
  - `type`: `"group"` (required)
  - `name` (string, 1–120 chars, required)
  - `description` (string, max 500 chars, optional)
  - `avatarUrl` (URL or `null`, optional)
  - `memberIds` (UUID[], 1–100 items, required)
- **Response (`201 Created` or `200 OK`):**
  ```json
  { "success": true, "created": true, "data": { "...ConversationSummary" } }
  ```

#### 21. Get Conversation Details
- **Method & Route:** `GET /api/conversations/:conversationId`
- **Description:** Returns summary details for a conversation (participant-gated).
- **Authentication:** Required
- **Path Parameters:** `conversationId` (UUID)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "...ConversationSummary" } }
  ```

#### 22. Update Group Metadata
- **Method & Route:** `PATCH /api/conversations/:conversationId`
- **Description:** Updates group name, description, or avatar (group admins only).
- **Authentication:** Required (Group Admin)
- **Path Parameters:** `conversationId` (UUID)
- **Body (at least 1 field required):** `name`, `description`, `avatarUrl`
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "...ConversationSummary" } }
  ```

#### 23. Delete Group
- **Method & Route:** `DELETE /api/conversations/:conversationId`
- **Description:** Permanently deletes a group conversation and notifies members (group admins only).
- **Authentication:** Required (Group Admin)
- **Path Parameters:** `conversationId` (UUID)
- **Response (`200 OK`):**
  ```json
  { "success": true, "message": "Group deleted successfully" }
  ```

#### 24. List Conversation Participants
- **Method & Route:** `GET /api/conversations/:conversationId/participants`
- **Description:** Returns participants of a conversation with roles and online/last-seen status.
- **Authentication:** Required
- **Path Parameters:** `conversationId` (UUID)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": [ { "id": "uuid", "name": "string", "username": "string", "avatarUrl": "string|null", "role": "admin|member", "online": true, "lastSeen": "ISO8601|null", "joinedAt": "ISO8601", "lastReadAt": "ISO8601|null" } ] }
  ```

#### 25. Add Group Members
- **Method & Route:** `POST /api/conversations/:conversationId/participants`
- **Description:** Adds 1–50 users to a group conversation (group admins only).
- **Authentication:** Required (Group Admin)
- **Path Parameters:** `conversationId` (UUID)
- **Body:** `memberIds` (UUID[], 1–50 items, required)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": [ { "...ConversationParticipantInfo" } ] }
  ```

#### 26. Remove Group Member
- **Method & Route:** `DELETE /api/conversations/:conversationId/participants/:userId`
- **Description:** Removes a participant from a group conversation (group admins only).
- **Authentication:** Required (Group Admin)
- **Path Parameters:** `conversationId` (UUID), `userId` (UUID)
- **Response (`200 OK`):**
  ```json
  { "success": true, "message": "Member removed successfully" }
  ```

#### 27. Update Group Member Role
- **Method & Route:** `PATCH /api/conversations/:conversationId/participants/:userId/role`
- **Description:** Promotes or demotes a group member (`admin` / `member`) (group admins only).
- **Authentication:** Required (Group Admin)
- **Path Parameters:** `conversationId` (UUID), `userId` (UUID)
- **Body:** `role` (`"admin" | "member"`, required)
- **Response (`200 OK`):**
  ```json
  { "success": true, "message": "Member role updated" }
  ```

#### 28. Leave Group
- **Method & Route:** `POST /api/conversations/:conversationId/leave`
- **Description:** Removes the authenticated user from a group conversation.
- **Authentication:** Required
- **Path Parameters:** `conversationId` (UUID)
- **Response (`200 OK`):**
  ```json
  { "success": true, "message": "Left group successfully" }
  ```

#### 29. Delete Conversation for Current User
- **Method & Route:** `DELETE /api/conversations/:conversationId/for-me`
- **Description:** Clears chat history and hides the conversation for the current user only (permanently deletes records if both private participants have deleted).
- **Authentication:** Required
- **Path Parameters:** `conversationId` (UUID)
- **Response (`200 OK`):**
  ```json
  { "success": true, "message": "Conversation deleted" }
  ```

#### 30. Pin / Unpin Conversation
- **Method & Route:** `PATCH /api/conversations/:conversationId/pin`
- **Description:** Pins or unpins a conversation for the current user.
- **Authentication:** Required
- **Path Parameters:** `conversationId` (UUID)
- **Body:** `pinned` (boolean, required)
- **Response (`200 OK`):**
  ```json
  { "success": true, "message": "Conversation pinned" }
  ```

#### 31. Mute / Unmute Conversation
- **Method & Route:** `PATCH /api/conversations/:conversationId/mute`
- **Description:** Mutes or unmutes notifications for a conversation for the current user and emits `conversation:mute_updated`.
- **Authentication:** Required
- **Path Parameters:** `conversationId` (UUID)
- **Body:** `muted` (boolean, required)
- **Response (`200 OK`):**
  ```json
  { "success": true, "message": "Conversation muted" }
  ```

#### 32. Archive / Unarchive Conversation
- **Method & Route:** `PATCH /api/conversations/:conversationId/archive`
- **Description:** Archives or unarchives a conversation for the current user and emits `conversation:archive_updated`.
- **Authentication:** Required
- **Path Parameters:** `conversationId` (UUID)
- **Body:** `archived` (boolean, required)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "conversationId": "uuid", "archived": true } }
  ```

#### 33. Set Disappearing Messages TTL
- **Method & Route:** `PATCH /api/conversations/:conversationId/disappearing`
- **Description:** Configures auto-expiration TTL for new messages (`null` = off, or `60`–`31536000` seconds) and emits `conversation:disappearing_updated`. (Group admin required for groups.)
- **Authentication:** Required
- **Path Parameters:** `conversationId` (UUID)
- **Body:** `ttlSeconds` (int `60..31536000` or `null`, required)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "conversationId": "uuid", "disappearingTtlSeconds": 86400 } }
  ```

#### 34. Accept Message Request
- **Method & Route:** `POST /api/conversations/:conversationId/request/accept`
- **Description:** Accepts a pending private message request, unlocking full messaging and calling.
- **Authentication:** Required
- **Path Parameters:** `conversationId` (UUID)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "...ConversationSummary" } }
  ```

#### 35. Reject Message Request
- **Method & Route:** `POST /api/conversations/:conversationId/request/reject`
- **Description:** Rejects a pending private message request and blocks the initiator.
- **Authentication:** Required
- **Path Parameters:** `conversationId` (UUID)
- **Response (`200 OK`):**
  ```json
  { "success": true, "message": "Message request rejected" }
  ```

---

### Messages (`/api/conversations` & `/api/messages`)

#### 36. List Conversation Messages
- **Method & Route:** `GET /api/conversations/:conversationId/messages`
- **Description:** Returns paginated messages (newest page reversed chronologically), filtering cleared history and expired disappearing messages, including reactions, star/pin flags, attachments, voice metadata, and E2EE envelopes addressed to the requester.
- **Authentication:** Required
- **Path Parameters:** `conversationId` (UUID)
- **Query Parameters:** `page` (int >= 1, default `1`), `limit` (int 1–100, default `30`)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": [ { "...MessageResponse" } ], "pagination": { "page": 1, "limit": 30, "total": 10, "totalPages": 1 } }
  ```

#### 37. Send Message (Plaintext or E2EE)
- **Method & Route:** `POST /api/conversations/:conversationId/messages`
- **Description:** Sends a text message (or Signal E2EE envelope payload), enforces message-request/block rules, and emits `message:new`.
- **Authentication:** Required
- **Path Parameters:** `conversationId` (UUID)
- **Body:**
  - `content` (string, 1–5000 chars, required)
  - `messageType` (`"text" | "image" | "file"`, optional, default `"text"`)
  - `replyToId` (UUID, optional)
  - `isEncrypted` (boolean, optional, default `false`)
  - `encryptionVersion` (int 1–10, optional)
  - `senderDeviceId` (int >= 1, optional)
  - `encryptedEnvelopes` (`{ recipientUserId: uuid, recipientDeviceId: int, type: int, body: string }[]`, optional)
- **Response (`201 Created`):**
  ```json
  { "success": true, "data": { "...MessageResponse" } }
  ```

#### 38. Send Voice Message
- **Method & Route:** `POST /api/conversations/:conversationId/voice`
- **Description:** Uploads raw binary audio (`<= 6 MB` limit, allowed audio MIME types) and creates a `voice` message.
- **Authentication:** Required
- **Path Parameters:** `conversationId` (UUID)
- **Headers:** `Content-Type` (`audio/*`, `video/webm`, `application/octet-stream`)
- **Query Parameters:**
  - `durationMs` (int 0–600000, optional)
  - `waveform` (JSON array string, max 1000 chars, optional)
  - `replyToId` (UUID, optional)
- **Body:** Raw binary audio buffer
- **Response (`201 Created`):**
  ```json
  { "success": true, "data": { "...MessageResponse" } }
  ```

#### 39. Upload Attachment Message
- **Method & Route:** `POST /api/conversations/:conversationId/attachments`
- **Description:** Uploads raw binary file/image/video/encrypted blob (`<= 11 MB` limit; blocks dangerous executable/HTML/JS MIME types) and creates an `image` or `file` message.
- **Authentication:** Required
- **Path Parameters:** `conversationId` (UUID)
- **Headers:** `Content-Type` (`image/*`, `application/*`, `text/*`, `video/*`, `audio/*`)
- **Query Parameters:**
  - `fileName` (string, 1–255 chars, optional, default `"attachment"`)
  - `replyToId` (UUID, optional)
- **Body:** Raw binary buffer
- **Response (`201 Created`):**
  ```json
  { "success": true, "data": { "...MessageResponse" } }
  ```

#### 40. Mark Conversation as Read
- **Method & Route:** `PATCH /api/conversations/:conversationId/read`
- **Description:** Marks all unread messages in a conversation as `read` for the current user and emits `conversation:read` / `message:status`.
- **Authentication:** Required
- **Path Parameters:** `conversationId` (UUID)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "conversationId": "uuid", "updatedMessageIds": ["uuid"] } }
  ```

#### 41. List Starred Messages
- **Method & Route:** `GET /api/messages/starred`
- **Description:** Returns up to 100 messages starred by the authenticated user.
- **Authentication:** Required
- **Parameters / Body:** None
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": [ { "...MessageResponse" } ] }
  ```

#### 42. Stream Voice Message
- **Method & Route:** `GET /api/messages/voice/:voiceId`
- **Description:** Streams voice recording audio (supports HTTP `Range` `206 Partial Content`, participant-gated).
- **Authentication:** Required
- **Path Parameters:** `voiceId` (UUID)
- **Response (`200 OK` or `206 Partial Content`):** Binary audio stream.

#### 43. Download Attachment
- **Method & Route:** `GET /api/messages/attachments/:attachmentId`
- **Description:** Downloads an attachment binary (participant-gated).
- **Authentication:** Required
- **Path Parameters:** `attachmentId` (UUID)
- **Response (`200 OK`):** Binary file stream with `Content-Type` and `Content-Disposition`.

#### 44. Toggle Emoji Reaction
- **Method & Route:** `POST /api/messages/:messageId/reactions`
- **Description:** Adds or toggles an emoji reaction on a message and emits `message:reaction:updated`.
- **Authentication:** Required
- **Path Parameters:** `messageId` (UUID)
- **Body:** `emoji` (string, 1–16 chars, required)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "messageId": "uuid", "conversationId": "uuid", "reactions": [ { "emoji": "👍", "count": 1, "userIds": ["uuid"], "reactedByMe": true } ] } }
  ```

#### 45. Remove Emoji Reaction
- **Method & Route:** `DELETE /api/messages/:messageId/reactions`
- **Description:** Removes the user's emoji reaction from a message and emits `message:reaction:updated`.
- **Authentication:** Required
- **Path Parameters:** `messageId` (UUID)
- **Body:** `emoji` (string, 1–16 chars, required)
- **Response (`200 OK`):** Same as #44.

#### 46. Pin / Unpin Message
- **Method & Route:** `PATCH /api/messages/:messageId/pin`
- **Description:** Pins or unpins a message in a conversation and emits `message:pin:updated`.
- **Authentication:** Required
- **Path Parameters:** `messageId` (UUID)
- **Body:** `pinned` (boolean, required)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "messageId": "uuid", "conversationId": "uuid", "isPinned": true, "pinnedBy": "uuid", "pinnedAt": "ISO8601" } }
  ```

#### 47. Star Message
- **Method & Route:** `POST /api/messages/:messageId/star`
- **Description:** Stars a message privately for the current user.
- **Authentication:** Required
- **Path Parameters:** `messageId` (UUID)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "messageId": "uuid", "isStarred": true } }
  ```

#### 48. Unstar Message
- **Method & Route:** `DELETE /api/messages/:messageId/star`
- **Description:** Removes a star from a message for the current user.
- **Authentication:** Required
- **Path Parameters:** `messageId` (UUID)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "messageId": "uuid", "isStarred": false } }
  ```

#### 49. Forward Message
- **Method & Route:** `POST /api/messages/:messageId/forward`
- **Description:** Forwards a message (text, voice, or attachment) to 1–10 target conversations and emits `message:new`.
- **Authentication:** Required
- **Path Parameters:** `messageId` (UUID)
- **Body:** `conversationIds` (UUID[], 1–10 items, required)
- **Response (`201 Created`):**
  ```json
  { "success": true, "data": [ { "...MessageResponse" } ] }
  ```

#### 50. Edit Message
- **Method & Route:** `PATCH /api/messages/:messageId`
- **Description:** Edits a message sent by the current user (supports E2EE envelope updates) and emits `message:updated`.
- **Authentication:** Required
- **Path Parameters:** `messageId` (UUID)
- **Body:** `content` (string, 1–5000 chars, required), plus optional `isEncrypted`, `encryptionVersion`, `senderDeviceId`, `encryptedEnvelopes`.
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "...MessageResponse" } }
  ```

#### 51. Delete Message
- **Method & Route:** `DELETE /api/messages/:messageId`
- **Description:** Soft-deletes a message sent by the current user and emits `message:deleted`.
- **Authentication:** Required
- **Path Parameters:** `messageId` (UUID)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "id": "uuid", "conversationId": "uuid", "deletedAt": "ISO8601" } }
  ```

#### 52. Mark Single Message as Read
- **Method & Route:** `PATCH /api/messages/:messageId/read`
- **Description:** Marks a single message as `read` for the current user and emits `message:status`.
- **Authentication:** Required
- **Path Parameters:** `messageId` (UUID)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "messageId": "uuid", "conversationId": "uuid", "status": "read" } }
  ```

---

### E2EE (`/api/e2ee`)

#### 53. Register E2EE Device & Public Keys
- **Method & Route:** `POST /api/e2ee/devices/register`
- **Description:** Registers or updates an active Signal device's public Identity Key, Signed PreKey, and batch of One-Time PreKeys; emits `e2ee:device_registered`.
- **Authentication:** Required
- **Body:**
  - `deviceId` (int >= 1, required)
  - `deviceName` (string, 1–120 chars, optional, default `"Web Browser"`)
  - `registrationId` (int >= 1, required)
  - `identityKey` (base64 public key string, 16–512 chars, required)
  - `signedPreKey`: `{ keyId: int, publicKey: string, signature: string }` (required)
  - `oneTimePreKeys`: `{ keyId: int, publicKey: string }[]` (max 200 items, default `[]`)
- **Response (`201 Created`):**
  ```json
  { "success": true, "data": { "id": "uuid", "userId": "uuid", "deviceId": 123456, "deviceName": "Callink Web", "registrationId": 12345, "identityKey": "base64", "signedPreKeyId": 1, "availablePreKeys": 25, "isRevoked": false, "revokedAt": null, "createdAt": "ISO8601", "lastSeenAt": "ISO8601" } }
  ```

#### 54. List Own E2EE Devices
- **Method & Route:** `GET /api/e2ee/devices`
- **Description:** Lists all active and revoked E2EE devices for the authenticated user with available prekey counts.
- **Authentication:** Required
- **Parameters / Body:** None
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": [ { "...DeviceSummary" } ] }
  ```

#### 55. Replenish PreKeys / Rotate Signed PreKey
- **Method & Route:** `POST /api/e2ee/devices/:deviceId/prekeys`
- **Description:** Uploads new One-Time PreKeys and optionally rotates the Signed PreKey for an active device.
- **Authentication:** Required
- **Path Parameters:** `deviceId` (int >= 1)
- **Body:**
  - `signedPreKey` (optional): `{ keyId, publicKey, signature }`
  - `oneTimePreKeys` (1–200 items, required): `{ keyId, publicKey }[]`
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "availablePreKeys": 40 } }
  ```

#### 56. Revoke E2EE Device
- **Method & Route:** `DELETE /api/e2ee/devices/:deviceId`
- **Description:** Marks a device as revoked, deletes its unconsumed prekeys, and emits `e2ee:device_revoked` to the user and peers.
- **Authentication:** Required
- **Path Parameters:** `deviceId` (int >= 1)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "deviceId": 123456, "revokedAt": "ISO8601" } }
  ```

#### 57. Get User PreKey Bundles
- **Method & Route:** `GET /api/e2ee/users/:userId/bundle`
- **Description:** Returns public PreKey bundles for all active (non-revoked) devices of `userId` (or a single `deviceId`). Atomically consumes 1 One-Time PreKey per device unless `consume=false`.
- **Authentication:** Required
- **Path Parameters:** `userId` (UUID)
- **Query Parameters:**
  - `deviceId` (int, optional)
  - `consume` (`"true" | "false"`, optional, default `"true"`)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": [ { "userId": "uuid", "deviceId": 123456, "registrationId": 12345, "identityKey": "base64", "signedPreKey": { "keyId": 1, "publicKey": "base64", "signature": "base64" }, "oneTimePreKey": { "keyId": 1, "publicKey": "base64" } } ] }
  ```

---

### Calls (`/api/calls` & `/api/conversations`)

#### 58. Get WebRTC ICE Servers
- **Method & Route:** `GET /api/calls/ice-servers`
- **Description:** Returns configured STUN and TURN servers (including HMAC time-limited TURN credentials if `TURN_SECRET` is configured).
- **Authentication:** Required
- **Parameters / Body:** None
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "iceServers": [ { "urls": "stun:..." } ] } }
  ```

#### 59. Get Active 1:1 Call
- **Method & Route:** `GET /api/calls/active`
- **Description:** Returns the user's currently active 1:1 call session if one exists, otherwise `null`.
- **Authentication:** Required
- **Parameters / Body:** None
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "id": "uuid", "conversationId": "uuid", "callerId": "uuid", "receiverId": "uuid", "callType": "audio|video", "status": "ringing|accepted", "startedAt": "ISO8601|null" } }
  ```

#### 60. Get Active Group Calls
- **Method & Route:** `GET /api/calls/group/active`
- **Description:** Lists active LiveKit group calls across all conversations the user participates in.
- **Authentication:** Required
- **Parameters / Body:** None
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": [ { "...ActiveGroupCallSummary" } ] }
  ```

#### 61. List Conversation Call History
- **Method & Route:** `GET /api/conversations/:conversationId/calls`
- **Description:** Returns paginated call history records for a conversation.
- **Authentication:** Required
- **Path Parameters:** `conversationId` (UUID)
- **Query Parameters:** `page` (int >= 1, default `1`), `limit` (int 1–50, default `20`)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": [ { "...CallRecord" } ], "pagination": { "page": 1, "limit": 20, "total": 5, "totalPages": 1 } }
  ```

---

### Monetization (`/api/monetization`)

Monetization eligibility requires **10 Active Days within the trailing
30 days**: a day qualifies only when the user accumulates at least
60 minutes (3600s) of genuine foreground app usage on that UTC calendar
day. Multiple foreground sessions on the same day accumulate; a day
below 60 minutes counts as zero; at most one active day per user per
day. `messages`, `status_reactions`, `feed_impressions` and `last_seen`
never count toward this criterion.

Active time is validated **server-side**. The client never sends
durations or timestamps (extra fields are rejected with `400`):

- Open a session when the app enters the foreground; the server stamps
  the start from its own clock and supersedes any previous open session.
- While foregrounded, heartbeat every ~30 seconds with only the
  server-issued `sessionId` and a strictly increasing `sequence`. The
  server credits at most 60 seconds per heartbeat, measured from the
  previous heartbeat's server receipt time, so background/killed-app
  gaps and single fabricated events cannot mint usage time. Replay or
  out-of-order sequences are rejected (`409`). Send
  `interactive: false` when the client detects no user interaction
  (idle foreground) for that interval; the interval then credits 0.
- End the session when the app leaves the foreground (credits the final
  capped interval; idempotent).

Credited seconds accumulate per user per **UTC** calendar day (database
`PRIMARY KEY (user_id, activity_date)` — duplicate active-day records
are impossible). Day boundaries are always UTC server time, never
client timezones, and intervals straddling UTC midnight are split by
the server. Eligibility counts qualifying days in the trailing
30 UTC days including today.

#### 62. Get Monetization Eligibility
- **Method & Route:** `GET /api/monetization/eligibility`
- **Description:** Returns server-computed monetization eligibility. The Active Days criterion is keyed `active_days` with label `Active Days: X/10` — render that label (or `Active Days: ${activeDays}/${requiredActiveDays}`); there is no `isActiveUser` field.
- **Authentication:** Required
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "mutuals": 0, "requiredMutuals": 1000, "accountAgeDays": 0, "requiredAccountAgeDays": 180, "videoCount": 0, "requiredVideoCount": 5, "activeDays": 3, "requiredActiveDays": 10, "activeDaysWindowDays": 30, "activeDayRequiredSeconds": 3600, "activeDaysProgress": 0.3, "todayActiveSeconds": 1800, "todayQualified": false, "eligible": false, "criteria": [ { "key": "active_days", "label": "Active Days: 3/10", "current": 3, "required": 10, "met": false } ] } }
  ```

#### 63. Start Activity Session
- **Method & Route:** `POST /api/monetization/activity/session/start`
- **Description:** Opens a foreground usage session (superseding any open one). Call when the app becomes active (`AppState === 'active'`), before starting the heartbeat timer.
- **Authentication:** Required
- **Response (`201 Created`):**
  ```json
  { "success": true, "data": { "sessionId": "uuid", "status": "open", "startedAt": "ISO8601", "lastHeartbeatAt": "ISO8601", "creditedSeconds": 0 } }
  ```

#### 64. Record Activity Heartbeat
- **Method & Route:** `POST /api/monetization/activity/heartbeat`
- **Description:** Every ~30s while foregrounded. `sequence` must strictly increase within the session (start at 1). On `409 ACTIVITY_HEARTBEAT_SEQUENCE` (e.g. a lost response retried with the same sequence), advance the sequence and continue — do not reuse it. On `409 ACTIVITY_SESSION_ENDED`, start a new session. Rate limited to 30/min per user.
- **Authentication:** Required
- **Parameters / Body:** `{ "sessionId": "uuid", "sequence": 1, "interactive": true }` (`interactive` optional; `false` when idle — no interaction during the interval)
- **Response (`200 OK`):**
  ```json
  { "success": true, "data": { "sessionId": "uuid", "status": "open", "creditedSeconds": 30, "sessionCreditedSeconds": 30, "todayActiveSeconds": 30, "todayQualified": false, "activeDays": 3, "requiredActiveDays": 10 } }
  ```

#### 65. End Activity Session
- **Method & Route:** `POST /api/monetization/activity/session/end`
- **Description:** Call when the app leaves the foreground (`AppState` becomes `background`/`inactive`) and stop the heartbeat timer. Credits the final capped interval only; safe to call more than once.
- **Authentication:** Required
- **Parameters / Body:** `{ "sessionId": "uuid", "sequence": 2 }` (`sequence`/`interactive` optional)
- **Response (`200 OK`):** Same shape as heartbeat, with `status: "ended"`.

#### Mobile tracker (React Native `AppState` reference)

```ts
// Start on foreground, stop on background. No durations are ever sent:
// the server clock is the only source of truth for credited time.
AppState.addEventListener("change", async (state) => {
  if (state === "active") {
    sessionId = (await api.post("/monetization/activity/session/start")).sessionId;
    sequence = 0;
    lastInteractionAt = Date.now();
    timer = setInterval(tick, 30_000); // heartbeat every 30s while foregrounded
  } else {
    clearInterval(timer);
    if (sessionId) await api.post("/monetization/activity/session/end", { sessionId, sequence: ++sequence });
    sessionId = null;
  }
});

async function tick() {
  // Idle foreground (app open but untouched for the whole interval) credits 0.
  const interactive = Date.now() - lastInteractionAt < 30_000;
  await api.post("/monetization/activity/heartbeat", { sessionId, sequence: ++sequence, interactive });
}
```

Render the criterion as `Active Days: ${activeDays}/${requiredActiveDays}`
(equivalently, the `active_days` criterion `label`).

---

### 66. Post Comments (posts = statuses)

Nested comments on a status/post. `:postId` is the status id. All
endpoints require authentication. A post is commentable when it exists,
is not deleted, has `visibility = "public"`, and its author is active;
otherwise `404 POST_NOT_FOUND`. Content is trimmed server-side and must
be 1–1000 characters (`400 INVALID_COMMENT_CONTENT`).
Depth starts at 0 (top-level) and is capped at 9 (10 levels):
replying deeper returns `400 MAX_COMMENT_DEPTH_EXCEEDED`. Replying to a
comment from another post returns `400 INVALID_PARENT_COMMENT`.
Soft-deleted comments stay as placeholders
(`{ content: "", isDeleted: true }`) only while active descendants
exist; they never count toward `commentCount` or `replyCount`.
Mentions are parsed server-side from `@username` tokens in the content
(the client never sends user IDs): unknown/inactive usernames are
ignored, duplicates collapse, and the actor is excluded. Each
recipient gets at most one notification per comment with precedence
mention (`comment_mention`) > parent author (`comment_reply`) > post
owner (`post_comment`, top-level only); users are never notified about
their own actions. Notification payloads (REST list, `notification:new`
socket event, and push `data`) include `postId` and `commentId` for
deep-linking. Comment creation is rate-limited to 30/minute/user.

#### POST /api/posts/:postId/comments

Body `{ content, parentCommentId? }`. Creates a top-level comment or a
reply (`201`, data `{ comment, commentCount }`).

#### GET /api/posts/:postId/comments

Top-level comments, oldest first. Query: page (default 1), limit
(default 20, max 100). `data` is
`{ items, commentCount, pagination }` where pagination counts visible
top-level comments only; `commentCount` is the durable active count
(top-level + all replies) also exposed as `commentCount` on status/feed
items.

#### GET /api/posts/:postId/comments/:commentId/replies

Direct replies (`parentCommentId = :commentId`) only, oldest first.
Same pagination shape (without `commentCount`).

#### PATCH /api/posts/:postId/comments/:commentId

Author only (`403 FORBIDDEN` otherwise); deleted comments cannot be
edited (`400 COMMENT_DELETED`). Mentions are re-resolved; edits send no
notifications and never change `commentCount`.
Returns `{ comment, commentCount }`.

#### DELETE /api/posts/:postId/comments/:commentId

Comment author or post owner (`403 FORBIDDEN` otherwise). Soft-delete
only; idempotent — the durable count decrements exactly once, on the
active→deleted transition. Returns
`{ postId, commentId, commentCount, isDeleted: true }`.

`PostCommentItem`:
`{ id, postId, parentCommentId, rootCommentId, depth, content, isDeleted, author: { id, name, username, avatarUrl } | null, mentionedUsers: [{ id, username }], replyCount, isMine, createdAt, updatedAt }`.
`replyCount` counts visible direct replies.

Socket: `post:comment:updated` (broadcast) —
`{ postId, commentId, commentCount, action: "created" | "updated" | "deleted" }`.

---

### 67. Repost Status / Reel

One endpoint for both the Status page (text/image posts) and Reels
(video posts) — both are `user_statuses` rows. Authentication required.
One repost per user per post (duplicate reposts are idempotent, never
double-counted). Missing, deleted, expired, or inaccessible posts return
`404 STATUS_NOT_FOUND`.

#### POST /api/statuses/:statusId/repost

Toggles the caller's repost. Optional body `{ reposted: boolean }`
(`repost` alias accepted) sets the state explicitly/idempotently;
no body toggles.

#### DELETE /api/statuses/:statusId/repost

Explicitly undoes the caller's repost (idempotent).

#### GET /api/statuses/reposts

Profile Reposts list: Status and Reel posts reposted by one user,
newest repost first. Authentication required.

- Query: `userId` (UUID, optional — defaults to the viewer), `page`
  (default 1), `limit` (default 20, max 100).
- Response (`200 OK`): `{ success: true, data: StatusRepostItem[], pagination: { page, limit, total, totalPages } }`
  where each item is the original post (`author` = original author,
  content/media unchanged) plus `repostedBy: { id, name, username, avatarUrl }`,
  `repostedAt` (ISO), `repostCount` and viewer-relative `repostedByMe`.
- Missing/inactive `userId`: `404 USER_NOT_FOUND`. Viewer↔target blocked
  (either direction): `403 RELATIONSHIP_BLOCKED`. Posts by authors blocked
  with the viewer, deleted, expired or non-public posts are excluded.

Response (`200 OK`):
```json
{ "success": true, "data": { "statusId": "uuid", "reposted": true, "repostedByMe": true, "isReposted": true, "repostCount": 3 } }
```

Status/feed/reel items also expose `repostCount` and `repostedByMe`
(viewer-specific). Socket: `status:repost:updated` (broadcast) —
`{ statusId, repostCount, userId, reposted }`.

Feed (`GET /api/feed`): eligible reposts by other users surface the
original post (original author, content and media unchanged — no
duplicate post is created) exactly once per feed, attributed via
`repostedBy: { id, name, username, avatarUrl }` and `repostedAt`
(ISO timestamp of the shown repost). The freshest eligible repost wins
when several users reposted the same post; blocked authors/reposters,
hidden, expired and deleted posts are excluded as for originals, and
reposted items rank by repost time. Items that are not reposts have no
`repostedBy` field.

---

## Socket.IO Events

**Connection URL:** `http://localhost:8000` (or `BACKEND_URL`)  
**Authentication:** Handshake via `callink_token` cookie or `auth: { token: "<socket-token>" }` (from `GET /api/auth/socket-token`).  
**Rooms:** Users are automatically joined to `user:<userId>` and `conversation:<conversationId>` for all active conversations.

### Client → Server Events

| Event | Payload | Ack / Behavior |
| :--- | :--- | :--- |
| `conversation:join` | `conversationId: string` | Joins `conversation:<id>` room if participant; returns `{ ok, conversationId }`. |
| `conversation:leave` | `conversationId: string` | Leaves `conversation:<id>` room. |
| `group:join` | `conversationId: string` | Alias for `conversation:join`. |
| `group:leave` | `conversationId: string` | Alias for `conversation:leave`. |
| `message:send` | `{ conversationId, content, messageType?, replyToId? }` | Validates and persists message, emits `message:new`, returns `{ ok, data }`. |
| `message:read` | `{ messageId: string }` | Marks message read and emits `message:status`. |
| `typing:start` | `{ conversationId: string }` | Broadcasts `typing:start` (`{ conversationId, userId, name }`) to room. |
| `typing:stop` | `{ conversationId: string }` | Broadcasts `typing:stop` (`{ conversationId, userId }`) to room. |
| `call:initiate` | `{ conversationId, callType: "audio"|"video" }` | Starts 1:1 call (blocks pending/blocked chats), emits `call:incoming` / `call:outgoing`. |
| `call:accept` | `{ callId: string }` | Accepts 1:1 call, emits `call:accepted`. |
| `call:reject` | `{ callId: string }` | Rejects 1:1 call, emits `call:rejected`. |
| `call:cancel` | `{ callId: string }` | Cancels ringing 1:1 call, emits `call:cancelled`. |
| `call:busy` | `{ callId: string }` | Marks callee busy, emits `call:busy`. |
| `call:end` | `{ callId: string }` | Ends active 1:1 call, emits `call:ended`. |
| `call:offer` | `{ callId, sdp }` | Relays WebRTC SDP offer to peer. |
| `call:answer` | `{ callId, sdp }` | Relays WebRTC SDP answer to peer; marks call connected. |
| `call:ice-candidate` | `{ callId, candidate }` | Relays ICE candidate to peer. |
| `call:ice-restart` | `{ callId, sdp }` | Relays ICE restart offer to peer. |
| `group-call:start` | `{ conversationId, callType }` | Creates LiveKit group call, returns `{ token, livekitUrl, callType, summary }`, emits `group-call:incoming`. |
| `group-call:join` | `{ callId?, conversationId? }` | Joins active LiveKit group call, returns LiveKit token & summary, emits `group-call:participant-joined`. |
| `group-call:leave` | `{ callId: string }` | Leaves group call, emits `group-call:participant-left` (or `group-call:end` if empty). |
| `group-call:offer` | `{ callId, targetUserId, sdp }` | Relays group SDP offer to target participant socket. |
| `group-call:answer` | `{ callId, targetUserId, sdp }` | Relays group SDP answer to target participant socket. |
| `group-call:ice-candidate` | `{ callId, targetUserId, candidate }` | Relays group ICE candidate to target participant socket. |
| `group-call:mute` | `{ callId, isMuted: boolean }` | Updates mute state and broadcasts `group-call:mute`. |
| `group-call:camera` | `{ callId, isCameraOff: boolean }` | Updates camera state and broadcasts `group-call:camera`. |
| `group-call:participant-update` | `{ callId, isMuted?, isCameraOff?, isSpeaking?, connectionStatus? }` | Broadcasts `group-call:participant-update`. |
| `group-call:end` | `{ callId: string }` | Ends group call for all participants, deletes LiveKit room, emits `group-call:end`. |

### Server → Client Events

| Event | Scope | Payload Summary |
| :--- | :--- | :--- |
| `user:online` | Presence audience | `{ userId, online: true }` |
| `user:offline` | Presence audience | `{ userId, online: false, lastSeen }` |
| `message:new` | `conversation:<id>` | Full `MessageResponse` object |
| `message:updated` | `conversation:<id>` | Updated `MessageResponse` object |
| `message:deleted` | `conversation:<id>` | `{ id, conversationId, deletedAt }` |
| `message:status` | `conversation:<id>` | `{ messageId, conversationId, userId, status }` or `{ conversationId, userId, messageIds, status }` |
| `message:reaction:updated` | `conversation:<id>` | `{ messageId, conversationId, reactions: [{ emoji, count, userIds }] }` |
| `message:pin:updated` | `conversation:<id>` | `{ messageId, conversationId, isPinned, pinnedBy, pinnedAt }` |
| `conversation:read` | `conversation:<id>` | `{ conversationId, userId, lastReadAt }` |
| `conversation:mute_updated` | `user:<id>` | `{ conversationId, muted }` |
| `conversation:archive_updated` | `user:<id>` | `{ conversationId, archived }` |
| `conversation:disappearing_updated` | `conversation:<id>` | `{ conversationId, disappearingTtlSeconds }` |
| `conversation:request_updated` | `user:<id>` | `{ conversationId, relationshipStatus, requestStatus, blockedBy }` |
| `relationship:updated` | `user:<id>` | `{ userId, targetUserId, relationshipStatus, requestStatus, blockedBy, conversationIds }` |
| `group:updated` | `conversation:<id>` | `{ conversationId, name, description, avatarUrl }` |
| `group:member_added` | `conversation:<id>` | `{ conversationId, addedMembers, memberCount }` |
| `group:member_removed` | `conversation:<id>` & `user:<id>` | `{ conversationId, userId, memberCount, groupDeleted? }` |
| `group:member_role_updated` | `conversation:<id>` | `{ conversationId, userId, role }` |
| `e2ee:device_registered` | `user:<id>` & presence audience | `{ userId, deviceId }` |
| `e2ee:device_revoked` | `user:<id>` & presence audience | `{ userId, deviceId, revokedAt }` |
| `typing:start` / `typing:stop` | `conversation:<id>` | `{ conversationId, userId, name? }` |
| `call:incoming` | `user:<receiverId>` | `{ call, caller }` |
| `call:outgoing` | `user:<callerId>` | `{ call, receiver }` |
| `call:accepted` / `call:rejected` / `call:cancelled` / `call:busy` / `call:ended` | `user:<callerId>` / `user:<receiverId>` | `{ call, callId, conversationId, reason?, durationSeconds? }` |
| `call:participant-disconnected` | `user:<peerId>` | `{ callId, conversationId, userId }` |
| `call:offer` / `call:answer` / `call:ice-candidate` / `call:ice-restart` | `user:<peerId>` | `{ callId, fromUserId, sdp? / candidate? }` |
| `group-call:incoming` | `user:<memberId>` | `{ summary, caller }` |
| `group-call:participant-joined` / `group-call:participant-left` | `conversation:<id>` | `{ callId, conversationId, participant?, userId?, participants }` |
| `group-call:mute` / `group-call:camera` / `group-call:participant-update` | Active call participants | `{ callId, conversationId, userId, ... }` |
| `group-call:end` | `conversation:<id>` & participants | `{ callId, conversationId, reason, endedBy, durationSeconds }` |
