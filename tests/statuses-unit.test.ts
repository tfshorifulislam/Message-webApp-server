import sharp from "sharp";
import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { signAuthToken } from "../src/utils/jwt";

type MockUser = {
  id: string;
  name: string;
  email: string;
  username: string;
  avatar_url: string | null;
  bio: string;
  last_seen: Date;
  created_at: Date;
  is_active: boolean;
};

type MockStatus = {
  id: string;
  user_id: string;
  type: "text" | "image" | "video" | "audio";
  text_content: string | null;
  background_color: string | null;
  image_public_id: string | null;
  image_url: string | null;
  image_mime_type: string | null;
  image_byte_size: number | null;
  image_data: Buffer | null;
  video_public_id?: string | null;
  video_url?: string | null;
  video_mime_type?: string | null;
  video_byte_size?: number | null;
  video_duration_seconds?: number | null;
  video_width?: number | null;
  video_height?: number | null;
  audio_public_id?: string | null;
  audio_url?: string | null;
  audio_mime_type?: string | null;
  audio_byte_size?: number | null;
  audio_duration_seconds?: number | null;
  audio_waveform?: number[] | null;
  visibility: "public";
  expires_at: Date | null;
  created_at: Date;
  deleted_at: Date | null;
};

const users = new Map<string, MockUser>();
const statuses = new Map<string, MockStatus & { music_track_id?: string | null; music_start_seconds?: number | null; music_end_seconds?: number | null }>();
const statusReactions = new Map<string, Set<string>>();
const rateLimitCounters = new Map<string, { total_hits: number; reset_time: Date }>();
const allowedParticipantConvs = new Set<string>();
const MOCK_TRACK_ID = "33333333-3333-4333-8333-333333333333";
const mockTracks = [
  {
    id: MOCK_TRACK_ID,
    title: "Akash Prodeep Jole",
    artist: "Hemanta Mukherjee",
    language: "Bangla",
    genre: "Classic",
    mood: "Nostalgic",
    duration_seconds: 180,
    audio_url: "https://upload.wikimedia.org/wikipedia/commons/9/90/%E0%A6%86%E0%A6%95%E0%A6%BE%E0%A6%B6_%E0%A6%AA%E0%A7%8D%E0%A6%B0%E0%A6%A6%E0%A7%80%E0%A6%AA_%E0%A6%9C%E0%A7%8D%E0%A6%AC%E0%A6%B2%E0%A7%87.mp3",
    cover_image_url: null,
    license_type: "Public Domain",
    source: "Wikimedia Commons",
    is_trending: true,
    play_count: 5,
    is_active: true,
  },
];
let seq = 0;

function getTrackJoinMeta(s: { music_track_id?: string | null }) {
  const t = s.music_track_id ? mockTracks.find((m) => m.id === s.music_track_id) : null;
  if (!t) return {};
  return {
    mt_title: t.title,
    mt_artist: t.artist,
    mt_language: t.language,
    mt_genre: t.genre,
    mt_mood: t.mood,
    mt_duration_seconds: t.duration_seconds,
    mt_audio_url: t.audio_url,
    mt_cover_image_url: t.cover_image_url,
    mt_license_type: t.license_type,
    mt_source: t.source,
    mt_is_trending: t.is_trending,
    mt_play_count: t.play_count,
  };
}

function getReactionMeta(statusId: string, viewerUserId?: string) {
  const reactors = statusReactions.get(statusId) ?? new Set<string>();
  return {
    reaction_count: reactors.size,
    reacted_by_me: viewerUserId ? reactors.has(viewerUserId) : false,
  };
}

vi.mock("../src/modules/conversations/conversations.service", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../src/modules/conversations/conversations.service")
  >();
  return {
    ...actual,
    assertConversationParticipant: vi.fn(async (convId: string, userId: string) => {
      if (!allowedParticipantConvs.has(`${convId}:${userId}`)) {
        const { AppError } = await import("../src/utils/app-error");
        throw new AppError("Not a participant of this conversation", 403, "FORBIDDEN");
      }
    }),
  };
});

