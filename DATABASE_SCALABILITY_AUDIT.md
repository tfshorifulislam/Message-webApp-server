# Callink Server — Database Scalability Audit Report

**Scope:** `callink-server` backend (Node.js/Express/TypeScript + raw `pg` PostgreSQL pool + Socket.IO)  
**Status:** Read-only audit — no code, schema, migration, or configuration changes were made.  
**Measurement basis:** All SQL statement counts are **static-code estimates**, not live measurements. No live database access was available; actual per-second operation rates depend on traffic patterns. Distinguish "estimated statements per request" from "measured operations per second."

---

## 1. Architecture Overview

### 1.1 Data-access layer
- **No ORM.** `package.json` lists only `pg` v8.23.1 (+ `@types/pg`). Zero `@prisma/client` and zero `.prisma` schema files (glob confirmed 0 matches).
- Connection handling is a single `pg.Pool` in `src/config/database.ts`.
- All SQL is handwritten parameterized text queries scattered across `src/modules/*/*.service.ts` socket handlers.

### 1.2 Connection configuration (`src/config/database.ts`)
- `new Pool({ connectionString, max: 15, idleTimeoutMillis: 30000, connectionTimeoutMillis: 10000 })`
- `config.index.ts` prefers `DATABASE_URL`, falls back to `DATABASE_URL_POOLED`.
- `.env` defines only `DATABASE_URL_POOLED` → `pooled.db.prisma.io:5432` (Prisma Postgres pooled endpoint, `sslmode=require`).

### 1.3 Schema source of truth
- `src/database/init.ts` exports `REQUIRED_TABLES` listing **44 tables**; `ensureDatabaseInitialized()` runs on server start.
- `database/schema.sql` is a separate full dump but appears to omit newer tables (e.g. `message_reactions`, `starred_messages`, `status_views`, `rate_limit_counters`).
- `database/migrations/` contains 40 SQL files (001–039).

### 1.4 Key tables (from `init.ts` REQUIRED_TABLES)
`users`, `conversations`, `conversation_participants`, `messages`, `message_reactions`, `message_stars`, `message_pins`, `statuses`, `status_views`, `status_reactions`, `comments`, `comment_replies`, `friend_requests`, `blocked_users`, `calls`, `call_participants`, `notifications`, `push_tokens`, `user_devices`, `e2ee_devices`, `e2ee_prekeys`, `ad_campaigns`, `ad_impressions`, `ad_clicks`, `monetization_profiles`, `activity_sessions`, `activity_heartbeats`, `user_activity_days`, `wallet_accounts`, `wallet_ledger`, `deposits`, `withdrawals`, `rate_limit_counters`, `disappearing_messages`, `feed_cache`, `music_tracks`, `subscriptions`, `verified_creators`, `chat_history_cleared`, `last_seen`, `user_settings`, `report_abuse`, `conversation_requests`, `system_config`.

---

## 2. Estimated SQL Statement Counts

All figures below are **estimated statements executed per logical operation**, derived from static review of service files. They are upper-bound worst cases (each `Promise.all` of independent queries counted individually; transactions count each statement inside them).

