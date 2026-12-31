import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import * as db from "../src/config/database";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { signAuthToken } from "../src/utils/jwt";

const app = createApp();
const runId = `af_${Date.now()}`;

interface TestUser {
  id: string;
  email: string;
  username: string;
  token: string;
}

const createdUserIds: string[] = [];
const createdStatusIds: string[] = [];
const createdSpaceIds: string[] = [];

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(
  suffix: string,
  opts?: { privateAccount?: boolean }
): Promise<TestUser> {
  const email = `${runId}_${suffix}@example.com`;
  const username = `${runId}_${suffix}`.slice(0, 50);
  const privacy = opts?.privateAccount
    ? JSON.stringify({ privateAccount: true })
    : "{}";
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active, privacy_settings)
     VALUES ($1, $2, $3, $4, TRUE, $5::jsonb)
     RETURNING id`,
    [`${runId}-${suffix}`, `User ${suffix}`, email, username, privacy]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, username, token: signAuthToken({ sub: id, email }) };
}

async function createSpace(
  name: string,
  creator: TestUser,
  description = "Test space"
): Promise<string> {
  const normalized = name.trim().toLowerCase();
  const res = await pool.query<{ id: string }>(
    `INSERT INTO spaces (name, normalized_name, description, creator_id)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [name, normalized, description, creator.id]
  );
  createdSpaceIds.push(res.rows[0].id);
  return res.rows[0].id;
}

async function joinSpace(user: TestUser, spaceId: string) {
  await pool.query(
    `INSERT INTO space_memberships (space_id, user_id)
     VALUES ($1, $2)
     ON CONFLICT (space_id, user_id) DO NOTHING`,
    [spaceId, user.id]
  );
}

async function leaveSpace(user: TestUser, spaceId: string) {
  await pool.query(
    `DELETE FROM space_memberships WHERE space_id = $1 AND user_id = $2`,
    [spaceId, user.id]
  );
}

async function followUser(follower: TestUser, following: TestUser) {
  await pool.query(
    `INSERT INTO user_follows (follower_id, following_id)
     VALUES ($1, $2)
     ON CONFLICT (follower_id, following_id) DO NOTHING`,
    [follower.id, following.id]
  );
}

async function blockBetween(blocker: TestUser, other: TestUser) {
  const [one, two] = [blocker.id, other.id].sort();
  await pool.query(
    `INSERT INTO user_relationships
       (pair_key, user_one_id, user_two_id, status, initiator_id, blocked_by)
     VALUES ($1, $2, $3, 'blocked', $4, $4)
     ON CONFLICT (pair_key) DO NOTHING`,
    [`${one}:${two}`, one, two, blocker.id]
  );
}

