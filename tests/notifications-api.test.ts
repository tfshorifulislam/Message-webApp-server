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
let mainStatusId = "";
let imageStatusId = "";
let deletedStatusId = "";
let notifLiker1Main = "";
let notifLiker2Main = "";

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `notif_${runId}_${suffix}@example.com`;
  const username = `nt${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, avatar_url)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [
      `notif-test-${runId}-${suffix}`,
      `Notif ${suffix}`,
      email,
      username,
      `https://example.com/${suffix}.png`,
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, username, token: signAuthToken({ sub: id, email }) };
}

async function createStatus(
  ownerId: string,
  overrides: {
    type?: string;
    text?: string;
    imageUrl?: string;
    expiresInMs?: number;
    deleted?: boolean;
  } = {}
): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO user_statuses (user_id, type, text_content, image_url, expires_at, deleted_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      ownerId,
      overrides.type ?? "text",
      overrides.text ?? "hello notifications",
      overrides.imageUrl ?? null,
      new Date(Date.now() + (overrides.expiresInMs ?? 60 * 60_000)),
      overrides.deleted ? new Date() : null,
    ]
  );
  createdStatusIds.push(res.rows[0].id);
  return res.rows[0].id;
}

async function unreadCount(user: TestUser): Promise<number> {
  const res = await request(app)
    .get("/api/notifications/unread-count")
    .set(auth(user));
  expect(res.status).toBe(200);
  return res.body.data.unreadCount;
}

async function listFor(user: TestUser, query = "") {
  const res = await request(app)
    .get(`/api/notifications${query}`)
    .set(auth(user));
  expect(res.status).toBe(200);
  return res;
}

