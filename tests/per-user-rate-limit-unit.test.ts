import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";

const mockState = vi.hoisted(() => ({
  counters: new Map<string, { total_hits: number; reset_time: Date }>(),
  forceDbError: false,
  recordedKeys: [] as string[],
}));

vi.mock("../src/config/database", () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized.startsWith("SELECT id, email, name, username, is_active FROM users WHERE id = $1")) {
      const uid = String(params[0]);
      if (uid === ALICE_ID || uid === BOB_ID) {
        return {
          rows: [
            {
              id: uid,
              email: `${uid}@example.com`,
              name: uid === ALICE_ID ? "Alice" : "Bob",
              username: uid === ALICE_ID ? "alice" : "bob",
              is_active: true,
            },
          ],
        };
      }
      if (normalized.startsWith("DELETE FROM rate_limit_counters WHERE reset_time < NOW() - INTERVAL '24 hours'")) {
      if (mockState.forceDbError) throw new Error("PG cleanup timeout");
      return { rows: [], rowCount: 4 };
    }

    return { rows: [] };
    }

    if (normalized.includes("CREATE TABLE IF NOT EXISTS rate_limit_counters")) {
      if (mockState.forceDbError) throw new Error("PG connection lost");
      if (normalized.startsWith("DELETE FROM rate_limit_counters WHERE reset_time < NOW() - INTERVAL '24 hours'")) {
      if (mockState.forceDbError) throw new Error("PG cleanup timeout");
      return { rows: [], rowCount: 4 };
    }

    return { rows: [] };
    }

    if (normalized.startsWith("INSERT INTO rate_limit_counters")) {
      if (mockState.forceDbError) throw new Error("PG write timeout");
      const key = String(params[0]);
      const resetTime = params[1] as Date;
      mockState.recordedKeys.push(key);
      const existing = mockState.counters.get(key);
      if (!existing || existing.reset_time.getTime() <= Date.now()) {
        mockState.counters.set(key, { total_hits: 1, reset_time: resetTime });
      } else {
        existing.total_hits += 1;
      }
      return { rows: [mockState.counters.get(key)!] };
    }

    if (normalized.startsWith("DELETE FROM rate_limit_counters WHERE reset_time < NOW() - INTERVAL '24 hours'")) {
      if (mockState.forceDbError) throw new Error("PG cleanup timeout");
      return { rows: [], rowCount: 4 };
    }

    return { rows: [] };
  }),
  testDatabaseConnection: vi.fn(async () => undefined),
  pool: { end: vi.fn(async () => undefined) },
  withTransaction: vi.fn(),
}));

import app from "../src/app";
import { cleanupExpiredRateLimitCountersOnce } from "../src/middleware/postgres-rate-limit.store";
import {
  authRateLimiter,
  createUserRateLimiter,
  mediaUploadRateLimiter,
  messageSendRateLimiter,
  postCreateRateLimiter,
  profileUpdateRateLimiter,
  searchRateLimiter,
} from "../src/middleware/rate-limit.middleware";
import { signAuthToken } from "../src/utils/jwt";

function buildTestApp(max = 2) {
  const testApp = express();
  testApp.use(express.json());
  const limiter = createUserRateLimiter({
    keyPrefix: "rl:test:user:",
    windowMs: 60_000,
    max,
    message: "Too many test requests",
  });

  testApp.post(
    "/protected",
    (req, res, next) => {
      const uid = req.header("x-test-user");
      if (!uid) {
        res.status(401).json({ success: false, error: { code: "UNAUTHORIZED" } });
        return;
      }
      req.user = {
        id: uid,
        email: `${uid}@example.com`,
        name: "User",
        username: uid,
      };
      next();
    },
    limiter,
    (_req, res) => {
      res.status(200).json({ success: true });
    }
  );
  return testApp;
}

