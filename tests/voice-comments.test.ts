import request from "supertest";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import config from "../src/config";
import { createApp } from "../src/app";
import { closeDatabasePool, pool } from "../src/config/database";
import { initializeDatabaseSchema } from "../src/database/init";
import { buildPairKey } from "../src/modules/relationships/relationships.queries";
import * as b2Service from "../src/services/b2";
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
  const email = `vc_${runId}_${suffix}@example.com`;
  const username = `vc${runId}${suffix}`.slice(0, 50);
  const res = await pool.query<{ id: string }>(
    `INSERT INTO users (google_id, name, email, username, is_active)
     VALUES ($1, $2, $3, $4, TRUE)
     RETURNING id`,
    [`vc-test-${runId}-${suffix}`, `Voice Commenter ${suffix}`, email, username]
  );
  const id = res.rows[0].id;
  createdUserIds.push(id);
  return { id, email, username, token: signAuthToken({ sub: id, email }) };
}

async function createStatus(ownerId: string): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO user_statuses (user_id, type, text_content)
     VALUES ($1, 'text', 'voice commentable post')
     RETURNING id`,
    [ownerId]
  );
  createdStatusIds.push(res.rows[0].id);
  return res.rows[0].id;
}

async function notificationsFor(
  recipientId: string,
  commentId: string
): Promise<Array<{ type: string; postId: string | null; commentId: string | null }>> {
  const res = await pool.query<{
    type: string;
    status_id: string | null;
    comment_id: string | null;
  }>(
    `SELECT type, status_id, comment_id
     FROM notifications
     WHERE recipient_id = $1 AND comment_id = $2
     ORDER BY created_at ASC`,
    [recipientId, commentId]
  );
  return res.rows.map((r) => ({
    type: r.type,
    postId: r.status_id,
    commentId: r.comment_id,
  }));
}

beforeAll(async () => {
  await initializeDatabaseSchema({ schema: "public" });

  users.owner = await createUser("owner");
  users.alice = await createUser("alice");
  users.bob = await createUser("bob");
  users.blocked = await createUser("blocked");

  postId = await createStatus(users.owner.id);
  otherPostId = await createStatus(users.owner.id);

  const pair = buildPairKey(users.owner.id, users.blocked.id);
  await pool.query(
    `INSERT INTO user_relationships (
       pair_key, user_one_id, user_two_id, status, initiator_id, blocked_by
     )
     VALUES ($1, $2, $3, 'blocked', $4, $4)
     ON CONFLICT (pair_key) DO NOTHING`,
    [pair.pairKey, pair.userOneId, pair.userTwoId, users.owner.id]
  );
});

afterAll(async () => {
  vi.restoreAllMocks();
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

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(b2Service, "isB2Configured").mockReturnValue(true);
  vi.spyOn(b2Service, "getSignedUploadUrl").mockImplementation(
    async (key: string) => `https://s3.us-west-004.backblazeb2.com/qmeet-media/${key}?X-Amz-Signature=test`
  );
  vi.spyOn(b2Service, "getPublicFileUrl").mockImplementation(
    (key: string) => `https://s3.us-west-004.backblazeb2.com/qmeet-media/${key}`
  );
  vi.spyOn(b2Service, "isValidB2MediaUrl").mockImplementation(
    (rawUrl: string, expectedKey?: string) =>
      rawUrl.startsWith("https://s3.us-west-004.backblazeb2.com/qmeet-media/") &&
      (!expectedKey || rawUrl.includes(expectedKey))
  );
  vi.spyOn(b2Service, "deleteFile").mockResolvedValue({
    key: "deleted",
    bucket: "qmeet-media",
    deleted: true,
  });
});

