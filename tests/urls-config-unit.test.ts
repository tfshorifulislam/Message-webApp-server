import { describe, expect, it } from "vitest";
import {
  createUrlConfig,
  resolveBackendOrigin,
  validateHttpUrl,
} from "../src/config/urls";

describe("centralized backend URL configuration", () => {
  it("derives REST API and Socket.IO URLs from canonical BACKEND_URL", () => {
    const urls = createUrlConfig({
      isProduction: true,
      backendUrl: "https://message-webapp-server.onrender.com/",
      frontendUrl: "https://qbchat.vercel.app/",
    });

    expect(urls.backendUrl).toBe("https://message-webapp-server.onrender.com");
    expect(urls.apiBaseUrl).toBe("https://message-webapp-server.onrender.com/api");
    expect(urls.socketUrl).toBe("https://message-webapp-server.onrender.com");
    expect(urls.frontendUrl).toBe("https://qbchat.vercel.app");
    // Preserves production OAuth callback host on frontendUrl when GOOGLE_CALLBACK_URL is unset
    expect(urls.googleCallbackUrl).toBe(
      "https://qbchat.vercel.app/api/auth/google/callback"
    );
  });

  it("uses backendUrl for OAuth callback in development when GOOGLE_CALLBACK_URL is unset", () => {
    const urls = createUrlConfig({
      isProduction: false,
      backendUrl: "http://localhost:8000",
      frontendUrl: "http://localhost:3000",
    });

    expect(urls.googleCallbackUrl).toBe(
      "http://localhost:8000/api/auth/google/callback"
    );
  });

  it("honors explicit GOOGLE_CALLBACK_URL override", () => {
    const urls = createUrlConfig({
      isProduction: true,
      backendUrl: "https://message-webapp-server.onrender.com",
      frontendUrl: "https://qbchat.vercel.app",
      googleCallbackUrl: "https://auth.example.com/api/auth/google/callback/",
    });

    expect(urls.googleCallbackUrl).toBe(
      "https://auth.example.com/api/auth/google/callback"
    );
  });

  it("normalizes accidental /api suffix on BACKEND_URL", () => {
    expect(resolveBackendOrigin("https://message-webapp-server.onrender.com/api/")).toBe(
      "https://message-webapp-server.onrender.com"
    );
  });

  it("rejects missing protocol or malformed URLs", () => {
    expect(() => validateHttpUrl("not-a-url", "BACKEND_URL")).toThrow(
      /Invalid URL for BACKEND_URL/
    );
    expect(() => validateHttpUrl("ftp://example.com", "BACKEND_URL")).toThrow(
      /Invalid protocol for BACKEND_URL/
    );
  });
});
