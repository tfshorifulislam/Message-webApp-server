import { beforeEach, describe, expect, it, vi } from "vitest";

interface PostRow {
  id: string;
  user_id: string;
  type: "text" | "image" | "video";
  created_at: Date;
}

interface FriendshipRequestRow {
  id: string;
  sender_id: string;
  recipient_id: string;
  status: "pending" | "accepted" | "rejected" | "cancelled";
  created_at: Date;
  updated_at: Date;
  responded_at: Date | null;
  recipient_read_at: Date | null;
}

const state = {
  now: new Date("2026-12-16T10:00:00.000Z"), // 16:00 Asia/Dhaka
  posts: [] as PostRow[],
  requests: [] as FriendshipRequestRow[],
  users: new Set<string>(["user-1", "user-2", "user-3"]),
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

  if (normalized.startsWith("SELECT id FROM users WHERE id = $1 FOR UPDATE")) {
    return { rows: [{ id: params[0] }], rowCount: 1 };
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

  if (normalized.startsWith("SELECT COUNT(*)::int AS count FROM user_statuses")) {
    const userId = params[0] as string;
    const todayDhaka = toDhakaDateString(state.now);
    const count = state.posts.filter(
      (p) => p.user_id === userId && toDhakaDateString(p.created_at) === todayDhaka
    ).length;
    return { rows: [{ count }], rowCount: 1 };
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
      created_at: new Date(state.now.getTime()),
    });
    return { rows: [{ id }], rowCount: 1 };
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
              text_content: "hello",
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
              music_track_id: null,
              music_start_seconds: null,
              music_end_seconds: null,
              music_title: null,
              music_artist: null,
              music_audio_url: null,
              music_cover_image_url: null,
              music_duration_seconds: null,
            },
          ]
        : [],
      rowCount: post ? 1 : 0,
    };
  }

  if (normalized.includes("AS already_friends") && normalized.includes("AS has_pending")) {
    const senderId = params[0] as string;
    const recipientId = params[1] as string;
    const hasPending = state.requests.some(
      (r) =>
        r.status === "pending" &&
        ((r.sender_id === senderId && r.recipient_id === recipientId) ||
          (r.sender_id === recipientId && r.recipient_id === senderId))
    );
    return {
      rows: [{ already_friends: false, has_pending: hasPending }],
      rowCount: 1,
    };
  }

  if (normalized.includes("FROM friendship_requests") && normalized.includes("COUNT(*)")) {
    const senderId = params[0] as string;
    const sevenDaysAgo = state.now.getTime() - 7 * 24 * 60 * 60 * 1000;
    const count = state.requests.filter(
      (r) => r.sender_id === senderId && r.created_at.getTime() >= sevenDaysAgo
    ).length;
    return { rows: [{ count }], rowCount: 1 };
  }

  if (normalized.startsWith("INSERT INTO friendship_requests")) {
    const senderId = params[0] as string;
    const recipientId = params[1] as string;
    const row: FriendshipRequestRow = {
      id: `req-${state.requests.length + 1}`,
      sender_id: senderId,
      recipient_id: recipientId,
      status: "pending",
      created_at: new Date(state.now.getTime()),
      updated_at: new Date(state.now.getTime()),
      responded_at: null,
      recipient_read_at: null,
    };
    state.requests.push(row);
    return { rows: [row], rowCount: 1 };
  }

  if (normalized.startsWith("UPDATE friendship_requests SET status = 'cancelled'")) {
    const requestId = params[0] as string;
    const actorId = params[1] as string;
    const req = state.requests.find(
      (r) => r.id === requestId && r.sender_id === actorId && r.status === "pending"
    );
    if (!req) return { rows: [], rowCount: 0 };
    req.status = "cancelled";
    req.responded_at = new Date(state.now.getTime());
    req.updated_at = new Date(state.now.getTime());
    return { rows: [req], rowCount: 1 };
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

import { createImageStatus, createTextStatus } from "../src/modules/statuses/statuses.service";
import {
  cancelFriendshipRequest,
  sendFriendshipRequest,
} from "../src/modules/friendships/friendships.service";

describe("Daily Post Limit (max 5 per Bangladesh calendar day)", () => {
  beforeEach(() => {
    state.now = new Date("2026-12-16T10:00:00.000Z"); // 16:00 Asia/Dhaka
    state.posts = [];
  });

  it("allows 5 posts across mixed types and rejects the 6th with exact message", async () => {
    for (let i = 0; i < 3; i++) {
      await createImageStatus("user-1", {
        fileBuffer: Buffer.from("img"),
        fileName: `img-${i}.png`,
        mimeType: "image/png",
      });
    }
    await createTextStatus("user-1", { textContent: "Text 1" });
    await createTextStatus("user-1", { textContent: "Text 2" });

    await expect(
      createTextStatus("user-1", { textContent: "6th post" })
    ).rejects.toMatchObject({
      message: "Today's post limit reached",
      statusCode: 429,
    });
  });

  it("resets the limit at 12:00 AM Bangladesh time (Asia/Dhaka)", async () => {
    for (let i = 0; i < 5; i++) {
      await createTextStatus("user-1", { textContent: `Post ${i}` });
    }
    await expect(
      createTextStatus("user-1", { textContent: "6th" })
    ).rejects.toMatchObject({ message: "Today's post limit reached" });

    // Advance to 18:01 UTC = 00:01 Asia/Dhaka next day
    state.now = new Date("2026-12-16T18:01:00.000Z");
    const nextDayPost = await createTextStatus("user-1", {
      textContent: "Next day post",
    });
    expect(nextDayPost.id).toBeDefined();
  });

  it("does not consume quota on failed post creation", async () => {
    await expect(
      createTextStatus("user-1", { textContent: "   " })
    ).rejects.toMatchObject({ code: "EMPTY_STATUS_TEXT" });

    for (let i = 0; i < 5; i++) {
      await createTextStatus("user-1", { textContent: `Post ${i}` });
    }
    expect(state.posts).toHaveLength(5);
  });

  it("prevents concurrent requests from exceeding 5 successful posts", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        createTextStatus("user-1", { textContent: `Concurrent ${i}` })
      )
    );
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(5);
    expect(rejected).toHaveLength(3);
  });
});

