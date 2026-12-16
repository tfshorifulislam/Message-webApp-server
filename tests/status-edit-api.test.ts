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

const createdUserIds: string[] = [];
const createdStatusIds: string[] = [];

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `post_edit_${runId}_${suffix}@example.com`;
  const username = `pe${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, avatar_url)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [
      `post-edit-${runId}-${suffix}`,
      `Editor ${suffix}`,
      email,
      username,
      `https://example.com/${suffix}.png`,
    ]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, username, token: signAuthToken({ sub: id, email }) };
}

async function insertStatus(
  userId: string,
  opts: {
    type: "text" | "image" | "video";
    textContent: string | null;
  }
): Promise<string> {
  if (opts.type === "text") {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO user_statuses (user_id, type, text_content, background_color, visibility)
       VALUES ($1, 'text', $2, '#1f2c34', 'public')
       RETURNING id`,
      [userId, opts.textContent]
    );
    createdStatusIds.push(res.rows[0].id);
    return res.rows[0].id;
  }

  if (opts.type === "image") {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO user_statuses (user_id, type, text_content, image_url, image_mime_type, image_byte_size, visibility)
       VALUES ($1, 'image', $2, 'https://example.com/photo.jpg', 'image/jpeg', 1234, 'public')
       RETURNING id`,
      [userId, opts.textContent]
    );
    createdStatusIds.push(res.rows[0].id);
    return res.rows[0].id;
  }

  const res = await pool.query<{ id: string }>(
    `INSERT INTO user_statuses (
       user_id, type, text_content, video_public_id, video_url,
       video_mime_type, video_byte_size, video_duration_seconds,
       video_width, video_height, visibility
     )
     VALUES (
       $1, 'video', $2, 'callink/vid1', 'https://res.cloudinary.com/demo/video/upload/v1/vid1.mp4',
       'video/mp4', 4567, 12, 720, 1280, 'public'
     )
     RETURNING id`,
    [userId, opts.textContent]
  );
  createdStatusIds.push(res.rows[0].id);
  return res.rows[0].id;
}