async function like(user: TestUser, statusId: string, reacted: boolean) {
  return request(app)
    .post(`/api/statuses/${statusId}/reaction`)
    .set(auth(user))
    .send({ reacted });
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
  users.owner = await createUser("owner");
  users.liker = await createUser("liker");
  users.liker2 = await createUser("liker2");
  users.stranger = await createUser("stranger");

  mainStatusId = await createStatus(users.owner.id);
  imageStatusId = await createStatus(users.owner.id, {
    type: "image",
    text: "pic status",
    imageUrl: "https://example.com/status-pic.jpg",
  });
  deletedStatusId = await createStatus(users.owner.id, {
    deleted: true,
  });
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

describe("Notifications API", () => {
  it("requires authentication and validates UUIDs/pagination", async () => {
    const unauthList = await request(app).get("/api/notifications");
    expect(unauthList.status).toBe(401);

    const unauthCount = await request(app).get("/api/notifications/unread-count");
    expect(unauthCount.status).toBe(401);

    const badPage = await request(app)
      .get("/api/notifications?page=0")
      .set(auth(users.owner));
    expect(badPage.status).toBe(400);

    const badLimit = await request(app)
      .get("/api/notifications?limit=101")
      .set(auth(users.owner));
    expect(badLimit.status).toBe(400);

    const badId = await request(app)
      .post("/api/notifications/not-a-uuid/read")
      .set(auth(users.owner));
    expect(badId.status).toBe(400);
  });

  it("does not create a notification when a Like fails", async () => {
    const res = await like(
      users.liker,
      "99999999-9999-4999-8999-999999999999",
      true
    );
    expect(res.status).toBe(404);
    expect(await unreadCount(users.owner)).toBe(0);
  });

  it("creates a notification when a user likes another user's status", async () => {
    const res = await like(users.liker, mainStatusId, true);
    expect(res.status).toBe(200);
    // Existing Like API response is unchanged.
    expect(res.body.data).toEqual({
      statusId: mainStatusId,
      reactionCount: 1,
      reactedByMe: true,
    });

    expect(await unreadCount(users.owner)).toBe(1);

    const list = await listFor(users.owner);
    expect(list.body.pagination).toEqual({
      page: 1,
      limit: 10,
      total: 1,
      totalPages: 1,
    });
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({
      type: "status_like",
      readAt: null,
      actor: {
        id: users.liker.id,
        name: "Notif liker",
        username: users.liker.username,
        avatarUrl: "https://example.com/liker.png",
      },
      status: {
        id: mainStatusId,
        type: "text",
        text: "hello notifications",
        mediaUrl: null,
        thumbnailUrl: null,
      },
    });
    expect(list.body.data[0].actor.email).toBeUndefined();
    notifLiker1Main = list.body.data[0].id;
  });

  it("creates no notification for self-like or repeated likes", async () => {
    const selfLike = await like(users.owner, mainStatusId, true);
    expect(selfLike.status).toBe(200);

    const repeated = await like(users.liker, mainStatusId, true);
    expect(repeated.status).toBe(200);

    expect(await unreadCount(users.owner)).toBe(1);
    const list = await listFor(users.owner);
    expect(list.body.pagination.total).toBe(1);
  });

  it("second liker notifies; ordering is newest-first and pagination works", async () => {
    const res = await like(users.liker2, mainStatusId, true);
    expect(res.status).toBe(200);
    expect(await unreadCount(users.owner)).toBe(2);

    const page1 = await listFor(users.owner, "?page=1&limit=1");
    expect(page1.body.pagination).toEqual({
      page: 1,
      limit: 1,
      total: 2,
      totalPages: 2,
    });
    expect(page1.body.data[0].actor.id).toBe(users.liker2.id);
    notifLiker2Main = page1.body.data[0].id;

    const page2 = await listFor(users.owner, "?page=2&limit=1");
    expect(page2.body.data[0].id).toBe(notifLiker1Main);
    expect(page2.body.data[0].actor.id).toBe(users.liker.id);

    // Image status summary exposes media + thumbnail URLs.
    const imageLike = await like(users.liker2, imageStatusId, true);
    expect(imageLike.status).toBe(200);
    const list = await listFor(users.owner);
    const imageNotif = list.body.data.find(
      (n: { status: { id: string } | null }) => n.status?.id === imageStatusId
    );
    expect(imageNotif.status).toMatchObject({
      type: "image",
      mediaUrl: "https://example.com/status-pic.jpg",
      thumbnailUrl: "https://example.com/status-pic.jpg",
    });
    expect(await unreadCount(users.owner)).toBe(3);
  });

  it("prevents IDOR: other users see nothing and cannot mark notifications read", async () => {
    const strangerList = await listFor(users.stranger);
    expect(strangerList.body.data).toEqual([]);
    expect(await unreadCount(users.stranger)).toBe(0);

    const strangerMark = await request(app)
      .post(`/api/notifications/${notifLiker1Main}/read`)
      .set(auth(users.stranger));
    expect(strangerMark.status).toBe(404);
    expect(strangerMark.body.error.code).toBe("NOTIFICATION_NOT_FOUND");

    const actorMark = await request(app)
      .post(`/api/notifications/${notifLiker1Main}/read`)
      .set(auth(users.liker));
    expect(actorMark.status).toBe(404);

    const missing = await request(app)
      .post("/api/notifications/99999999-9999-4999-8999-999999999999/read")
      .set(auth(users.owner));
    expect(missing.status).toBe(404);

    expect(await unreadCount(users.owner)).toBe(3);
  });

  it("marks one notification read idempotently", async () => {
    const first = await request(app)
      .post(`/api/notifications/${notifLiker1Main}/read`)
      .set(auth(users.owner));
    expect(first.status).toBe(200);
    expect(first.body.data.id).toBe(notifLiker1Main);
    expect(first.body.data.readAt).toBeTruthy();
    expect(await unreadCount(users.owner)).toBe(2);

    const again = await request(app)
      .post(`/api/notifications/${notifLiker1Main}/read`)
      .set(auth(users.owner));
    expect(again.status).toBe(200);
    expect(again.body.data.readAt).toBe(first.body.data.readAt);
    expect(await unreadCount(users.owner)).toBe(2);
  });

  it("marks all notifications read and reports the updated count", async () => {
    const res = await request(app)
      .post("/api/notifications/mark-all-read")
      .set(auth(users.owner));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ updatedCount: 2, unreadCount: 0 });
    expect(await unreadCount(users.owner)).toBe(0);

    const again = await request(app)
      .post("/api/notifications/mark-all-read")
      .set(auth(users.owner));
    expect(again.status).toBe(200);
    expect(again.body.data.updatedCount).toBe(0);
  });

  it("unliking keeps the historical notification; re-liking after read notifies again", async () => {
    const before = await listFor(users.owner);
    const totalBefore = before.body.pagination.total;
    expect(totalBefore).toBe(3);

    const unlike = await like(users.liker2, mainStatusId, false);
    expect(unlike.status).toBe(200);
    expect(unlike.body.data.reactedByMe).toBe(false);

    const afterUnlike = await listFor(users.owner);
    expect(afterUnlike.body.pagination.total).toBe(totalBefore);

    const relike = await like(users.liker2, mainStatusId, true);
    expect(relike.status).toBe(200);
    expect(await unreadCount(users.owner)).toBe(1);
    const afterRelike = await listFor(users.owner);
    expect(afterRelike.body.pagination.total).toBe(totalBefore + 1);
  });

  it("handles deleted-status and inactive-actor notifications safely", async () => {
    await pool.query(
      `INSERT INTO notifications (recipient_id, actor_id, type, status_id)
       VALUES ($1, $2, 'status_like', $3)`,
      [users.owner.id, users.liker.id, deletedStatusId]
    );

    const list = await listFor(users.owner, "?limit=10");
    const deletedNotif = list.body.data.find(
      (n: { status: { id: string } | null; actor: { id: string } | null }) =>
        n.actor?.id === users.liker.id && n.status === null
    );
    // The deleted-status notification is present with status: null
    expect(deletedNotif).toBeTruthy();

    await pool.query("UPDATE users SET is_active = FALSE WHERE id = $1", [
      users.liker.id,
    ]);
    const afterDeactivate = await listFor(users.owner, "?limit=10");
    const deactivated = afterDeactivate.body.data.find(
      (n: { id: string }) => n.id === notifLiker1Main
    );
    expect(deactivated).toBeTruthy();
    expect(deactivated.actor).toBeNull();
  });

  it("handles zero notifications, multi-page pagination, out-of-range page 99, deterministic tie-breaking, and cross-user isolation", async () => {
    // 1. Zero notifications for stranger
    const emptyRes = await listFor(users.stranger, "?page=1&limit=10");
    expect(emptyRes.body.data).toEqual([]);
    expect(emptyRes.body.pagination).toEqual({
      page: 1,
      limit: 10,
      total: 0,
      totalPages: 1,
    });

    // 2. Out-of-range page 99 for owner preserves accurate total & totalPages
    const p1 = await listFor(users.owner, "?page=1&limit=2");
    expect(p1.body.data).toHaveLength(2);
    const total = p1.body.pagination.total as number;
    expect(total).toBeGreaterThanOrEqual(4);

    const p2 = await listFor(users.owner, "?page=2&limit=2");
    expect(p2.body.data).toHaveLength(2);
    const p1Ids = new Set((p1.body.data as Array<{ id: string }>).map((n) => n.id));
    for (const item of p2.body.data as Array<{ id: string }>) {
      expect(p1Ids.has(item.id)).toBe(false);
    }

    const p99 = await listFor(users.owner, "?page=99&limit=2");
    expect(p99.body.data).toEqual([]);
    expect(p99.body.pagination).toEqual({
      page: 99,
      limit: 2,
      total,
      totalPages: Math.max(1, Math.ceil(total / 2)),
    });

    // 3. Deterministic ordering when created_at timestamps are identical
    const isoUser = await createUser("tiebreaker");
    const sameTs = new Date("2026-12-30T10:00:00.000Z");
    const insertedTie = await pool.query<{ id: string }>(
      `INSERT INTO notifications (recipient_id, actor_id, type, status_id, created_at)
       VALUES
         ($1, $2, 'post_comment', $4, $5),
         ($1, $3, 'post_comment', $4, $5)
       RETURNING id`,
      [isoUser.id, users.owner.id, users.liker2.id, mainStatusId, sameTs]
    );
    const sortedExpected = insertedTie.rows
      .map((r) => r.id)
      .sort((a, b) => (a > b ? -1 : 1));

    const tieP1 = await listFor(isoUser, "?page=1&limit=1");
    const tieP2 = await listFor(isoUser, "?page=2&limit=1");
    expect(tieP1.body.data.map((n: { id: string }) => n.id)).toEqual([sortedExpected[0]]);
    expect(tieP2.body.data.map((n: { id: string }) => n.id)).toEqual([sortedExpected[1]]);

    // 4. Cross-user isolation: stranger still sees 0 notifications
    const strangerAfter = await listFor(users.stranger, "?page=1&limit=10");
    expect(strangerAfter.body.data).toEqual([]);
    expect(strangerAfter.body.pagination.total).toBe(0);
  });
});
