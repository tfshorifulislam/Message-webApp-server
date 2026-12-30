import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { buildPairKey } from "../src/modules/relationships/relationships.queries";
import { listPublicStatuses } from "../src/modules/statuses/statuses.service";
import { signAuthToken } from "../src/utils/jwt";

const app = createApp();
const runId = Date.now().toString();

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
let blockedAuthor: TestUser;
let reposter1: TestUser;
let reposter2: TestUser;

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `st_p3_${runId}_${suffix}@example.com`;
  const username = `stp3${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active)
     VALUES ($1, $2, $3, $4, TRUE)
     RETURNING id`,
    [`st-p3-${runId}-${suffix}`, `Status P3 ${suffix}`, email, username]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, username, token: signAuthToken({ sub: id, email }) };
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  viewer = await createUser("viewer");
  author = await createUser("author");
  blockedAuthor = await createUser("blocked");
  reposter1 = await createUser("rep1");
  reposter2 = await createUser("rep2");

  const pair = buildPairKey(viewer.id, blockedAuthor.id);
  await pool.query(
    `INSERT INTO user_relationships (pair_key, user_one_id, user_two_id, status, initiator_id, blocked_by)
     VALUES ($1, $2, $3, 'blocked', $4, $4)
     ON CONFLICT (pair_key) DO NOTHING`,
    [pair.pairKey, pair.userOneId, pair.userTwoId, viewer.id]
  );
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

describe("Phase 3: GET /api/statuses inlined saved/repost & exact block lookup", () => {
  it("hydrates savedByMe, repostedByMe, repostCount, mentions, polls, reactions, pagination, undefined viewer, and blocks", async () => {
    // 1. Create a text post with a @mention
    const post1Res = await request(app)
      .post("/api/statuses")
      .set(auth(author))
      .send({ textContent: `Hello @${viewer.username} check this out` });
    expect(post1Res.status).toBe(201);
    const post1Id = post1Res.body.data.id as string;
    createdStatusIds.push(post1Id);

    // 2. Create a poll post
    const pollRes = await request(app)
      .post("/api/polls")
      .set(auth(author))
      .send({
        question: "Best DB?",
        options: ["PostgreSQL", "SQLite"],
        durationHours: 24,
      });
    expect(pollRes.status).toBe(201);
    const pollPostId = pollRes.body.data.id as string;
    createdStatusIds.push(pollPostId);

    // 3. Create a post by blockedAuthor
    const blockedRes = await request(app)
      .post("/api/statuses")
      .set(auth(blockedAuthor))
      .send({ textContent: "Hidden from viewer" });
    expect(blockedRes.status).toBe(201);
    createdStatusIds.push(blockedRes.body.data.id as string);

    // Viewer saves post1, reacts to post1, and reposts post1; reposter1 & reposter2 also repost post1 (total repostCount = 3)
    expect((await request(app).post(`/api/statuses/${post1Id}/save`).set(auth(viewer))).status).toBe(200);
    expect((await request(app).post(`/api/statuses/${post1Id}/reaction`).set(auth(viewer)).send({ reacted: true })).status).toBe(200);
    expect((await request(app).post(`/api/statuses/${post1Id}/repost`).set(auth(viewer)).send({})).status).toBe(200);
    expect((await request(app).post(`/api/statuses/${post1Id}/repost`).set(auth(reposter1)).send({})).status).toBe(200);
    expect((await request(app).post(`/api/statuses/${post1Id}/repost`).set(auth(reposter2)).send({})).status).toBe(200);

    // Query GET /api/statuses filtered by author
    const listRes = await request(app)
      .get(`/api/statuses?userId=${author.id}&page=1&limit=10`)
      .set(auth(viewer));
    expect(listRes.status).toBe(200);
    expect(listRes.body.pagination).toEqual({
      page: 1,
      limit: 10,
      total: 2,
      totalPages: 1,
    });

    const items = listRes.body.data as Array<Record<string, unknown>>;
    expect(items).toHaveLength(2);

    const p1 = items.find((i) => i.id === post1Id)!;
    expect(p1.savedByMe).toBe(true);
    expect(p1.repostedByMe).toBe(true);
    expect(p1.repostCount).toBe(3);
    expect(p1.reactedByMe).toBe(true);
    expect(p1.reactionCount).toBe(1);
    expect(p1.mentionedUsers).toEqual([{ id: viewer.id, username: viewer.username }]);

    const p2 = items.find((i) => i.id === pollPostId)!;
    expect(p2.savedByMe).toBe(false);
    expect(p2.repostedByMe).toBe(false);
    expect(p2.repostCount).toBe(0);
    expect((p2.poll as { question: string }).question).toBe("Best DB?");

    // Undefined viewerUserId preserves false values for viewer-specific booleans while keeping repostCount
    const anon = await listPublicStatuses({ page: 1, limit: 10, userId: author.id });
    const anonP1 = anon.items.find((i) => i.id === post1Id)!;
    expect(anonP1.savedByMe).toBe(false);
    expect(anonP1.repostedByMe).toBe(false);
    expect(anonP1.reactedByMe).toBe(false);
    expect(anonP1.repostCount).toBe(3);

    // Blocked author filter returns empty items & total=0
    const blockedList = await request(app)
      .get(`/api/statuses?userId=${blockedAuthor.id}`)
      .set(auth(viewer));
    expect(blockedList.status).toBe(200);
    expect(blockedList.body.data).toEqual([]);
    expect(blockedList.body.pagination.total).toBe(0);

    // Empty page past end preserves accurate total
    const emptyPage = await request(app)
      .get(`/api/statuses?userId=${author.id}&page=5&limit=10`)
      .set(auth(viewer));
    expect(emptyPage.status).toBe(200);
    expect(emptyPage.body.data).toEqual([]);
    expect(emptyPage.body.pagination).toEqual({
      page: 5,
      limit: 10,
      total: 2,
      totalPages: 1,
    });
  });
});
