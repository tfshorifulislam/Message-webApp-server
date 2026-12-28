import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { signAuthToken } from "../src/utils/jwt";

const app = createApp();
const runId = Date.now().toString();

interface TestUser {
  id: string;
  token: string;
}

interface ReelsPage {
  items: Array<Record<string, unknown>>;
  nextCursor: string | null;
  hasMore: boolean;
}

const users: Record<string, TestUser> = {};
const createdUserIds: string[] = [];
const createdStatusIds: string[] = [];

let eligibleVideoIds: string[] = [];
let textPostId = "";
let blockedVideoId = "";
let reverseBlockedVideoId = "";
let deletedVideoId = "";
let inactiveVideoId = "";
let ownVideoId = "";
let hiddenVideoId = "";

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string, isActive = true): Promise<TestUser> {
  const email = `reels_${runId}_${suffix}@example.com`;
  const username = `rl${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [`reels-test-${runId}-${suffix}`, `Reels ${suffix}`, email, username, isActive]
  );
  createdUserIds.push(res.rows[0].id);
  return {
    id: res.rows[0].id,
    token: signAuthToken({ sub: res.rows[0].id, email }),
  };
}

async function makeMutual(first: string, second: string) {
  const [one, two] = [first, second].sort();
  await pool.query(
    `INSERT INTO mutual_friendships (user_one_id, user_two_id, accepted_request_id)
     VALUES ($1, $2, NULL) ON CONFLICT DO NOTHING`,
    [one, two]
  );
}

async function addBlock(blocker: TestUser, other: TestUser) {
  const [one, two] = [blocker.id, other.id].sort();
  await pool.query(
    `INSERT INTO user_relationships
       (pair_key, user_one_id, user_two_id, status, initiator_id, blocked_by)
     VALUES ($1, $2, $3, 'blocked', $4, $4)
     ON CONFLICT (pair_key) DO NOTHING`,
    [`${one}:${two}`, one, two, blocker.id]
  );
}

let statusCounter = 0;

async function createVideo(
  author: TestUser,
  caption: string,
  opts: { ageMinutes?: number; deleted?: boolean } = {}
): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO user_statuses (
       user_id, type, text_content, visibility,
       video_public_id, video_url, video_mime_type, video_byte_size,
       video_duration_seconds, video_width, video_height,
       created_at, deleted_at
     )
     VALUES (
       $1, 'video', $2, 'public',
       $3, $4, 'video/mp4', 1024, 12.5, 1080, 1920,
       NOW() - ($5::int * INTERVAL '1 minute'),
       $6
     )
     RETURNING id`,
    [
      author.id,
      caption,
      `qmeet/statuses/${author.id}/${runId}-${statusCounter}`,
      `https://cdn.example.com/${runId}/${statusCounter}.mp4`,
      opts.ageMinutes ?? 1,
      opts.deleted ? new Date() : null,
    ]
  );
  statusCounter += 1;
  createdStatusIds.push(res.rows[0].id);
  return res.rows[0].id;
}

