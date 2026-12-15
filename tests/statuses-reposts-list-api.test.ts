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
const MISSING_UUID = "99999999-9999-4999-8999-999999999999";

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(
  suffix: string,
  isActive = true
): Promise<TestUser> {
  const email = `profrp_${runId}_${suffix}@example.com`;
  const username = `prp${runId}${suffix}`.slice(0, 50);
  const avatarUrl = `https://example.com/${suffix}.png`;
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, avatar_url, is_active)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      `profile-reposts-test-${runId}-${suffix}`,
      `User ${suffix}`,
      email,
      username,
      avatarUrl,
      isActive,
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

async function getReposts(user: TestUser, query: string) {
  return request(app).get(`/api/statuses/reposts${query}`).set(auth(user));
}

function findItem(
  res: { body: { data: Array<Record<string, any>> } },
  postId: string
) {
  return res.body.data.find((item) => item.id === postId);
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });

  users.viewer = await createUser("viewer");
  users.target = await createUser("target");
  users.author = await createUser("author");
  users.other = await createUser("other");
  users.blockedAuthor = await createUser("blockedauthor");
  users.blockerViewer = await createUser("blockerviewer");
  users.inactive = await createUser("inactive", false);

  // viewer blocked blockedAuthor; blockerViewer blocked target (target's
  // reposts must be 403 for blockerViewer).
  await blockBetween(users.viewer, users.blockedAuthor);
  await blockBetween(users.blockerViewer, users.target);

  await createPost("P1", users.author, {
    text: "original text post",
    ageMinutes: 120,
  });
  await createPost("R1", users.author, {
    type: "video",
    text: "original reel caption",
    ageMinutes: 180,
  });
  await createPost("P2", users.other, {
    text: "other author post",
    ageMinutes: 90,
  });
  await createPost("PX", users.blockedAuthor, {
    text: "blocked author post reposted by target",
    ageMinutes: 60,
  });
  await createPost("PEXP", users.author, {
    text: "expired post reposted by target",
    ageMinutes: 30,
    expiresInMinutes: -60,
  });
  await createPost("PDEL", users.author, {
    text: "deleted post reposted by target",
    ageMinutes: 30,
    deleted: true,
  });
  await createPost("POWN", users.viewer, {
    text: "viewer own post reposted by target",
    ageMinutes: 30,
  });
  await createPost("PPLAIN", users.author, {
    text: "author post never reposted by target",
    ageMinutes: 30,
  });

  // Target's reposts (newest first: POWN 1m, R1 10m, P2 20m, P1 30m);
  // PX/PEXP/PDEL reposts exist but must be filtered out.
  await addRepost("P1", posts.P1, users.target, 30);
  await addRepost("P2", posts.P2, users.target, 20);
  await addRepost("R1", posts.R1, users.target, 10);
  await addRepost("PX", posts.PX, users.target, 15);
  await addRepost("PEXP", posts.PEXP, users.target, 15);
  await addRepost("PDEL", posts.PDEL, users.target, 15);
  await addRepost("POWN", posts.POWN, users.target, 1);
  // Other users also reposting: P1 gets a second repost; viewer reposts P2.
  await addRepost("P1_other", posts.P1, users.other, 25);
  await addRepost("P2_viewer", posts.P2, users.viewer, 5);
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

