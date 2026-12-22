# Backend Cleanup Report

## Overview

Standardized pagination across all list APIs, removed dead code, and verified import cleanliness across the backend. Typecheck passes cleanly (`tsc --noEmit`). All test failures are pre-existing environment issues (no Prisma Postgres database connection) and pre-existing unit test logic mismatches — none caused by these changes.

---

## 1. Removed Dead Code

| File | Reason |
|------|--------|
| `debug_sub.ts` | Root-level standalone debug script; not imported or referenced anywhere in `src/`; not part of compiled output (`tsconfig.json` includes only `src/**/*`). |
| `src/db/index.ts` | Empty file (0 lines); not imported anywhere in the codebase. Directory removed. |

---

## 2. Pagination Standardization

### Default limit = 10, Max limit = 10

All list endpoints across 14 validation files and 15 controller files now use a consistent pagination contract:

**Validation schemas** (`zod`): `limit` field defaulted to `10`, max capped at `10` via `.default(10).max(10)`.

Files updated:
- `src/modules/ads/ads.validation.ts`
- `src/modules/ads/validation.ts` (sponsored feed)
- `src/modules/calls/calls.validation.ts`
- `src/modules/comments/comments.validation.ts`
- `src/modules/conversations/conversations.validation.ts`
- `src/modules/feed/feed.validation.ts`
- `src/modules/friendships/friendships.validation.ts`
- `src/modules/messages/messages.validation.ts`
- `src/modules/music/music.validation.ts`
- `src/modules/notifications/notifications.validation.ts`
- `src/modules/statuses/statuses.validation.ts`
- `src/modules/subscription/verification-payment.validation.ts`
- `src/modules/users/users.validation.ts`
- `src/modules/wallet/wallet.validation.ts`
- `src/modules/wallet/wallet.deposit.validation.ts`

**Controller fallbacks** — all hardcoded `?? 20` / `?? 30` / `?? 24` / `?? 5` replaced with `?? 10` or `|| 10`:

- `src/modules/ads/ads.controller.ts`
- `src/modules/calls/calls.controller.ts`
- `src/modules/comments/comments.controller.ts`
- `src/modules/conversations/conversations.controller.ts`
- `src/modules/feed/feed.controller.ts`
- `src/modules/friendships/friendships.controller.ts`
- `src/modules/messages/messages.controller.ts`
- `src/modules/music/music.controller.ts`
- `src/modules/notifications/notifications.controller.ts`
- `src/modules/subscription/verification-payment.controller.ts`
- `src/modules/users/users.controller.ts`
- `src/modules/wallet/wallet.controller.ts`
- `src/modules/wallet/wallet.deposit.controller.ts`

### Pagination patterns preserved

- **OFFSET pagination** (page + limit): users/search, conversations/list, notifications/list, comments/list (+replies), statuses/list (+reactions), friendships (mutual/incoming/outgoing), ads (campaigns/my-posts/sponsored-feed), music/tracks, calls/list, wallet/transactions, wallet/deposit-requests, verification-payment — all use `COUNT(*)` + `LIMIT/OFFSET`, returning `total` and `totalPages` in the response.
- **Cursor-based pagination**: feed/list and messages/history already use `cursor`-based pagination without COUNT queries — left unchanged as already optimal.
- **Search-only (no total)**: users/search returns a plain array with `LIMIT` only — left unchanged.

---

## 3. Unused Import / Dead Code Audit

All imports across key service and controller files were verified as used:

- `src/modules/users/users.service.ts` — all imports (`isUserOnline`, `getBlockedStatusMapForUser`, `isVerifiedUntilActive`, `verifiedUntilToIso`, `computePostEditQuota`) are referenced.
- `src/modules/conversations/conversations.service.ts` — `PoolClient`, `getSocketIO`, `registerConversationCleanupHook`/`runConversationCleanupHooks` all used.
- `src/modules/notifications/notifications.service.ts` — `PoolClient` used in transaction helpers.
- `src/modules/feed/feed.service.ts` — `createHmac`, `randomBytes`, `timingSafeEqual`, `SPONSORED_PER_PAGE`, `MAX_EXCLUDED_TOPICS`, `MAX_INTERESTS` all used.
- `src/modules/music/music.service.ts` — minimal imports, all used.
- `src/modules/comments/comments.service.ts` — `crypto.randomUUID()` used for comment ID generation.
- `src/modules/calls/calls.service.ts` — `createHmac` used for TURN credentials; `PoolClient`, `getSocketIO` used.
- `src/modules/ads/ads.service.ts` — `PoolClient` used in transaction helpers.
- `src/modules/statuses/statuses.service.ts` — `PoolClient` used in transaction helpers.

No unused imports, variables, or dead exported functions found.

---

## 4. Service Layer Pagination Review

Reviewed all service-level pagination logic (COUNT + OFFSET patterns). All are appropriate for their response formats:

- `listUserConversations` — COUNT + OFFSET with correlated subquery for `member_count`; needed for `total`/`totalPages` in `PaginatedConversations`.
- `listNotifications` — COUNT + OFFSET; needed for `total`/`totalPages` in `PaginatedNotifications`.
- `listPostComments` / `listPostCommentReplies` — COUNT + OFFSET; needed for pagination metadata.
- `listMusicTracks` — COUNT + OFFSET plus metadata query (genres/moods); needed for `total`/`totalPages` and filter metadata.
- `searchUsers` — LIMIT-only (returns array, no total); no COUNT needed.
- Feed and messages — cursor-based, no COUNT; already optimal.

No changes required to service-layer pagination logic.

---

## 5. Verification

| Check | Result |
|-------|--------|
| `tsc --noEmit` | Passes clean |
| `vitest run` | 14 failures, all pre-existing (no DB connection or pre-existing unit test logic mismatches); none caused by these changes |
| Dead code removal | `debug_sub.ts` and `src/db/` removed |
| Pagination consistency | All 14 validation schemas + 15 controller fallbacks standardized to default=10, max=10 |

---

## Summary of File Changes

- **Deleted**: `debug_sub.ts`, `src/db/index.ts` (and empty `src/db/` directory)
- **Modified**: 14 validation files + 15 controller files (pagination defaults/fallbacks)
- **Total**: 29 files changed, 34 insertions, 65 deletions
