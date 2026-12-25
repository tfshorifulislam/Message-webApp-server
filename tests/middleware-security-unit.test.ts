import cookieParser from "cookie-parser";
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

process.env.DATABASE_URL ??= "postgres://localhost:5432/callink_test";
process.env.GOOGLE_CLIENT_ID ??= "test-google-client-id";
process.env.GOOGLE_CLIENT_SECRET ??= "test-google-client-secret";
process.env.JWT_SECRET ??= "test-jwt-secret-that-is-at-least-32-chars";

const mockQuery = vi.fn();

vi.mock("../src/config/database", () => ({
  pool: { query: (...args: unknown[]) => mockQuery(...args) },
  query: (...args: unknown[]) => mockQuery(...args),
  withTransaction: vi.fn(),
  closeDatabasePool: vi.fn(),
}));

import config from "../src/config";
import { authenticate } from "../src/middleware/auth.middleware";
import { verifyCsrf } from "../src/middleware/csrf.middleware";
import { errorHandler } from "../src/middleware/error.middleware";
import { validate } from "../src/middleware/validate.middleware";
import { signAuthToken } from "../src/utils/jwt";

describe("Middleware: Express 5 req.query validation", () => {
  it("delivers coerced, defaulted, transformed, and stripped query values to controllers", async () => {
    const app = express();
    const querySchema = z.object({
      limit: z.coerce
        .number()
        .int()
        .min(1)
        .optional()
        .default(10)
        .transform((v) => Math.min(v, 25)),
      sort: z.enum(["asc", "desc"]).optional().default("desc"),
      q: z.string().trim().optional(),
    });

    app.get("/items", validate({ query: querySchema }), (req, res) => {
      res.status(200).json({
        query: req.query,
        hasExtra: Object.prototype.hasOwnProperty.call(req.query, "extra"),
      });
    });
    app.use(errorHandler);

    const res = await request(app)
      .get("/items")
      .query({ limit: "99", q: "  hello  ", extra: "should-be-stripped" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      query: {
        limit: 25,
        sort: "desc",
        q: "hello",
      },
      hasExtra: false,
    });
  });

  it("still rejects invalid query parameters with 400 VALIDATION_ERROR", async () => {
    const app = express();
    const querySchema = z.object({
      limit: z.coerce.number().int().min(1),
    });

    app.get("/items", validate({ query: querySchema }), (_req, res) => {
      res.status(200).json({ ok: true });
    });
    app.use(errorHandler);

    const res = await request(app).get("/items").query({ limit: "not-a-number" });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("Middleware: CSRF enforcement with cookies and Bearer headers", () => {
  const validJwt = signAuthToken({
    sub: "00000000-0000-4000-8000-000000000001",
    email: "user@example.com",
  });

  function createCsrfTestApp() {
    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use("/api", verifyCsrf, authenticate);
    app.get("/api/ping", (req, res) => {
      res.status(200).json({ ok: true, userId: req.user?.id });
    });
    app.post("/api/action", (req, res) => {
      res.status(200).json({ ok: true, userId: req.user?.id });
    });
    app.use(errorHandler);
    return app;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockResolvedValue({
      rows: [
        {
          id: "00000000-0000-4000-8000-000000000001",
          email: "user@example.com",
          name: "Test User",
          username: "testuser",
          is_active: true,
        },
      ],
    });
  });

  it("blocks state-changing request with auth cookie and dummy Authorization Bearer header when CSRF token is missing", async () => {
    const app = createCsrfTestApp();

    const res = await request(app)
      .post("/api/action")
      .set("Cookie", [`${config.cookie.authName}=${validJwt}`])
      .set("Authorization", "Bearer dummy-token")
      .send({ action: "transfer" });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("CSRF_INVALID");
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("blocks state-changing request with auth cookie, Authorization Bearer header, and mismatched Origin", async () => {
    const app = createCsrfTestApp();

    const res = await request(app)
      .post("/api/action")
      .set("Cookie", [
        `${config.cookie.authName}=${validJwt}`,
        `${config.cookie.csrfName}=valid-csrf-token`,
      ])
      .set("Authorization", "Bearer dummy-token")
      .set("Origin", "https://evil.example")
      .set("x-csrf-token", "valid-csrf-token")
      .send({ action: "transfer" });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("CSRF_ORIGIN_MISMATCH");
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it("allows cookie-authenticated state-changing request when valid CSRF cookie and header match", async () => {
    const app = createCsrfTestApp();

    const res = await request(app)
      .post("/api/action")
      .set("Cookie", [
        `${config.cookie.authName}=${validJwt}`,
        `${config.cookie.csrfName}=valid-csrf-token`,
      ])
      .set("Origin", config.frontendUrl)
      .set("x-csrf-token", "valid-csrf-token")
      .send({ action: "transfer" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      userId: "00000000-0000-4000-8000-000000000001",
    });
  });

  it("allows pure Bearer-authenticated state-changing request without CSRF token when no auth cookie is present", async () => {
    const app = createCsrfTestApp();

    const res = await request(app)
      .post("/api/action")
      .set("Authorization", `Bearer ${validJwt}`)
      .send({ action: "transfer" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      userId: "00000000-0000-4000-8000-000000000001",
    });
  });

  it("allows safe GET requests with auth cookie and no CSRF token", async () => {
    const app = createCsrfTestApp();

    const res = await request(app)
      .get("/api/ping")
      .set("Cookie", [`${config.cookie.authName}=${validJwt}`]);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ok: true,
      userId: "00000000-0000-4000-8000-000000000001",
    });
  });
});