describe("Weekly Mutual Request Limit (max 30 per rolling 7-day window)", () => {
  beforeEach(() => {
    state.now = new Date("2026-12-16T10:00:00.000Z");
    state.requests = [];
  });

  it("allows 30 outgoing requests and rejects the 31st with exact message", async () => {
    for (let i = 1; i <= 30; i++) {
      await sendFriendshipRequest("user-1", `target-${i}`);
    }
    await expect(
      sendFriendshipRequest("user-1", "target-31")
    ).rejects.toMatchObject({
      message: "Weekly mutual request limit reached",
      statusCode: 429,
    });
  });

  it("does not count incoming requests toward outgoing quota", async () => {
    for (let i = 1; i <= 5; i++) {
      await sendFriendshipRequest(`other-${i}`, "user-1");
    }
    for (let i = 1; i <= 30; i++) {
      await sendFriendshipRequest("user-1", `target-${i}`);
    }
    expect(state.requests.filter((r) => r.sender_id === "user-1")).toHaveLength(30);
  });

  it("does not restore quota when a sent request is cancelled", async () => {
    const first = await sendFriendshipRequest("user-1", "target-1");
    await cancelFriendshipRequest(first.id, "user-1");

    for (let i = 2; i <= 30; i++) {
      await sendFriendshipRequest("user-1", `target-${i}`);
    }
    await expect(
      sendFriendshipRequest("user-1", "target-31")
    ).rejects.toMatchObject({
      message: "Weekly mutual request limit reached",
    });
  });

  it("does not consume quota on duplicate pending request", async () => {
    await sendFriendshipRequest("user-1", "target-1");
    await expect(
      sendFriendshipRequest("user-1", "target-1")
    ).rejects.toMatchObject({ code: "FRIENDSHIP_REQUEST_ALREADY_PENDING" });

    for (let i = 2; i <= 30; i++) {
      await sendFriendshipRequest("user-1", `target-${i}`);
    }
    expect(state.requests.filter((r) => r.sender_id === "user-1")).toHaveLength(30);
  });

  it("allows new requests once older ones fall outside the rolling 7-day window", async () => {
    for (let i = 1; i <= 30; i++) {
      await sendFriendshipRequest("user-1", `target-${i}`);
    }
    // Advance 7 days + 1 minute
    state.now = new Date(state.now.getTime() + 7 * 24 * 60 * 60 * 1000 + 60_000);
    const req = await sendFriendshipRequest("user-1", "target-31");
    expect(req.id).toBeDefined();
  });

  it("prevents concurrent requests from exceeding 30 successful requests", async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 35 }, (_, i) =>
        sendFriendshipRequest("user-1", `target-${i + 1}`)
      )
    );
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(30);
    expect(rejected).toHaveLength(5);
  });
});
