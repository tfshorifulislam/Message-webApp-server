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
  email: string;
  name: string;
  username: string;
  avatarUrl: string;
  token: string;
}

const users: Record<string, TestUser> = {};
const createdUserIds: string[] = [];
const createdStatusIds: string[] = [];
const posts: Record<string, string> = {};
const repostTimes: Record<string, Date> = {};

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `feedrp_${runId}_${suffix}@example.com`;
  const username = `frp${runId}${suffix}`.slice(0, 50);
  const avatarUrl = `https://example.com/${suffix}.png`;
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, avatar_url, is_active)
     VALUES ($1, $2, $3, $4, $5, TRUE)
     RETURNING id`,
    [
      `feed-repost-test-${runId}-${suffix}`,
      `User ${suffix}`,
      email,
      username,
      avatarUrl,
    ]
  );
  createdUserIds.push(res.rows[0].id);
  return {
    id: res.rows[0].id,
    email,
    name: `User ${suffix}`,
    username,
    avatarUrl,
    token: signAuthToken({ sub: res.rows[0].id, email }),
  };
}

function pairKey(a: string, b: string): string {
  const [one, two] = [a, b].sort();
  return `${one}:${two}`;
}

async function blockBetween(blocker: TestUser, other: TestUser) {
  const [one, two] = [blocker.id, other.id].sort();
  await pool.query(
    `INSERT INTO user_relationships
       (pair_key, user_one_id, user_two_id, status, initiator_id, blocked_by)
     VALUES ($1, $2, $3, 'blocked', $4, $4)
     ON CONFLICT (pair_key) DO NOTHING`,
    [pairKey(blocker.id, other.id), one, two, blocker.id]
  );
}

async function createPost(
  key: string,
  author: TestUser,
  opts: {
    type?: "text" | "video";
    text: string;
    ageMinutes: number;
    expiresInMinutes?: number;
    deleted?: boolean;
  }
) {
  const type = opts.type ?? "text";
  const res =
    type === "video"
      ? await pool.query<{ id: string }>(
          `INSERT INTO user_statuses
             (user_id, type, text_content, video_url, visibility, expires_at, created_at, deleted_at)
           VALUES ($1, 'video', $2, 'https://example.com/reel.mp4', 'public',
                   NOW() + ($3::int * INTERVAL '1 minute'),
                   NOW() - ($4::int * INTERVAL '1 minute'), $5)
           RETURNING id`,
          [
            author.id,
            opts.text,
            opts.expiresInMinutes ?? 23 * 60,
            opts.ageMinutes,
            opts.deleted ? new Date() : null,
          ]
        )
      : await pool.query<{ id: string }>(
          `INSERT INTO user_statuses
             (user_id, type, text_content, visibility, expires_at, created_at, deleted_at)
           VALUES ($1, 'text', $2, 'public',
                   NOW() + ($3::int * INTERVAL '1 minute'),
                   NOW() - ($4::int * INTERVAL '1 minute'), $5)
           RETURNING id`,
          [
            author.id,
            opts.text,
            opts.expiresInMinutes ?? 23 * 60,
            opts.ageMinutes,
            opts.deleted ? new Date() : null,
          ]
        );
  posts[key] = res.rows[0].id;
  createdStatusIds.push(res.rows[0].id);
}

async function addRepost(
  key: string,
  statusId: string,
  reposter: TestUser,
  minutesAgo: number
) {
  const at = new Date(Date.now() - minutesAgo * 60_000);
  repostTimes[key] = at;
  await pool.query(
    `INSERT INTO status_reposts (status_id, user_id, created_at)
     VALUES ($1, $2, $3)`,
    [statusId, reposter.id, at]
  );
}

async function getFeed(user: TestUser, query = "?limit=50") {
  return request(app).get(`/api/feed${query}`).set(auth(user));
}

function findItem(
  res: { body: { data: { items: Array<Record<string, any>> } } },
  postId: string
) {
  return res.body.data.items.find((item) => item.id === postId);
}

function countItem(
  res: { body: { data: { items: Array<Record<string, any>> } } },
  postId: string
) {
  return res.body.data.items.filter((item) => item.id === postId).length;
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });

  users.viewer = await createUser("viewer");
  users.viewer2 = await createUser("viewer2");
  users.pager = await createUser("pager");
  users.author = await createUser("author");
  users.reposter1 = await createUser("reposter1");
  users.reposter2 = await createUser("reposter2");
  users.mutual = await createUser("mutual");
  users.strangerAuthor = await createUser("stranger");
  users.blockedAuthor = await createUser("blockedauthor");

  // viewer <-> mutual friendship (canonical ordering).
  const [mfOne, mfTwo] = [users.viewer.id, users.mutual.id].sort();
  await pool.query(
    `INSERT INTO mutual_friendships (user_one_id, user_two_id, accepted_request_id)
     VALUES ($1, $2, NULL)`,
    [mfOne, mfTwo]
  );
  // viewer blocked blockedAuthor; viewer2 blocked reposter1.
  await blockBetween(users.viewer, users.blockedAuthor);
  await blockBetween(users.viewer2, users.reposter1);

  await createPost("P1", users.author, {
    text: "original text post",
    ageMinutes: 120,
  });
  await createPost("R1", users.author, {
    type: "video",
    text: "original reel caption",
    ageMinutes: 180,
  });
  await createPost("P3", users.blockedAuthor, {
    text: "blocked author reposted post",
    ageMinutes: 60,
  });
  await createPost("P4", users.strangerAuthor, {
    text: "stranger post reposted by mutual",
    ageMinutes: 300,
  });
  await createPost("P5", users.author, {
    text: "expired reposted post",
    ageMinutes: 30,
    expiresInMinutes: -60,
  });
  await createPost("P6", users.author, {
    text: "deleted reposted post",
    ageMinutes: 30,
    deleted: true,
  });
  await createPost("OWN", users.viewer, {
    text: "viewer own post reposted by other",
    ageMinutes: 30,
  });
  await createPost("HH1", users.author, {
    text: "hidden reposted post",
    ageMinutes: 90,
  });
  await createPost("U1", users.author, {
    text: "undo repost post",
    ageMinutes: 90,
  });
  await createPost("PLAIN", users.author, {
    text: "plain post never reposted",
    ageMinutes: 45,
  });

  await addRepost("P1_by1", posts.P1, users.reposter1, 50);
  await addRepost("P1_by2", posts.P1, users.reposter2, 5);
  await addRepost("R1_by1", posts.R1, users.reposter1, 10);
  await addRepost("P3_by1", posts.P3, users.reposter1, 10);
  await addRepost("P4_byM", posts.P4, users.mutual, 8);
  await addRepost("P5_by1", posts.P5, users.reposter1, 10);
  await addRepost("P6_by1", posts.P6, users.reposter1, 10);
  await addRepost("OWN_by1", posts.OWN, users.reposter1, 10);
  await addRepost("HH1_by1", posts.HH1, users.reposter1, 10);
  await addRepost("U1_by1", posts.U1, users.reposter1, 15);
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

describe("Feed repost integration", () => {
  it("surfaces a reposted post once, with original author and freshest reposter", async () => {
    const res = await getFeed(users.viewer);
    expect(res.status).toBe(200);

    expect(countItem(res, posts.P1)).toBe(1);
    const item = findItem(res, posts.P1);
    // Original author + content preserved; no duplicate post created.
    expect(item.userId).toBe(users.author.id);
    expect(item.author).toMatchObject({
      id: users.author.id,
      name: users.author.name,
      username: users.author.username,
      avatarUrl: users.author.avatarUrl,
    });
    expect(item.textContent).toBe("original text post");
    expect(item.repostCount).toBe(2);
    // Freshest eligible reposter (reposter2) is attributed.
    expect(item.repostedBy).toMatchObject({
      id: users.reposter2.id,
      name: users.reposter2.name,
      username: users.reposter2.username,
      avatarUrl: users.reposter2.avatarUrl,
    });
    expect(item.repostedAt).toBe(repostTimes.P1_by2.toISOString());
    // Item createdAt stays the original post time.
    expect(item.createdAt).not.toBe(item.repostedAt);
  });

  it("surfaces reposted Reels (video) with attribution, and type filter separates them", async () => {
    const videoFeed = await getFeed(users.viewer, "?limit=50&type=video");
    expect(videoFeed.status).toBe(200);
    const reel = findItem(videoFeed, posts.R1);
    expect(reel).toBeTruthy();
    expect(reel.type).toBe("video");
    expect(reel.videoUrl).toBe("https://example.com/reel.mp4");
    expect(reel.author.id).toBe(users.author.id);
    expect(reel.repostedBy?.id).toBe(users.reposter1.id);
    expect(findItem(videoFeed, posts.P1)).toBeUndefined();

    const textFeed = await getFeed(users.viewer, "?limit=50&type=text");
    expect(findItem(textFeed, posts.P1)).toBeTruthy();
    expect(findItem(textFeed, posts.R1)).toBeUndefined();
  });

  it("non-reposted items carry no repostedBy attribution", async () => {
    const res = await getFeed(users.viewer);
    const plain = findItem(res, posts.PLAIN);
    expect(plain).toBeTruthy();
    expect(plain.author.id).toBe(users.author.id);
    expect(plain.repostedBy).toBeUndefined();
    expect(plain.repostedAt).toBeUndefined();
    expect(plain.repostCount).toBe(0);
  });

  it("a mutual reposter makes the item mutual-ranked", async () => {
    const res = await getFeed(users.viewer);
    const item = findItem(res, posts.P4);
    expect(item).toBeTruthy();
    expect(item.author.id).toBe(users.strangerAuthor.id);
    expect(item.repostedBy?.id).toBe(users.mutual.id);
    expect(item.feedSource).toBe("mutual");
  });

  it("excludes reposts of blocked-author, expired, deleted and own posts", async () => {
    const res = await getFeed(users.viewer);
    expect(findItem(res, posts.P3)).toBeUndefined();
    expect(findItem(res, posts.P5)).toBeUndefined();
    expect(findItem(res, posts.P6)).toBeUndefined();
    expect(findItem(res, posts.OWN)).toBeUndefined();
  });

  it("a blocked reposter is skipped; the post falls back to the original entry", async () => {
    // viewer2 blocked reposter1, the only reposter of R1.
    const res = await getFeed(users.viewer2);
    expect(res.status).toBe(200);
    const reel = findItem(res, posts.R1);
    expect(reel).toBeTruthy();
    expect(reel.author.id).toBe(users.author.id);
    expect(reel.repostedBy).toBeUndefined();
    // P1 still attributed to reposter2 (not blocked for viewer2).
    const p1 = findItem(res, posts.P1);
    expect(p1?.repostedBy?.id).toBe(users.reposter2.id);
  });

  it("undoing a repost removes attribution but keeps the original post eligible", async () => {
    const before = await getFeed(users.viewer);
    expect(findItem(before, posts.U1)?.repostedBy?.id).toBe(
      users.reposter1.id
    );

    const undo = await request(app)
      .delete(`/api/statuses/${posts.U1}/repost`)
      .set(auth(users.reposter1));
    expect(undo.status).toBe(200);
    expect(undo.body.data.repostedByMe).toBe(false);

    const after = await getFeed(users.viewer);
    const item = findItem(after, posts.U1);
    expect(item).toBeTruthy();
    expect(item.author.id).toBe(users.author.id);
    expect(item.repostedBy).toBeUndefined();
    expect(item.repostCount).toBe(0);
  });

  it("hiding a post also hides its reposts", async () => {
    const before = await getFeed(users.viewer);
    expect(findItem(before, posts.HH1)?.repostedBy?.id).toBe(
      users.reposter1.id
    );

    const hide = await request(app)
      .post(`/api/feed/${posts.HH1}/hide`)
      .set(auth(users.viewer));
    expect(hide.status).toBe(200);

    const after = await getFeed(users.viewer);
    expect(findItem(after, posts.HH1)).toBeUndefined();
  });

  it("paginates reposted items without duplicates", async () => {
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    let lastHasMore = true;

    while (pages < 50) {
      const query = cursor
        ? `?limit=1&cursor=${encodeURIComponent(cursor)}`
        : "?limit=1";
      const res = await getFeed(users.pager, query);
      expect(res.status).toBe(200);
      const { items, nextCursor, hasMore } = res.body.data;
      expect(items.length).toBeLessThanOrEqual(1);
      for (const item of items) {
        expect(seen.has(item.id), `duplicate ${item.id}`).toBe(false);
        seen.add(item.id);
      }
      pages += 1;
      lastHasMore = hasMore;
      if (!hasMore) {
        expect(nextCursor).toBeNull();
        break;
      }
      expect(typeof nextCursor).toBe("string");
      cursor = nextCursor;
    }

    expect(pages).toBeGreaterThan(1);
    expect(lastHasMore).toBe(false);
    for (const key of ["P1", "R1", "P4", "PLAIN"]) {
      expect(seen.has(posts[key]), key).toBe(true);
    }
  });
});
