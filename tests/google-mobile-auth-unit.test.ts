import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";

const { mockVerifyIdToken, mockGetToken, mockQuery, mockWithTransaction } =
  vi.hoisted(() => ({
    mockVerifyIdToken: vi.fn(),
    mockGetToken: vi.fn(),
    mockQuery: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    mockWithTransaction: vi.fn(),
  }));

vi.mock("../src/config", () => ({
  default: {
    nodeEnv: "test",
    isProduction: false,
    port: 8000,
    databaseUrl: "postgres://test:test@localhost:5432/test",
    google: {
      clientId: "web-client-id.apps.googleusercontent.com",
      clientSecret: "test-secret",
      callbackPath: "/api/auth/google/callback",
      callbackUrl: "http://localhost:8000/api/auth/google/callback",
    },
    backendUrl: "http://localhost:8000",
    frontendUrl: "http://localhost:3000",
    jwt: {
      secret: "test-jwt-secret-at-least-32-chars-long",
      expiresIn: "7d",
    },
    cookie: {
      authName: "callink_token",
      oauthStateName: "callink_oauth_state",
      csrfName: "callink_csrf",
    },
  },
  config: {
    jwt: {
      secret: "test-jwt-secret-at-least-32-chars-long",
      expiresIn: "7d",
    },
  },
}));

vi.mock("../src/config/google", () => ({
  googleRedirectUri: "http://localhost:8000/api/auth/google/callback",
  googleOAuthClient: {
    verifyIdToken: (...args: unknown[]) => mockVerifyIdToken(...args),
    getToken: (...args: unknown[]) => mockGetToken(...args),
    generateAuthUrl: vi.fn(),
  },
}));

vi.mock("../src/config/database", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  withTransaction: (...args: unknown[]) => mockWithTransaction(...args),
}));

vi.mock("../src/utils/jwt", () => ({
  signAuthToken: vi.fn(() => "signed-qmeet-jwt"),
  signSocketToken: vi.fn(() => "signed-socket-jwt"),
}));

import {
  findOrCreateGoogleUser,
  verifyGoogleCodeAndGetProfile,
  verifyGoogleIdTokenAndGetProfile,
} from "../src/modules/auth/auth.service";
import { handleGoogleMobileAuth } from "../src/modules/auth/auth.controller";
import authRouter from "../src/modules/auth/auth.routes";