async function createPost(
  author: TestUser,
  opts: {
    text: string;
    ageMinutes?: number;
    spaceId?: string | null;
  }
): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO user_statuses
       (user_id, type, text_content, visibility, space_id, expires_at, created_at)
     VALUES ($1, 'text', $2, 'public', $3, NOW() + INTERVAL '23 hours', NOW() - ($4::int * INTERVAL '1 minute'))
     RETURNING id`,
    [author.id, opts.text, opts.spaceId ?? null, opts.ageMinutes ?? 5]
  );
  createdStatusIds.push(res.rows[0].id);
  return res.rows[0].id;
}

let viewer!: TestUser;
let followedAuthor!: TestUser;
let spaceAuthor!: TestUser;
let discoveryAuthor!: TestUser;
let popularAuthor!: TestUser;
let privateAuthor!: TestUser;
let blockedAuthor!: TestUser;
let feedbackAuthorA!: TestUser;
let feedbackAuthorB!: TestUser;
let spaceAlphaId!: string;
let spaceBetaId!: string;

let followedPostId!: string;
let spaceAlphaPosts: string[] = [];
let spaceBetaPostId!: string;
let discoveryPostId!: string;
let popularPostId!: string;
let privatePostId!: string;
let blockedPostId!: string;
let feedbackPostA!: string;
let feedbackPostB!: string;

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });

  viewer = await createUser("viewer");
  followedAuthor = await createUser("followed");
  spaceAuthor = await createUser("space_auth");
  discoveryAuthor = await createUser("discovery");
  popularAuthor = await createUser("popular");
  privateAuthor = await createUser("private", { privateAccount: true });
  blockedAuthor = await createUser("blocked");
  feedbackAuthorA = await createUser("fb_a");
  feedbackAuthorB = await createUser("fb_b");

  await followUser(viewer, followedAuthor);
  await blockBetween(viewer, blockedAuthor);

  // Isolate test viewer from pre-existing staging DB reposts (same pattern as feed-api.test.ts).
  const preexistingReposts = await pool.query<{ user_id: string }>(
    `SELECT DISTINCT user_id FROM reposts WHERE user_id <> $1`,
    [viewer.id]
  );
  for (const row of preexistingReposts.rows) {
    const [one, two] = [viewer.id, row.user_id].sort();
    await pool.query(
      `INSERT INTO user_relationships
         (pair_key, user_one_id, user_two_id, status, initiator_id, blocked_by)
       VALUES ($1, $2, $3, 'blocked', $4, $4)
       ON CONFLICT (pair_key) DO NOTHING`,
      [`${one}:${two}`, one, two, viewer.id]
    );
  }

  spaceAlphaId = await createSpace(`Alpha_${runId}`, spaceAuthor, "Design and photography");
  spaceBetaId = await createSpace(`Beta_${runId}`, spaceAuthor, "Coding and systems");
  await joinSpace(viewer, spaceAlphaId);

  followedPostId = await createPost(followedAuthor, {
    text: "Hello from followed creator",
    ageMinutes: 10,
  });

  // Create 8 posts in Space Alpha to test Space diversity cap & streak breaking.
  for (let i = 0; i < 8; i += 1) {
    const id = await createPost(spaceAuthor, {
      text: `Space Alpha update #${i} #design`,
      ageMinutes: 5 + i,
      spaceId: spaceAlphaId,
    });
    spaceAlphaPosts.push(id);
  }

  spaceBetaPostId = await createPost(spaceAuthor, {
    text: "Space Beta systems post",
    ageMinutes: 6,
    spaceId: spaceBetaId,
  });

  discoveryPostId = await createPost(discoveryAuthor, {
    text: "New creator sharing #robotics tips",
    ageMinutes: 12,
  });

  popularPostId = await createPost(popularAuthor, {
    text: "Unrelated viral post",
    ageMinutes: 12,
  });
  // Give popularPostId 15 reactions from discoveryAuthor/spaceAuthor? Better: give it reactions from other users.
  const likers = await Promise.all([
    createUser("liker1"),
    createUser("liker2"),
    createUser("liker3"),
    createUser("liker4"),
  ]);
  for (const liker of likers) {
    await pool.query(
      `INSERT INTO status_reactions (status_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [popularPostId, liker.id]
    );
  }

  privatePostId = await createPost(privateAuthor, {
    text: "Secret private account post",
    ageMinutes: 2,
  });

  blockedPostId = await createPost(blockedAuthor, {
    text: "Blocked user post",
    ageMinutes: 2,
  });

  feedbackPostA = await createPost(feedbackAuthorA, {
    text: "Unique topic #origami folding tutorial",
    ageMinutes: 15,
  });
  feedbackPostB = await createPost(feedbackAuthorB, {
    text: "Unique topic #astronomy stargazing guide",
    ageMinutes: 15,
  });
});

afterAll(async () => {
  try {
    if (createdStatusIds.length > 0) {
      await pool.query(`DELETE FROM user_statuses WHERE id = ANY($1::uuid[])`, [
        createdStatusIds,
      ]);
    }
    if (createdSpaceIds.length > 0) {
      await pool.query(`DELETE FROM spaces WHERE id = ANY($1::uuid[])`, [
        createdSpaceIds,
      ]);
    }
    if (createdUserIds.length > 0) {
      await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [
        createdUserIds,
      ]);
    }
  } finally {
    await closeDatabasePool();
  }
});

describe("Adaptive Hybrid Personalized Feed", () => {
  it("gives followed-user and joined-Space posts visibility while excluding private and blocked posts", async () => {
    const res = await request(app)
      .get("/api/feed?limit=50&seed=initial-check")
      .set(auth(viewer));
    expect(res.status).toBe(200);
    const items = res.body.data.items as Array<Record<string, unknown>>;
    const ids = items.map((i) => i.id);

    expect(ids).toContain(followedPostId);
    const followedItem = items.find((i) => i.id === followedPostId);
    expect(followedItem?.feedSource).toBe("mutual");

    expect(ids).toContain(spaceAlphaPosts[0]);
    const spaceItem = items.find((i) => i.id === spaceAlphaPosts[0]);
    expect(spaceItem?.feedSource).toBe("recommended");
    expect(spaceItem?.recommendationReason).toBe("From a Space you joined");

    expect(ids).not.toContain(privatePostId);
    expect(ids).not.toContain(blockedPostId);
  });

  it("removes joined-Space boost immediately after leaving a Space", async () => {
    await leaveSpace(viewer, spaceAlphaId);
    const res = await request(app)
      .get("/api/feed?limit=50&seed=after-leave-space")
      .set(auth(viewer));
    expect(res.status).toBe(200);
    const items = res.body.data.items as Array<Record<string, unknown>>;
    const alphaItem = items.find((i) => i.id === spaceAlphaPosts[0]);
    if (alphaItem) {
      expect(alphaItem.recommendationReason).not.toBe("From a Space you joined");
    }
    await joinSpace(viewer, spaceAlphaId);
  });

  it("prevents a single active Space or author from dominating consecutive feed positions", async () => {
    const res = await request(app)
      .get("/api/feed?limit=50&seed=diversity-check")
      .set(auth(viewer));
    expect(res.status).toBe(200);
    const items = res.body.data.items as Array<Record<string, unknown>>;
    const top5Ids = items.slice(0, 5).map((i) => i.id);
    const alphaInTop5 = top5Ids.filter((id) =>
      spaceAlphaPosts.includes(String(id))
    );
    expect(alphaInTop5.length).toBeLessThan(5);

    // Verify no author dominates consecutive slots in the top 10 of the actual feed.
    let maxAuthorStreak = 1;
    let currentStreak = 1;
    for (let i = 1; i < Math.min(items.length, 10); i += 1) {
      if (items[i].userId === items[i - 1].userId) {
        currentStreak += 1;
        maxAuthorStreak = Math.max(maxAuthorStreak, currentStreak);
      } else {
        currentStreak = 1;
      }
    }
    expect(maxAuthorStreak).toBeLessThanOrEqual(3);
  });

  it("supports interest-based discovery for emerging creators over unrelated popular posts", async () => {
    await request(app)
      .put("/api/feed/preferences")
      .set(auth(viewer))
      .send({ interests: ["robotics"], excludedTopics: [] });

    const res = await request(app)
      .get("/api/feed?limit=50&seed=discovery-robotics")
      .set(auth(viewer));
    expect(res.status).toBe(200);
    const items = res.body.data.items as Array<Record<string, unknown>>;
    const discIdx = items.findIndex((i) => i.id === discoveryPostId);
    const popIdx = items.findIndex((i) => i.id === popularPostId);
    expect(discIdx).toBeGreaterThanOrEqual(0);
    if (popIdx >= 0) {
      expect(discIdx).toBeLessThan(popIdx);
    }
  });

  it("paginates stably with cursor and produces zero duplicates across pages", async () => {
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (let p = 0; p < 10; p += 1) {
      const q = cursor
        ? `?limit=4&cursor=${encodeURIComponent(cursor)}`
        : "?limit=4&seed=cursor-stability";
      const res = await request(app).get(`/api/feed${q}`).set(auth(viewer));
      expect(res.status).toBe(200);
      const pageItems = res.body.data.items as Array<{ id: string }>;
      for (const item of pageItems) {
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
      }
      if (!res.body.data.hasMore) break;
      cursor = res.body.data.nextCursor;
      expect(cursor).toBeTruthy();
    }
    expect(seen.size).toBeGreaterThanOrEqual(6);
  });

  it("handles not_interested, show_more, and show_less feedback and adapts ranking", async () => {
    const showMoreRes = await request(app)
      .post(`/api/feed/${feedbackPostA}/feedback`)
      .set(auth(viewer))
      .send({ feedbackType: "show_more" });
    expect(showMoreRes.status).toBe(200);
    expect(showMoreRes.body.data.hidden).toBe(false);

    const showLessRes = await request(app)
      .post(`/api/feed/${feedbackPostB}/feedback`)
      .set(auth(viewer))
      .send({ feedbackType: "show_less" });
    expect(showLessRes.status).toBe(200);
    expect(showLessRes.body.data.hidden).toBe(false);

    const feedAfter = await request(app)
      .get("/api/feed?limit=50&seed=feedback-rank")
      .set(auth(viewer));
    expect(feedAfter.status).toBe(200);
    const items = feedAfter.body.data.items as Array<{ id: string }>;
    const idxA = items.findIndex((i) => i.id === feedbackPostA);
    const idxB = items.findIndex((i) => i.id === feedbackPostB);
    expect(idxA).toBeGreaterThanOrEqual(0);
    if (idxB >= 0) {
      expect(idxA).toBeLessThan(idxB);
    }

    const notIntRes = await request(app)
      .post(`/api/feed/${feedbackPostB}/feedback`)
      .set(auth(viewer))
      .send({ feedbackType: "not_interested" });
    expect(notIntRes.status).toBe(200);
    expect(notIntRes.body.data.hidden).toBe(true);

    const feedAfterHide = await request(app)
      .get("/api/feed?limit=50&seed=feedback-hidden")
      .set(auth(viewer));
    const hiddenIds = (feedAfterHide.body.data.items as Array<{ id: string }>).map(
      (i) => i.id
    );
    expect(hiddenIds).not.toContain(feedbackPostB);
  });

  it("keeps database query count bounded with no N+1 queries", async () => {
    const spy = vi.spyOn(db, "query");
    try {
      const res = await request(app)
        .get("/api/feed?limit=20&seed=query-count-check")
        .set(auth(viewer));
      expect(res.status).toBe(200);
      // Bounded constant number of queries regardless of feed item count (no N+1).
      expect(spy.mock.calls.length).toBeLessThanOrEqual(18);
    } finally {
      spy.mockRestore();
    }
  });
});
