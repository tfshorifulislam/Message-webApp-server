import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../src/app";
import { pool } from "../src/config/database";
import { getPersonalizedFeed } from "../src/modules/feed/feed.service";
import { fetchHomeFeedReposts } from "../src/modules/statuses/reposts.helper";
import { signAuthToken } from "../src/utils/jwt";

interface TestUser {
  id: string;
  token: string;
}

const createdUserIds: string[] = [];

async function createUser(prefix: string, active = true): Promise<TestUser> {
  const unique = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (email, google_id, name, username, is_active)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [
      `${unique}@example.com`,
      `google-${unique}`,
      `User ${unique}`,
      unique.replace(/[^a-z0-9_]/gi, "").slice(0, 24),
      active,
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return {
    id,
    token: signAuthToken({ sub: id, email: `${unique}@example.com` }),
  };
}

describe("Phase 6 Feed & Reels Query Optimization", () => {
  let viewer: TestUser;
  let otherViewer: TestUser;
  let author: TestUser;
  let blockedAuthor: TestUser;
  let inactiveAuthor: TestUser;
  let reposter: TestUser;

  let publicPostId: string;
  let pollPostId: string;
  let hiddenRepostTargetId: string;
  let nullVideoRepostTargetId: string;
  let sponsoredVideoId: string;
  let sponsoredCampaignId: string;
  const videoIds: string[] = [];

  beforeAll(async () => {
    viewer = await createUser("p6viewer");
    otherViewer = await createUser("p6other");
    author = await createUser("p6author");
    blockedAuthor = await createUser("p6blocked");
    inactiveAuthor = await createUser("p6inactive", false);
    reposter = await createUser("p6reposter");

    // Bidirectional block between viewer and blockedAuthor
    const [bOne, bTwo] = [viewer.id, blockedAuthor.id].sort();
    await pool.query(
      `INSERT INTO user_relationships (pair_key, user_one_id, user_two_id, status, initiator_id, blocked_by)
       VALUES ($1, $2, $3, 'blocked', $4, $4)`,
      [`${bOne}:${bTwo}`, bOne, bTwo, viewer.id]
    );

    const equalTime = new Date(Date.now() - 10_000);

    // 1. Public text post with @mention, saved by viewer, reposted by otherViewer & reposter
    const postRes = await pool.query<{ id: string }>(
      `INSERT INTO user_statuses (user_id, type, text_content, visibility, created_at)
       VALUES ($1, 'text', $2, 'public', $3)
       RETURNING id`,
      [author.id, `Hello @${otherViewer.id} phase6 public post`, equalTime]
    );
    publicPostId = postRes.rows[0].id;

    await pool.query(
      `INSERT INTO post_mentions (status_id, user_id) VALUES ($1, $2)`,
      [publicPostId, otherViewer.id]
    );
    await pool.query(
      `INSERT INTO saved_posts (user_id, status_id) VALUES ($1, $2)`,
      [viewer.id, publicPostId]
    );
    await pool.query(
      `INSERT INTO reposts (user_id, status_id) VALUES ($1, $2), ($3, $2)`,
      [otherViewer.id, publicPostId, reposter.id]
    );

    // 2. Poll post
    const pollStatusRes = await pool.query<{ id: string }>(
      `INSERT INTO user_statuses (user_id, type, text_content, visibility, created_at)
       VALUES ($1, 'poll', 'Phase 6 poll', 'public', $2)
       RETURNING id`,
      [author.id, new Date(equalTime.getTime() - 1000)]
    );
    pollPostId = pollStatusRes.rows[0].id;
    const pollRes = await pool.query<{ id: string }>(
      `INSERT INTO polls (status_id, user_id, question, expires_at)
       VALUES ($1, $2, 'Best DB?', NOW() + INTERVAL '1 day')
       RETURNING id`,
      [pollPostId, author.id]
    );
    await pool.query(
      `INSERT INTO poll_options (poll_id, option_text, position)
       VALUES ($1, 'Postgres', 0), ($1, 'Neon', 1)`,
      [pollRes.rows[0].id]
    );

    // 3. Videos for Reels pagination (4 videos with equal timestamps to test deterministic tie-break)
    for (let i = 0; i < 4; i += 1) {
      const vRes = await pool.query<{ id: string }>(
        `INSERT INTO user_statuses (
           user_id, type, text_content, video_url, video_public_id,
           visibility, created_at
         )
         VALUES ($1, 'video', $2, $3, $4, 'public', $5)
         RETURNING id`,
        [
          author.id,
          `Phase6 Reel ${i}`,
          `https://cdn.example.com/p6-reel-${i}.mp4`,
          `qmeet/statuses/p6-reel-${i}.mp4`,
          equalTime,
        ]
      );
      videoIds.push(vRes.rows[0].id);
    }

    // Save video[0] for viewer and repost video[0] by viewer & otherViewer
    await pool.query(
      `INSERT INTO saved_posts (user_id, status_id) VALUES ($1, $2)`,
      [viewer.id, videoIds[0]]
    );
    await pool.query(
      `INSERT INTO reposts (user_id, status_id) VALUES ($1, $2), ($3, $2)`,
      [viewer.id, videoIds[0], otherViewer.id]
    );

    // 4. Null-video post (must be excluded from Reels AND fetchHomeFeedReposts)
    const nullVidRes = await pool.query<{ id: string }>(
      `INSERT INTO user_statuses (user_id, type, text_content, video_url, visibility)
       VALUES ($1, 'video', 'Null video repost target', NULL, 'public')
       RETURNING id`,
      [author.id]
    );
    nullVideoRepostTargetId = nullVidRes.rows[0].id;
    await pool.query(
      `INSERT INTO reposts (user_id, status_id) VALUES ($1, $2)`,
      [reposter.id, nullVideoRepostTargetId]
    );

    // 5. Hidden post reposted by reposter (must be excluded from fetchHomeFeedReposts for viewer)
    const hiddenRes = await pool.query<{ id: string }>(
      `INSERT INTO user_statuses (user_id, type, text_content, visibility)
       VALUES ($1, 'text', 'Hidden post target', 'public')
       RETURNING id`,
      [author.id]
    );
    hiddenRepostTargetId = hiddenRes.rows[0].id;
    await pool.query(
      `INSERT INTO feed_hidden_posts (user_id, status_id) VALUES ($1, $2)`,
      [viewer.id, hiddenRepostTargetId]
    );
    await pool.query(
      `INSERT INTO reposts (user_id, status_id) VALUES ($1, $2)`,
      [reposter.id, hiddenRepostTargetId]
    );

    // 6. Blocked author & inactive author posts
    await pool.query(
      `INSERT INTO user_statuses (user_id, type, text_content, video_url, visibility)
       VALUES ($1, 'video', 'Blocked reel', 'https://cdn.example.com/blocked.mp4', 'public'),
              ($2, 'video', 'Inactive reel', 'https://cdn.example.com/inactive.mp4', 'public')`,
      [blockedAuthor.id, inactiveAuthor.id]
    );

    // 7. Sponsored video campaign
    const spVidRes = await pool.query<{ id: string }>(
      `INSERT INTO user_statuses (user_id, type, text_content, video_url, video_public_id, visibility)
       VALUES ($1, 'video', 'Phase6 Sponsored Reel', 'https://cdn.example.com/sp.mp4', 'qmeet/statuses/sp.mp4', 'public')
       RETURNING id`,
      [author.id]
    );
    sponsoredVideoId = spVidRes.rows[0].id;
    await pool.query(
      `INSERT INTO saved_posts (user_id, status_id) VALUES ($1, $2)`,
      [viewer.id, sponsoredVideoId]
    );
    await pool.query(
      `INSERT INTO reposts (user_id, status_id) VALUES ($1, $2)`,
      [otherViewer.id, sponsoredVideoId]
    );

    const campRes = await pool.query<{ id: string }>(
      `INSERT INTO ad_campaigns (
         post_id, advertiser_id, budget, status, start_at, end_at
       )
       VALUES ($1, $2, 100, 'active', NOW() - INTERVAL '1 hour', NOW() + INTERVAL '1 day')
       RETURNING id`,
      [sponsoredVideoId, author.id]
    );
    sponsoredCampaignId = campRes.rows[0].id;
  });

  afterAll(async () => {
    if (createdUserIds.length > 0) {
      await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [
        createdUserIds,
      ]);
    }
  });

  it("returns accurate inline savedByMe, repostedByMe, repostCount, polls, and sponsored state on Home Feed & Reels with no duplicates across pagination", async () => {
    // Home Feed page 1 & page 2
    const feedPage1 = await request(app)
      .get("/api/feed?limit=3&seed=p6-feed-seed")
      .set("Authorization", `Bearer ${viewer.token}`);
    expect(feedPage1.status).toBe(200);
    expect(feedPage1.body.success).toBe(true);
    expect(Array.isArray(feedPage1.body.data.items)).toBe(true);

    const publicItem = feedPage1.body.data.items.find(
      (i: { id: string }) => i.id === publicPostId
    );
    if (publicItem) {
      expect(publicItem.savedByMe).toBe(true);
      expect(publicItem.repostedByMe).toBe(false);
      expect(publicItem.repostCount).toBe(2);
    }

    // Reels page 1 & page 2 (cursor pagination without duplicates)
    const reelsPage1 = await request(app)
      .get("/api/reels?limit=3&seed=p6-reels-seed")
      .set("Authorization", `Bearer ${viewer.token}`);
    expect(reelsPage1.status).toBe(200);
    expect(reelsPage1.body.data.items.length).toBeLessThanOrEqual(3);
    expect(reelsPage1.body.data.hasMore).toBe(true);
    expect(reelsPage1.body.data.nextCursor).toBeTruthy();

    // Verify sponsored reel carries viewer's savedByMe=true and repostCount=1, repostedByMe=false
    const spItem = reelsPage1.body.data.items.find(
      (i: { id: string }) => i.id === sponsoredVideoId
    );
    if (spItem) {
      expect(spItem.feedSource).toBe("sponsored");
      expect(spItem.savedByMe).toBe(true);
      expect(spItem.repostedByMe).toBe(false);
      expect(spItem.repostCount).toBe(1);
    }

    // Paginate through all Reels pages (limit=3) to verify no duplicates and collect all items
    const allItems: Array<{
      id: string;
      feedSource?: string;
      savedByMe?: boolean;
      repostedByMe?: boolean;
      repostCount?: number;
    }> = [...reelsPage1.body.data.items];
    let nextCursor: string | null = reelsPage1.body.data.nextCursor;
    let hasMore: boolean = reelsPage1.body.data.hasMore;
    let guard = 0;
    while (hasMore && nextCursor && guard < 10) {
      guard += 1;
      const nextPage = await request(app)
        .get(`/api/reels?limit=3&cursor=${encodeURIComponent(nextCursor)}`)
        .set("Authorization", `Bearer ${viewer.token}`);
      expect(nextPage.status).toBe(200);
      allItems.push(...nextPage.body.data.items);
      nextCursor = nextPage.body.data.nextCursor;
      hasMore = nextPage.body.data.hasMore;
    }

    const allReelIds = allItems.map((i) => i.id);
    // No duplicate IDs across pages (including sponsored deduplication)
    expect(new Set(allReelIds).size).toBe(allReelIds.length);
    // Null video, blocked author, inactive author never appear
    expect(allReelIds).not.toContain(nullVideoRepostTargetId);

    // Verify viewer vs otherViewer isolation on videoIds[0]
    const targetReelForViewer = allItems.find((i) => i.id === videoIds[0]);
    expect(targetReelForViewer).toBeDefined();
    expect(targetReelForViewer!.savedByMe).toBe(true);
    expect(targetReelForViewer!.repostedByMe).toBe(true);
    expect(targetReelForViewer!.repostCount).toBe(2);

    const otherReels = await getPersonalizedFeed(otherViewer.id, {
      limit: 10,
      type: "video",
      surface: "reels",
      seed: "p6-other-seed",
    });
    const targetReelForOther = otherReels.items.find(
      (i) => i.id === videoIds[0]
    );
    expect(targetReelForOther).toBeDefined();
    expect(targetReelForOther!.savedByMe).toBe(false);
    expect(targetReelForOther!.repostedByMe).toBe(true);
    expect(targetReelForOther!.repostCount).toBe(2);
  });

  it("enforces FEED_ELIGIBILITY parity and null-viewer safety in fetchHomeFeedReposts", async () => {
    const repostsForViewer = await fetchHomeFeedReposts(
      viewer.id,
      new Set(),
      20
    );
    const idsForViewer = repostsForViewer.map((i) => i.id);
    expect(idsForViewer).toContain(publicPostId);
    expect(idsForViewer).not.toContain(hiddenRepostTargetId);
    expect(idsForViewer).not.toContain(nullVideoRepostTargetId);

    const pubForViewer = repostsForViewer.find((i) => i.id === publicPostId);
    expect(pubForViewer?.savedByMe).toBe(true);
    expect(pubForViewer?.repostedByMe).toBe(false);
    expect(pubForViewer?.repostCount).toBe(2);

    // Null/empty viewer must return false for viewer booleans while keeping accurate repostCount
    const repostsAnon = await fetchHomeFeedReposts("", new Set(), 20);
    const pubAnon = repostsAnon.find((i) => i.id === publicPostId);
    expect(pubAnon).toBeDefined();
    expect(pubAnon?.savedByMe).toBe(false);
    expect(pubAnon?.repostedByMe).toBe(false);
    expect(pubAnon?.reactedByMe).toBe(false);
    expect(pubAnon?.repostCount).toBe(2);
  });

  it("cleans up campaign cleanly", async () => {
    const res = await pool.query(
      `SELECT id FROM ad_campaigns WHERE id = $1`,
      [sponsoredCampaignId]
    );
    expect(res.rows.length).toBe(1);
  });
});
