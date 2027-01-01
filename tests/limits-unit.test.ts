import { beforeEach, describe, expect, it, vi } from "vitest";

interface PostRow {
  id: string;
  user_id: string;
  type: "text" | "image" | "video";
  text_content?: string | null;
  deleted_at?: Date | null;
  created_at: Date;
}

const state = {
  now: new Date("2026-12-16T10:00:00.000Z"), // 16:00 Asia/Dhaka
  posts: [] as PostRow[],
  editQuotaByUser: new Map<string, { date: string | null; count: number }>(),
  users: new Set<string>(["user-1", "user-2", "user-3"]),
  recentPostTimestamps: new Map<string, Date[]>(),
  locks: new Map<string, Promise<void>>(),
};

function toDhakaDateString(d: Date): string {
  // Asia/Dhaka is UTC+6
  const dhakaMs = d.getTime() + 6 * 60 * 60 * 1000;
  return new Date(dhakaMs).toISOString().slice(0, 10);
}

async function acquireLock(key: string): Promise<() => void> {
  while (state.locks.has(key)) {
    await state.locks.get(key);
  }
  let release!: () => void;
  const p = new Promise<void>((resolve) => {
    release = resolve;
  });
  state.locks.set(key, p);
  return () => {
    state.locks.delete(key);
    release();
  };
}