| Operation (REST / Socket) | Est. Statements | Notes |
|---|---|---|
| Socket `connect` / `io.ts` on connection | ~4–6 | participant loading, last-seen, conversation rooms |
| Socket `disconnect` | ~2 | presence cleanup, last-seen update |
| `message:send` (plain) | ~8–12 | insert message + participants fetch + mention insert N× |
| `message:send` (E2EE envelopes) | +N | one envelope insert per recipient device |
| `GET /messages/:conversationId` (history) | ~6–10 | messages list + COUNT + reactions + stars/pins + participant gate |
| `PATCH /messages/:messageId/read` | ~2–3 | SELECT ownership + UPDATE read status |
| `PATCH /conversations/:id/read` | ~3–5 | SELECT unread + bulk UPDATE + emit |
| `PATCH /messages/:messageId` (edit) | ~5–6 | **duplicate SELECT** (ownership + payload) + UPDATE + envelopes |
| `DELETE /messages/:messageId` | ~3 | SELECT soft-delete check + UPDATE |
| `GET /conversations` (list) | ~8–15 | correlated subquery per conversation + COUNT + participants |
| `POST /conversations` (private create) | ~5–8 | user lookup + conversation insert + participants ×2 + message request |
| `POST /conversations` (group create) | ~6–10 + M | conversation insert + M participant inserts |
| `POST /conversations/:id/participants` (add members) | ~3–5 + M | M participant inserts (N+1) |
| `POST /statuses` (create) | ~3–5 | status insert + view seed + reactions |
| `GET /statuses` (feed) | ~10–20 | candidate subqueries + statuses + views/reactions |
| `POST /statuses/:id/views` | ~2–3 | upsert view + day summary |
| `POST /statuses/:id/reactions` | ~3–4 | upsert reaction + count |
| `POST /posts/:postId/comments` | ~6–10 + R×N | insert comment + **N+1 mention inserts** + **N+1 notification inserts** per recipient |
| `GET /posts/:postId/comments` | ~3–6 | comments list + COUNT + replies |
| `DELETE /posts/:postId/comments/:id` | ~3–5 | ownership SELECT + soft-delete + count decrement |
| `POST /friend-requests` | ~3–5 | relationship check + insert + notification |
| `POST /friend-requests/:id/accept` | ~4–6 | relationship update + conversation creation/ensure |
| `GET /users/search` | ~2–4 | ILIKE/pg_trgm search + limit |
| `GET /users/me` | ~2–4 | user SELECT + settings JSONB |
| `PATCH /users/me/settings` | ~3 | **getOwnProfile SELECT** + UPDATE privacy_settings |
| `POST /calls/initiate` | ~4–6 | call insert + participant gate + active-call check |
| `POST /calls/:id/accept` / `finalize` | ~3–5 | call UPDATE + call history insert |
| `GET /notifications` | ~3–5 | notifications list + unread COUNT |
| `PATCH /notifications/:id/read` | ~2–3 | UPDATE + unread count |
| Push worker (per recipient) | ~2–3 | push token SELECT + notification row |
| Disappearing-cleanup sweeper (every 15s) | ~2–4 per sweep | expired-message SELECT + DELETE |
| `GET /wallet/...` / ledger | ~2–5 | account SELECT + ledger SUM/COUNT |
| `POST /wallet/deposit` / `withdraw` | ~4–6 | account lock/update + ledger insert + transaction |
| `GET /ads/campaigns` / impressions | ~3–6 | campaign SELECT + impression insert |
| `GET /dashboard/insights` | ~6–12 | multiple COUNT/SUM aggregations across tables |
| `GET /auth/me` | ~1–2 | user SELECT from JWT sub |

### 2.1 Statement-volume hotspots (estimated)
1. **Socket connect** (~4–6 statements on every (re)connect; mobile clients reconnect frequently).
2. **Conversation list** (`GET /conversations`) — correlated subqueries for last message + unread count per row; COUNT(*) for pagination.
3. **Message history** (`GET /messages`) — multiple joins/subqueries per page; reactions + stars + pins.
4. **Comment creation** — N+1 mention inserts and N+1 notification inserts per recipient.
5. **Group participant add** — M sequential participant inserts (N+1).
6. **Edit message** — two separate SELECTs for the same row (ownership + current payload).
7. **Feed / status candidates** — correlated subqueries over `statuses` + `status_views` + `status_reactions`.
8. **Disappearing-cleanup sweeper** — runs every 15s regardless of load; scans expired messages each cycle.

---

## 3. Duplicate / Redundant Queries

| Location | File | Duplication |
|---|---|---|
| Edit message ownership + payload | `messages.service.ts` (`editMessage`) | Two separate `SELECT` against `messages` for the same row (ownership check + fetch current content) before one `UPDATE`. |
| Delete message | `messages.service.ts` | `SELECT` to verify ownership/soft-delete state, then `UPDATE` — could be `UPDATE ... WHERE id = $1 AND sender_id = $2 RETURNING *` in one statement. |
| Mark single message read | `messages.service.ts` | `SELECT` ownership, then `UPDATE ... SET read = true`; could be a conditional `UPDATE ... WHERE ... RETURNING`. |
| Mark conversation read | `messages.service.ts` | `SELECT` unread message IDs, then bulk `UPDATE`, then separate unread-count query. |
| Update own settings | `users.service.ts` | `getOwnProfile()` SELECT then `UPDATE users SET privacy_settings = $1` — two round-trips for one mutation. |
| Create group conversation / add members | `conversations.service.ts` | One `INSERT` per participant (N+1) instead of a single multi-row `INSERT ... VALUES (...), (...), (...)`. |
| Insert mentions | `comments.service.ts` / `messages.service.ts` | One `INSERT` per mentioned user (N+1) instead of batch insert. |
| Insert notifications | `comments.service.ts` / `notifications.service.ts` | One `INSERT` per recipient (N+1). |