describe("Per-User PostgreSQL Rate Limiter (unit)", () => {
  beforeEach(() => {
    mockState.counters.clear();
    mockState.recordedKeys.length = 0;
    mockState.forceDbError = false;
  });

  it("enforces per-user limits and returns consistent 429 JSON responses", async () => {
    const testApp = buildTestApp(2);

    const r1 = await request(testApp)
      .post("/protected")
      .set("x-test-user", ALICE_ID)
      .send({ paymentRef: "SECRET-TXN-123" });
    const r2 = await request(testApp)
      .post("/protected")
      .set("x-test-user", ALICE_ID)
      .send({ paymentRef: "SECRET-TXN-123" });
    const r3 = await request(testApp)
      .post("/protected")
      .set("x-test-user", ALICE_ID)
      .send({ paymentRef: "SECRET-TXN-123" });

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
    expect(r3.body).toEqual({
      success: false,
      error: {
        code: "RATE_LIMIT_EXCEEDED",
        message: "Too many test requests",
      },
    });
    expect(mockState.recordedKeys.every((k) => k === `rl:test:user:user:${ALICE_ID}`)).toBe(true);
    expect(mockState.recordedKeys.some((k) => k.includes("SECRET-TXN"))).toBe(false);
  });

  it("isolates limits independently between different users", async () => {
    const testApp = buildTestApp(1);

    const alice1 = await request(testApp).post("/protected").set("x-test-user", ALICE_ID);
    const alice2 = await request(testApp).post("/protected").set("x-test-user", ALICE_ID);
    const bob1 = await request(testApp).post("/protected").set("x-test-user", BOB_ID);

    expect(alice1.status).toBe(200);
    expect(alice2.status).toBe(429);
    expect(bob1.status).toBe(200);
  });

  it("rejects unauthenticated requests with 401 before touching rate-limit store", async () => {
    const res = await request(app).post("/api/wallet/deposit/requests").send({});
    expect(res.status).toBe(401);
    expect(mockState.recordedKeys).toHaveLength(0);
  });

  it("protects financial endpoints (wallet deposit) per authenticated user", async () => {
    const aliceToken = signAuthToken({ sub: ALICE_ID, email: "alice@example.com" });
    const bobToken = signAuthToken({ sub: BOB_ID, email: "bob@example.com" });

    // Send 15 invalid-body requests as Alice (hits limiter before validation, max = 15)
    for (let i = 0; i < 15; i += 1) {
      const res = await request(app)
        .post("/api/wallet/deposit/requests")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({ transactionId: `TXN-SENSITIVE-${i}` });
      expect(res.status).toBe(400);
    }

    // 16th request for Alice is blocked with 429
    const blocked = await request(app)
      .post("/api/wallet/deposit/requests")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ transactionId: "TXN-SENSITIVE-16" });
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("RATE_LIMIT_EXCEEDED");

    // Bob is unaffected
    const bobRes = await request(app)
      .post("/api/wallet/deposit/requests")
      .set("Authorization", `Bearer ${bobToken}`)
      .send({});
    expect(bobRes.status).toBe(400);

    // Sensitive payment fields are never stored in rate-limit keys
    expect(
      mockState.recordedKeys.some((k) => k.includes("TXN-SENSITIVE"))
    ).toBe(false);
    expect(
      mockState.recordedKeys.includes(`rl:user:wallet-deposit:user:${ALICE_ID}`)
    ).toBe(true);
  });

  it("fails open gracefully and logs structured errors on PostgreSQL store failures", async () => {
    const testApp = buildTestApp(1);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockState.forceDbError = true;

    const r1 = await request(testApp)
      .post("/protected")
      .set("x-test-user", ALICE_ID)
      .send({ paymentRef: "SECRET-PAYMENT-999" });
    const r2 = await request(testApp)
      .post("/protected")
      .set("x-test-user", ALICE_ID)
      .send({ paymentRef: "SECRET-PAYMENT-999" });

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    const storeLogs = errorSpy.mock.calls.filter(
      (args) => args[0] === "[RateLimit] Store operation failed"
    );
    expect(storeLogs.length).toBeGreaterThanOrEqual(2);
    expect(storeLogs[0][1]).toEqual({
      operation: "increment",
      keyPrefix: "rl:test:user:",
      error: "PG write timeout",
    });
    expect(JSON.stringify(storeLogs)).not.toContain("SECRET-PAYMENT-999");
    expect(JSON.stringify(storeLogs)).not.toContain(ALICE_ID);

    errorSpy.mockRestore();
  });

  it("cleans up expired rate-limit counters older than 24 hours without crashing on DB errors", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const deleted = await cleanupExpiredRateLimitCountersOnce();
    expect(deleted).toBe(4);
    expect(infoSpy).toHaveBeenCalledWith(
      "[RateLimit] Pruned expired rate-limit counters",
      { deletedCount: 4 }
    );

    mockState.forceDbError = true;
    const failedResult = await cleanupExpiredRateLimitCountersOnce();
    expect(failedResult).toBe(0);
    expect(errorSpy).toHaveBeenCalledWith(
      "[RateLimit] Expired counter cleanup failed",
      { error: "PG cleanup timeout" }
    );

    infoSpy.mockRestore();
    errorSpy.mockRestore();
  });
});