vi.mock("../src/config/database", () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized.startsWith("SELECT id, email, name, username, is_active FROM users WHERE id = $1")) {
      const u = users.get(String(params[0]));
      return { rows: u ? [u] : [] };
    }

    if (normalized.startsWith("INSERT INTO rate_limit_counters")) {
      const key = String(params[0]);
      const resetTime = params[1] as Date;
      const existing = rateLimitCounters.get(key);
      if (!existing || existing.reset_time.getTime() <= Date.now()) {
        rateLimitCounters.set(key, { total_hits: 1, reset_time: resetTime });
      } else {
        existing.total_hits += 1;
      }
      return { rows: [rateLimitCounters.get(key)!] };
    }

    if (normalized.startsWith("INSERT INTO user_statuses ( user_id, type, text_content, background_color, visibility, expires_at, space_id )")) {
      seq += 1;
      const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
      const now = new Date();
      statuses.set(id, {
        id,
        user_id: String(params[0]),
        type: "text",
        text_content: String(params[1]),
        background_color: String(params[2]),
        image_public_id: null,
        image_url: null,
        image_mime_type: null,
        image_byte_size: null,
        image_data: null,
        visibility: "public",
        expires_at: null,
        created_at: now,
        deleted_at: null,
      });
      return { rows: [{ id }] };
    }

    if (normalized.startsWith("INSERT INTO user_statuses ( user_id, type, text_content, image_public_id, image_url, image_mime_type, image_byte_size, visibility, expires_at, space_id )")) {
      seq += 1;
      const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
      const now = new Date();
      statuses.set(id, {
        id,
        user_id: String(params[0]),
        type: "image",
        text_content: params[1] ? String(params[1]) : null,
        background_color: null,
        image_public_id: params[2] ? String(params[2]) : null,
        image_url: params[3] ? String(params[3]) : null,
        image_mime_type: String(params[4]),
        image_byte_size: Number(params[5]),
        image_data: null,
        visibility: "public",
        expires_at: null,
        created_at: now,
        deleted_at: null,
      });
      return { rows: [{ id }] };
    }

    if (normalized.includes("FROM music_tracks WHERE id = $1 AND is_active = TRUE")) {
      const t = mockTracks.find((m) => m.id === String(params[0]) && m.is_active);
      return { rows: t ? [t] : [] };
    }

    if (normalized.startsWith("SELECT COUNT(*)::text AS total FROM music_tracks")) {
      return { rows: [{ total: String(mockTracks.length) }] };
    }

    if (normalized.includes("FROM music_tracks WHERE")) {
      return { rows: mockTracks };
    }

    if (normalized.includes("SELECT ARRAY(SELECT DISTINCT genre FROM music_tracks")) {
      return { rows: [{ genres: ["Classic"], moods: ["Nostalgic"] }] };
    }

    if (normalized.startsWith("UPDATE music_tracks SET play_count = play_count + 1")) {
      return { rows: [] };
    }

    if (normalized.includes("FROM user_statuses s JOIN users u ON u.id = s.user_id") && normalized.includes("WHERE s.id = $1")) {
      const s = statuses.get(String(params[0]));
      if (!s || s.deleted_at) {
        return { rows: [] };
      }
      const u = users.get(s.user_id);
      if (!u || !u.is_active) return { rows: [] };
      const viewerId = params.length >= 2 ? String(params[1]) : undefined;
      return {
        rows: [
          {
            ...s,
            ...getTrackJoinMeta(s),
            author_name: u.name,
            author_username: u.username,
            author_avatar_url: u.avatar_url,
            ...getReactionMeta(s.id, viewerId),
          },
        ],
      };
    }

    if (normalized.startsWith("SELECT COUNT(*)::text AS total FROM user_statuses s")) {
      const hasUserFilter = normalized.includes("AND s.user_id = $1");
      const hasExcludeFilter = normalized.includes("AND s.user_id != $1");
      const hasTypeFilter = normalized.includes("AND s.type = $");
      const filterUserId = hasUserFilter ? String(params[0]) : null;
      const excludeUserId = hasExcludeFilter ? String(params[0]) : null;
      const filterType = hasTypeFilter
        ? String(params[hasUserFilter || hasExcludeFilter ? 1 : 0])
        : null;
      const active = Array.from(statuses.values()).filter(
        (s) =>
          !s.deleted_at &&
          (!filterUserId || s.user_id === filterUserId) &&
          (!excludeUserId || s.user_id !== excludeUserId) &&
          (!filterType || s.type === filterType)
      );
      return { rows: [{ total: String(active.length) }] };
    }

    if (normalized.includes("FROM user_statuses s JOIN users u ON u.id = s.user_id AND u.is_active = TRUE") && normalized.includes("ORDER BY s.created_at DESC")) {
      const hasUserFilter = normalized.includes("AND s.user_id = $1");
      const hasExcludeFilter = normalized.includes("AND s.user_id != $1");
      const hasTypeFilter = normalized.includes("AND s.type = $");
      const filterUserId = hasUserFilter ? String(params[0]) : null;
      const excludeUserId = hasExcludeFilter ? String(params[0]) : null;
      let idx = hasUserFilter || hasExcludeFilter ? 1 : 0;
      const filterType = hasTypeFilter ? String(params[idx++]) : null;
      const limitVal = Number(params[idx++] ?? 30);
      const offsetVal = Number(params[idx++] ?? 0);
      const viewerId =
        idx < params.length ? String(params[idx]) : undefined;
      const active = Array.from(statuses.values())
        .filter(
          (s) =>
            !s.deleted_at &&
            (!filterUserId || s.user_id === filterUserId) &&
            (!excludeUserId || s.user_id !== excludeUserId) &&
            (!filterType || s.type === filterType)
        )
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        .slice(offsetVal, offsetVal + limitVal)
        .map((s) => {
          const u = users.get(s.user_id)!;
          return {
            ...s,
            author_name: u.name,
            author_username: u.username,
            author_avatar_url: u.avatar_url,
            ...getReactionMeta(s.id, viewerId),
          };
        });
      return { rows: active };
    }

    if (normalized.includes("FROM user_statuses s JOIN users u ON u.id = s.user_id") && normalized.includes("WHERE s.user_id = $1 AND s.deleted_at IS NULL")) {
      const uid = String(params[0]);
      const mine = Array.from(statuses.values())
        .filter(
          (s) =>
            s.user_id === uid &&
            !s.deleted_at
        )
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        .map((s) => {
          const u = users.get(s.user_id)!;
          return {
            ...s,
            author_name: u.name,
            author_username: u.username,
            author_avatar_url: u.avatar_url,
            ...getReactionMeta(s.id, uid),
          };
        });
      return { rows: mine };
    }

    if (normalized.startsWith("SELECT s.type, s.image_url, s.image_mime_type FROM user_statuses s")) {
      const s = statuses.get(String(params[0]));
      if (!s || s.deleted_at) {
        return { rows: [] };
      }
      return { rows: [s] };
    }

    if (
      normalized.startsWith("SELECT id, user_id, image_public_id, video_public_id, audio_public_id, deleted_at FROM user_statuses WHERE id = $1") ||
      normalized.startsWith("SELECT id, user_id, image_public_id, video_public_id, video_preview_public_id, audio_public_id, deleted_at FROM user_statuses WHERE id = $1")
    ) {
      const s = statuses.get(String(params[0]));
      return { rows: s ? [s] : [] };
    }

    if (normalized.startsWith("UPDATE user_statuses SET deleted_at = NOW() WHERE id = $1 AND user_id = $2")) {
      const s = statuses.get(String(params[0]));
      if (s && s.user_id === String(params[1])) {
        s.deleted_at = new Date();
      }
      return { rows: [] };
    }

    if (normalized.startsWith("INSERT INTO status_reactions")) {
      const statusId = String(params[0]);
      const userId = String(params[1]);
      let set = statusReactions.get(statusId);
      if (!set) {
        set = new Set<string>();
        statusReactions.set(statusId, set);
      }
      set.add(userId);
      return { rows: [] };
    }

    if (normalized.startsWith("DELETE FROM status_reactions")) {
      const statusId = String(params[0]);
      const userId = String(params[1]);
      const set = statusReactions.get(statusId);
      const existed = set ? set.delete(userId) : false;
      return {
        rows: existed ? [{ id: `${statusId}:${userId}` }] : [],
        rowCount: existed ? 1 : 0,
      };
    }

    if (normalized.includes("AS reaction_count") && normalized.includes("FROM status_reactions WHERE status_id = $1")) {
      const statusId = String(params[0]);
      const userId = String(params[1]);
      return { rows: [getReactionMeta(statusId, userId)] };
    }

    if (normalized.startsWith("SELECT status_id, user_id FROM status_reactions WHERE status_id = ANY")) {
      const statusIds = (params[0] as string[]) ?? [];
      const userIds = new Set((params[1] as string[]) ?? []);
      const rows: Array<{ status_id: string; user_id: string }> = [];
      for (const sid of statusIds) {
        const set = statusReactions.get(sid);
        if (!set) continue;
        for (const uid of set) {
          if (userIds.has(uid)) {
            rows.push({ status_id: sid, user_id: uid });
          }
        }
      }
      return { rows };
    }

    if (normalized.startsWith("SELECT COUNT(*)::int AS used FROM user_statuses WHERE user_id = $1 AND type = 'video'")) {
      const uid = String(params[0]);
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      const used = Array.from(statuses.values()).filter(
        (s) => s.user_id === uid && s.type === "video" && s.created_at.getTime() >= cutoff
      ).length;
      return { rows: [{ used }] };
    }

    if (normalized.startsWith("SELECT id FROM users WHERE id = $1 FOR UPDATE")) {
      return { rows: [{ id: String(params[0]) }] };
    }

    if (normalized.includes("SELECT COUNT(*)::int AS count") && normalized.includes("FROM user_statuses") && normalized.includes("AT TIME ZONE 'Asia/Dhaka'")) {
      const uid = String(params[0]);
      const today = new Date().toISOString().split("T")[0];
      const count = Array.from(statuses.values()).filter(
        (s) => s.user_id === uid && !s.deleted_at && s.created_at.toISOString().split("T")[0] === today
      ).length;
      return { rows: [{ count }] };
    }

    if (normalized.startsWith("INSERT INTO user_statuses ( user_id, type, text_content, video_public_id,")) {
      seq += 1;
      const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
      const now = new Date();
      statuses.set(id, {
        id,
        user_id: String(params[0]),
        type: "video",
        text_content: params[1] ? String(params[1]) : null,
        background_color: null,
        image_public_id: null,
        image_url: null,
        image_mime_type: null,
        image_byte_size: null,
        image_data: null,
        video_public_id: String(params[2]),
        video_url: String(params[3]),
        video_mime_type: String(params[4]),
        video_byte_size: Number(params[5]),
        video_duration_seconds: Number(params[6]),
        video_width: Number(params[7]),
        video_height: Number(params[8]),
        visibility: "public",
        expires_at: null,
        created_at: now,
        deleted_at: null,
        music_track_id: params[9] ? String(params[9]) : null,
        music_start_seconds: params[10] !== null && params[10] !== undefined ? Number(params[10]) : null,
        music_end_seconds: params[11] !== null && params[11] !== undefined ? Number(params[11]) : null,
      });
      return { rows: [{ id }] };
    }

    if (normalized.startsWith("INSERT INTO user_statuses ( user_id, type, text_content, audio_public_id,")) {
      seq += 1;
      const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
      const now = new Date();
      statuses.set(id, {
        id,
        user_id: String(params[0]),
        type: "audio",
        text_content: params[1] ? String(params[1]) : null,
        background_color: null,
        image_public_id: null,
        image_url: null,
        image_mime_type: null,
        image_byte_size: null,
        image_data: null,
        audio_public_id: String(params[2]),
        audio_url: String(params[3]),
        audio_mime_type: String(params[4]),
        audio_byte_size: Number(params[5]),
        audio_duration_seconds: Number(params[6]),
        audio_waveform: params[7] ? JSON.parse(String(params[7])) : null,
        visibility: "public",
        expires_at: null,
        created_at: now,
        deleted_at: null,
      });
      return { rows: [{ id }] };
    }

    return { rows: [] };
  }),
  withTransaction: vi.fn(async (cb: (client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>) => {
    const dbMod = await import("../src/config/database");
    return cb({ query: dbMod.query as unknown as (sql: string, params?: unknown[]) => Promise<unknown> });
  }),
}));