describe("Voice Comments & Voice Replies", () => {
  it("enforces 30-second duration and 1 MB file size limits on authorize", async () => {
    const tooLong = await request(app)
      .post(`/api/posts/${postId}/comments/voice/authorize`)
      .set(auth(users.alice))
      .send({
        fileName: "voice.m4a",
        mimeType: "audio/mp4",
        byteSize: 120_000,
        durationSeconds: 30.5,
      });
    expect(tooLong.status).toBe(400);

    const tooLarge = await request(app)
      .post(`/api/posts/${postId}/comments/voice/authorize`)
      .set(auth(users.alice))
      .send({
        fileName: "voice.m4a",
        mimeType: "audio/mp4",
        byteSize: 1024 * 1024 + 1,
        durationSeconds: 15,
      });
    expect(tooLarge.status).toBe(400);
  });

  it("rejects unauthorized upload tokens and mismatched user/post", async () => {
    const authRes = await request(app)
      .post(`/api/posts/${postId}/comments/voice/authorize`)
      .set(auth(users.alice))
      .send({
        fileName: "voice.m4a",
        mimeType: "audio/mp4",
        byteSize: 95_000,
        durationSeconds: 12,
      });
    expect(authRes.status).toBe(200);
    expect(authRes.body.data.folder).toBe(`qmeet/voice-comments/${users.alice.id}`);

    const { uploadToken, folder, publicId, publicUrl } = authRes.body.data;
    const objectKey = `${folder}/${publicId}`;

    // Another user cannot reuse Alice's uploadToken
    const wrongUser = await request(app)
      .post(`/api/posts/${postId}/comments/voice`)
      .set(auth(users.bob))
      .send({
        uploadToken,
        publicId: objectKey,
        secureUrl: publicUrl,
        bytes: 95_000,
        durationSeconds: 12,
        mimeType: "audio/mp4",
      });
    expect(wrongUser.status).toBe(400);

    // Cannot reuse token on a different post
    const wrongPost = await request(app)
      .post(`/api/posts/${otherPostId}/comments/voice`)
      .set(auth(users.alice))
      .send({
        uploadToken,
        publicId: objectKey,
        secureUrl: publicUrl,
        bytes: 95_000,
        durationSeconds: 12,
        mimeType: "audio/mp4",
      });
    expect(wrongPost.status).toBe(400);
  });

  it("creates voice comment, voice reply, prevents duplicate/self notifications, and cleans up B2 on delete", async () => {
    // 1. Alice posts a voice comment on Owner's post
    const aliceAuth = await request(app)
      .post(`/api/posts/${postId}/comments/voice/authorize`)
      .set(auth(users.alice))
      .send({
        fileName: "voice.m4a",
        mimeType: "audio/mp4",
        byteSize: 110_000,
        durationSeconds: 14.5,
      });
    expect(aliceAuth.status).toBe(200);
    const aliceKey = `${aliceAuth.body.data.folder}/${aliceAuth.body.data.publicId}`;

    const aliceCreate = await request(app)
      .post(`/api/posts/${postId}/comments/voice`)
      .set(auth(users.alice))
      .send({
        uploadToken: aliceAuth.body.data.uploadToken,
        publicId: aliceKey,
        secureUrl: aliceAuth.body.data.publicUrl,
        bytes: 110_000,
        durationSeconds: 14.5,
        mimeType: "audio/mp4",
        waveform: [0.2, 0.5, 0.9, 0.4],
      });
    expect(aliceCreate.status).toBe(201);
    const voiceCommentId = aliceCreate.body.data.comment.id;
    expect(aliceCreate.body.data.comment.type).toBe("audio");
    expect(aliceCreate.body.data.comment.audioDurationSeconds).toBe(14.5);
    expect(aliceCreate.body.data.comment.audioMimeType).toBe("audio/mp4");
    expect(aliceCreate.body.data.comment.audioUrl).toContain("token=");

    const signedUrl = new URL(aliceCreate.body.data.comment.audioUrl);
    const mediaToken = signedUrl.searchParams.get("token");
    expect(mediaToken).toBeTruthy();
    const decodedMedia = jwt.verify(mediaToken!, config.jwt.secret) as {
      purpose: string;
      key: string;
      sub: string;
    };
    expect(decodedMedia.purpose).toBe("media");
    expect(decodedMedia.key).toBe(aliceKey);
    expect(decodedMedia.sub).toBe(users.alice.id);

    // Owner gets exactly 1 post_comment notification; Alice gets 0
    const ownerNotifs = await notificationsFor(users.owner.id, voiceCommentId);
    expect(ownerNotifs).toEqual([
      { type: "post_comment", postId, commentId: voiceCommentId },
    ]);
    expect(await notificationsFor(users.alice.id, voiceCommentId)).toEqual([]);

    // 2. Bob replies with a voice comment to Alice's voice comment
    const bobAuth = await request(app)
      .post(`/api/posts/${postId}/comments/voice/authorize`)
      .set(auth(users.bob))
      .send({
        fileName: "reply.m4a",
        mimeType: "audio/mp4",
        byteSize: 80_000,
        durationSeconds: 8,
        parentCommentId: voiceCommentId,
      });
    expect(bobAuth.status).toBe(200);
    const bobKey = `${bobAuth.body.data.folder}/${bobAuth.body.data.publicId}`;

    const bobReply = await request(app)
      .post(`/api/posts/${postId}/comments/voice`)
      .set(auth(users.bob))
      .send({
        uploadToken: bobAuth.body.data.uploadToken,
        publicId: bobKey,
        secureUrl: bobAuth.body.data.publicUrl,
        bytes: 80_000,
        durationSeconds: 8,
        mimeType: "audio/mp4",
        parentCommentId: voiceCommentId,
      });
    expect(bobReply.status).toBe(201);
    const replyId = bobReply.body.data.comment.id;
    expect(bobReply.body.data.comment.parentCommentId).toBe(voiceCommentId);
    expect(bobReply.body.data.comment.depth).toBe(1);

    // Alice receives comment_reply; Bob does not self-notify
    expect(await notificationsFor(users.alice.id, replyId)).toEqual([
      { type: "comment_reply", postId, commentId: replyId },
    ]);
    expect(await notificationsFor(users.bob.id, replyId)).toEqual([]);

    // 3. Owner comments on own post -> no self-notification
    const ownerAuth = await request(app)
      .post(`/api/posts/${postId}/comments/voice/authorize`)
      .set(auth(users.owner))
      .send({
        fileName: "self.m4a",
        mimeType: "audio/mp4",
        byteSize: 60_000,
        durationSeconds: 5,
      });
    const ownerKey = `${ownerAuth.body.data.folder}/${ownerAuth.body.data.publicId}`;
    const ownerComment = await request(app)
      .post(`/api/posts/${postId}/comments/voice`)
      .set(auth(users.owner))
      .send({
        uploadToken: ownerAuth.body.data.uploadToken,
        publicId: ownerKey,
        secureUrl: ownerAuth.body.data.publicUrl,
        bytes: 60_000,
        durationSeconds: 5,
        mimeType: "audio/mp4",
      });
    expect(ownerComment.status).toBe(201);
    expect(
      await notificationsFor(users.owner.id, ownerComment.body.data.comment.id)
    ).toEqual([]);

    // 4. Unauthorized deletion by Bob on Alice's voice comment fails
    const forbiddenDel = await request(app)
      .delete(`/api/posts/${postId}/comments/${voiceCommentId}`)
      .set(auth(users.bob));
    expect(forbiddenDel.status).toBe(403);

    // 5. Alice deletes her voice comment -> B2 object is cleaned up & audioUrl becomes null
    const deleteSpy = vi.spyOn(b2Service, "deleteFile");
    const delRes = await request(app)
      .delete(`/api/posts/${postId}/comments/${voiceCommentId}`)
      .set(auth(users.alice));
    expect(delRes.status).toBe(200);
    expect(deleteSpy).toHaveBeenCalledWith(aliceKey);

    // Listing comments still shows deleted root placeholder because Bob's reply is active,
    // and audioUrl is null so deleted audio cannot be played.
    const listRes = await request(app)
      .get(`/api/posts/${postId}/comments`)
      .set(auth(users.owner));
    expect(listRes.status).toBe(200);
    const deletedPlaceholder = listRes.body.data.items.find(
      (c: { id: string }) => c.id === voiceCommentId
    );
    expect(deletedPlaceholder).toBeDefined();
    expect(deletedPlaceholder.isDeleted).toBe(true);
    expect(deletedPlaceholder.audioUrl).toBeNull();
  });

  it("cleans up orphaned B2 object when voice comment creation fails", async () => {
    const authRes = await request(app)
      .post(`/api/posts/${postId}/comments/voice/authorize`)
      .set(auth(users.alice))
      .send({
        fileName: "orphan.m4a",
        mimeType: "audio/mp4",
        byteSize: 50_000,
        durationSeconds: 4,
      });
    const { uploadToken, folder, publicId, publicUrl } = authRes.body.data;
    const objectKey = `${folder}/${publicId}`;

    const deleteSpy = vi.spyOn(b2Service, "deleteFile");

    // Pass a non-existent parentCommentId so DB transaction fails after upload
    const failedCreate = await request(app)
      .post(`/api/posts/${postId}/comments/voice`)
      .set(auth(users.alice))
      .send({
        uploadToken,
        publicId: objectKey,
        secureUrl: publicUrl,
        bytes: 50_000,
        durationSeconds: 4,
        mimeType: "audio/mp4",
        parentCommentId: "00000000-0000-4000-8000-000000000000",
      });
    expect(failedCreate.status).toBe(400);
    expect(deleteSpy).toHaveBeenCalledWith(objectKey);
  });

  it("enforces block rules on voice comment authorization", async () => {
    const blockedRes = await request(app)
      .post(`/api/posts/${postId}/comments/voice/authorize`)
      .set(auth(users.blocked))
      .send({
        fileName: "blocked.m4a",
        mimeType: "audio/mp4",
        byteSize: 50_000,
        durationSeconds: 5,
      });
    expect(blockedRes.status).toBe(403);
  });
});
