import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { buildPairKey } from "../src/modules/relationships/relationships.queries";
import {
  getPostsByHashtag,
  unifiedSearch,
} from "../src/modules/search/search.service";
import { signAuthToken } from "../src/utils/jwt";

const app = createApp();
const runId = Date.now().toString();
const tagToken = `qmeetp5_${runId}`;

interface TestUser {
  id: string;
  email: string;
  username: string;
  token: string;
}

const createdUserIds: string[] = [];
const createdStatusIds: string[] = [];
let viewer: TestUser;
let author: TestUser;
let blockedUser: TestUser;
let inactiveUser: TestUser;
let reposter: TestUser;

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string, isActive = true): Promise<TestUser> {
  const email = `srch_p5_${runId}_${suffix}@example.com`;
  const username = `sp5${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [`srch-p5-${runId}-${suffix}`, `SearchP5 ${suffix}`, email, username, isActive]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, username, token: signAuthToken({ sub: id, email }) };
}

async function clearSearchRateLimit(userId: string) {
  await pool.query(`DELETE FROM rate_limit_counters WHERE key = $1`, [
    `rl:user:search:user:${userId}`,
  ]);
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  viewer = await createUser("viewer");
  author = await createUser("author");
  blockedUser = await createUser("blocked");
  inactiveUser = await createUser("inactive", false);
  reposter = await createUser("rep");

  const pair = buildPairKey(viewer.id, blockedUser.id);
  await pool.query(
    `INSERT INTO user_relationships (pair_key, user_one_id, user_two_id, status, initiator_id, blocked_by)
     VALUES ($1, $2, $3, 'blocked', $4, $4)
     ON CONFLICT (pair_key) DO NOTHING`,
    [pair.pairKey, pair.userOneId, pair.userTwoId, viewer.id]
  );
});

afterAll(async () => {
  await clearSearchRateLimit(viewer.id);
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

describe("Phase 5: Search API Optimization & Correctness", () => {
  it("supports type=top, people, posts, hashtags, GET /hashtags/:tag, saved/repost state, substring matching, blocks, deterministic order, and undefined viewer", async () => {
    // 1. Create two posts with identical created_at and hashtag + substring keyword
    const sameTs = new Date("2026-12-30T11:00:00.000Z");
    const post1Res = await request(app)
      .post("/api/statuses")
      .set(auth(author))
      .send({ textContent: `Superprogramming #${tagToken} hello` });
    expect(post1Res.status).toBe(201);
    const post1Id = post1Res.body.data.id as string;
    createdStatusIds.push(post1Id);

    const post2Res = await request(app)
      .post("/api/statuses")
      .set(auth(author))
      .send({ textContent: `Subprogramming #${tagToken} world` });
    expect(post2Res.status).toBe(201);
    const post2Id = post2Res.body.data.id as string;
    createdStatusIds.push(post2Id);

    await pool.query(
      `UPDATE user_statuses SET created_at = $1 WHERE id = ANY($2::uuid[])`,
      [sameTs, [post1Id, post2Id]]
    );

    // Blocked & inactive user posts with same keyword/hashtag must never appear
    const blockedPost = await request(app)
      .post("/api/statuses")
      .set(auth(blockedUser))
      .send({ textContent: `Blockedprogramming #${tagToken}` });
    createdStatusIds.push(blockedPost.body.data.id as string);

    const inactivePostRes = await pool.query<{ id: string }>(
      `INSERT INTO user_statuses (user_id, type, text_content, visibility)
       VALUES ($1, 'text', $2, 'public') RETURNING id`,
      [inactiveUser.id, `Inactiveprogramming #${tagToken}`]
    );
    createdStatusIds.push(inactivePostRes.rows[0].id);

    // Save & repost post1 as viewer, plus repost as reposter (repostCount = 2)
    expect((await request(app).post(`/api/statuses/${post1Id}/save`).set(auth(viewer))).status).toBe(200);
    expect((await request(app).post(`/api/statuses/${post1Id}/repost`).set(auth(viewer)).send({})).status).toBe(200);
    expect((await request(app).post(`/api/statuses/${post1Id}/repost`).set(auth(reposter)).send({})).status).toBe(200);

    // 2. Substring matching compatibility (ILIKE '%ogram%')
    const postsRes = await request(app)
      .get(`/api/search?q=ogram&type=posts&page=1&limit=10`)
      .set(auth(viewer));
    expect(postsRes.status).toBe(200);
    const postIds = (postsRes.body.data.posts as Array<{ id: string }>).map((p) => p.id);
    expect(postIds).toContain(post1Id);
    expect(postIds).toContain(post2Id);
    expect(postIds).not.toContain(blockedPost.body.data.id);
    expect(postIds).not.toContain(inactivePostRes.rows[0].id);

    const foundP1 = (postsRes.body.data.posts as Array<Record<string, unknown>>).find((p) => p.id === post1Id)!;
    expect(foundP1.savedByMe).toBe(true);
    expect(foundP1.repostedByMe).toBe(true);
    expect(foundP1.repostCount).toBe(2);

    // 3. Deterministic tie-breaking on identical created_at (id DESC)
    const expectedOrder = [post1Id, post2Id].sort((a, b) => (a > b ? -1 : 1));
    const tagP1 = await request(app)
      .get(`/api/search/hashtags/${tagToken}?page=1&limit=1`)
      .set(auth(viewer));
    const tagP2 = await request(app)
      .get(`/api/search/hashtags/${tagToken}?page=2&limit=1`)
      .set(auth(viewer));
    expect(tagP1.status).toBe(200);
    expect(tagP2.status).toBe(200);
    expect(tagP1.body.data.items[0].id).toBe(expectedOrder[0]);
    expect(tagP2.body.data.items[0].id).toBe(expectedOrder[1]);
    expect(tagP1.body.pagination.total).toBe(2);

    // 4. type=people excludes blocked & inactive users
    const peopleRes = await request(app)
      .get(`/api/search?q=${encodeURIComponent(`sp5${runId}`)}&type=people`)
      .set(auth(viewer));
    expect(peopleRes.status).toBe(200);
    const peopleIds = (peopleRes.body.data.people as Array<{ id: string }>).map((u) => u.id);
    expect(peopleIds).toContain(author.id);
    expect(peopleIds).not.toContain(blockedUser.id);
    expect(peopleIds).not.toContain(inactiveUser.id);

    // 5. type=hashtags & type=top
    const hashtagsRes = await request(app)
      .get(`/api/search?q=${encodeURIComponent(tagToken)}&type=hashtags`)
      .set(auth(viewer));
    expect(hashtagsRes.status).toBe(200);
    expect(hashtagsRes.body.data.hashtags.some((h: { name: string }) => h.name === tagToken)).toBe(true);

    const topRes = await request(app)
      .get(`/api/search?q=${encodeURIComponent(tagToken)}&type=top`)
      .set(auth(viewer));
    expect(topRes.status).toBe(200);
    expect(topRes.body.data.posts.length).toBeGreaterThanOrEqual(2);

    // 6. Undefined/empty viewer preserves false booleans and accurate repostCount
    const anonPosts = await unifiedSearch("", { q: "ogram", type: "posts", page: 1, limit: 10 });
    const anonP1 = anonPosts.posts.find((p) => p.id === post1Id)!;
    expect(anonP1.savedByMe).toBe(false);
    expect(anonP1.repostedByMe).toBe(false);
    expect(anonP1.reactedByMe).toBe(false);
    expect(anonP1.repostCount).toBe(2);

    const anonTag = await getPostsByHashtag("", tagToken, 1, 10);
    expect(anonTag.items.find((p) => p.id === post1Id)?.repostCount).toBe(2);

    // 7. Rate limiting on GET /api/search/hashtags/:tag (15 req/min)
    await clearSearchRateLimit(viewer.id);
    let hit429 = false;
    for (let i = 0; i < 16; i += 1) {
      const r = await request(app)
        .get(`/api/search/hashtags/${tagToken}?page=1&limit=1`)
        .set(auth(viewer));
      if (r.status === 429) {
        hit429 = true;
        expect(r.body.error.code).toBe("SEARCH_RATE_LIMIT_EXCEEDED");
        break;
      }
      expect(r.status).toBe(200);
    }
    expect(hit429).toBe(true);
  });
});