async function executeSql(sql: string, params: unknown[] = []) {
  const normalized = sql.replace(/\s+/g, " ").trim();

  if (normalized.startsWith("SELECT id, post_edit_date::text AS post_edit_date")) {
    const userId = params[0] as string;
    const todayDhaka = toDhakaDateString(state.now);
    const entry = state.editQuotaByUser.get(userId) ?? { date: null, count: 0 };
    return {
      rows: [
        {
          id: userId,
          post_edit_date: entry.date,
          post_edit_count: entry.count,
          today_dhaka: todayDhaka,
        },
      ],
      rowCount: 1,
    };
  }

  if (normalized.startsWith("SELECT id, user_id, type, deleted_at")) {
    const statusId = params[0] as string;
    const post = state.posts.find((p) => p.id === statusId);
    return {
      rows: post
        ? [
            {
              id: post.id,
              user_id: post.user_id,
              type: post.type,
              deleted_at: post.deleted_at ?? null,
              is_active_status: true,
            },
          ]
        : [],
      rowCount: post ? 1 : 0,
    };
  }

  if (normalized.startsWith("UPDATE user_statuses SET text_content = $1")) {
    const nextText = params[0] as string | null;
    const statusId = params[1] as string;
    const userId = params[2] as string;
    const post = state.posts.find(
      (p) => p.id === statusId && p.user_id === userId && !p.deleted_at
    );
    if (post) post.text_content = nextText;
    return { rows: [], rowCount: post ? 1 : 0 };
  }

  if (normalized.startsWith("UPDATE users SET post_edit_date = ($2)::date")) {
    const userId = params[0] as string;
    const todayDhaka = params[1] as string;
    const prev = state.editQuotaByUser.get(userId) ?? { date: null, count: 0 };
    const nextCount = prev.date === todayDhaka ? prev.count + 1 : 1;
    state.editQuotaByUser.set(userId, { date: todayDhaka, count: nextCount });
    return {
      rows: [{ post_edit_date: todayDhaka, post_edit_count: nextCount }],
      rowCount: 1,
    };
  }

  if (
    normalized.startsWith("SELECT id, user_id, image_public_id, video_public_id, deleted_at FROM user_statuses") ||
    normalized.startsWith("SELECT id, user_id, image_public_id, video_public_id, audio_public_id, deleted_at FROM user_statuses") ||
    normalized.startsWith("SELECT id, user_id, image_public_id, video_public_id, video_preview_public_id, audio_public_id, deleted_at FROM user_statuses")
  ) {
    const statusId = params[0] as string;
    const post = state.posts.find((p) => p.id === statusId);
    return {
      rows: post
        ? [
            {
              id: post.id,
              user_id: post.user_id,
              image_public_id: null,
              video_public_id: null,
              audio_public_id: null,
              deleted_at: post.deleted_at ?? null,
            },
          ]
        : [],
      rowCount: post ? 1 : 0,
    };
  }

  if (normalized.startsWith("UPDATE user_statuses SET deleted_at = NOW()")) {
    const statusId = params[0] as string;
    const userId = params[1] as string;
    const post = state.posts.find((p) => p.id === statusId && p.user_id === userId);
    if (post) post.deleted_at = new Date(state.now.getTime());
    return { rows: [], rowCount: post ? 1 : 0 };
  }

  if (
    normalized.startsWith("SELECT id, NOW() AS db_now, recent_post_timestamps FROM users WHERE id = $1 FOR UPDATE") ||
    normalized.startsWith("SELECT id, recent_post_timestamps FROM users WHERE id = $1 FOR UPDATE") ||
    normalized.startsWith("SELECT id FROM users WHERE id = $1 FOR UPDATE")
  ) {
    const userId = params[0] as string;
    return {
      rows: [
        {
          id: userId,
          db_now: state.now,
          recent_post_timestamps: state.recentPostTimestamps.get(userId) ?? [],
        },
      ],
      rowCount: 1,
    };
  }

  if (normalized.startsWith("UPDATE users SET recent_post_timestamps")) {
    const userId = params[0] as string;
    const cutoffMs = state.now.getTime() - 24 * 60 * 60 * 1000;
    const prev = state.recentPostTimestamps.get(userId) ?? [];
    const pruned = prev.filter((d) => d.getTime() > cutoffMs);
    pruned.push(new Date(state.now.getTime()));
    state.recentPostTimestamps.set(userId, pruned);
    return { rows: [], rowCount: 1 };
  }

  if (
    normalized.includes("FROM users WHERE id = ANY($1") &&
    normalized.includes("FOR UPDATE")
  ) {
    const ids = params[0] as string[];
    return {
      rows: ids.map((id) => ({ id, is_active: true })),
      rowCount: ids.length,
    };
  }

  if (normalized.startsWith("SELECT COUNT(*)::int AS count")) {
    const userId = params[0] as string;
    const cutoffMs = state.now.getTime() - 24 * 60 * 60 * 1000;
    const recent = state.posts.filter(
      (p) => p.user_id === userId && p.created_at.getTime() > cutoffMs
    );
    const oldest = recent.reduce<Date | null>(
      (min, p) => (!min || p.created_at < min ? p.created_at : min),
      null
    );
    return {
      rows: [{ count: recent.length, oldest_created_at: oldest }],
      rowCount: 1,
    };
  }

  if (normalized.startsWith("INSERT INTO user_statuses")) {
    const userId = params[0] as string;
    const type = normalized.includes("'text'")
      ? "text"
      : normalized.includes("'image'")
        ? "image"
        : "video";
    const id = `post-${state.posts.length + 1}`;
    state.posts.push({
      id,
      user_id: userId,
      type,
      text_content: "hello",
      deleted_at: null,
      created_at: new Date(state.now.getTime()),
    });
    return { rows: [{ id }], rowCount: 1 };
  }

  if (normalized.startsWith("DELETE FROM user_statuses WHERE id = $1 AND user_id = $2")) {
    const id = params[0] as string;
    const userId = params[1] as string;
    const idx = state.posts.findIndex((p) => p.id === id && p.user_id === userId);
    if (idx !== -1) {
      state.posts.splice(idx, 1);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }

  if (normalized.includes("FROM user_statuses s")) {
    const id = params.find((p) => typeof p === "string" && p.startsWith("post-")) as string;
    const post = state.posts.find((p) => p.id === id);
    return {
      rows: post
        ? [
            {
              id: post.id,
              user_id: post.user_id,
              type: post.type,
              text_content: post.text_content ?? null,
              background_color: "#111",
              image_mime_type: null,
              image_url: null,
              video_url: null,
              video_mime_type: null,
              video_duration_seconds: null,
              video_width: null,
              video_height: null,
              visibility: "public",
              created_at: post.created_at,
              updated_at: post.created_at,
              expires_at: null,
              author_username: "user1",
              author_display_name: "User 1",
              author_avatar_url: null,
              author_verified: false,
              author_verified_until: null,
              love_count: 0,
              liked_by_me: false,
              comment_count: 0,
            },
          ]
        : [],
      rowCount: post ? 1 : 0,
    };
  }

  return { rows: [], rowCount: 0 };
}

vi.mock("../src/config/database", () => ({
  query: vi.fn((sql: string, params?: unknown[]) => executeSql(sql, params)),
  withTransaction: vi.fn(async (fn: (client: { query: typeof executeSql }) => Promise<unknown>) => {
    const release = await acquireLock("tx");
    try {
      return await fn({ query: executeSql });
    } finally {
      release();
    }
  }),
}));

vi.mock("../src/sockets/io", () => ({
  getSocketIO: () => null,
}));

vi.mock("../src/config", () => ({
  config: {
    cloudinary: { cloudName: "" },
    jwt: { accessSecret: "test-secret" },
  },
}));

vi.mock("../src/utils/webp-lossless", () => ({
  convertToLosslessWebp: vi.fn(async (buf: Buffer) => ({
    buffer: buf,
    mimeType: "image/webp",
    byteSize: buf.length,
    width: 1,
    height: 1,
  })),
}));

vi.mock("../src/services/b2", () => ({
  isB2Configured: () => true,
  deleteFile: vi.fn(async () => ({ deleted: true })),
  uploadImage: vi.fn(() => ({
    key: "qmeet/statuses/user-1/img.png",
    url: "https://s3.eu-central-003.backblazeb2.com/qmeet-media/qmeet/statuses/user-1/img.png",
    sizeBytes: 100,
    contentType: "image/png",
    bucket: "qmeet-media",
  })),
}));

import {
  createImageStatus,
  createTextStatus,
  deleteOwnStatus,
  editOwnStatusCaption,
} from "../src/modules/statuses/statuses.service";

describe("Rolling 24-Hour Post Limit (max 10 per rolling 24 hours)", () => {
  beforeEach(() => {
    state.now = new Date("2026-12-16T10:00:00.000Z"); // 16:00 Asia/Dhaka
    state.posts = [];
    state.recentPostTimestamps.clear();
  });

  it("allows 10 posts across mixed types and rejects the 11th with exact message", async () => {
    await createImageStatus("user-1", {
      fileBuffer: Buffer.from("img"),
      fileName: "img-0.png",
      mimeType: "image/png",
      caption: "Image caption 0",
    });
    for (let i = 1; i <= 9; i++) {
      await createTextStatus("user-1", { textContent: `Text ${i}` });
    }

    await expect(
      createTextStatus("user-1", { textContent: "11th post" })
    ).rejects.toMatchObject({
      message: "Daily posting limit of 10 posts reached. You can post again tomorrow.",
      statusCode: 429,
      code: "DAILY_POST_LIMIT_REACHED",
    });
  });

  it("enforces a rolling 24-hour window (stays blocked across midnight until 24h elapse, then frees slots)", async () => {
    for (let i = 0; i < 10; i++) {
      await createTextStatus("user-1", { textContent: `Post ${i}` });
    }
    await expect(
      createTextStatus("user-1", { textContent: "11th" })
    ).rejects.toMatchObject({
      message: "Daily posting limit of 10 posts reached. You can post again tomorrow.",
      statusCode: 429,
    });

    // Advance to 18:01 UTC = 00:01 Asia/Dhaka next day (only 8h1m elapsed): still blocked!
    state.now = new Date("2026-12-16T18:01:00.000Z");
    await expect(
      createTextStatus("user-1", { textContent: "Still within 24h" })
    ).rejects.toMatchObject({
      statusCode: 429,
      code: "DAILY_POST_LIMIT_REACHED",
    });

    // Advance past 24 hours from the initial posts (2026-12-17T10:00:01Z): slot opens!
    state.now = new Date("2026-12-17T10:00:01.000Z");
    const nextPost = await createTextStatus("user-1", {
      textContent: "After 24h rolling window",
    });
    expect(nextPost.id).toBeDefined();
  });

  it("prevents bypassing the 10-post rolling 24h limit by deleting posts", async () => {
    const createdIds: string[] = [];
    for (let i = 0; i < 10; i++) {
      const created = await createTextStatus("user-1", {
        textContent: `Post ${i}`,
      });
      createdIds.push(created.id);
    }

    // Delete 5 posts (physically removed from user_statuses)
    for (let i = 0; i < 5; i++) {
      await deleteOwnStatus(createdIds[i], "user-1");
    }
    expect(state.posts).toHaveLength(5);

    // 11th post within 24h must still be rejected
    await expect(
      createTextStatus("user-1", { textContent: "Bypass attempt" })
    ).rejects.toMatchObject({
      statusCode: 429,
      code: "DAILY_POST_LIMIT_REACHED",
    });
  });

  it("does not consume quota on failed post creation", async () => {
    await expect(
      createTextStatus("user-1", { textContent: "   " })
    ).rejects.toMatchObject({ code: "EMPTY_STATUS_TEXT" });

    for (let i = 0; i < 10; i++) {
      await createTextStatus("user-1", { textContent: `Post ${i}` });
    }
    expect(state.posts).toHaveLength(10);
  });

  it("prevents concurrent requests from exceeding 10 successful posts", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 14 }, (_, i) =>
        createTextStatus("user-1", { textContent: `Concurrent ${i}` })
      )
    );
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(10);
    expect(rejected).toHaveLength(4);
  });
});

