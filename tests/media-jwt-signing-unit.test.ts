import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";

const { TEST_SECRET, WORKER_HOST, mockQuery } = vi.hoisted(() => ({
  TEST_SECRET: "unit-test-media-jwt-secret-123456",
  WORKER_HOST: "https://qmeet-media.tfshorifulislam.workers.dev",
  mockQuery: vi.fn(),
}));

vi.mock("../src/config", () => ({
  default: {
    jwt: { secret: TEST_SECRET, expiresIn: "7d" },
    workerMediaUrl: WORKER_HOST,
  },
  config: {
    jwt: { secret: TEST_SECRET, expiresIn: "7d" },
    workerMediaUrl: WORKER_HOST,
  },
}));

vi.mock("../src/config/database", () => ({
  query: (...args: unknown[]) => mockQuery(...args),
  withTransaction: vi.fn(),
}));

vi.mock("../src/services/b2", () => ({
  isB2Configured: () => true,
  getWorkerFileUrl: (key: string) => {
    const clean = key.trim().replace(/^\/+/, "");
    const encoded = clean
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    return `${WORKER_HOST}/${encoded}`;
  },
  getSignedDownloadUrl: vi.fn(async (key: string) => `https://b2.signed/${key}`),
}));

import {
  MEDIA_TOKEN_TTL_SECONDS,
  signMediaToken,
} from "../src/utils/jwt";
import { listNotifications } from "../src/modules/notifications/notifications.service";
import * as workerModule from "../index.js";

const workerDefault = (workerModule as unknown as { default?: { fetch: (req: Request, env: Record<string, string>) => Promise<Response> } }).default;
const handleFetch = workerDefault!.fetch;

describe("Backend media JWT signing + Worker compatibility", () => {
  const cacheStore = new Map<string, Response>();
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    cacheStore.clear();
    mockFetch = vi.fn(
      async () =>
        new Response(Buffer.from("ok-media"), {
          status: 200,
          headers: {
            "Content-Type": "video/mp4",
            "Content-Length": "8",
          },
        })
    );
    vi.stubGlobal("fetch", mockFetch);
    Object.defineProperty(globalThis, "caches", {
      value: {
        default: {
          match: vi.fn(async (req: Request) => cacheStore.get(req.url)?.clone() ?? null),
          put: vi.fn(async (req: Request, res: Response) => {
            cacheStore.set(req.url, res.clone());
          }),
        },
      },
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("signs HS256 media tokens deterministically within a time bucket with >= 1h TTL", () => {
    const key = "qmeet/statuses/user-1/video.mp4";
    const t1 = signMediaToken({ sub: "user-1", key: `/${key}` }, { nowSeconds: 1_700_000_100 });
    const t2 = signMediaToken({ sub: "user-1", key }, { nowSeconds: 1_700_000_500 });
    expect(t1).toBe(t2);

    const decoded = jwt.verify(t1, TEST_SECRET, {
      algorithms: ["HS256"],
      clockTimestamp: 1_700_000_100,
    }) as jwt.JwtPayload;

    expect(decoded.sub).toBe("user-1");
    expect(decoded.key).toBe(key);
    expect(decoded.purpose).toBe("media");
    expect((decoded.exp ?? 0) - 1_700_000_100).toBeGreaterThanOrEqual(
      MEDIA_TOKEN_TTL_SECONDS
    );
  });

  it("passes end-to-end verification in the Cloudflare Worker", async () => {
    const key = "qmeet/statuses/user-1/clip name.mp4";
    const token = signMediaToken({ sub: "user-1", key });
    const encodedPath = key
      .split("/")
      .map((s) => encodeURIComponent(s))
      .join("/");
    const req = new Request(`${WORKER_HOST}/${encodedPath}?token=${encodeURIComponent(token)}`);
    const res = await handleFetch(req, {
      JWT_SECRET: TEST_SECRET,
      B2_KEY_ID: "kid",
      B2_APPLICATION_KEY: "appkey",
    });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok-media");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("rejects expired tokens signed with expiresInSeconds in Worker", async () => {
    const key = "qmeet/statuses/user-1/clip.mp4";
    const now = Math.floor(Date.now() / 1000);
    const expired = signMediaToken(
      { sub: "user-1", key },
      { nowSeconds: now - 120, expiresInSeconds: 60 }
    );
    const req = new Request(`${WORKER_HOST}/${key}?token=${encodeURIComponent(expired)}`);
    const res = await handleFetch(req, {
      JWT_SECRET: TEST_SECRET,
      B2_KEY_ID: "kid",
      B2_APPLICATION_KEY: "appkey",
    });
    expect(res.status).toBe(401);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("signs B2 status thumbnails/media URLs in notifications instead of returning raw private B2 URLs", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ total: "2" }] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: "notif-1",
            type: "status_like",
            read_at: null,
            created_at: new Date(),
            actor_id: "actor-1",
            actor_name: "Actor",
            actor_username: "actor",
            actor_avatar_url: null,
            actor_is_active: true,
            status_pk: "status-1",
            status_user_id: "owner-1",
            status_type: "image",
            status_text: "pic",
            status_image_public_id: "qmeet/statuses/owner-1/pic.webp",
            status_image_url:
              "https://s3.eu-central-003.backblazeb2.com/qmeet-media/qmeet/statuses/owner-1/pic.webp",
            status_video_public_id: null,
            status_video_url: null,
            status_audio_public_id: null,
            status_audio_url: null,
            status_deleted_at: null,
            comment_id: null,
          },
          {
            id: "notif-2",
            type: "status_like",
            read_at: null,
            created_at: new Date(),
            actor_id: "actor-2",
            actor_name: "Actor 2",
            actor_username: "actor2",
            actor_avatar_url: null,
            actor_is_active: true,
            status_pk: "status-2",
            status_user_id: "owner-1",
            status_type: "image",
            status_text: "legacy",
            status_image_public_id: "legacy-id",
            status_image_url: "https://res.cloudinary.com/demo/image/upload/v1/pic.jpg",
            status_video_public_id: null,
            status_video_url: null,
            status_audio_public_id: null,
            status_audio_url: null,
            status_deleted_at: null,
            comment_id: null,
          },
        ],
      });

    const page = await listNotifications("owner-1", { page: 1, limit: 20 });
    expect(page.items).toHaveLength(2);
    expect(page.items[0].status?.thumbnailUrl).toMatch(
      /^https:\/\/qmeet-media\.tfshorifulislam\.workers\.dev\/qmeet\/statuses\/owner-1\/pic\.webp\?token=/
    );
    expect(page.items[1].status?.thumbnailUrl).toBe(
      "https://res.cloudinary.com/demo/image/upload/v1/pic.jpg"
    );
  });
});
