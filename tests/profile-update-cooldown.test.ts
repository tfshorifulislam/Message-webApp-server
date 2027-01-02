import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { signAuthToken } from "../src/utils/jwt";

const app = createApp();
const runId = Date.now().toString();
const createdUserIds: string[] = [];

interface TestUser {
  id: string;
  email: string;
  username: string;
  token: string;
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `profcd_${runId}_${suffix}@example.com`;
  const username = `beesky.pcd${runId}${suffix}`.slice(0, 35);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [`profcd-${runId}-${suffix}`, `Initial ${suffix}`, email, username]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return {
    id,
    email,
    username,
    token: signAuthToken({ sub: id, email }),
  };
}

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });
});

beforeEach(async () => {
  await pool.query(
    "DELETE FROM rate_limit_counters WHERE key LIKE 'rl:user:profile-update:%'"
  );
});

afterAll(async () => {
  await pool.query(
    "DELETE FROM rate_limit_counters WHERE key LIKE 'rl:user:profile-update:%'"
  );
  if (createdUserIds.length > 0) {
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [
      createdUserIds,
    ]);
  }
  await closeDatabasePool();
});

describe("Profile name (7d) and username (30d) update cooldowns", () => {
  it("enforces separate 7-day name and 30-day username cooldowns while allowing bio/avatar updates", async () => {
    const user = await createUser("a");
    const other = await createUser("b");

    // 1. First name update is allowed
    const name1 = await request(app)
      .patch("/api/users/me")
      .set(auth(user))
      .send({ name: "Updated Name One" });
    expect(name1.status).toBe(200);
    expect(name1.body.data.name).toBe("Updated Name One");
    expect(name1.body.data.nameUpdatedAt).toBeTruthy();
    expect(name1.body.data.nextNameUpdateAt).toBeTruthy();
    expect(name1.body.data.usernameUpdatedAt).toBeNull();
    expect(name1.body.data.nextUsernameUpdateAt).toBeNull();

    // 2. Second name update within 7 days is blocked with clear 429 and nextEligibleAt
    const name2 = await request(app)
      .patch("/api/users/me")
      .set(auth(user))
      .send({ name: "Updated Name Two" });
    expect(name2.status).toBe(429);
    expect(name2.body.error.code).toBe("NAME_UPDATE_COOLDOWN");
    expect(name2.body.error.message).toContain("7 days");
    expect(name2.body.error.details).toMatchObject({
      field: "name",
      cooldownDays: 7,
      nextEligibleAt: name1.body.data.nextNameUpdateAt,
    });
    expect(Number(name2.headers["retry-after"])).toBeGreaterThan(
      6 * 24 * 60 * 60
    );

    // 3. Failed username update (taken) does not consume username cooldown
    const taken = await request(app)
      .patch("/api/users/me")
      .set(auth(user))
      .send({ username: other.username });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe("USERNAME_TAKEN");

    // 4. First username update is still allowed independently of name cooldown
    const newUsername = `new_${runId.slice(-8)}a`;
    const uname1 = await request(app)
      .patch("/api/users/me")
      .set(auth(user))
      .send({ username: newUsername });
    expect(uname1.status).toBe(200);
    expect(uname1.body.data.username).toBe(`beesky.${newUsername}`);
    expect(uname1.body.data.usernameUpdatedAt).toBeTruthy();
    expect(uname1.body.data.nextUsernameUpdateAt).toBeTruthy();

    // 5. Second username update within 30 days is blocked with clear 429 and nextEligibleAt
    const uname2 = await request(app)
      .patch("/api/users/me")
      .set(auth(user))
      .send({ username: `new_${runId.slice(-8)}b` });
    expect(uname2.status).toBe(429);
    expect(uname2.body.error.code).toBe("USERNAME_UPDATE_COOLDOWN");
    expect(uname2.body.error.message).toContain("30 days");
    expect(uname2.body.error.details).toMatchObject({
      field: "username",
      cooldownDays: 30,
      nextEligibleAt: uname1.body.data.nextUsernameUpdateAt,
    });

    // Reset the 5-per-15m route rate limiter so the rest of the cooldown test runs cleanly
    await pool.query(
      "DELETE FROM rate_limit_counters WHERE key LIKE 'rl:user:profile-update:%'"
    );

    // Attempting to set a non-beesky prefix is rejected with 400
    const badPrefix = await request(app)
      .patch("/api/users/me")
      .set(auth(user))
      .send({ username: "other.prefix" });
    expect(badPrefix.status).toBe(400);

    // 6. Bio and avatarUrl updates remain allowed during cooldowns (even if unchanged name/username are included)
    const bioAndAvatar = await request(app)
      .patch("/api/users/me")
      .set(auth(user))
      .send({
        name: "Updated Name One",
        username: newUsername,
        bio: "Updated bio during cooldown",
        avatarUrl: "https://example.com/new-avatar.png",
      });
    expect(bioAndAvatar.status).toBe(200);
    expect(bioAndAvatar.body.data.bio).toBe("Updated bio during cooldown");
    expect(bioAndAvatar.body.data.avatarUrl).toBe(
      "https://example.com/new-avatar.png"
    );

    // 7. Age name_updated_at past 7 days -> name update allowed again
    await pool.query(
      `UPDATE users
       SET name_updated_at = NOW() - INTERVAL '7 days 1 minute'
       WHERE id = $1`,
      [user.id]
    );
    const nameAfter7d = await request(app)
      .patch("/api/users/me")
      .set(auth(user))
      .send({ name: "Name After 7 Days" });
    expect(nameAfter7d.status).toBe(200);
    expect(nameAfter7d.body.data.name).toBe("Name After 7 Days");

    // 8. Username at 29 days is still blocked; past 30 days is allowed
    await pool.query(
      `UPDATE users
       SET username_updated_at = NOW() - INTERVAL '29 days'
       WHERE id = $1`,
      [user.id]
    );
    const unameAt29d = await request(app)
      .patch("/api/users/me")
      .set(auth(user))
      .send({ username: `new_${runId.slice(-8)}c` });
    expect(unameAt29d.status).toBe(429);
    expect(unameAt29d.body.error.code).toBe("USERNAME_UPDATE_COOLDOWN");

    await pool.query(
      `UPDATE users
       SET username_updated_at = NOW() - INTERVAL '30 days 1 minute'
       WHERE id = $1`,
      [user.id]
    );
    const unameAfter30d = await request(app)
      .patch("/api/users/me")
      .set(auth(user))
      .send({ username: `new_${runId.slice(-8)}d` });
    expect(unameAfter30d.status).toBe(200);
    expect(unameAfter30d.body.data.username).toBe(`beesky.new_${runId.slice(-8)}d`);
  });

  it("prevents concurrent name/username updates from bypassing cooldowns", async () => {
    const user = await createUser("c");

    const [r1, r2] = await Promise.all([
      request(app)
        .patch("/api/users/me")
        .set(auth(user))
        .send({ name: "Concurrent Name 1" }),
      request(app)
        .patch("/api/users/me")
        .set(auth(user))
        .send({ name: "Concurrent Name 2" }),
    ]);
    expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([200, 429]);

    const [u1, u2] = await Promise.all([
      request(app)
        .patch("/api/users/me")
        .set(auth(user))
        .send({ username: `cu1_${runId.slice(-8)}` }),
      request(app)
        .patch("/api/users/me")
        .set(auth(user))
        .send({ username: `cu2_${runId.slice(-8)}` }),
    ]);
    expect([u1.status, u2.status].sort((a, b) => a - b)).toEqual([200, 429]);
  });
});