async function createText(author: TestUser, caption: string): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO user_statuses (user_id, type, text_content, visibility, created_at)
     VALUES ($1, 'text', $2, 'public', NOW() - INTERVAL '1 minute')
     RETURNING id`,
    [author.id, caption]
  );
  createdStatusIds.push(res.rows[0].id);
  return res.rows[0].id;
}

function getReels(user: TestUser, query = "?limit=10") {
  return request(app).get(`/api/reels${query}`).set(auth(user));
}

async function collectItems(
  basePath: string,
  user: TestUser,
  query = "?limit=10"
) {
  const items: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  let pages = 0;

  do {
    const pageQuery = cursor
      ? `${query}&cursor=${encodeURIComponent(cursor)}`
      : query;
    const res = await request(app).get(`${basePath}${pageQuery}`).set(auth(user));
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const page = res.body.data as ReelsPage;
    expect(Array.isArray(page.items)).toBe(true);
    expect(typeof page.hasMore).toBe("boolean");
    expect(
      page.nextCursor === null || typeof page.nextCursor === "string"
    ).toBe(true);

    for (const item of page.items) {
      expect(item.type).toBe("video");
      expect(seen.has(item.id as string), `duplicate ${item.id}`).toBe(false);
      seen.add(item.id as string);
      items.push(item);
    }

    pages += 1;
    if (!page.hasMore) {
      expect(page.nextCursor).toBeNull();
      break;
    }
    expect(typeof page.nextCursor).toBe("string");
    cursor = page.nextCursor;
  } while (pages < 100);

  expect(pages).toBeGreaterThan(0);
  return { items, pages };
}

function collectReels(user: TestUser, query = "?limit=10") {
  return collectItems("/api/reels", user, query);
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });

  users.viewer = await createUser("viewer");
  users.videoAuthor = await createUser("video-author");
  users.blockedAuthor = await createUser("blocked-author");
  users.reverseBlocker = await createUser("reverse-blocker");
  users.deletedAuthor = await createUser("deleted-author");
  users.inactiveAuthor = await createUser("inactive-author", false);

  for (const author of [
    users.videoAuthor,
    users.blockedAuthor,
    users.reverseBlocker,
    users.deletedAuthor,
    users.inactiveAuthor,
  ]) {
    await makeMutual(users.viewer.id, author.id);
  }

  for (let i = 0; i < 6; i += 1) {
    eligibleVideoIds.push(
      await createVideo(users.videoAuthor, `reels eligible video ${i}`, {
        ageMinutes: 100 - i,
      })
    );
  }

  blockedVideoId = await createVideo(users.blockedAuthor, "blocked video");
  reverseBlockedVideoId = await createVideo(
    users.reverseBlocker,
    "reverse blocked video"
  );
  deletedVideoId = await createVideo(users.deletedAuthor, "deleted video", {
    deleted: true,
  });
  inactiveVideoId = await createVideo(
    users.inactiveAuthor,
    "inactive author video"
  );
  ownVideoId = await createVideo(users.viewer, "own video");
  hiddenVideoId = await createVideo(users.videoAuthor, "video to hide");
  textPostId = await createText(users.videoAuthor, "reels text post");

  await addBlock(users.viewer, users.blockedAuthor);
  await addBlock(users.reverseBlocker, users.viewer);
});

afterAll(async () => {
  if (createdStatusIds.length > 0) {
    await pool.query("DELETE FROM user_statuses WHERE id = ANY($1::uuid[])", [
      createdStatusIds,
    ]);
  }
  if (createdUserIds.length > 0) {
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
      createdUserIds,
    ]);
  }
  await closeDatabasePool();
});

describe("Reels API", () => {
  it("requires authentication and validates query parameters", async () => {
    expect((await request(app).get("/api/reels")).status).toBe(401);
    expect((await getReels(users.viewer, "?limit=0")).status).toBe(400);
    expect((await getReels(users.viewer, "?limit=11")).status).toBe(400);
    expect((await getReels(users.viewer, "?cursor=garbage")).status).toBe(400);
  });

  it("returns eligible videos with the existing feed response structure", async () => {
    const { items } = await collectReels(users.viewer);
    expect(items.length).toBeGreaterThan(0);

    const eligible = eligibleVideoIds
      .map((id) => items.find((item) => item.id === id))
      .find(Boolean);
    expect(eligible).toBeDefined();
    expect(eligible?.type).toBe("video");
    expect(eligible?.videoUrl).toBeTruthy();
    expect(eligible?.videoDurationSeconds).toBe(12.5);
    expect(eligible?.author?.id).toBe(users.videoAuthor.id);
  });

  it("applies the same eligibility and visibility filters as the Home Feed", async () => {
    const before = await collectReels(users.viewer);
    expect(before.items.some((item) => item.id === hiddenVideoId)).toBe(true);

    const hide = await request(app)
      .post(`/api/feed/${hiddenVideoId}/hide`)
      .set(auth(users.viewer));
    expect(hide.status).toBe(200);

    const { items } = await collectReels(users.viewer);
    const ids = new Set(items.map((item) => item.id as string));

    expect(ids.has(textPostId)).toBe(false);
    expect(ids.has(blockedVideoId)).toBe(false);
    expect(ids.has(reverseBlockedVideoId)).toBe(false);
    expect(ids.has(deletedVideoId)).toBe(false);
    expect(ids.has(inactiveVideoId)).toBe(false);
    expect(ids.has(ownVideoId)).toBe(false);
    expect(ids.has(hiddenVideoId)).toBe(false);
  });

  it("forces the video type even when a type query parameter is supplied", async () => {
    const { items } = await collectReels(users.viewer, "?limit=10&type=text");
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      expect(item.type).toBe("video");
    }
    expect(items.some((item) => item.id === textPostId)).toBe(false);
  });

  it("preserves cursor pagination without duplicates", async () => {
    const { items, pages } = await collectReels(users.viewer, "?limit=3");
    expect(pages).toBeGreaterThan(1);
    expect(items.length).toBeGreaterThan(0);
    for (const videoId of eligibleVideoIds) {
      expect(items.some((item) => item.id === videoId)).toBe(true);
    }
  });

  it("shares the Home Feed service and type filter", async () => {
    const reels = await collectReels(users.viewer);
    const feed = await collectItems("/api/feed", users.viewer, "?limit=10&type=video");

    const reelOrganic = new Set(
      reels.items
        .filter((item) => item.feedSource !== "sponsored")
        .map((item) => item.id as string)
    );
    const feedOrganic = new Set(
      feed.items
        .filter((item) => item.feedSource !== "sponsored")
        .map((item) => item.id as string)
    );

    expect(reelOrganic.size).toBeGreaterThan(0);
    expect(feedOrganic).toEqual(reelOrganic);
  });
});