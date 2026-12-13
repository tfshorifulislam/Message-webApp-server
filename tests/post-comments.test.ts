import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import {
  createPostComment,
  parseMentionUsernames,
} from "../src/modules/comments/comments.service";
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
const users: Record<string, TestUser> = {};
let postId = "";
let otherPostId = "";

function auth(user: TestUser) {
  return { Authorization: `Bearer ${user.token}` };
}

async function createUser(suffix: string): Promise<TestUser> {
  const email = `cm_${runId}_${suffix}@example.com`;
  const username = `cm${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active)
     VALUES ($1, $2, $3, $4, TRUE)
     RETURNING id`,
    [`cm-test-${runId}-${suffix}`, `Commenter ${suffix}`, email, username]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, username, token: signAuthToken({ sub: id, email }) };
}

async function createStatus(ownerId: string): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO user_statuses (user_id, type, text_content)
     VALUES ($1, 'text', 'commentable post')
     RETURNING id`,
    [ownerId]
  );
  createdStatusIds.push(res.rows[0].id);
  return res.rows[0].id;
}

async function notificationsFor(
  recipientId: string,
  commentId?: string
): Promise<Array<{ type: string; postId: string | null; commentId: string | null }>> {
  const res = commentId
    ? await pool.query<{ type: string; status_id: string | null; comment_id: string | null }>(
        `SELECT type, status_id, comment_id FROM notifications
         WHERE recipient_id = $1 AND comment_id = $2 ORDER BY created_at ASC`,
        [recipientId, commentId]
      )
    : await pool.query<{ type: string; status_id: string | null; comment_id: string | null }>(
        `SELECT type, status_id, comment_id FROM notifications
         WHERE recipient_id = $1 ORDER BY created_at ASC`,
        [recipientId]
      );
  return res.rows.map((r) => ({ type: r.type, postId: r.status_id, commentId: r.comment_id }));
}

async function dbCommentCount(statusId: string): Promise<number> {
  const res = await pool.query<{ comment_count: number }>(
    `SELECT comment_count FROM user_statuses WHERE id = $1`,
    [statusId]
  );
  return Number(res.rows[0].comment_count);
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });

  users.owner = await createUser("owner");
  users.alice = await createUser("alice");
  users.bob = await createUser("bob");
  users.stranger = await createUser("stranger");
  users.chainer = await createUser("chainer");

  postId = await createStatus(users.owner.id);
  otherPostId = await createStatus(users.owner.id);
});

afterAll(async () => {
  if (createdStatusIds.length > 0) {
    await pool.query("DELETE FROM user_statuses WHERE id = ANY($1::uuid[])", [
      createdStatusIds,
    ]);
  }
  if (createdUserIds.length > 0) {
    await pool.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [createdUserIds]);
  }
  await closeDatabasePool();
});

describe("parseMentionUsernames", () => {
  it("extracts, lowercases and dedupes mentions", () => {
    expect(parseMentionUsernames("hi @Alice and @bob_2 @ALICE")).toEqual([
      "alice",
      "bob_2",
    ]);
    expect(parseMentionUsernames("@first hello")).toEqual(["first"]);
    expect(parseMentionUsernames("no mentions here")).toEqual([]);
  });

  it("ignores email-like strings and mid-word @ signs", () => {
    expect(parseMentionUsernames("mail me at a@b.com or x@y")).toEqual([]);
  });
});

describe("POST /api/posts/:postId/comments", () => {
  it("creates a top-level comment, bumps count and notifies the post owner", async () => {
    const res = await request(app)
      .post(`/api/posts/${postId}/comments`)
      .set(auth(users.alice))
      .send({ content: "  first comment  " });

    expect(res.status).toBe(201);
    expect(res.body.data.comment.content).toBe("first comment");
    expect(res.body.data.comment.depth).toBe(0);
    expect(res.body.data.comment.parentCommentId).toBeNull();
    expect(res.body.data.comment.rootCommentId).toBe(res.body.data.comment.id);
    expect(res.body.data.comment.postId).toBe(postId);
    expect(res.body.data.comment.author.username).toBe(users.alice.username);
    expect(res.body.data.commentCount).toBe(1);
    expect(await dbCommentCount(postId)).toBe(1);

    const notifs = await notificationsFor(users.owner.id, res.body.data.comment.id);
    expect(notifs).toHaveLength(1);
    expect(notifs[0].type).toBe("post_comment");
    expect(notifs[0].postId).toBe(postId);
  });

  it("creates a reply with depth/root, notifies parent author (not post owner)", async () => {
    const list = await request(app)
      .get(`/api/posts/${postId}/comments`)
      .set(auth(users.alice));
    const top = list.body.data.items[0];

    const res = await request(app)
      .post(`/api/posts/${postId}/comments`)
      .set(auth(users.bob))
      .send({ content: "replying", parentCommentId: top.id });

    expect(res.status).toBe(201);
    expect(res.body.data.comment.depth).toBe(1);
    expect(res.body.data.comment.rootCommentId).toBe(top.id);
    expect(res.body.data.commentCount).toBe(2);

    const aliceNotifs = await notificationsFor(users.alice.id, res.body.data.comment.id);
    expect(aliceNotifs.map((n) => n.type)).toEqual(["comment_reply"]);
    const ownerNotifs = await notificationsFor(users.owner.id, res.body.data.comment.id);
    expect(ownerNotifs).toHaveLength(0);
  });

  it("resolves mentions server-side, dedupes, and mention beats post-owner precedence", async () => {
    const res = await request(app)
      .post(`/api/posts/${postId}/comments`)
      .set(auth(users.bob))
      .send({
        content: `@${users.owner.username} @${users.alice.username} @${users.owner.username.toUpperCase()} @ghostuser`,
      });

    expect(res.status).toBe(201);
    const mentionedIds = res.body.data.comment.mentionedUsers.map(
      (m: { id: string }) => m.id
    );
    expect(new Set(mentionedIds)).toEqual(new Set([users.owner.id, users.alice.id]));
    expect(res.body.data.commentCount).toBe(3);

    // Owner was mentioned on his own post: exactly one comment_mention, no post_comment.
    const ownerNotifs = await notificationsFor(users.owner.id, res.body.data.comment.id);
    expect(ownerNotifs.map((n) => n.type)).toEqual(["comment_mention"]);
    const aliceNotifs = await notificationsFor(users.alice.id, res.body.data.comment.id);
    expect(aliceNotifs.map((n) => n.type)).toEqual(["comment_mention"]);
  });

  it("never self-notifies: commenting on own post with a self-mention", async () => {
    const before = await notificationsFor(users.owner.id);
    const res = await request(app)
      .post(`/api/posts/${postId}/comments`)
      .set(auth(users.owner))
      .send({ content: `note to self @${users.owner.username}` });

    expect(res.status).toBe(201);
    expect(res.body.data.comment.mentionedUsers).toEqual([]);
    const after = await notificationsFor(users.owner.id);
    expect(after).toHaveLength(before.length);
  });

  it("rejects a parent comment from another post without changing the count", async () => {
    const list = await request(app)
      .get(`/api/posts/${postId}/comments`)
      .set(auth(users.alice));
    const foreignParentId = list.body.data.items[0].id;

    const res = await request(app)
      .post(`/api/posts/${otherPostId}/comments`)
      .set(auth(users.alice))
      .send({ content: "wrong post", parentCommentId: foreignParentId });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_PARENT_COMMENT");
    expect(await dbCommentCount(otherPostId)).toBe(0);
  });

  it("rejects replies beyond the maximum depth", async () => {
    let parentId: string | undefined;
    for (let depth = 0; depth < 10; depth++) {
      const comment = await createPostComment(users.chainer.id, otherPostId, {
        content: `level ${depth}`,
        parentCommentId: parentId,
      });
      expect(comment.comment.depth).toBe(depth);
      parentId = comment.comment.id;
    }

    const res = await request(app)
      .post(`/api/posts/${otherPostId}/comments`)
      .set(auth(users.chainer))
      .send({ content: "too deep", parentCommentId: parentId });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("MAX_COMMENT_DEPTH_EXCEEDED");
    expect(await dbCommentCount(otherPostId)).toBe(10);
  });

  it("validates content and post existence", async () => {
    const empty = await request(app)
      .post(`/api/posts/${postId}/comments`)
      .set(auth(users.alice))
      .send({ content: "   " });
    expect(empty.status).toBe(400);

    const tooLong = await request(app)
      .post(`/api/posts/${postId}/comments`)
      .set(auth(users.alice))
      .send({ content: "x".repeat(1001) });
    expect(tooLong.status).toBe(400);

    const missingPost = await request(app)
      .post(`/api/posts/00000000-0000-0000-0000-000000000000/comments`)
      .set(auth(users.alice))
      .send({ content: "hello" });
    expect(missingPost.status).toBe(404);
    expect(missingPost.body.error.code).toBe("POST_NOT_FOUND");
  });
});

describe("GET comments and replies", () => {
  it("lists top-level comments oldest-first with pagination over top-level only", async () => {
    const res = await request(app)
      .get(`/api/posts/${postId}/comments?page=1&limit=2`)
      .set(auth(users.bob));

    expect(res.status).toBe(200);
    expect(res.body.data.items).toHaveLength(2);
    expect(res.body.data.items[0].parentCommentId).toBeNull();
    expect(res.body.data.commentCount).toBe(4);
    expect(res.body.data.pagination.total).toBe(3);
    expect(res.body.data.pagination.totalPages).toBe(2);
    // first top-level comment has the one reply from bob
    expect(res.body.data.items[0].replyCount).toBe(1);
    const times = res.body.data.items.map((c: { createdAt: string }) => c.createdAt);
    expect(times).toEqual([...times].sort());
  });

  it("lists direct replies only, oldest first", async () => {
    const list = await request(app)
      .get(`/api/posts/${postId}/comments`)
      .set(auth(users.alice));
    const top = list.body.data.items[0];
    const reply = (await request(app)
      .get(`/api/posts/${postId}/comments/${top.id}/replies`)
      .set(auth(users.alice))).body.data.items[0];

    // nested reply under the first reply
    await request(app)
      .post(`/api/posts/${postId}/comments`)
      .set(auth(users.alice))
      .send({ content: "nested", parentCommentId: reply.id });

    const res = await request(app)
      .get(`/api/posts/${postId}/comments/${top.id}/replies`)
      .set(auth(users.alice));

    expect(res.body.data.items).toHaveLength(1);
    expect(res.body.data.items[0].id).toBe(reply.id);
    expect(res.body.data.items[0].replyCount).toBe(1);
    expect(res.body.data.pagination.total).toBe(1);
  });

  it("reflects commentCount on the status payload", async () => {
    const res = await request(app)
      .get(`/api/statuses/${postId}`)
      .set(auth(users.alice));
    expect(res.status).toBe(200);
    expect(res.body.data.commentCount).toBe(await dbCommentCount(postId));
  });
});

describe("PATCH and DELETE comments", () => {
  it("lets the author edit and re-resolves mentions without changing the count", async () => {
    const created = await createPostComment(users.alice.id, postId, {
      content: `hey @${users.bob.username}`,
    });
    expect(created.comment.mentionedUsers.map((m) => m.id)).toEqual([users.bob.id]);
    const countBefore = await dbCommentCount(postId);

    const res = await request(app)
      .patch(`/api/posts/${postId}/comments/${created.comment.id}`)
      .set(auth(users.alice))
      .send({ content: "edited, no mentions" });

    expect(res.status).toBe(200);
    expect(res.body.data.comment.content).toBe("edited, no mentions");
    expect(res.body.data.comment.mentionedUsers).toEqual([]);
    expect(await dbCommentCount(postId)).toBe(countBefore);
  });

  it("forbids editing someone else's comment", async () => {
    const created = await createPostComment(users.bob.id, postId, { content: "mine" });
    const res = await request(app)
      .patch(`/api/posts/${postId}/comments/${created.comment.id}`)
      .set(auth(users.alice))
      .send({ content: "hijack" });
    expect(res.status).toBe(403);
  });

  it("soft-deletes once: count decrements only on the active->deleted transition", async () => {
    const created = await createPostComment(users.alice.id, otherPostId, {
      content: "delete me",
    });
    const countWith = await dbCommentCount(otherPostId);

    const first = await request(app)
      .delete(`/api/posts/${otherPostId}/comments/${created.comment.id}`)
      .set(auth(users.alice));
    expect(first.status).toBe(200);
    expect(first.body.data.commentCount).toBe(countWith - 1);

    const second = await request(app)
      .delete(`/api/posts/${otherPostId}/comments/${created.comment.id}`)
      .set(auth(users.alice));
    expect(second.status).toBe(200);
    expect(second.body.data.commentCount).toBe(countWith - 1);
    expect(await dbCommentCount(otherPostId)).toBe(countWith - 1);
  });

  it("keeps a deleted root as placeholder while active replies remain", async () => {
    const root = await createPostComment(users.alice.id, otherPostId, {
      content: "root to delete",
    });
    const child = await createPostComment(users.bob.id, otherPostId, {
      content: "child reply",
      parentCommentId: root.comment.id,
    });
    const countBefore = await dbCommentCount(otherPostId);

    await request(app)
      .delete(`/api/posts/${otherPostId}/comments/${root.comment.id}`)
      .set(auth(users.alice));

    const list = await request(app)
      .get(`/api/posts/${otherPostId}/comments?limit=100`)
      .set(auth(users.bob));
    const placeholder = list.body.data.items.find(
      (c: { id: string }) => c.id === root.comment.id
    );
    expect(placeholder).toBeTruthy();
    expect(placeholder.isDeleted).toBe(true);
    expect(placeholder.content).toBe("");
    expect(placeholder.replyCount).toBe(1);
    // durable count dropped by exactly one (the root), reply still active
    expect(await dbCommentCount(otherPostId)).toBe(countBefore - 1);
    expect(child.comment.parentCommentId).toBe(root.comment.id);
  });

  it("allows the post owner to delete, forbids strangers", async () => {
    const created = await createPostComment(users.stranger.id, postId, {
      content: "stranger comment",
    });

    const strangerDelete = await request(app)
      .delete(`/api/posts/${postId}/comments/${created.comment.id}`)
      .set(auth(users.bob));
    expect(strangerDelete.status).toBe(403);

    const ownerDelete = await request(app)
      .delete(`/api/posts/${postId}/comments/${created.comment.id}`)
      .set(auth(users.owner));
    expect(ownerDelete.status).toBe(200);
    expect(ownerDelete.body.data.isDeleted).toBe(true);
  });
});

describe("notifications API deep-link fields", () => {
  it("exposes postId and commentId on comment notifications", async () => {
    const res = await request(app)
      .get(`/api/notifications?page=1&limit=50`)
      .set(auth(users.owner));
    expect(res.status).toBe(200);
    // notifications list returns data as the items array
    const commentNotif = res.body.data.find(
      (n: { commentId: string | null }) => n.commentId
    );
    expect(commentNotif).toBeTruthy();
    expect(commentNotif.postId).toBe(postId);
    expect(["post_comment", "comment_mention"]).toContain(commentNotif.type);
  });
});
