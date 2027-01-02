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
  name: string;
  token: string;
}

const createdUserIds: string[] = [];
const createdStatusIds: string[] = [];

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(
  suffix: string,
  opts?: { name?: string; isActive?: boolean }
): Promise<TestUser> {
  const email = `post_mention_${runId}_${suffix}@example.com`;
  const username = `beesky.pm${runId}${suffix}`.slice(0, 45);
  const name = opts?.name ?? `Mention User ${suffix}`;
  const isActive = opts?.isActive ?? true;
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, avatar_url, is_active)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id`,
    [
      `post-mention-${runId}-${suffix}`,
      name,
      email,
      username,
      `https://example.com/${suffix}.png`,
      isActive,
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, username, name, token: signAuthToken({ sub: id, email }) };
}

describe("Post caption @mentions API", () => {
  let alice: TestUser;
  let bob: TestUser;
  let carol: TestUser;
  let deletedUser: TestUser;

  beforeAll(async () => {
    await initializeDatabaseSchema();
    alice = await createUser("alice", { name: "Alice Mention" });
    bob = await createUser("bob", { name: "Bob Builder" });
    carol = await createUser("carol", { name: "Carol Singer" });
    deletedUser = await createUser("deleted", {
      name: "Deleted User",
      isActive: false,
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

  it("supports mention suggestions by username and display name with avatar, name, and username", async () => {
    const byName = await request(app)
      .get("/api/users/search?q=Builder&limit=6")
      .set(auth(alice));
    expect(byName.status).toBe(200);
    const bobHit = byName.body.data.find(
      (u: { id: string }) => u.id === bob.id
    );
    expect(bobHit).toMatchObject({
      id: bob.id,
      name: bob.name,
      username: bob.username,
      avatarUrl: expect.any(String),
    });

    const byUsername = await request(app)
      .get(`/api/users/search?q=${carol.username}&limit=6`)
      .set(auth(alice));
    expect(byUsername.status).toBe(200);
    const carolHit = byUsername.body.data.find(
      (u: { id: string }) => u.id === carol.id
    );
    expect(carolHit).toMatchObject({
      id: carol.id,
      username: carol.username,
    });
  });

  it("publishes single/multiple mentions, dedupes duplicates, ignores self and invalid/deleted users, and notifies recipients", async () => {
    const textContent = `Hello @${bob.username} @${carol.username} @${bob.username} @${alice.username} @${deletedUser.username} @nobody_here_999!`;
    const createRes = await request(app)
      .post("/api/statuses")
      .set(auth(alice))
      .send({ textContent });

    expect(createRes.status).toBe(201);
    const created = createRes.body.data;
    createdStatusIds.push(created.id);

    const mentionIds = (created.mentionedUsers as Array<{ id: string }>).map(
      (m) => m.id
    );
    expect(mentionIds.sort()).toEqual([bob.id, carol.id].sort());

    // Structured rows in post_mentions
    const dbMentions = await pool.query<{ user_id: string }>(
      `SELECT user_id FROM post_mentions WHERE status_id = $1`,
      [created.id]
    );
    expect(dbMentions.rows.map((r) => r.user_id).sort()).toEqual(
      [bob.id, carol.id].sort()
    );

    // Exactly 1 notification each for Bob and Carol; none for Alice or deletedUser
    const notifRes = await pool.query<{ recipient_id: string; type: string }>(
      `SELECT recipient_id, type FROM notifications WHERE status_id = $1 AND type = 'post_mention'`,
      [created.id]
    );
    expect(notifRes.rows.map((r) => r.recipient_id).sort()).toEqual(
      [bob.id, carol.id].sort()
    );
  });

  it("re-syncs structured mentions on post edit without sending duplicate notifications", async () => {
    const createRes = await request(app)
      .post("/api/statuses")
      .set(auth(alice))
      .send({ textContent: `Initial @${bob.username}` });

    expect(createRes.status).toBe(201);
    const statusId = createRes.body.data.id as string;
    createdStatusIds.push(statusId);

    const editRes = await request(app)
      .patch(`/api/statuses/${statusId}`)
      .set(auth(alice))
      .send({ textContent: `Updated @${carol.username}` });

    expect(editRes.status).toBe(200);
    expect(
      (editRes.body.data.status.mentionedUsers as Array<{ id: string }>).map(
        (m) => m.id
      )
    ).toEqual([carol.id]);

    const dbMentions = await pool.query<{ user_id: string }>(
      `SELECT user_id FROM post_mentions WHERE status_id = $1`,
      [statusId]
    );
    expect(dbMentions.rows.map((r) => r.user_id)).toEqual([carol.id]);

    // Edit must not send a new post_mention notification
    const notifRes = await pool.query<{ recipient_id: string }>(
      `SELECT recipient_id FROM notifications WHERE status_id = $1 AND type = 'post_mention'`,
      [statusId]
    );
    expect(notifRes.rows.map((r) => r.recipient_id)).toEqual([bob.id]);
  });
});