---

## 4. Missing / Weak Indexes (inferred from query patterns)

No `EXPLAIN ANALYZE` was performed; these are inferred from `WHERE`/`JOIN`/`ORDER BY` columns seen in the services.

### High-confidence candidates
- `messages(conversation_id, created_at DESC)` — message history pagination (likely exists via PK but verify covering index).
- `messages(sender_id)` / `messages(read, conversation_id)` — read-status and ownership filters.
- `message_reactions(message_id)` / `message_reactions(message_id, emoji)` — reaction lookups on history.
- `message_stars(user_id, message_id)` / `message_pins(message_id)` — star/pin flags.
- `conversation_participants(user_id, conversation_id)` — participant gating used everywhere.
- `conversation_participants(conversation_id, user_id)` — last-read/online lookups in participant list.
- `statuses(author_id, created_at DESC)` / `statuses(visibility, expires_at)` — feed candidate generation.
- `status_views(status_id, viewer_id)` / `status_views(viewer_id, status_id)` — view dedup + day summary.
- `status_reactions(status_id)` / `status_reactions(status_id, emoji)` — reaction counts.
- `comments(post_id, depth, created_at)` / `comments(parent_comment_id)` — comment threading pagination.
- `notifications(user_id, is_read, created_at DESC)` — notification list + unread count (most queried user-facing table).
- `push_tokens(user_id)` — push delivery lookups.
- `friend_requests(sender_id, receiver_id, status)` — relationship state checks.
- `blocked_users(blocker_id, blocked_id)` / `blocked_users(blocked_id, blocker_id)` — block checks on every message/conversation.
- `calls(conversation_id, status)` / `calls(caller_id, receiver_id)` — active-call lookups.
- `user_activity_days(user_id, activity_date)` — monetization eligibility (PK claimed but verify).
- `wallet_ledger(account_id, created_at DESC)` — wallet statement pagination.
- `ad_impressions(campaign_id, created_at)` / `ad_clicks(campaign_id)` — ad reporting aggregates.

### Recommendation
Run `EXPLAIN (ANALYZE, BUFFERS)` on the top-10 queries (conversation list, message history, notifications list, feed, status feed) against a production-like dataset to confirm which indexes are actually missing before adding them (indexes on a 15-connection pooled free tier also increase write amplification).

---

## 5. Connection Pooling Issues

| Issue | Detail | Risk |
|---|---|---|
| `max: 15` | Hard ceiling of 15 concurrent connections. | Socket.IO + REST traffic can easily exceed 15 concurrent in-flight DB operations under moderate load → `Pool.connect()` waits / timeouts (`connectionTimeoutMillis: 10000`). |
| Single pooled endpoint | `pooled.db.prisma.io` shared by all modules. | No read/write split; writes (messages, statuses, wallet) contend with reads (feed, history, notifications) on the same 15 connections. |
| No `statement_timeout` | No per-query statement timeout configured. | A slow correlated subquery (e.g. conversation list with many rows) can hold a connection for seconds, starving the pool. |
| No pool metrics | No exposed `pool.size`, `pool.idleCount`, `pool.waitCount`. | Cannot detect connection starvation in observability. |
| `idleTimeoutMillis: 30000` | Connections idle only 30s before close. | Under bursty traffic, frequent connect/disconnect churn against the remote pooled host adds TLS handshake latency. |
| Transactions held across socket emits | Some service paths run a transaction then emit Socket.IO events before releasing. | Transaction holds a pool connection while waiting on network emit — increases effective connection occupancy. |

**Prisma Postgres free-plan context:** The free tier typically caps concurrent connections and compute/hours. A `max: 15` pool on a free pooled endpoint is plausible at low-to-moderate concurrency but is the single most likely bottleneck under growth. If free plan allows only ~10–25 concurrent connections, the pool is already at/near the ceiling.

---

## 6. Prisma Postgres Free-Plan Fit

