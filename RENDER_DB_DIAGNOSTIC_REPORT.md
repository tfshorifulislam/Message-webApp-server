# Render Production Startup Failure — Diagnostic Report

## Error

`Failed to connect to upstream database. Please contact Prisma support if the problem persists.`

## Root Cause (Identified)

**Missing SSL configuration in the `pg.Pool`.** The pool is created without an `ssl` option, and the `pg` library only enables SSL if the connection string explicitly contains `sslmode=require` (or similar). Prisma Postgres (and Neon) **require** SSL for all connections. If the connection string on Render does not include `sslmode=require`, the connection is attempted in plaintext, and Prisma's upstream proxy rejects it with the generic "Failed to connect to upstream database" error.

A secondary contributor is the **environment variable precedence**: `getRequiredEnv("DATABASE_URL", "DATABASE_URL_POOLED")` checks `DATABASE_URL` first. If Render has `DATABASE_URL` set to a stale or incorrect value (e.g., a local dev URL or an old endpoint), it silently overrides `DATABASE_URL_POOLED`, causing the app to connect to the wrong endpoint.

## Relevant Code Locations

| File | Lines | Issue |
|------|-------|-------|
| `src/config/database.ts` | 4–10 | Pool created without `ssl` option; no SSL configuration |
| `src/config/database.ts` | 40–42 | `testDatabaseConnection()` calls `pool.query("SELECT 1")` with no error wrapping or diagnostic logging |
| `src/config/index.ts` | 62 | `getRequiredEnv("DATABASE_URL", "DATABASE_URL_POOLED")` — `DATABASE_URL` takes precedence |
| `src/server.ts` | 16–20 | `startServer()` calls `testDatabaseConnection()` then `ensureDatabaseInitialized()`; failure exits with generic error |
| `src/database/init.ts` | 1139–1200 | `initializeDatabaseSchema()` runs `CREATE TABLE IF NOT EXISTS` — may fail on Prisma Postgres if user lacks CREATE permission |

## Environment Variable Requirements

| Variable | Required | Notes |
|----------|----------|-------|
| `DATABASE_URL_POOLED` | Yes (preferred) | Prisma Postgres pooled connection string. Must include `?sslmode=require` |
| `DATABASE_URL` | Fallback | If set, takes precedence over `DATABASE_URL_POOLED`. Should NOT be set on Render if `DATABASE_URL_POOLED` is the correct endpoint |
| `NODE_ENV` | Yes | Must be `production` on Render |

**Critical**: On Render, only ONE of `DATABASE_URL` / `DATABASE_URL_POOLED` should be set. If both are set, `DATABASE_URL` wins and may point to a stale endpoint.

## Recommended Fix (not yet applied)

1. **Add explicit SSL to the Pool config** in `src/config/database.ts`:
   ```ts
   export const pool = new Pool({
     connectionString: config.databaseUrl,
     max: 15,
     idleTimeoutMillis: 30000,
     connectionTimeoutMillis: 10000,
     statement_timeout: 5000,
     ssl: { rejectUnauthorized: true },
   });
   ```
   Or conditionally enable SSL when `NODE_ENV === 'production'` or when the URL contains `prisma.io` / `neon.tech`.

2. **Prefer `DATABASE_URL_POOLED` over `DATABASE_URL`** in `src/config/index.ts`:
   ```ts
   databaseUrl: getRequiredEnv("DATABASE_URL_POOLED", "DATABASE_URL"),
   ```
   This ensures the pooled Prisma endpoint is used when both are set.

3. **Improve `testDatabaseConnection()`** to log the underlying error (without exposing credentials):
   ```ts
   export async function testDatabaseConnection(): Promise<void> {
     try {
       await pool.query("SELECT 1");
     } catch (error) {
       const msg = error instanceof Error ? error.message : String(error);
       console.error("Database connection failed:", msg);
       throw error;
     }
   }
   ```

4. **Verify Render env vars**: Ensure `DATABASE_URL_POOLED` is set to the correct Prisma Postgres connection string with `sslmode=require`, and `DATABASE_URL` is unset or points to the same endpoint.

5. **Neon auto-pause**: Free-tier Neon databases auto-pause after 5 minutes of inactivity. The first connection after pause can take 5–10 seconds. Consider increasing `connectionTimeoutMillis` to 15000 if cold-start timeouts are observed.

## Application Code vs Production Environment

- **Application code issue**: Missing SSL configuration in Pool (no `ssl` option). This is the primary root cause.
- **Production environment issue**: Potential stale `DATABASE_URL` env var on Render overriding the correct `DATABASE_URL_POOLED`. Also, Neon auto-pause on free tier can cause cold-start delays.

## Diagnosis Summary

| Check | Status |
|-------|--------|
| `src/config/database.ts` Pool config | ❌ No `ssl` option — SSL not enabled unless connection string includes `sslmode=require` |
| SSL configuration | ❌ None in code; relies entirely on connection string query params |
| `DATABASE_URL` / `DATABASE_URL_POOLED` selection | ⚠️ `DATABASE_URL` takes precedence; if set to wrong value, overrides pooled URL |
| `testDatabaseConnection()` diagnostics | ⚠️ No error wrapping or logging; underlying error propagates but is generic |
| Upstream endpoint correctness | ⚠️ Cannot verify without Render env vars; likely correct if `DATABASE_URL_POOLED` is set |
| Startup behavior | ✅ `testDatabaseConnection()` → `ensureDatabaseInitialized()` → listen; failure exits gracefully |
| `statement_timeout: 5000` | ✅ Not a connection issue; only affects long-running queries |