describe("Daily Post Edit Limit (max 5 per Bangladesh calendar day)", () => {
  beforeEach(() => {
    state.now = new Date("2026-12-16T10:00:00.000Z"); // 16:00 Asia/Dhaka
    state.posts = [];
    state.recentPostTimestamps.clear();
    state.editQuotaByUser.clear();
  });

  it("allows 5 edits, blocks the 6th, ignores failed edits & deletes, and resets at 12:00 AM Asia/Dhaka", async () => {
    const textPost = await createTextStatus("user-1", { textContent: "Initial text" });
    const imgPost = await createImageStatus("user-1", {
      fileBuffer: Buffer.from("img"),
      fileName: "photo.png",
      mimeType: "image/png",
      caption: "Initial caption",
    });

    // Failed edits (empty text / non-owner) do not consume quota.
    await expect(
      editOwnStatusCaption(textPost.id, "user-1", { caption: "   " })
    ).rejects.toMatchObject({ code: "EMPTY_STATUS_TEXT" });
    await expect(
      editOwnStatusCaption(textPost.id, "user-2", { caption: "Hijack" })
    ).rejects.toMatchObject({ code: "FORBIDDEN_STATUS_ACTION" });

    // Deleting a post does not count as an edit.
    const toDelete = await createTextStatus("user-1", { textContent: "Will delete" });
    await deleteOwnStatus(toDelete.id, "user-1");

    for (let i = 1; i <= 4; i++) {
      const res = await editOwnStatusCaption(imgPost.id, "user-1", {
        caption: `Caption ${i}`,
      });
      expect(res.editQuota).toEqual({
        limit: 5,
        used: i,
        remaining: 5 - i,
      });
    }

    const fifth = await editOwnStatusCaption(imgPost.id, "user-1", { caption: "" });
    expect(fifth.status.textContent).toBeNull();
    expect(fifth.editQuota).toEqual({ limit: 5, used: 5, remaining: 0 });

    // Still same Asia/Dhaka calendar day (17:59 UTC = 23:59 Asia/Dhaka): 6th rejected.
    state.now = new Date("2026-12-16T17:59:59.000Z");
    await expect(
      editOwnStatusCaption(textPost.id, "user-1", { caption: "6th edit" })
    ).rejects.toMatchObject({
      statusCode: 429,
      code: "DAILY_POST_EDIT_LIMIT_REACHED",
    });

    // Advance to 18:01 UTC = 00:01 Asia/Dhaka next day: limit resets.
    state.now = new Date("2026-12-16T18:01:00.000Z");
    const resetEdit = await editOwnStatusCaption(textPost.id, "user-1", {
      caption: "Next Dhaka day edit",
    });
    expect(resetEdit.status.textContent).toBe("Next Dhaka day edit");
    expect(resetEdit.editQuota).toEqual({ limit: 5, used: 1, remaining: 4 });
  });

  it("prevents concurrent edits from exceeding 5 per day", async () => {
    const post = await createTextStatus("user-1", { textContent: "Start" });
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        editOwnStatusCaption(post.id, "user-1", { caption: `Concurrent ${i}` })
      )
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(5);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(3);
  });
});
