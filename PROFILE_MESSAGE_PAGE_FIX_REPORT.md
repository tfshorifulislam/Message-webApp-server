# Profile Page & Message Page — Fix Report

## Issue 1: Profile Page "Couldn't load posts"

### Root Cause

The profile page calls `GET /api/statuses?userId=<uuid>&limit=...`. The backend validation schema (`listStatusesQuerySchema`) enforced `limit: z.coerce.number().int().min(1).max(10)`. When the mobile app sent `limit=30` (or any value > 10), zod validation rejected the request with `400 "too big: expected number to be <=10"` before the handler ran. The mobile app interpreted this as "Couldn't load posts."

Additionally, the controller had a fallback of `30` (`Number(req.query.limit || 30)`), inconsistent with the validation max of 10.

### Fix

1. Changed `listStatusesQuerySchema` limit from `.max(10)` to `.transform((val) => Math.min(val, 10))` — values > 10 are clamped to 10 instead of rejected. DB still returns at most 10 items.
2. Changed controller fallback from `30` to `10` for consistency.

## Issue 2: Message Page "too big: expected number to be <=10"

### Root Cause

Same pattern: the mobile app sends `limit=30` (or value > 10) to `GET /api/messages/:conversationId?limit=...` and/or `GET /api/conversations?limit=...`. The backend validation schemas enforced `.max(10)`, rejecting the request.

### Fix

1. Changed `messages.validation.ts` limit from `.max(10)` to `.transform((val) => Math.min(val, 10))`.
2. Changed `conversations.validation.ts` limit from `.max(10)` to `.transform((val) => Math.min(val, 10))`.
3. Messages controller already used `?? 10` fallback — no change needed.

## Files Modified

- `src/modules/statuses/statuses.validation.ts` — clamped limit transform (profile posts)
- `src/modules/statuses/statuses.controller.ts` — fallback 30 → 10
- `src/modules/messages/messages.validation.ts` — clamped limit transform (message page)
- `src/modules/conversations/conversations.validation.ts` — clamped limit transform (message page)

## Verification

- `npx tsc --noEmit` — **PASS** (0 errors)
- Unit tests (4 files, 14 tests) — **PASS**
- No database schemas, migrations, or message logic modified.
- DB query limits unchanged — still returns at most 10 items per request.
- Pagination and caching rules preserved.

## Summary

Both issues had the same root cause: the mobile app sends `limit` values greater than the backend's maximum of 10, and zod's `.max(10)` rejects the request instead of clamping. The fix replaces `.max(10)` with `.transform((val) => Math.min(val, 10))` in the relevant validation schemas, allowing the backend to accept larger values by clamping them to 10. This respects the existing DB query limit while preventing validation failures.