vi.mock("../src/config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config")>();
  return {
    ...actual,
    default: {
      ...actual.default,
      cloudinary: {
        cloudName: "demo-cloud",
        apiKey: "demo-key",
        apiSecret: "demo-secret",
      },
    },
    config: {
      ...actual.config,
      cloudinary: {
        cloudName: "demo-cloud",
        apiKey: "demo-key",
        apiSecret: "demo-secret",
      },
    },
  };
});

vi.mock("../src/modules/messages/cloudinary.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/modules/messages/cloudinary.service")>();
  return {
    ...actual,
    isCloudinaryConfigured: () => false,
    deleteCloudinaryAsset: vi.fn(async () => {}),
  };
});

import { createApp } from "../src/app";
import { messageBatcher } from "../src/modules/messages/message-batcher";

const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";

describe("Callink Status API (unit)", () => {
  const app = createApp();
  let aliceToken = "";
  let bobToken = "";

  beforeEach(() => {
    messageBatcher.resetForTests();
    users.clear();
    statuses.clear();
    statusReactions.clear();
    rateLimitCounters.clear();
    allowedParticipantConvs.clear();
    seq = 0;

    users.set(ALICE_ID, {
      id: ALICE_ID,
      name: "Alice",
      email: "alice@example.com",
      username: "alice",
      avatar_url: null,
      bio: "",
      last_seen: new Date(),
      created_at: new Date(),
      is_active: true,
    });
    users.set(BOB_ID, {
      id: BOB_ID,
      name: "Bob",
      email: "bob@example.com",
      username: "bob",
      avatar_url: null,
      bio: "",
      last_seen: new Date(),
      created_at: new Date(),
      is_active: true,
    });

    aliceToken = signAuthToken({
      sub: ALICE_ID,
      email: "alice@example.com",
    });
    bobToken = signAuthToken({
      sub: BOB_ID,
      email: "bob@example.com",
    });
  });

  it("requires authentication on all status endpoints", async () => {
    const res = await request(app).get("/api/statuses");
    expect(res.status).toBe(401);
  });

  it("creates, retrieves publicly, and deletes own text status while blocking other users from deleting it", async () => {
    const createRes = await request(app)
      .post("/api/statuses")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ textContent: "Hello Callink!", backgroundColor: "#1f2c34" });

    expect(createRes.status).toBe(201);
    expect(createRes.body.data.type).toBe("text");
    expect(createRes.body.data.visibility).toBe("public");
    expect(createRes.body.data.textContent).toBe("Hello Callink!");
    expect(createRes.body.data.expiresAt).toBeNull();

    const statusId = createRes.body.data.id as string;

    // Another authenticated user (Bob) can view public statuses
    const feedRes = await request(app)
      .get("/api/statuses")
      .set("Authorization", `Bearer ${bobToken}`);
    expect(feedRes.status).toBe(200);
    expect(feedRes.body.data).toHaveLength(1);
    expect(feedRes.body.data[0].id).toBe(statusId);

    // Bob cannot delete Alice's status
    const forbiddenDel = await request(app)
      .delete(`/api/statuses/${statusId}`)
      .set("Authorization", `Bearer ${bobToken}`);
    expect(forbiddenDel.status).toBe(403);

    // Alice can list her own statuses and delete hers
    const mineRes = await request(app)
      .get("/api/statuses/me")
      .set("Authorization", `Bearer ${aliceToken}`);
    expect(mineRes.status).toBe(200);
    expect(mineRes.body.data).toHaveLength(1);

    const delRes = await request(app)
      .delete(`/api/statuses/${statusId}`)
      .set("Authorization", `Bearer ${aliceToken}`);
    expect(delRes.status).toBe(200);
    expect(delRes.body.data.deleted).toBe(true);

    const afterDel = await request(app)
      .get(`/api/statuses/${statusId}`)
      .set("Authorization", `Bearer ${bobToken}`);
    expect(afterDel.status).toBe(404);
  });

  it("removes Day/Story endpoints and keeps statuses with past expires_at accessible", async () => {
    const daySummaryRes = await request(app)
      .get("/api/statuses/days/summary")
      .set("Authorization", `Bearer ${aliceToken}`);
    expect(daySummaryRes.status).toBe(404);

    const legacyId = "00000000-0000-4000-8000-999999999999";
    statuses.set(legacyId, {
      id: legacyId,
      user_id: ALICE_ID,
      type: "text",
      text_content: "Legacy status with past expires_at",
      background_color: "#1f2c34",
      image_public_id: null,
      image_url: null,
      image_mime_type: null,
      image_byte_size: null,
      image_data: null,
      visibility: "public",
      expires_at: new Date(Date.now() - 86_400_000),
      created_at: new Date(Date.now() - 2 * 86_400_000),
      deleted_at: null,
    });

    const dayViewRes = await request(app)
      .post(`/api/statuses/${legacyId}/view`)
      .set("Authorization", `Bearer ${bobToken}`);
    expect(dayViewRes.status).toBe(404);

    const feedRes = await request(app)
      .get("/api/statuses")
      .set("Authorization", `Bearer ${bobToken}`);
    expect(feedRes.status).toBe(200);
    expect(feedRes.body.data.some((s: { id: string }) => s.id === legacyId)).toBe(true);

    const byIdRes = await request(app)
      .get(`/api/statuses/${legacyId}`)
      .set("Authorization", `Bearer ${bobToken}`);
    expect(byIdRes.status).toBe(200);
    expect(byIdRes.body.data.id).toBe(legacyId);
  });

  it("creates and serves image status and rejects unsupported image MIME types", async () => {
    const badMime = await request(app)
      .post("/api/statuses/image?fileName=bad.svg")
      .set("Authorization", `Bearer ${aliceToken}`)
      .set("Content-Type", "image/svg+xml")
      .send(Buffer.from("<svg></svg>"));
    expect(badMime.status).toBe(400);

    const pngBytes = await sharp({
      create: { width: 16, height: 16, channels: 4, background: { r: 255, g: 100, b: 50, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const uploadRes = await request(app)
      .post("/api/statuses/image?fileName=photo.png&caption=Sunset")
      .set("Authorization", `Bearer ${aliceToken}`)
      .set("Content-Type", "image/png")
      .send(pngBytes);

    expect(uploadRes.status).toBe(201);
    expect(uploadRes.body.data.type).toBe("image");
    expect(uploadRes.body.data.visibility).toBe("public");
    expect(uploadRes.body.data.textContent).toBe("Sunset");
    expect(uploadRes.body.data.imageMimeType).toBe("image/webp");

    const statusId = uploadRes.body.data.id as string;
    const imgRes = await request(app)
      .get(`/api/statuses/${statusId}/image`)
      .set("Authorization", `Bearer ${bobToken}`);
    expect(imgRes.status).toBe(302);
    expect(imgRes.headers.location).toBeDefined();
  });

  it("converts JPEG, PNG, and WebP to lossless WebP with .webp extension and rejects >4MB images", async () => {
    const b2 = await import("../src/services/b2");
    const uploadSpy = vi.spyOn(b2, "uploadImage").mockImplementation(async (input) => ({
      key: `${input.folder}/mock-${input.fileName}`,
      url: `https://s3.eu-central-003.backblazeb2.com/qmeet-media/${input.folder}/mock-${input.fileName}`,
      sizeBytes: input.body.length,
      contentType: input.contentType,
    }));

    try {
      // JPEG without caption -> lossless WebP
      uploadSpy.mockClear();
      const jpegBytes = await sharp({
        create: { width: 40, height: 30, channels: 3, background: { r: 10, g: 20, b: 30 } },
      })
        .jpeg()
        .toBuffer();
      const jpegRes = await request(app)
        .post("/api/statuses/image?fileName=highres.jpg")
        .set("Authorization", `Bearer ${aliceToken}`)
        .set("Content-Type", "image/jpeg")
        .send(jpegBytes);
      expect(jpegRes.status).toBe(201);
      expect(jpegRes.body.data.textContent).toBeNull();
      expect(jpegRes.body.data.imageMimeType).toBe("image/webp");
      expect(uploadSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          contentType: "image/webp",
          fileName: "highres.webp",
        })
      );
      const jpegOutMeta = await sharp(uploadSpy.mock.calls[0][0].body).metadata();
      expect(jpegOutMeta.format).toBe("webp");
      expect(jpegOutMeta.width).toBe(40);
      expect(jpegOutMeta.height).toBe(30);

      // PNG preserves transparency & dimensions as lossless WebP
      uploadSpy.mockClear();
      const pngBytes = await sharp({
        create: { width: 24, height: 24, channels: 4, background: { r: 0, g: 128, b: 255, alpha: 0.5 } },
      })
        .png()
        .toBuffer();
      const pngRes = await request(app)
        .post("/api/statuses/image?fileName=alpha.png")
        .set("Authorization", `Bearer ${aliceToken}`)
        .set("Content-Type", "image/png")
        .send(pngBytes);
      expect(pngRes.status).toBe(201);
      expect(pngRes.body.data.imageMimeType).toBe("image/webp");
      const pngOutMeta = await sharp(uploadSpy.mock.calls[0][0].body).metadata();
      expect(pngOutMeta.format).toBe("webp");
      expect(pngOutMeta.hasAlpha).toBe(true);
      expect(pngOutMeta.width).toBe(24);
      expect(pngOutMeta.height).toBe(24);

      // WebP remains WebP with original dimensions
      uploadSpy.mockClear();
      const webpBytes = await sharp({
        create: { width: 20, height: 20, channels: 4, background: { r: 50, g: 60, b: 70, alpha: 1 } },
      })
        .webp({ lossless: true })
        .toBuffer();
      const webpRes = await request(app)
        .post("/api/statuses/image?fileName=pic.webp")
        .set("Authorization", `Bearer ${aliceToken}`)
        .set("Content-Type", "image/webp")
        .send(webpBytes);
      expect(webpRes.status).toBe(201);
      expect(webpRes.body.data.imageMimeType).toBe("image/webp");

      // Oversized (> 4 MB) rejected
      const oversized = Buffer.alloc(4 * 1024 * 1024 + 10, 1);
      const overRes = await request(app)
        .post("/api/statuses/image?fileName=huge.jpg")
        .set("Authorization", `Bearer ${aliceToken}`)
        .set("Content-Type", "image/jpeg")
        .send(oversized);
      expect(overRes.status).toBe(413);
    } finally {
      uploadSpy.mockRestore();
    }
  });

  it("enforces the 500-character limit on text status posts", async () => {
    const exact500 = "a".repeat(500);
    const okRes = await request(app)
      .post("/api/statuses")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ textContent: exact500 });
    expect(okRes.status).toBe(201);

    const over500 = "a".repeat(501);
    const errRes = await request(app)
      .post("/api/statuses")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ textContent: over500 });
    expect(errRes.status).toBe(400);
    expect(JSON.stringify(errRes.body)).toContain(
      "Text Status cannot exceed 500 characters"
    );
  });

  it("enforces ownership and participant permissions when sharing public statuses", async () => {
    const createRes = await request(app)
      .post("/api/statuses")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ textContent: "Public update from Alice" });
    expect(createRes.status).toBe(201);
    const statusId = createRes.body.data.id as string;

    const conv1 = "00000000-0000-4000-8000-000000000101";
    const conv2 = "00000000-0000-4000-8000-000000000102";
    const forbiddenConv = "00000000-0000-4000-8000-000000000103";
    allowedParticipantConvs.add(`${conv1}:${ALICE_ID}`);
    allowedParticipantConvs.add(`${conv1}:${BOB_ID}`);
    allowedParticipantConvs.add(`${conv2}:${BOB_ID}`);

    // Author can also share their own public status to their conversations
    const selfShare = await request(app)
      .post(`/api/statuses/${statusId}/share`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ conversationIds: [conv1] });
    expect(selfShare.status).toBe(200);
    expect(selfShare.body.data.status.id).toBe(statusId);
    expect(selfShare.body.data.status.author.id).toBe(ALICE_ID);
    expect(selfShare.body.data.conversationIds).toEqual([conv1]);

    // Non-participant conversation is rejected
    const notParticipantShare = await request(app)
      .post(`/api/statuses/${statusId}/share`)
      .set("Authorization", `Bearer ${bobToken}`)
      .send({ conversationIds: [forbiddenConv] });
    expect(notParticipantShare.status).toBe(403);

    // Bob can share Alice's public status to conversations he belongs to
    const okShare = await request(app)
      .post(`/api/statuses/${statusId}/share`)
      .set("Authorization", `Bearer ${bobToken}`)
      .send({ conversationIds: [conv1, conv2, conv1] });
    expect(okShare.status).toBe(200);
    expect(okShare.body.data.status.id).toBe(statusId);
    expect(okShare.body.data.status.author.id).toBe(ALICE_ID);
    expect(okShare.body.data.conversationIds).toEqual([conv1, conv2]);
  });

  it("supports love reactions with toggle, duplicate prevention, and multi-user counts", async () => {
    const createRes = await request(app)
      .post("/api/statuses")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ textContent: "Love reaction test" });
    expect(createRes.status).toBe(201);
    const statusId = createRes.body.data.id as string;
    expect(createRes.body.data.reactionCount).toBe(0);
    expect(createRes.body.data.reactedByMe).toBe(false);

    // Alice likes her own status
    const aliceLike = await request(app)
      .post(`/api/statuses/${statusId}/reaction`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ reacted: true });
    expect(aliceLike.status).toBe(200);
    expect(aliceLike.body.data).toEqual({
      statusId,
      reactionCount: 1,
      reactedByMe: true,
    });

    // Duplicate like from Alice does not increment count
    const aliceDup = await request(app)
      .post(`/api/statuses/${statusId}/reaction`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ reacted: true });
    expect(aliceDup.status).toBe(200);
    expect(aliceDup.body.data.reactionCount).toBe(1);
    expect(aliceDup.body.data.reactedByMe).toBe(true);

    // Bob also likes Alice's status -> count is 2
    const bobLike = await request(app)
      .post(`/api/statuses/${statusId}/reaction`)
      .set("Authorization", `Bearer ${bobToken}`)
      .send({});
    expect(bobLike.status).toBe(200);
    expect(bobLike.body.data).toEqual({
      statusId,
      reactionCount: 2,
      reactedByMe: true,
    });

    // Feed reflects persisted count and viewer-specific reactedByMe
    const feedForBob = await request(app)
      .get("/api/statuses")
      .set("Authorization", `Bearer ${bobToken}`);
    expect(feedForBob.status).toBe(200);
    expect(feedForBob.body.data[0].reactionCount).toBe(2);
    expect(feedForBob.body.data[0].reactedByMe).toBe(true);

    // Alice unlikes -> count drops to 1, Alice sees reactedByMe: false
    const aliceUnlike = await request(app)
      .post(`/api/statuses/${statusId}/reaction`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ reacted: false });
    expect(aliceUnlike.status).toBe(200);
    expect(aliceUnlike.body.data).toEqual({
      statusId,
      reactionCount: 1,
      reactedByMe: false,
    });
  });

  it("excludes own statuses in Discover (excludeMine=true) and shows only own in My Status", async () => {
    const alicePost = await request(app)
      .post("/api/statuses")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ textContent: "Alice post" });
    expect(alicePost.status).toBe(201);

    const bobPost = await request(app)
      .post("/api/statuses")
      .set("Authorization", `Bearer ${bobToken}`)
      .send({ textContent: "Bob post" });
    expect(bobPost.status).toBe(201);

    // Discover for Alice -> only Bob's post
    const aliceDiscover = await request(app)
      .get("/api/statuses?excludeMine=true")
      .set("Authorization", `Bearer ${aliceToken}`);
    expect(aliceDiscover.status).toBe(200);
    expect(aliceDiscover.body.data).toHaveLength(1);
    expect(aliceDiscover.body.data[0].userId).toBe(BOB_ID);

    // My Status for Alice -> only Alice's post
    const aliceMine = await request(app)
      .get(`/api/statuses?userId=${ALICE_ID}`)
      .set("Authorization", `Bearer ${aliceToken}`);
    expect(aliceMine.status).toBe(200);
    expect(aliceMine.body.data).toHaveLength(1);
    expect(aliceMine.body.data[0].userId).toBe(ALICE_ID);
  });

  it("returns 404 for removed /api/music endpoint and creates text statuses without music metadata", async () => {
    const musicRes = await request(app)
      .get("/api/music?language=Bangla&trending=true")
      .set("Authorization", `Bearer ${aliceToken}`);
    expect(musicRes.status).toBe(404);

    const okRes = await request(app)
      .post("/api/statuses")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        textContent: "Evening vibes",
      });
    expect(okRes.status).toBe(201);
    expect(okRes.body.data.music).toBeUndefined();
  });

  it("authorizes direct video uploads, rejects >15MB or >60s videos, and enforces 3-post daily limit", async () => {
    const tooBig = await request(app)
      .post("/api/statuses/video/authorize")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        fileName: "huge.mp4",
        mimeType: "video/mp4",
        byteSize: 15 * 1024 * 1024 + 1,
        durationSeconds: 45,
      });
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.error.message).toContain("15 MB");

    const tooLong = await request(app)
      .post("/api/statuses/video/authorize")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        fileName: "long.mp4",
        mimeType: "video/mp4",
        byteSize: 5_000_000,
        durationSeconds: 61,
      });
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.error.message).toContain("60 seconds");

    const sampleAuth = await request(app)
      .post("/api/statuses/video/authorize")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        fileName: "sample.mp4",
        mimeType: "video/mp4",
        byteSize: 4_000_000,
        durationSeconds: 60,
      });
    expect(sampleAuth.status).toBe(200);

    const directTooLong = await request(app)
      .post("/api/statuses/video")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        uploadToken: sampleAuth.body.data.uploadToken,
        publicId: `qmeet/statuses/${ALICE_ID}/${sampleAuth.body.data.publicId}`,
        secureUrl: sampleAuth.body.data.publicUrl,
        bytes: 5_000_000,
        durationSeconds: 61,
        width: 1080,
        height: 1920,
        mimeType: "video/mp4",
      });
    expect(directTooLong.status).toBe(400);
    expect(directTooLong.body.error.message).toContain("60 seconds");

    const directTooBig = await request(app)
      .post("/api/statuses/video")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        uploadToken: sampleAuth.body.data.uploadToken,
        publicId: `qmeet/statuses/${ALICE_ID}/${sampleAuth.body.data.publicId}`,
        secureUrl: sampleAuth.body.data.publicUrl,
        bytes: 15 * 1024 * 1024 + 1,
        durationSeconds: 60,
        width: 1080,
        height: 1920,
        mimeType: "video/mp4",
      });
    expect(directTooBig.status).toBe(400);
    expect(directTooBig.body.error.message).toContain("15 MB");

    // Daily limit of 3 posts - only 3 videos can be created (up to 60s)
    rateLimitCounters.clear();
    for (let i = 1; i <= 3; i += 1) {
      const authRes = await request(app)
        .post("/api/statuses/video/authorize")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({
          fileName: `clip-${i}.mp4`,
          mimeType: "video/mp4",
          byteSize: 4_000_000,
          durationSeconds: 60,
        });
      expect(authRes.status).toBe(200);
      const { uploadToken, folder, publicId, publicUrl } = authRes.body.data;

      const createRes = await request(app)
        .post("/api/statuses/video")
        .set("Authorization", `Bearer ${aliceToken}`)
        .send({
          uploadToken,
          publicId: `qmeet/statuses/${ALICE_ID}/${publicId}`,
          secureUrl: publicUrl,
          bytes: 4_000_000,
          durationSeconds: 60,
          width: 1080,
          height: 1920,
          mimeType: "video/mp4",
          caption: `Clip ${i}`,
        });
      expect(createRes.status).toBe(201);
      expect(createRes.body.data.type).toBe("video");
      expect(createRes.body.data.videoWidth).toBe(1080);
      expect(createRes.body.data.videoHeight).toBe(1920);
    }

    // 4th video should hit daily limit
    const fourthAuth = await request(app)
      .post("/api/statuses/video/authorize")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        fileName: "clip-4.mp4",
        mimeType: "video/mp4",
        byteSize: 4_000_000,
        durationSeconds: 25,
      });
    expect(fourthAuth.status).toBe(200);
    const { uploadToken, publicId, publicUrl } = fourthAuth.body.data;
    const fourthCreate = await request(app)
      .post("/api/statuses/video")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        uploadToken,
        publicId: `qmeet/statuses/${ALICE_ID}/${publicId}`,
        secureUrl: publicUrl,
        bytes: 4_000_000,
        durationSeconds: 25,
        width: 1080,
        height: 1920,
        mimeType: "video/mp4",
        caption: "Clip 4",
      });
    expect(fourthCreate.status).toBe(429);
    expect(JSON.stringify(fourthCreate.body)).toContain(
      "DAILY_POST_LIMIT_REACHED"
    );
  });

  it("authorizes and creates audio posts with MIME/extension/size/duration validation, waveform metadata, reactions, share, type filtering, and deletion", async () => {
    const badMime = await request(app)
      .post("/api/statuses/audio/authorize")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        fileName: "malware.exe",
        mimeType: "application/x-msdownload",
        byteSize: 1024,
        durationSeconds: 10,
      });
    expect(badMime.status).toBe(400);

    const badExt = await request(app)
      .post("/api/statuses/audio/authorize")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        fileName: "spoofed.html",
        mimeType: "audio/mpeg",
        byteSize: 1024,
        durationSeconds: 10,
      });
    expect(badExt.status).toBe(400);

    const tooLarge = await request(app)
      .post("/api/statuses/audio/authorize")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        fileName: "huge.mp3",
        mimeType: "audio/mpeg",
        byteSize: 30 * 1024 * 1024,
        durationSeconds: 60,
      });
    expect(tooLarge.status).toBe(400);

    const tooLong = await request(app)
      .post("/api/statuses/audio/authorize")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        fileName: "long.mp3",
        mimeType: "audio/mpeg",
        byteSize: 2 * 1024 * 1024,
        durationSeconds: 181,
      });
    expect(tooLong.status).toBe(400);

    const authRes = await request(app)
      .post("/api/statuses/audio/authorize")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        fileName: "voice-memo.m4a",
        mimeType: "audio/mp4",
        byteSize: 524_288,
        durationSeconds: 24.5,
      });
    expect(authRes.status).toBe(200);
    const { uploadToken, folder, publicId, publicUrl } = authRes.body.data;

    // Bob cannot use Alice's uploadToken
    const crossUser = await request(app)
      .post("/api/statuses/audio")
      .set("Authorization", `Bearer ${bobToken}`)
      .send({
        uploadToken,
        publicId: `qmeet/statuses/${ALICE_ID}/${publicId}`,
        secureUrl: publicUrl,
        bytes: 524_288,
        durationSeconds: 24.5,
        mimeType: "audio/mp4",
        fileName: "voice-memo.m4a",
      });
    expect(crossUser.status).toBe(400);

    const waveform = [0.15, 0.42, 0.88, 0.64, 0.31, 0.72, 0.5, 0.2];
    const createRes = await request(app)
      .post("/api/statuses/audio")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({
        uploadToken,
        publicId: `qmeet/statuses/${ALICE_ID}/${publicId}`,
        secureUrl: publicUrl,
        bytes: 524_288,
        durationSeconds: 24.5,
        mimeType: "audio/mp4",
        fileName: "voice-memo.m4a",
        caption: "Morning reflection audio",
        waveform,
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.type).toBe("audio");
    expect(createRes.body.data.audioUrl).toContain(publicId);
    expect(createRes.body.data.audioMimeType).toBe("audio/mp4");
    expect(createRes.body.data.audioDurationSeconds).toBe(24.5);
    expect(createRes.body.data.audioWaveform).toEqual(waveform);
    expect(createRes.body.data.textContent).toBe("Morning reflection audio");

    const audioId = createRes.body.data.id as string;

    // Filter /statuses?type=audio returns the audio post
    const listRes = await request(app)
      .get("/api/statuses?type=audio")
      .set("Authorization", `Bearer ${bobToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data).toHaveLength(1);
    expect(listRes.body.data[0].id).toBe(audioId);

    // Love reaction works on audio posts
    const likeRes = await request(app)
      .post(`/api/statuses/${audioId}/reaction`)
      .set("Authorization", `Bearer ${bobToken}`)
      .send({ reacted: true });
    expect(likeRes.status).toBe(200);
    expect(likeRes.body.data.reactionCount).toBe(1);

    // Non-owner cannot delete; owner can delete
    const forbidDel = await request(app)
      .delete(`/api/statuses/${audioId}`)
      .set("Authorization", `Bearer ${bobToken}`);
    expect(forbidDel.status).toBe(403);

    const okDel = await request(app)
      .delete(`/api/statuses/${audioId}`)
      .set("Authorization", `Bearer ${aliceToken}`);
    expect(okDel.status).toBe(200);
  });
});