describe("Native Mobile Google Sign-In (POST /api/auth/google/mobile)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("verifies ID token against Web OAuth Client ID and ignores client-sent profile fields", async () => {
    mockVerifyIdToken.mockResolvedValueOnce({
      getPayload: () => ({
        sub: "google-sub-123",
        email: "Alice@Example.com",
        email_verified: true,
        name: "Alice Verified",
        picture: "https://lh3.googleusercontent.com/a/real.png",
      }),
    });

    const txClient = {
      query: vi
        .fn()
        // byGoogleId lookup -> existing user
        .mockResolvedValueOnce({
          rows: [
            {
              id: "user-uuid-1",
              google_id: "google-sub-123",
              name: "Alice Verified",
              email: "alice@example.com",
              username: "alice",
              avatar_url: "https://lh3.googleusercontent.com/a/real.png",
              bio: "",
              is_active: true,
              last_seen: new Date("2026-12-24T00:00:00.000Z"),
              created_at: new Date("2026-12-01T00:00:00.000Z"),
            },
          ],
        })
        // update last_seen
        .mockResolvedValueOnce({
          rows: [
            {
              id: "user-uuid-1",
              google_id: "google-sub-123",
              name: "Alice Verified",
              email: "alice@example.com",
              username: "alice",
              avatar_url: "https://lh3.googleusercontent.com/a/real.png",
              bio: "",
              is_active: true,
              last_seen: new Date("2026-12-24T03:30:00.000Z"),
              created_at: new Date("2026-12-01T00:00:00.000Z"),
            },
          ],
        }),
    };
    mockWithTransaction.mockImplementationOnce(
      async (fn: (client: typeof txClient) => Promise<unknown>) => fn(txClient)
    );

    const req = {
      body: {
        idToken: "valid-google-id-token",
        // Spoofed fields that must be ignored
        email: "attacker@evil.com",
        name: "Spoofed Admin",
        googleId: "spoofed-sub",
      },
    } as unknown as Request;

    const json = vi.fn();
    const status = vi.fn(() => ({ json }));
    const res = { status } as unknown as Response;
    const next = vi.fn();

    await handleGoogleMobileAuth(req, res, next);
    await new Promise((r) => setImmediate(r));

    expect(next).not.toHaveBeenCalled();
    expect(mockVerifyIdToken).toHaveBeenCalledWith({
      idToken: "valid-google-id-token",
      audience: "web-client-id.apps.googleusercontent.com",
    });
    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith({
      success: true,
      data: {
        token: "signed-qmeet-jwt",
        user: {
          id: "user-uuid-1",
          name: "Alice Verified",
          email: "alice@example.com",
          username: "alice",
          avatarUrl: "https://lh3.googleusercontent.com/a/real.png",
          bio: "",
          spaceOnboardingCompleted: false,
          lastSeen: "2026-12-24T03:30:00.000Z",
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      },
    });
  });

  it("rejects missing, invalid/expired, and unverified-email Google ID tokens", async () => {
    await expect(verifyGoogleIdTokenAndGetProfile("   ")).rejects.toMatchObject({
      statusCode: 400,
      code: "MISSING_ID_TOKEN",
    });

    mockVerifyIdToken.mockRejectedValueOnce(new Error("Token used too late"));
    await expect(
      verifyGoogleIdTokenAndGetProfile("expired-token")
    ).rejects.toMatchObject({
      statusCode: 401,
      code: "GOOGLE_AUTH_FAILED",
    });

    mockVerifyIdToken.mockResolvedValueOnce({
      getPayload: () => ({
        sub: "google-sub-unverified",
        email: "unverified@example.com",
        email_verified: false,
      }),
    });
    await expect(
      verifyGoogleIdTokenAndGetProfile("unverified-token")
    ).rejects.toMatchObject({
      statusCode: 403,
      code: "EMAIL_NOT_VERIFIED",
    });
  });

  it("preserves existing browser OAuth code exchange flow", async () => {
    mockGetToken.mockResolvedValueOnce({
      tokens: { id_token: "browser-id-token" },
    });
    mockVerifyIdToken.mockResolvedValueOnce({
      getPayload: () => ({
        sub: "google-sub-web",
        email: "web@example.com",
        email_verified: true,
        name: "Web User",
      }),
    });

    const profile = await verifyGoogleCodeAndGetProfile("auth-code-123");
    expect(profile).toEqual({
      googleId: "google-sub-web",
      email: "web@example.com",
      name: "Web User",
      avatarUrl: null,
    });
  });

  it("registers POST /google/mobile route with rate limiting and validation", () => {
    const stack = (
      authRouter as unknown as {
        stack: Array<{
          route?: {
            path: string;
            methods: Record<string, boolean>;
            stack: unknown[];
          };
        }>;
      }
    ).stack;

    const mobileLayer = stack.find(
      (layer) => layer.route?.path === "/google/mobile"
    );
    expect(mobileLayer).toBeDefined();
    expect(mobileLayer?.route?.methods.post).toBe(true);
    // authRateLimiter + validate + handleGoogleMobileAuth
    expect(mobileLayer?.route?.stack.length).toBeGreaterThanOrEqual(3);
  });

  it("allows only qmeet: mobile OAuth redirect URIs and rejects legacy schemes", async () => {
    const { isAllowedMobileRedirectUri } = await import(
      "../src/modules/auth/auth.controller"
    );

    expect(isAllowedMobileRedirectUri("qmeet://auth/callback")).toBe(true);
    expect(isAllowedMobileRedirectUri("  qmeet://auth/callback  ")).toBe(true);

    expect(isAllowedMobileRedirectUri("callink://auth/callback")).toBe(false);
    expect(isAllowedMobileRedirectUri("exp://127.0.0.1:8081")).toBe(false);
    expect(isAllowedMobileRedirectUri("exps://example.com")).toBe(false);
    expect(isAllowedMobileRedirectUri("https://evil.com/auth/callback")).toBe(
      false
    );
    expect(isAllowedMobileRedirectUri("")).toBe(false);
    expect(isAllowedMobileRedirectUri(null)).toBe(false);
    expect(isAllowedMobileRedirectUri(undefined)).toBe(false);
    expect(isAllowedMobileRedirectUri("not-a-valid-url")).toBe(false);
  });
});