- **Connection count:** Free Pooled tier usually limits concurrent connections well below 15–50; `max: 15` risks exhausting the allocation during traffic spikes. No connection queueing/backpressure visible in code.
- **Compute/storage:** Not auditable without plan dashboard; write-heavy features (disappearing-cleanup sweeper every 15s, per-recipient notifications, per-envelope E2EE inserts) generate steady write volume.
- **SSL requirement:** `sslmode=require` is correctly set; pooled host enforces TLS.
- **No connection string for direct (non-pooled) URL:** `.env` sets only `DATABASE_URL_POOLED`; config falls back to `DATABASE_URL` if present. If only the pooled URL is available, long-running admin/reporting queries (dashboard insights, monetization eligibility scans) compete directly with user traffic on the same pooled connections.
- **Risk:** Free-tier connection + compute limits are the top scalability constraint; schema/index changes cannot offset connection exhaustion.

---

## 7. Prioritized Optimizations (estimated operation reductions)

All reductions are **estimated**; validate with `EXPLAIN ANALYZE` and load testing before implementation.

| Priority | Optimization | Where | Est. Reduction |
|---|---|---|---|
| **P0** | Raise/right-size pool `max` and add `statement_timeout`; expose pool metrics | `database.ts` | Connection waits: eliminate at moderate load |
| **P0** | Collapse edit-message double SELECT into one `SELECT ... FOR UPDATE` / `UPDATE ... WHERE sender_id` | `messages.service.ts` | −1 statement per edit (~14–30%) |
| **P0** | Collapse mark-message-read SELECT+UPDATE into conditional `UPDATE ... WHERE ... RETURNING` | `messages.service.ts` | −1 statement per read |
| **P0** | Batch participant inserts (multi-row `VALUES`) for group create / add members | `conversations.service.ts` | −M statements per M members (O(M)→O(1)) |
| **P0** | Batch mention inserts and notification inserts (multi-row) | `comments.service.ts`, `messages.service.ts`, `notifications.service.ts` | −(R×N) per comment/message with R recipients |
| **P1** | Add covering indexes on `messages(conversation_id, created_at)`, `notifications(user_id, is_read, created_at)`, `statuses(author_id, created_at)`, `status_views(...)`, `status_reactions(...)`, `comments(post_id, depth, created_at)` | migrations | Query latency: 30–70% on history/feed/notifications |
| **P1** | Replace COUNT+OFFSET pagination with seek (keyset) pagination on message history & conversations | `messages.service.ts`, `conversations.service.ts` | OFFSET scan cost: eliminate for deep pages |
| **P1** | Combine conversation-list last-message + unread-count subqueries into a single grouped query / lateral join | `conversations.service.ts` | Statements per row: −N per conversation |
| **P2** | Rate-limit / throttle the disappearing-cleanup sweeper or run only when expired rows likely exist | `disappearing-cleanup.ts` | Unnecessary sweeps: reduce 15s-fixed to event-driven |
| **P2** | Cache conversation list / feed in application layer (short TTL) for active users | `conversations.service.ts`, `feed.service.ts` | Repeat reads: −60–90% DB hits for hot conversations |
| **P2** | Read/write split: route writes to direct URL (if available) and reads to pooled URL | `config/index.ts`, `database.ts` | Read contention on pool: reduce |
| **P3** | Hold transactions only for the DB mutation; emit socket events after release | service layer | Connection occupancy: reduce during emits |
| **P3** | Add `statement_timeout` + slow-query logging | `database.ts` | Runaway queries starving pool: detectable & bounded |

### Estimated aggregate impact (illustrative)
- **Message send** (plain, no mentions): ~8–12 → ~6–8 statements (~25–35% reduction).
- **Message send** with E2EE envelopes to N devices: envelope inserts remain O(N) (unavoidable per recipient), but ownership/insert overhead drops ~1–2 statements.
- **Comment creation** with R recipients: ~6–10 + R×N → ~4–6 + O(1) batched (eliminates N+1 entirely).
- **Group add M members**: ~3–5 + M → ~3–5 + 1 batched (O(M)→O(1)).
- **Conversation list** of C conversations: correlated subqueries replaced by single aggregate → ~C fewer subquery executions.
- **Edit/delete/read message**: −1 statement each.

---

## 8. Read-Only Constraint & Next Steps

- No files were modified during this audit. The report lives at `DATABASE_SCALABILITY_AUDIT.md` only.
- Before implementing P0/P1 changes: run `EXPLAIN (ANALYZE, BUFFERS)` on the top queries against staging/production-like data; confirm free-plan concurrent-connection ceiling; then adjust `max`, add indexes, and collapse duplicate queries.
- Recommended implementation order: pool tuning → duplicate-query collapse → batch inserts → missing indexes → pagination keyset → sweeper/event-driven → caching/read-write split.
