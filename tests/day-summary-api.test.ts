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
  const email = `day_${runId}_${suffix}@example.com`;
  const username = `dy${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [
      `day-test-${runId}-${suffix}`,
      `Day ${suffix}`,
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

async function createPost(
  key: string,
  author: TestUser,
  opts: {
    type?: "text" | "image" | "video";
    ageMinutes: number;
    expiresInMinutes?: number;
  }
) {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO user_statuses
       (user_id, type, text_content, visibility, expires_at, created_at)
     VALUES ($1, $2, $3, 'public',
             NOW() + ($4::int * INTERVAL '1 minute'),
             NOW() - ($5::int * INTERVAL '1 minute'))
     RETURNING id`,
    [
      author.id,
      opts.type ?? "text",
      `day fixture ${key}`,
      opts.expiresInMinutes ?? 60,
      opts.ageMinutes,
    ]
  );
  posts[key] = res.rows[0].id;
  createdStatusIds.push(res.rows[0].id);
}

async function createLegacyPost(key: string, author: TestUser, ageMinutes: number) {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO user_statuses
       (user_id, type, text_content, visibility, expires_at, created_at)
     VALUES ($1, 'text', $2, 'public', NULL,
             NOW() - ($3::int * INTERVAL '1 minute'))
     RETURNING id`,
    [author.id, `day fixture ${key}`, ageMinutes]
  );
  posts[key] = res.rows[0].id;
  createdStatusIds.push(res.rows[0].id);
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });

  users.viewer = await createUser("viewer");
  users.authorA = await createUser("a");
  users.authorB = await createUser("b");
  users.inactive = await createUser("inactive", false);

  // Viewer's own active Day.
  await createPost("OWN1", users.viewer, { ageMinutes: 1 });
  // Author A: older text Day + newer image Day (both active), a video
  // status (excluded from Days), and an expired text status (excluded).
  await createPost("A1", users.authorA, { ageMinutes: 10 });
  await createPost("A2", users.authorA, { type: "image", ageMinutes: 5 });
  await createPost("AV", users.authorA, { type: "video", ageMinutes: 3 });
  await createPost("AX", users.authorA, { ageMinutes: 4, expiresInMinutes: -10 });
  // Author B: legacy NULL-expiry row (still treated as active).
  await createLegacyPost("B1", users.authorB, 30);
  // Inactive author: excluded.
  await createPost("I1", users.inactive, { ageMinutes: 2 });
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

describe("Day summary + viewed state", () => {
  it("requires authentication", async () => {
    expect((await request(app).get("/api/statuses/days/summary")).status).toBe(401);
    expect(
      (await request(app).post(`/api/statuses/${posts.A1}/view`)).status
    ).toBe(401);
  });

  it("returns only authors with active text/image Days, chronological per author", async () => {
    const res = await request(app)
      .get("/api/statuses/days/summary")
      .set(auth(users.viewer));
    expect(res.status).toBe(200);

    const groups = res.body.data as Array<{
      author: { id: string };
      dayCount: number;
      hasUnviewed: boolean;
      days: Array<{ id: string; type: string; viewedByMe: boolean }>;
    }>;
    const byAuthor = new Map(groups.map((g) => [g.author.id, g]));

    // Own active Day is included (drives the "Your Day" viewer).
    const own = byAuthor.get(users.viewer.id);
    expect(own?.days.map((d) => d.id)).toEqual([posts.OWN1]);

    // A: text + image only (video and expired excluded), oldest first.
    const a = byAuthor.get(users.authorA.id);
    expect(a?.dayCount).toBe(2);
    expect(a?.days.map((d) => d.id)).toEqual([posts.A1, posts.A2]);
    expect(a?.hasUnviewed).toBe(true);

    // B: legacy NULL-expiry row still counts as active.
    expect(byAuthor.get(users.authorB.id)?.days.map((d) => d.id)).toEqual([
      posts.B1,
    ]);

    // Inactive author excluded; expired/video ids absent everywhere.
    expect(byAuthor.has(users.inactive.id)).toBe(false);
    const allDayIds = groups.flatMap((g) => g.days.map((d) => d.id));
    expect(allDayIds).not.toContain(posts.AV);
    expect(allDayIds).not.toContain(posts.AX);
    expect(allDayIds).not.toContain(posts.I1);
  });

  it("records views idempotently and flips hasUnviewed per day", async () => {
    const view = (postId: string) =>
      request(app).post(`/api/statuses/${postId}/view`).set(auth(users.viewer));

    const first = await view(posts.A1);
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual({ statusId: posts.A1, viewed: true });
    // Repeat view is a no-op success.
    expect((await view(posts.A1)).status).toBe(200);

    const summary = await request(app)
      .get("/api/statuses/days/summary")
      .set(auth(users.viewer));
    const a = (summary.body.data as Array<{
      author: { id: string };
      hasUnviewed: boolean;
      days: Array<{ id: string; viewedByMe: boolean }>;
    }>).find((g) => g.author.id === users.authorA.id);
    expect(a?.days.find((d) => d.id === posts.A1)?.viewedByMe).toBe(true);
    expect(a?.days.find((d) => d.id === posts.A2)?.viewedByMe).toBe(false);
    expect(a?.hasUnviewed).toBe(true);

    expect((await view(posts.A2)).status).toBe(200);
    const summary2 = await request(app)
      .get("/api/statuses/days/summary")
      .set(auth(users.viewer));
    const a2 = (summary2.body.data as Array<{
      author: { id: string };
      hasUnviewed: boolean;
    }>).find((g) => g.author.id === users.authorA.id);
    expect(a2?.hasUnviewed).toBe(false);
  });

  it("rejects viewing expired or missing statuses with 404", async () => {
    const expired = await request(app)
      .post(`/api/statuses/${posts.AX}/view`)
      .set(auth(users.viewer));
    expect(expired.status).toBe(404);
    expect(expired.body.error.code).toBe("STATUS_NOT_FOUND");

    const missing = await request(app)
      .post(`/api/statuses/${MISSING_UUID}/view`)
      .set(auth(users.viewer));
    expect(missing.status).toBe(404);
  });

  it("allows viewing own Day and keeps expired statuses out of detail retrieval", async () => {
    const own = await request(app)
      .post(`/api/statuses/${posts.OWN1}/view`)
      .set(auth(users.viewer));
    expect(own.status).toBe(200);

    const expiredDetail = await request(app)
      .get(`/api/statuses/${posts.AX}`)
      .set(auth(users.viewer));
    expect(expiredDetail.status).toBe(404);
  });
});
