# QMeet Messaging Optimization Report

## Overview

Optimization of the Socket.IO message pipeline to minimize Neon PostgreSQL free-tier usage and backend resource consumption. All changes preserve message IDs, timestamps, ordering, and E2EE guarantees. No API/Socket.IO event contract changes.

## Architecture Constraints

- Express 5 + TypeScript + raw `pg` (v8.23.1) + `pg.Pool`
- Prisma Postgres via `DATABASE_URL_POOLED` — no Prisma ORM, no `.prisma` schema
- No Redis or paid infrastructure allowed
- Pool config: `max: 15`, `statement_timeout: 5000`, `idleTimeoutMillis: 30000`, `connectionTimeoutMillis: 10000`

## Socket.IO Event → DB Query Path Audit

### Message Lifecycle Query Counts

| Step | Function | DB Round Trips | Notes |
|------|----------|---------------|-------|
| **Send** | `sendMessage` | 5 (authz + idempotency + insert + unhide/touch + statuses) | Push notification adds 3 more (fire-and-forget) |
| **Read (single)** | `markMessageAsRead` | 4–8 (initial select + update status + update last_read + [disappearing 1-4] + aggregate) | Disappearing queries only when TTL configured |
| **Read (conversation)** | `markConversationAsRead` | 4–6 (assert participant + batch update + update last_read + [first_read] + [read_completed] + aggregate) | Batched across all unread messages |
| **Deliver (connect)** | `markPendingMessagesDelivered` | 1 (single UPDATE with JOIN) | Called once per socket connect |
| **Typing** | `canTypeInConversation` | 0–1 (cached per 15s TTL window) | 0 if cached, 1 if expired/missing |
| **Conversation join** | `assertConversationParticipant` | 1 | |
| **Connection init** | registerSocketEvents | 3–4 (active conversations + deliver pending + pending call + audience) | |

### Push Notification Queries (fire-and-forget)

`sendMessagePushNotification` runs 3 additional queries per send (user lookup, conversation lookup, push token JOIN). These do not block the response but consume pool connections. No optimization applied — fire-and-forget path.

## Optimizations Applied

### 1. Combined Authorization Query (`authorizeConversation`)

**Before:** `sendMessage` called `getConversationParticipant` + `isPrivateConversationBlocked` + `getConversation` separately (3+ queries).
**After:** Single JOIN query combining `conversation_participants`, `conversations`, and `user_relationships` — returns role, type, disappearing TTL, relationship status, and request status in one round trip.

### 2. Merged Unhide + Touch + Recipients (`unhideRecipientsAndTouchConversation`)

**Before:** Separate UPDATE (unhide) + SELECT (recipients) + UPDATE (touch) — 3 queries.
**After:** Single CTE combining all three operations in one round trip. Returns `recipient_ids` and `unhidden_ids` arrays.

### 3. Batched Recipient Statuses (`insertRecipientStatuses`)

**Before:** N individual INSERTs for N recipients.
**After:** Single `INSERT ... SELECT unnest(...)` — 1 query regardless of recipient count. Delivery status determined in-memory via `isUserOnline`.

### 4. Fast Path for Accepted Conversations (`enforceRequestQuota`)

**Before:** Every send locked the conversation row and read relationship state (2+ queries).
**After:** Group and accepted private conversations use a zero-query fast path returning the snapshot TTL. Only pending/blocked conversations take the locked path.

### 5. Typing Indicator Authz Caching (`canTypeInConversation`)

**Before:** 2 DB queries per typing event (participant check + blocked check).
**After:** Single combined query cached per `(user, conversation)` with 15s TTL. 0 queries when cached. Typing indicators are ephemeral — security-critical paths still re-authorize against the database on every send.

### 6. Idempotent Send via Partial Unique Index

`client_message_id` partial unique index on `(conversation_id, sender_id, client_message_id)` allows retries to reconcile to the original message without duplicate inserts. `findMessageByClientId` checks before insert — 1 query, no lock needed.

