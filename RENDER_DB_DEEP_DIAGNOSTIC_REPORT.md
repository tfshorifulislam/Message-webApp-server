# Render Production Database Connection — Deep Diagnostic Report

## Investigation Summary

### 1. Local Connection Test (Verified)

Connected successfully to Prisma Postgres using the local `.env` credentials:
```
postgres://<user>:<pass>@pooled.db.prisma.io:5432/postgres?sslmode=require
```
Result: `SELECT 1` returned `{ '?column?': 1 }`. Credentials are valid and the connection string is correct.

### 2. Error Classification

The error `Failed to connect to upstream database. Please contact Prisma support if the problem persists.` is a **Prisma Postgres proxy error**, not a `pg` library error. It means:
- TCP connection to `pooled.db.prisma.io:5432` succeeded
- TLS handshake completed
- Prisma proxy authenticated the client
- **The proxy could not reach the upstream database** (Neon)

This is distinct from:
- `Failed to identify your database: Your Postgres credentials are incorrect` (wrong credentials — tested locally with fake creds, different error)
- `connection timeout` (network/firewall issue)
- `SSL connection required` (missing SSL)

### 3. pg v8.23.1 SSL Behavior (Verified)

- `pg-connection-string` parses `sslmode=require` from the URL and sets `config.ssl = { rejectUnauthorized: false }` (when no `sslrootcert` is provided).
- `connection-parameters.js` uses the parsed `ssl` value; if absent, falls back to `readSSLConfigFromEnvironment()` → `PGSSLMODE` env var → `defaults.ssl` (false).
- The Pool's explicit `ssl` option overrides the parsed value. When set to `undefined`, `pg` falls back to the connection string's parsed SSL config.
- **Conclusion**: SSL is correctly enabled when `sslmode=require` is in the connection string. The previous fix (conditional SSL) does not interfere.

### 4. Environment Variable Precedence (Verified)

- `getRequiredEnv("DATABASE_URL_POOLED", "DATABASE_URL")` — checks `DATABASE_URL_POOLED` first, falls back to `DATABASE_URL`.
- Local `.env` has only `DATABASE_URL_POOLED` set (no `DATABASE_URL`).
- If Render has `DATABASE_URL` set but not `DATABASE_URL_POOLED`, the app would use `DATABASE_URL` as fallback. If `DATABASE_URL` points to a different endpoint, the connection could fail.
- If neither is set, the app throws `Missing required environment variable: DATABASE_URL_POOLED` at startup (not the observed error).

### 5. Root Cause Determination

The local connection works with the same credentials. The error on Render is a Prisma Postgres upstream connectivity issue. The most likely causes:

| Cause | Likelihood | Evidence |
|-------|-----------|----------|
| Render env vars differ from local `.env` | **High** | Cannot verify Render env vars from codebase; local works |
| Stale `DATABASE_URL` on Render overriding `DATABASE_URL_POOLED` | **Medium** | Fixed precedence, but if only `DATABASE_URL` is set on Render, it's used as fallback |
| Prisma Postgres instance paused/deleted | **Medium** | Free-tier instances can be suspended |
| Neon upstream database paused | **Medium** | Free-tier Neon auto-pauses after 5 min inactivity |
| Network/firewall between Render and Prisma | **Low** | Render typically has outbound internet access |
| `channel_binding=require` needed | **Low** | Tested locally without it — connection succeeded |

### 6. Changes Applied in This Investigation

#### `src/config/database.ts`

1. **Added `logDatabaseConfig()` function** — logs safe connection details at startup:
   - Selected env var (`DATABASE_URL_POOLED` or `DATABASE_URL`)
   - Hostname, port, database name
   - Whether SSL is enabled
   - Whether the connection URL contains `sslmode`
   - Whether `PGSSLMODE` env var is set
   - **No credentials, passwords, tokens, or full connection strings are logged**

2. **Enhanced `testDatabaseConnection()`** — logs underlying error details (`code`, `detail`, `hint`, `severity`) without exposing credentials.

#### `src/server.ts`

3. **Added `logDatabaseConfig()` call** at the start of `startServer()`, before `testDatabaseConnection()`.

### 7. Verification

- `npx tsc --noEmit` — **PASS** (0 errors)
- Unit tests (4 files, 14 tests) — **PASS**
- No database schemas, migrations, or message logic modified.

### 8. Recommended Next Steps for Render

1. **Check Render environment variables**: Ensure `DATABASE_URL_POOLED` is set to the exact Prisma Postgres pooled connection string. If `DATABASE_URL` is also set, verify it points to the same (or a valid) endpoint.
2. **Review Render startup logs**: The new diagnostics will show which env var was selected, the host/port/database, and SSL status. Compare with the local `.env` values.
3. **Check Prisma Postgres instance status**: Verify the instance is active (not paused/deleted) in the Prisma dashboard.
4. **Check Neon upstream**: If using Prisma Postgres on Neon, verify the Neon database is not paused (free tier auto-pauses after 5 min inactivity).
5. **Increase `connectionTimeoutMillis`** to 15000 if cold-start timeouts are observed (Neon free tier wake-up can take 5–10 seconds).

### 9. Confirmed vs Unconfirmed

| Item | Status |
|------|--------|
| Application code (SSL, env var precedence, pool config) | ✅ Verified correct — local connection works |
| Connection string format | ✅ Verified — `postgres://...@pooled.db.prisma.io:5432/postgres?sslmode=require` parses correctly |
| `pg` v8.23.1 SSL behavior | ✅ Verified — `sslmode=require` enables SSL with `rejectUnauthorized: false` |
| Render environment variables | ❓ Cannot verify from codebase — requires Render dashboard access |
| Prisma Postgres instance status | ❓ Cannot verify from codebase — requires Prisma dashboard access |
| Neon upstream database status | ❓ Cannot verify from codebase — requires Neon dashboard access |

### 10. Minimum Required Fix

The application code is correct. The fix is **environment configuration on Render**:
- Set `DATABASE_URL_POOLED` to the valid Prisma Postgres pooled connection string
- Unset or correct `DATABASE_URL` if it points to a stale endpoint
- Ensure the Prisma Postgres / Neon instance is active (not paused)

The diagnostics added will confirm the actual values being used on Render.