describe("PATCH /api/statuses/:statusId (Post Editing & Daily 5-Edit Limit)", () => {
  let owner: TestUser;
  let otherUser: TestUser;
  let concurrentUser: TestUser;

  beforeAll(async () => {
    await initializeDatabaseSchema({ schema: "public" });
    owner = await createUser("owner");
    otherUser = await createUser("other");
    concurrentUser = await createUser("conc");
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

  it("edits caption only while preserving media, reactions, comments, and createdAt; supports add/remove/rejects non-owner", async () => {
    const textPostId = await insertStatus(owner.id, {
      type: "text",
      textContent: "Original text body",
    });
    const imagePostId = await insertStatus(owner.id, {
      type: "image",
      textContent: null,
    });
    const videoPostId = await insertStatus(owner.id, {
      type: "video",
      textContent: "Original reel caption",
    });

    // Attach reaction + comment to textPostId so we verify they stay untouched.
    await pool.query(
      `INSERT INTO status_reactions (status_id, user_id, reaction)
       VALUES ($1, $2, 'love')`,
      [textPostId, otherUser.id]
    );
    const commentRes = await request(app)
      .post(`/api/posts/${textPostId}/comments`)
      .set(auth(otherUser))
      .send({ content: "Nice post!" });
    expect(commentRes.status).toBe(201);

    const beforeRes = await request(app)
      .get(`/api/statuses/${textPostId}`)
      .set(auth(owner));
    expect(beforeRes.status).toBe(200);
    const beforePost = beforeRes.body.data;

    // Non-owner cannot edit and consumes no allowance.
    const forbidden = await request(app)
      .patch(`/api/statuses/${textPostId}`)
      .set(auth(otherUser))
      .send({ caption: "Hijacked" });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe("FORBIDDEN_STATUS_ACTION");

    // Failed validations do not consume quota.
    const emptyTextErr = await request(app)
      .patch(`/api/statuses/${textPostId}`)
      .set(auth(owner))
      .send({ caption: "   " });
    expect(emptyTextErr.status).toBe(400);
    expect(emptyTextErr.body.error.code).toBe("EMPTY_STATUS_TEXT");

    const over700Err = await request(app)
      .patch(`/api/statuses/${imagePostId}`)
      .set(auth(owner))
      .send({ caption: "x".repeat(701) });
    expect(over700Err.status).toBe(400);

    const meBeforeEdits = await request(app)
      .get("/api/users/me")
      .set(auth(owner));
    expect(meBeforeEdits.status).toBe(200);
    expect(meBeforeEdits.body.data.postEditQuota).toEqual({
      limit: 5,
      used: 0,
      remaining: 5,
    });

    // Edit 1: update text post body, preserving createdAt/reactions/comments.
    const edit1 = await request(app)
      .patch(`/api/statuses/${textPostId}`)
      .set(auth(owner))
      .send({ caption: "Updated text body\nwith line 2" });
    expect(edit1.status).toBe(200);
    expect(edit1.body.data.status.textContent).toBe(
      "Updated text body\nwith line 2"
    );
    expect(edit1.body.data.status.createdAt).toBe(beforePost.createdAt);
    expect(edit1.body.data.status.reactionCount).toBe(1);
    expect(edit1.body.data.status.commentCount).toBe(1);
    expect(edit1.body.data.status.userId).toBe(owner.id);
    expect(edit1.body.data.editQuota).toEqual({
      limit: 5,
      used: 1,
      remaining: 4,
    });

    // Edit 2: add caption to image post that previously had none.
    const edit2 = await request(app)
      .patch(`/api/statuses/${imagePostId}`)
      .set(auth(owner))
      .send({ caption: "Added image caption" });
    expect(edit2.status).toBe(200);
    expect(edit2.body.data.status.textContent).toBe("Added image caption");
    expect(edit2.body.data.status.imageUrl).toBe("https://example.com/photo.jpg");
    expect(edit2.body.data.editQuota).toEqual({
      limit: 5,
      used: 2,
      remaining: 3,
    });

    // Edit 3: remove existing caption from video post (empty string -> null).
    const edit3 = await request(app)
      .patch(`/api/statuses/${videoPostId}`)
      .set(auth(owner))
      .send({ caption: "" });
    expect(edit3.status).toBe(200);
    expect(edit3.body.data.status.textContent).toBeNull();
    expect(edit3.body.data.status.videoUrl).toBe(
      "https://res.cloudinary.com/demo/video/upload/v1/vid1.mp4"
    );
    expect(edit3.body.data.editQuota).toEqual({
      limit: 5,
      used: 3,
      remaining: 2,
    });

    // Deleting a post must NOT count as an edit or restore used edits.
    const delRes = await request(app)
      .delete(`/api/statuses/${imagePostId}`)
      .set(auth(owner));
    expect(delRes.status).toBe(200);

    // Edit 4 & Edit 5 succeed.
    const edit4 = await request(app)
      .patch(`/api/statuses/${videoPostId}`)
      .set(auth(owner))
      .send({ caption: "Edit 4" });
    expect(edit4.status).toBe(200);
    expect(edit4.body.data.editQuota.remaining).toBe(1);

    const edit5 = await request(app)
      .patch(`/api/statuses/${videoPostId}`)
      .set(auth(owner))
      .send({ caption: "Edit 5" });
    expect(edit5.status).toBe(200);
    expect(edit5.body.data.editQuota).toEqual({
      limit: 5,
      used: 5,
      remaining: 0,
    });

    // 6th edit is rejected with 429 and caption stays "Edit 5".
    const edit6 = await request(app)
      .patch(`/api/statuses/${videoPostId}`)
      .set(auth(owner))
      .send({ caption: "Edit 6 blocked" });
    expect(edit6.status).toBe(429);
    expect(edit6.body.error.code).toBe("DAILY_POST_EDIT_LIMIT_REACHED");

    const fetchAfterBlocked = await request(app)
      .get(`/api/statuses/${videoPostId}`)
      .set(auth(owner));
    expect(fetchAfterBlocked.body.data.textContent).toBe("Edit 5");

    // Delete post still succeeds even when daily edit limit is reached.
    const delTextRes = await request(app)
      .delete(`/api/statuses/${textPostId}`)
      .set(auth(owner));
    expect(delTextRes.status).toBe(200);

    // Next calendar day (Asia/Dhaka) resets allowance automatically.
    await pool.query(
      `UPDATE users
       SET post_edit_date = ((NOW() AT TIME ZONE 'Asia/Dhaka')::date - INTERVAL '1 day')::date
       WHERE id = $1`,
      [owner.id]
    );

    const meNextDay = await request(app)
      .get("/api/users/me")
      .set(auth(owner));
    expect(meNextDay.status).toBe(200);
    expect(meNextDay.body.data.postEditQuota).toEqual({
      limit: 5,
      used: 0,
      remaining: 5,
    });

    const editNextDay = await request(app)
      .patch(`/api/statuses/${videoPostId}`)
      .set(auth(owner))
      .send({ caption: "Reset day edit 1" });
    expect(editNextDay.status).toBe(200);
    expect(editNextDay.body.data.editQuota).toEqual({
      limit: 5,
      used: 1,
      remaining: 4,
    });
  });

  it("prevents concurrent edit requests from bypassing the 5-edit daily limit", async () => {
    const postId = await insertStatus(concurrentUser.id, {
      type: "video",
      textContent: "Initial",
    });

    const responses = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        request(app)
          .patch(`/api/statuses/${postId}`)
          .set(auth(concurrentUser))
          .send({ caption: `Concurrent caption ${i}` })
      )
    );

    const successes = responses.filter((r) => r.status === 200);
    const rateLimited = responses.filter((r) => r.status === 429);

    expect(successes).toHaveLength(5);
    expect(rateLimited).toHaveLength(3);
  });
});