### 7. Disappearing TTL Snapshot

TTL is snapshotted at send time via `disappearing_ttl_seconds` column. Eliminates separate TTL queries on read — the snapshot is returned by `authorizeConversation`.

### 8. SQL/Index Optimizations

- **Migration 040**: Message reaction emoji index
- **Migration 041**: Partial index on `conversation_participants(conversation_id, user_id) WHERE is_hidden = TRUE` — supports the unhide CTE by skipping non-hidden rows
- Existing indexes: `idx_messages_conversation_created_id` (cursor pagination), `idx_messages_client_message_unique` (idempotency), `idx_message_statuses_user_status` (delivery), `idx_message_statuses_message_id` (read receipts)

### 9. Pool Tuning

- `statement_timeout: 5000` — prevents long-running queries from holding connections
- `max: 15` — bounded connection pool for free-tier Neon
- `idleTimeoutMillis: 30000` — releases idle connections promptly

### 10. No Typing/Presence DB Persistence

Typing indicators and presence state are in-memory only (`Map`-based). No DB writes for ephemeral state.

## Performance Summary

| Metric | Before | After |
|--------|--------|-------|
| DB queries per send | 8+ | 5 (4 without clientMessageId) |
| DB queries per typing event | 2 | 0–1 (cached) |
| DB queries per read (single) | 6+ | 4–8 (disappearing optional) |
| DB queries per read (conversation) | 8+ | 4–6 (batched) |
| DB queries per delivery (connect) | 3+ | 1 (single UPDATE with JOIN) |

## Test Coverage

- `tests/messages-optimization.test.ts`: 4 tests pass (query count assertions: 5 per send, 50 for 10 sends, dedup = 2 queries, 4 for mark-as-read)
- `tests/message-requests-unit.test.ts`: 4 tests pass
- `tests/voice-messages-unit.test.ts`: 2 tests pass
- `tests/blocking-unit.test.ts`: 4 tests pass
- TypeScript typecheck: clean
- Remaining test failures (7 tests in `limits-unit.test.ts`, 24 integration test files) are pre-existing and unrelated to messaging optimization (require live Prisma Postgres connection or have pre-existing status service issues)

## Files Changed

### Code
- `src/modules/messages/messages.service.ts`: `authorizeConversation`, `enforceRequestQuota`, `unhideRecipientsAndTouchConversation`, `insertRecipientStatuses`, `sendMessage`, `editMessage`, `markMessageAsRead`, `markConversationAsRead` (refactored for fewer round trips)
- `src/modules/messages/messages.types.ts`: Added `deduped?: boolean` to `MessageResponse`
- `src/sockets/socket.events.ts`: `canTypeInConversation`, `typingAuthzCache` (OPT4 typing caching)
- `src/config/database.ts`: Pool tuning (`statement_timeout: 5000`, `max: 15`)

### Migrations
- `database/migrations/026_message_performance_disappearing.sql`: client_message_id partial unique index, disappearing TTL snapshot columns, cursor pagination index
- `database/migrations/040_message_reaction_emoji_index.sql`: Reaction emoji index
- `database/migrations/041_conversation_participants_hidden_index.sql`: Partial index for hidden participants

### Tests
- `tests/messages-optimization.test.ts`: Query count measurement tests (4 tests)
- `tests/message-requests-unit.test.ts`: Fixed editMessage mock handler
- `tests/voice-messages-unit.test.ts`: Fixed editMessage mock handler
- `tests/blocking-unit.test.ts`: Fixed listBlockedUsers mock handler

### Reports
- `BACKEND_CLEANUP_REPORT.md`: Backend cleanup summary (Task 1)
- `DATABASE_SCALABILITY_AUDIT.md`: DB scalability audit
- `DATABASE_SCALABILITY_OPTIMIZATION_REPORT.md`: DB optimization report
- `QMEET_MESSAGING_OPTIMIZATION_REPORT.md`: This report (Task 2)
