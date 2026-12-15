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
  username: string;
  token: string;
}

const users: Record<string, TestUser> = {};
const createdUserIds: string[] = [];
const createdStatusIds: string[] = [];
const posts: Record<string, string> = {};
const MISSING_UUID = "99999999-9999-4999-8999-999999999999";

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string, isActive = true): Promise<TestUser> {
  const email = `feed_${runId}_${suffix}@example.com`;
  const username = `fd${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [
      `feed-test-${runId}-${suffix}`,
      `Feed ${suffix}`,
      email,
      username,
      isActive,
    ]
  );
  createdUserIds.push(res.rows[0].id);
  return {
    id: res.rows[0].id,
    email,
    username,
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
    text: string;
    ageMinutes: number;
    expiresInMinutes?: number;
    deleted?: boolean;
  }
) {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO user_statuses
       (user_id, type, text_content, visibility, expires_at, created_at, deleted_at)
     VALUES ($1, 'text', $2, 'public',
             NOW() + ($3::int * INTERVAL '1 minute'),
             NOW() - ($4::int * INTERVAL '1 minute'),
             $5)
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

async function getFeed(user: TestUser, query = "?limit=50") {
  return request(app).get(`/api/feed${query}`).set(auth(user));
}

function findItem(res: { body: { data: { items: Array<Record<string, unknown>> } } }, postId: string) {
  return res.body.data.items.find((item) => item.id === postId);
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });

  users.viewerA = await createUser("a");
  users.viewerB = await createUser("b");
  users.viewerC = await createUser("c");
  users.viewerD = await createUser("d");
  users.viewerE = await createUser("e");
  users.viewerEmpty = await createUser("empty");
  users.prefsUser = await createUser("prefs");
  users.mutualAuthor = await createUser("mutual");
  users.publicAuthor = await createUser("public");
  users.blockedAuthor = await createUser("blocked");
  users.reverseBlocker = await createUser("revblock");
  users.inactiveAuthor = await createUser("inactive", false);

  // Mutual friendship: viewerA <-> mutualAuthor (canonical ordering).
  const [mfOne, mfTwo] = [users.viewerA.id, users.mutualAuthor.id].sort();
  await pool.query(
    `INSERT INTO mutual_friendships (user_one_id, user_two_id, accepted_request_id)
     VALUES ($1, $2, NULL)`,
    [mfOne, mfTwo]
  );

  // Blocks: A blocked blockedAuthor; reverseBlocker blocked A.
  await blockBetween(users.viewerA, users.blockedAuthor);
  await blockBetween(users.reverseBlocker, users.viewerA);
  // viewerEmpty blocks every fixture author (scoped empty-feed test).
  for (const author of [
    users.mutualAuthor,
    users.publicAuthor,
    users.blockedAuthor,
    users.reverseBlocker,
    users.inactiveAuthor,
  ]) {
    await blockBetween(users.viewerEmpty, author);
  }

  await createPost("M1", users.mutualAuthor, {
    text: "hello from your mutual friend",
    ageMinutes: 10,
  });
  await createPost("H2", users.mutualAuthor, {
    text: "more #travel stories here",
    ageMinutes: 15,
  });
  await createPost("PA1", users.publicAuthor, {
    text: "gardening tips for spring #gardening",
    ageMinutes: 5,
  });
  await createPost("PA2", users.publicAuthor, {
    text: "cooking recipes for tonight",
    ageMinutes: 20,
  });
  await createPost("PA3", users.publicAuthor, {
    text: "daily journal entry",
    ageMinutes: 30,
  });
  await createPost("H1", users.publicAuthor, {
    text: "#travel diaries from the road",
    ageMinutes: 35,
  });
  await createPost("X1", users.blockedAuthor, {
    text: "blocked author post",
    ageMinutes: 8,
  });
  await createPost("X2", users.reverseBlocker, {
    text: "reverse blocked author post",
    ageMinutes: 8,
  });
  await createPost("E1", users.publicAuthor, {
    text: "expired post",
    ageMinutes: 6,
    expiresInMinutes: -60,
  });
  await createPost("D1", users.publicAuthor, {
    text: "deleted post",
    ageMinutes: 6,
    deleted: true,
  });
  await createPost("O1", users.viewerA, {
    text: "my own post",
    ageMinutes: 4,
  });
  await createPost("I1", users.inactiveAuthor, {
    text: "inactive author post",
    ageMinutes: 7,
  });

  // Engagement history: A liked one publicAuthor post; E liked a #travel post.
  await pool.query(
    `INSERT INTO status_reactions (status_id, user_id, reaction)
     VALUES ($1, $2, 'love'), ($3, $4, 'love')`,
    [posts.PA3, users.viewerA.id, posts.H1, users.viewerE.id]
  );

  // Explicit interest for A.
  await pool.query(
    `INSERT INTO feed_preferences (user_id, interests, excluded_topics)
     VALUES ($1, ARRAY['gardening'], '{}')`,
    [users.viewerA.id]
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

describe("Feed API security and validation", () => {
  it("requires authentication on every route", async () => {
    expect((await request(app).get("/api/feed")).status).toBe(401);
    expect(
      (await request(app).post(`/api/feed/${posts.PA1}/hide`)).status
    ).toBe(401);
    expect((await request(app).get("/api/feed/preferences")).status).toBe(401);
    expect(
      (await request(app).put("/api/feed/preferences").send({ interests: [] }))
        .status
    ).toBe(401);
  });

  it("validates limit and cursor", async () => {
    expect((await getFeed(users.viewerA, "?limit=51")).status).toBe(400);
    expect((await getFeed(users.viewerA, "?limit=0")).status).toBe(400);
    expect((await getFeed(users.viewerA, "?cursor=garbage")).status).toBe(400);
  });
});

describe("Feed classification and personalized ranking", () => {
  it("classifies mutual / recommended / public per user", async () => {
    const feedA = await getFeed(users.viewerA);
    expect(feedA.status).toBe(200);
    expect(feedA.body.success).toBe(true);
    expect(feedA.body.data.nextCursor === null || typeof feedA.body.data.nextCursor === "string").toBe(true);
    expect(typeof feedA.body.data.hasMore).toBe("boolean");

    expect(findItem(feedA, posts.M1)?.feedSource).toBe("mutual");
    expect(findItem(feedA, posts.H2)?.feedSource).toBe("mutual");

    const pa1 = findItem(feedA, posts.PA1);
    expect(pa1?.feedSource).toBe("recommended");
    expect(String(pa1?.recommendationReason ?? "")).toContain("gardening");
    // Existing Status response fields are preserved.
    expect(pa1?.author).toMatchObject({ id: users.publicAuthor.id });
    expect(typeof pa1?.reactionCount).toBe("number");
    expect(pa1?.expiresAt === null || typeof pa1?.expiresAt === "string").toBe(true);

    expect(findItem(feedA, posts.PA2)?.feedSource).toBe("public");

    const feedB = await getFeed(users.viewerB);
    expect(findItem(feedB, posts.PA1)?.feedSource).toBe("public");
    expect(findItem(feedB, posts.M1)?.feedSource).toBe("public");
  });

  it("ranks differently for different users", async () => {
    const feedA = await getFeed(users.viewerA);
    const feedB = await getFeed(users.viewerB);
    const idsA = feedA.body.data.items.map((i: { id: string }) => i.id);
    const idsB = feedB.body.data.items.map((i: { id: string }) => i.id);

    // A: mutual boost puts M1 ahead of the (newer) PA1.
    expect(idsA.indexOf(posts.M1)).toBeLessThan(idsA.indexOf(posts.PA1));
    // B: no relationships/interests, so recency wins and PA1 (newer) is first.
    expect(idsB.indexOf(posts.PA1)).toBeLessThan(idsB.indexOf(posts.M1));
  });

  it("recommends posts matching topics learned from past likes", async () => {
    const feedE = await getFeed(users.viewerE);
    const h2 = findItem(feedE, posts.H2);
    expect(h2?.feedSource).toBe("recommended");
    expect(h2?.recommendationReason).toBe("Based on posts you've liked");
  });

  it("reports author isVerified from verified_until in feed items", async () => {
    try {
      await pool.query(
        `UPDATE users SET verified_until = NOW() + INTERVAL '1 day' WHERE id = $1`,
        [users.publicAuthor.id]
      );
      const active = await getFeed(users.viewerA);
      expect(active.status).toBe(200);
      expect(findItem(active, posts.PA1)?.author?.isVerified).toBe(true);
      expect(findItem(active, posts.PA1)?.author?.verifiedUntil).toBeTruthy();

      await pool.query(
        `UPDATE users SET verified_until = NOW() - INTERVAL '1 day' WHERE id = $1`,
        [users.publicAuthor.id]
      );
      const expired = await getFeed(users.viewerA);
      expect(findItem(expired, posts.PA1)?.author?.isVerified).toBe(false);
    } finally {
      await pool.query(
        `UPDATE users SET verified_until = NULL WHERE id = $1`,
        [users.publicAuthor.id]
      );
    }
  });
});

describe("Feed eligibility filtering", () => {
  it("excludes blocked (both directions), deleted, own and inactive-author posts", async () => {
    const feedA = await getFeed(users.viewerA);
    for (const key of ["X1", "X2", "D1", "O1", "I1"]) {
      expect(findItem(feedA, posts[key]), key).toBeUndefined();
    }

    const feedB = await getFeed(users.viewerB);
    for (const key of ["D1", "I1"]) {
      expect(findItem(feedB, posts[key]), key).toBeUndefined();
    }
  });

  it("returns no fixture posts for a viewer who blocked every fixture author", async () => {
    const res = await getFeed(users.viewerEmpty);
    expect(res.status).toBe(200);
    const fixtureAuthorIds = new Set(
      [
        users.mutualAuthor.id,
        users.publicAuthor.id,
        users.blockedAuthor.id,
        users.reverseBlocker.id,
        users.inactiveAuthor.id,
      ]
    );
    const leaked = res.body.data.items.filter((i: { userId: string }) =>
      fixtureAuthorIds.has(i.userId)
    );
    expect(leaked).toEqual([]);
  });
});

describe("Feed preferences", () => {
  it("defaults to empty lists and normalizes updates", async () => {
    const initial = await request(app)
      .get("/api/feed/preferences")
      .set(auth(users.prefsUser));
    expect(initial.status).toBe(200);
    expect(initial.body.data).toEqual({ interests: [], excludedTopics: [] });

    const updated = await request(app)
      .put("/api/feed/preferences")
      .set(auth(users.prefsUser))
      .send({
        interests: [" Gardening ", "#GARDENING", "Cooking"],
        excludedTopics: [" Sports ", "sports"],
      });
    expect(updated.status).toBe(200);
    expect(updated.body.data).toEqual({
      interests: ["gardening", "cooking"],
      excludedTopics: ["sports"],
    });

    const partial = await request(app)
      .put("/api/feed/preferences")
      .set(auth(users.prefsUser))
      .send({ excludedTopics: ["news"] });
    expect(partial.status).toBe(200);
    expect(partial.body.data).toEqual({
      interests: ["gardening", "cooking"],
      excludedTopics: ["news"],
    });

    // Another user's preferences are unaffected.
    const other = await request(app)
      .get("/api/feed/preferences")
      .set(auth(users.viewerB));
    expect(other.body.data).toEqual({ interests: [], excludedTopics: [] });
  });

  it("enforces preference limits", async () => {
    const tooManyInterests = await request(app)
      .put("/api/feed/preferences")
      .set(auth(users.prefsUser))
      .send({ interests: Array.from({ length: 31 }, (_, i) => `t${i}`) });
    expect(tooManyInterests.status).toBe(400);

    const tooLong = await request(app)
      .put("/api/feed/preferences")
      .set(auth(users.prefsUser))
      .send({ interests: ["x".repeat(51)] });
    expect(tooLong.status).toBe(400);

    const tooManyExcluded = await request(app)
      .put("/api/feed/preferences")
      .set(auth(users.prefsUser))
      .send({ excludedTopics: Array.from({ length: 21 }, (_, i) => `t${i}`) });
    expect(tooManyExcluded.status).toBe(400);
  });

  it("excludes posts matching excluded topics", async () => {
    const put = await request(app)
      .put("/api/feed/preferences")
      .set(auth(users.viewerC))
      .send({ excludedTopics: ["cooking"] });
    expect(put.status).toBe(200);

    const feedC = await getFeed(users.viewerC);
    expect(findItem(feedC, posts.PA2)).toBeUndefined();
    expect(findItem(feedC, posts.PA1)).toBeTruthy();
  });
});

describe("Feed hide", () => {
  it("hides a post per-user without deleting it for others", async () => {
    const res = await request(app)
      .post(`/api/feed/${posts.PA2}/hide`)
      .set(auth(users.viewerB));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ postId: posts.PA2, hidden: true });

    const again = await request(app)
      .post(`/api/feed/${posts.PA2}/hide`)
      .set(auth(users.viewerB));
    expect(again.status).toBe(200);

    const feedB = await getFeed(users.viewerB);
    expect(findItem(feedB, posts.PA2)).toBeUndefined();

    const feedA = await getFeed(users.viewerA);
    expect(findItem(feedA, posts.PA2)).toBeTruthy();
  });

  it("rejects hiding inaccessible posts and invalid ids", async () => {
    const missing = await request(app)
      .post(`/api/feed/${MISSING_UUID}/hide`)
      .set(auth(users.viewerB));
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("POST_NOT_FOUND");

    const deleted = await request(app)
      .post(`/api/feed/${posts.D1}/hide`)
      .set(auth(users.viewerB));
    expect(deleted.status).toBe(404);

    const blocked = await request(app)
      .post(`/api/feed/${posts.X1}/hide`)
      .set(auth(users.viewerA));
    expect(blocked.status).toBe(404);

    const invalid = await request(app)
      .post("/api/feed/abc/hide")
      .set(auth(users.viewerB));
    expect(invalid.status).toBe(400);
  });
});

describe("Feed cursor pagination", () => {
  it("pages without duplicates and terminates with hasMore=false", async () => {
    const seen = new Set<string>();
    let cursor: string | null = null;
    let pages = 0;
    let lastHasMore = true;

    while (pages < 25) {
      const query = cursor
        ? `?limit=2&cursor=${encodeURIComponent(cursor)}`
        : "?limit=2";
      const res = await getFeed(users.viewerD, query);
      expect(res.status).toBe(200);
      const { items, nextCursor, hasMore } = res.body.data;
      expect(items.length).toBeLessThanOrEqual(2);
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
    // Fixture posts are reachable through pagination for an unconnected viewer.
    for (const key of ["M1", "PA1", "PA2", "PA3", "H1", "H2"]) {
      expect(seen.has(posts[key]), key).toBe(true);
    }
  });

  it("rejects tampered cursors", async () => {
    const res = await getFeed(
      users.viewerD,
      "?limit=2&cursor=eyJ2IjoxLCJzIjo5LCJjIjo5LCJpIjoieCJ9.invalidsignature"
    );
    expect(res.status).toBe(400);
  });
});

describe("Feed personalization from comments, mutual engagement and reports", () => {
  const extraUsers: { commenter?: TestUser; reporter?: TestUser } = {};
  const extraPosts: { reportedFresh?: string } = {};

  beforeAll(async () => {
    extraUsers.commenter = await createUser("commenter");
    extraUsers.reporter = await createUser("reporter");
    const secondMutual = await createUser("mutual2");

    // Commenter commented three times on publicAuthor's PA3 ("daily
    // journal entry"): comment affinity for that author, without any
    // learned-topic overlap for PA2 ("cooking recipes for tonight").
    for (let i = 0; i < 3; i += 1) {
      await pool.query(
        `WITH c AS (SELECT gen_random_uuid() AS id)
         INSERT INTO post_comments
           (id, post_id, user_id, parent_comment_id, root_comment_id, content)
         SELECT c.id, $1, $2, NULL, c.id, $3 FROM c`,
        [posts.PA3, extraUsers.commenter.id, `thoughtful comment ${i}`]
      );
    }
    // One Day view so the status_views history slice is exercised too.
    await pool.query(
      `INSERT INTO status_views (status_id, user_id) VALUES ($1, $2)
       ON CONFLICT DO NOTHING`,
      [posts.H1, extraUsers.commenter.id]
    );

    // viewerA gains a second mutual friend; both mutual friends reacted
    // to publicAuthor's PA2.
    const [mfOne, mfTwo] = [users.viewerA.id, secondMutual.id].sort();
    await pool.query(
      `INSERT INTO mutual_friendships (user_one_id, user_two_id, accepted_request_id)
       VALUES ($1, $2, NULL)
       ON CONFLICT DO NOTHING`,
      [mfOne, mfTwo]
    );
    await pool.query(
      `INSERT INTO status_reactions (status_id, user_id, reaction)
       VALUES ($1, $2, 'love'), ($3, $4, 'love')
       ON CONFLICT DO NOTHING`,
      [
        posts.PA2,
        users.mutualAuthor.id,
        posts.PA2,
        secondMutual.id,
      ]
    );

    // Reporter explicitly reported publicAuthor (user-level report).
    await pool.query(
      `INSERT INTO user_reports (reporter_id, reported_user_id, reason)
       VALUES ($1, $2, 'spam')`,
      [extraUsers.reporter!.id, users.publicAuthor.id]
    );

    // Dedicated fresh post (age 0, safely inside the bounded candidate
    // window) by an author the reporter also reported, for a controlled
    // same-post reporter-vs-baseline comparison.
    const freshAuthor = await createUser("freshreported");
    const freshPost = await pool.query<{ id: string }>(
      `INSERT INTO user_statuses
         (user_id, type, text_content, visibility, expires_at, created_at)
       VALUES ($1, 'text', 'fresh post by reported author', 'public',
               NOW() + INTERVAL '23 hours', NOW())
       RETURNING id`,
      [freshAuthor.id]
    );
    extraPosts.reportedFresh = freshPost.rows[0].id;
    await pool.query(
      `INSERT INTO user_reports (reporter_id, reported_user_id, reason)
       VALUES ($1, $2, 'spam')`,
      [extraUsers.reporter!.id, freshAuthor.id]
    );
  });

  it("boosts authors the viewer comments on", async () => {
    const feed = await getFeed(extraUsers.commenter!);
    expect(feed.status).toBe(200);
    const pa2 = findItem(feed, posts.PA2);
    expect(pa2?.feedSource).toBe("recommended");
    expect(pa2?.recommendationReason).toBe(
      "From an author you interact with"
    );
  });

  it("recommends posts engaged with by two mutual friends", async () => {
    const feed = await getFeed(users.viewerA);
    expect(feed.status).toBe(200);
    const pa2 = findItem(feed, posts.PA2);
    expect(pa2?.feedSource).toBe("recommended");
    expect(pa2?.recommendationReason).toBe("Popular with your friends");
  });

  it("demotes reported authors below otherwise-equal posts without hiding them", async () => {
    // Collect the full paginated ordering (the shared DB may contain
    // unrelated posts beyond the first page).
    async function collectAllIds(user: TestUser): Promise<string[]> {
      const ids: string[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 20; page += 1) {
        const query = cursor
          ? `?limit=50&cursor=${encodeURIComponent(cursor)}`
          : "?limit=50";
        const res = await getFeed(user, query);
        expect(res.status).toBe(200);
        ids.push(...res.body.data.items.map((i: { id: string }) => i.id));
        if (!res.body.data.hasMore) break;
        cursor = res.body.data.nextCursor;
      }
      return ids;
    }

    const reporterIds = await collectAllIds(extraUsers.reporter!);
    const baselineIds = await collectAllIds(users.viewerD);
    const postId = extraPosts.reportedFresh!;

    // The reported author's fresh post is still reachable for the
    // reporter (demoted, not excluded), but ranks strictly behind its
    // position for the unconnected baseline viewer, whose only
    // difference is the absence of the report.
    expect(reporterIds).toContain(postId);
    expect(baselineIds).toContain(postId);
    expect(reporterIds.indexOf(postId)).toBeGreaterThan(
      baselineIds.indexOf(postId)
    );
  });
});