describe("Endpoint rate-limit configuration (unit)", () => {
  beforeEach(() => {
    mockState.counters.clear();
    mockState.recordedKeys.length = 0;
    mockState.forceDbError = false;
  });

  function mountWithAuth(limiter: express.RequestHandler) {
    const testApp = express();
    testApp.use(
      "/limited",
      (req, _res, next) => {
        const uid = req.header("x-test-user");
        if (uid) {
          req.user = {
            id: uid,
            email: `${uid}@example.com`,
            name: "User",
            username: uid,
          };
        }
        next();
      },
      limiter,
      (_req, res) => {
        res.status(200).json({ success: true });
      }
    );
    return testApp;
  }

  it("enforces authRateLimiter at 10 requests per 15 minutes by client IP", async () => {
    const testApp = mountWithAuth(authRateLimiter);
    for (let i = 0; i < 10; i += 1) {
      const res = await request(testApp).post("/limited");
      expect(res.status).toBe(200);
    }
    const blocked = await request(testApp).post("/limited");
    expect(blocked.status).toBe(429);
    expect(blocked.body).toMatchObject({
      success: false,
      error: { code: "AUTH_RATE_LIMIT_EXCEEDED" },
    });
  });

  it("enforces profileUpdate, postCreate, and mediaUpload at 5 requests per 15 minutes per user", async () => {
    for (const [limiter, code] of [
      [profileUpdateRateLimiter, "PROFILE_UPDATE_RATE_LIMIT_EXCEEDED"],
      [postCreateRateLimiter, "POST_CREATE_RATE_LIMIT_EXCEEDED"],
      [mediaUploadRateLimiter, "MEDIA_UPLOAD_RATE_LIMIT_EXCEEDED"],
    ] as const) {
      const testApp = mountWithAuth(limiter);
      for (let i = 0; i < 5; i += 1) {
        const res = await request(testApp)
          .post("/limited")
          .set("x-test-user", ALICE_ID);
        expect(res.status).toBe(200);
      }
      const blocked = await request(testApp)
        .post("/limited")
        .set("x-test-user", ALICE_ID);
      expect(blocked.status).toBe(429);
      expect(blocked.body).toMatchObject({
        success: false,
        error: { code },
      });
    }
  });

  it("enforces searchRateLimiter at 15 requests per minute per user", async () => {
    const testApp = mountWithAuth(searchRateLimiter);
    for (let i = 0; i < 15; i += 1) {
      const res = await request(testApp)
        .get("/limited")
        .set("x-test-user", ALICE_ID);
      expect(res.status).toBe(200);
    }
    const blocked = await request(testApp)
      .get("/limited")
      .set("x-test-user", ALICE_ID);
    expect(blocked.status).toBe(429);
    expect(blocked.body).toMatchObject({
      success: false,
      error: { code: "SEARCH_RATE_LIMIT_EXCEEDED" },
    });
  });

  it("enforces messageSendRateLimiter at 30 requests per minute per user", async () => {
    const testApp = mountWithAuth(messageSendRateLimiter);
    for (let i = 0; i < 30; i += 1) {
      const res = await request(testApp)
        .post("/limited")
        .set("x-test-user", ALICE_ID);
      expect(res.status).toBe(200);
    }
    const blocked = await request(testApp)
      .post("/limited")
      .set("x-test-user", ALICE_ID);
    expect(blocked.status).toBe(429);
    expect(blocked.body).toMatchObject({
      success: false,
      error: { code: "MESSAGE_SEND_RATE_LIMIT_EXCEEDED" },
    });
  });
});