describe("GET /api/statuses/reposts", () => {
  it("returns the target's reposted Status and Reels with author + repost attribution", async () => {
    const res = await getReposts(users.viewer, `?userId=${users.target.id}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.pagination).toEqual({
      page: 1,
      limit: 20,
      total: 4,
      totalPages: 1,
    });

    // Newest repost first.
    expect(res.body.data.map((i: { id: string }) => i.id)).toEqual([
      posts.POWN,
      posts.R1,
      posts.P2,
      posts.P1,
    ]);

    const p1 = findItem(res, posts.P1);
    expect(p1.userId).toBe(users.author.id);
    expect(p1.author).toMatchObject({
      id: users.author.id,
      name: users.author.name,
      username: users.author.username,
      avatarUrl: users.author.avatarUrl,
    });
    expect(p1.textContent).toBe("original text post");
    expect(p1.repostedBy).toMatchObject({
      id: users.target.id,
      name: users.target.name,
      username: users.target.username,
      avatarUrl: users.target.avatarUrl,
    });
    expect(p1.repostedAt).toBe(repostTimes.P1.toISOString());
    expect(p1.repostCount).toBe(2);
    expect(p1.repostedByMe).toBe(false);

    const reel = findItem(res, posts.R1);
    expect(reel.type).toBe("video");
    expect(reel.videoUrl).toBe("https://example.com/reel.mp4");
    expect(reel.author.id).toBe(users.author.id);
    expect(reel.repostedBy.id).toBe(users.target.id);

    // Viewer also reposted P2 -> repostedByMe true (viewer-relative).
    const p2 = findItem(res, posts.P2);
    expect(p2.repostedByMe).toBe(true);
    expect(p2.repostCount).toBe(2);
  });

  it("excludes expired, deleted and blocked-author originals plus non-reposts", async () => {
    const res = await getReposts(users.viewer, `?userId=${users.target.id}`);
    expect(res.status).toBe(200);
    for (const key of ["PX", "PEXP", "PDEL", "PPLAIN"]) {
      expect(findItem(res, posts[key]), key).toBeUndefined();
    }
    // The viewer's own post reposted by target is still listed.
    expect(findItem(res, posts.POWN)?.author.id).toBe(users.viewer.id);
  });

  it("paginates with total and totalPages", async () => {
    const page1 = await getReposts(
      users.viewer,
      `?userId=${users.target.id}&page=1&limit=2`
    );
    expect(page1.status).toBe(200);
    expect(page1.body.pagination).toEqual({
      page: 1,
      limit: 2,
      total: 4,
      totalPages: 2,
    });
    expect(page1.body.data.map((i: { id: string }) => i.id)).toEqual([
      posts.POWN,
      posts.R1,
    ]);

    const page2 = await getReposts(
      users.viewer,
      `?userId=${users.target.id}&page=2&limit=2`
    );
    expect(page2.body.pagination.total).toBe(4);
    expect(page2.body.data.map((i: { id: string }) => i.id)).toEqual([
      posts.P2,
      posts.P1,
    ]);

    const beyond = await getReposts(
      users.viewer,
      `?userId=${users.target.id}&page=3&limit=2`
    );
    expect(beyond.status).toBe(200);
    expect(beyond.body.data).toEqual([]);
    expect(beyond.body.pagination.total).toBe(4);
  });

  it("defaults userId to the viewer (own reposts)", async () => {
    const res = await getReposts(users.viewer, "");
    expect(res.status).toBe(200);
    expect(res.body.data.map((i: { id: string }) => i.id)).toEqual([
      posts.P2,
    ]);
    expect(res.body.data[0].repostedBy.id).toBe(users.viewer.id);
    expect(res.body.data[0].repostedByMe).toBe(true);
  });

  it("self-view is not blocked by relationship checks", async () => {
    const res = await getReposts(users.target, `?userId=${users.target.id}`);
    expect(res.status).toBe(200);
    // For the target's own view there is no viewer↔author block, so PX
    // (by the author the *viewer* blocked) is included: total 5, not 4.
    expect(res.body.pagination.total).toBe(5);
    expect(findItem(res, posts.PX)).toBeTruthy();
    // Target reposted P1 themselves.
    expect(findItem(res, posts.P1)?.repostedByMe).toBe(true);
  });

  it("returns 403 RELATIONSHIP_BLOCKED when viewer and target are blocked", async () => {
    const res = await getReposts(
      users.blockerViewer,
      `?userId=${users.target.id}`
    );
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe("RELATIONSHIP_BLOCKED");
  });

  it("returns 404 USER_NOT_FOUND for missing or inactive target users", async () => {
    const missing = await getReposts(users.viewer, `?userId=${MISSING_UUID}`);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("USER_NOT_FOUND");

    const inactive = await getReposts(
      users.viewer,
      `?userId=${users.inactive.id}`
    );
    expect(inactive.status).toBe(404);
    expect(inactive.body.error.code).toBe("USER_NOT_FOUND");
  });

  it("undoing a repost removes it from the profile list", async () => {
    const undo = await request(app)
      .delete(`/api/statuses/${posts.P1}/repost`)
      .set(auth(users.target));
    expect(undo.status).toBe(200);

    const res = await getReposts(users.viewer, `?userId=${users.target.id}`);
    expect(res.status).toBe(200);
    expect(res.body.pagination.total).toBe(3);
    expect(findItem(res, posts.P1)).toBeUndefined();
  });

  it("requires authentication and validates query params", async () => {
    expect(
      (await request(app).get(`/api/statuses/reposts?userId=${users.target.id}`))
        .status
    ).toBe(401);

    expect((await getReposts(users.viewer, "?userId=not-a-uuid")).status).toBe(
      400
    );
    expect(
      (await getReposts(users.viewer, `?userId=${users.target.id}&limit=0`))
        .status
    ).toBe(400);
    expect(
      (await getReposts(users.viewer, `?userId=${users.target.id}&limit=101`))
        .status
    ).toBe(400);
    expect(
      (await getReposts(users.viewer, `?userId=${users.target.id}&page=0`))
        .status
    ).toBe(400);
  });
});
