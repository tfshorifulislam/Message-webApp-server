import { beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { signAuthToken } from "../src/utils/jwt";

type MockUser = {
  id: string;
  name: string;
  email: string;
  username: string;
  avatar_url: string | null;
  bio: string;
  last_seen: Date;
  created_at: Date;
  is_active: boolean;
};

type MockStatus = {
  id: string;
  user_id: string;
  type: "text" | "image";
  text_content: string | null;
  background_color: string | null;
  image_public_id: string | null;
  image_url: string | null;
  image_mime_type: string | null;
  image_byte_size: number | null;
  image_data: Buffer | null;
  visibility: "public";
  expires_at: Date;
  created_at: Date;
  deleted_at: Date | null;
};

const users = new Map<string, MockUser>();
const statuses = new Map<string, MockStatus>();
const allowedParticipantConvs = new Set<string>();
let seq = 0;

vi.mock("../src/modules/conversations/conversations.service", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../src/modules/conversations/conversations.service")
  >();
  return {
    ...actual,
    assertConversationParticipant: vi.fn(async (convId: string, userId: string) => {
      if (!allowedParticipantConvs.has(`${convId}:${userId}`)) {
        const { AppError } = await import("../src/utils/app-error");
        throw new AppError("Not a participant of this conversation", 403, "FORBIDDEN");
      }
    }),
  };
});

vi.mock("../src/config/database", () => ({
  query: vi.fn(async (sql: string, params: unknown[] = []) => {
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized.startsWith("SELECT id, email, name, username, is_active FROM users WHERE id = $1")) {
      const u = users.get(String(params[0]));
      return { rows: u ? [u] : [] };
    }

    if (normalized.startsWith("INSERT INTO user_statuses ( user_id, type, text_content, background_color, visibility )")) {
      seq += 1;
      const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
      const now = new Date();
      statuses.set(id, {
        id,
        user_id: String(params[0]),
        type: "text",
        text_content: String(params[1]),
        background_color: String(params[2]),
        image_public_id: null,
        image_url: null,
        image_mime_type: null,
        image_byte_size: null,
        image_data: null,
        visibility: "public",
        expires_at: new Date(now.getTime() + 86_400_000),
        created_at: now,
        deleted_at: null,
      });
      return { rows: [{ id }] };
    }

    if (normalized.startsWith("INSERT INTO user_statuses ( user_id, type, text_content, image_public_id, image_url, image_mime_type, image_byte_size, image_data, visibility )")) {
      seq += 1;
      const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
      const now = new Date();
      statuses.set(id, {
        id,
        user_id: String(params[0]),
        type: "image",
        text_content: params[1] ? String(params[1]) : null,
        background_color: null,
        image_public_id: params[2] ? String(params[2]) : null,
        image_url: params[3] ? String(params[3]) : null,
        image_mime_type: String(params[4]),
        image_byte_size: Number(params[5]),
        image_data: Buffer.isBuffer(params[6]) ? params[6] : null,
        visibility: "public",
        expires_at: new Date(now.getTime() + 86_400_000),
        created_at: now,
        deleted_at: null,
      });
      return { rows: [{ id }] };
    }

    if (normalized.includes("FROM user_statuses s JOIN users u ON u.id = s.user_id AND u.is_active = TRUE WHERE s.id = $1")) {
      const s = statuses.get(String(params[0]));
      if (!s || s.deleted_at || s.expires_at.getTime() <= Date.now()) {
        return { rows: [] };
      }
      const u = users.get(s.user_id);
      if (!u || !u.is_active) return { rows: [] };
      return {
        rows: [
          {
            ...s,
            author_name: u.name,
            author_username: u.username,
            author_avatar_url: u.avatar_url,
          },
        ],
      };
    }

    if (normalized.startsWith("SELECT COUNT(*)::text AS total FROM user_statuses s")) {
      const filterUserId = params.length === 1 ? String(params[0]) : null;
      const active = Array.from(statuses.values()).filter(
        (s) =>
          !s.deleted_at &&
          s.expires_at.getTime() > Date.now() &&
          (!filterUserId || s.user_id === filterUserId)
      );
      return { rows: [{ total: String(active.length) }] };
    }

    if (normalized.includes("FROM user_statuses s JOIN users u ON u.id = s.user_id AND u.is_active = TRUE WHERE")) {
      const filterUserId = params.length === 3 ? String(params[0]) : null;
      const active = Array.from(statuses.values())
        .filter(
          (s) =>
            !s.deleted_at &&
            s.expires_at.getTime() > Date.now() &&
            (!filterUserId || s.user_id === filterUserId)
        )
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        .map((s) => {
          const u = users.get(s.user_id)!;
          return {
            ...s,
            author_name: u.name,
            author_username: u.username,
            author_avatar_url: u.avatar_url,
          };
        });
      return { rows: active };
    }

    if (normalized.includes("FROM user_statuses s JOIN users u ON u.id = s.user_id WHERE s.user_id = $1")) {
      const uid = String(params[0]);
      const mine = Array.from(statuses.values())
        .filter(
          (s) =>
            s.user_id === uid &&
            !s.deleted_at &&
            s.expires_at.getTime() > Date.now()
        )
        .sort((a, b) => b.created_at.getTime() - a.created_at.getTime())
        .map((s) => {
          const u = users.get(s.user_id)!;
          return {
            ...s,
            author_name: u.name,
            author_username: u.username,
            author_avatar_url: u.avatar_url,
          };
        });
      return { rows: mine };
    }

    if (normalized.startsWith("SELECT s.type, s.image_url, s.image_mime_type, s.image_data FROM user_statuses s")) {
      const s = statuses.get(String(params[0]));
      if (!s || s.deleted_at || s.expires_at.getTime() <= Date.now()) {
        return { rows: [] };
      }
      return { rows: [s] };
    }

    if (normalized.startsWith("SELECT id, user_id, image_public_id, deleted_at FROM user_statuses WHERE id = $1")) {
      const s = statuses.get(String(params[0]));
      return { rows: s ? [s] : [] };
    }

    if (normalized.startsWith("UPDATE user_statuses SET deleted_at = NOW() WHERE id = $1 AND user_id = $2")) {
      const s = statuses.get(String(params[0]));
      if (s && s.user_id === String(params[1])) {
        s.deleted_at = new Date();
      }
      return { rows: [] };
    }

    return { rows: [] };
  }),
  withTransaction: vi.fn(),
}));

vi.mock("../src/modules/messages/cloudinary.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/modules/messages/cloudinary.service")>();
  return {
    ...actual,
    isCloudinaryConfigured: () => false,
    deleteCloudinaryAsset: vi.fn(async () => {}),
  };
});

import { createApp } from "../src/app";

const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";

describe("Callink Status API (unit)", () => {
  const app = createApp();
  let aliceToken = "";
  let bobToken = "";

  beforeEach(() => {
    users.clear();
    statuses.clear();
    seq = 0;

    users.set(ALICE_ID, {
      id: ALICE_ID,
      name: "Alice",
      email: "alice@example.com",
      username: "alice",
      avatar_url: null,
      bio: "",
      last_seen: new Date(),
      created_at: new Date(),
      is_active: true,
    });
    users.set(BOB_ID, {
      id: BOB_ID,
      name: "Bob",
      email: "bob@example.com",
      username: "bob",
      avatar_url: null,
      bio: "",
      last_seen: new Date(),
      created_at: new Date(),
      is_active: true,
    });

    aliceToken = signAuthToken({
      sub: ALICE_ID,
      email: "alice@example.com",
    });
    bobToken = signAuthToken({
      sub: BOB_ID,
      email: "bob@example.com",
    });
  });

  it("requires authentication on all status endpoints", async () => {
    const res = await request(app).get("/api/statuses");
    expect(res.status).toBe(401);
  });

  it("creates, retrieves publicly, and deletes own text status while blocking other users from deleting it", async () => {
    const createRes = await request(app)
      .post("/api/statuses")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ textContent: "Hello Callink!", backgroundColor: "#1f2c34" });

    expect(createRes.status).toBe(201);
    expect(createRes.body.data.type).toBe("text");
    expect(createRes.body.data.visibility).toBe("public");
    expect(createRes.body.data.textContent).toBe("Hello Callink!");

    const statusId = createRes.body.data.id as string;

    // Another authenticated user (Bob) can view public statuses
    const feedRes = await request(app)
      .get("/api/statuses")
      .set("Authorization", `Bearer ${bobToken}`);
    expect(feedRes.status).toBe(200);
    expect(feedRes.body.data).toHaveLength(1);
    expect(feedRes.body.data[0].id).toBe(statusId);

    // Bob cannot delete Alice's status
    const forbiddenDel = await request(app)
      .delete(`/api/statuses/${statusId}`)
      .set("Authorization", `Bearer ${bobToken}`);
    expect(forbiddenDel.status).toBe(403);

    // Alice can list her own statuses and delete hers
    const mineRes = await request(app)
      .get("/api/statuses/me")
      .set("Authorization", `Bearer ${aliceToken}`);
    expect(mineRes.status).toBe(200);
    expect(mineRes.body.data).toHaveLength(1);

    const delRes = await request(app)
      .delete(`/api/statuses/${statusId}`)
      .set("Authorization", `Bearer ${aliceToken}`);
    expect(delRes.status).toBe(200);
    expect(delRes.body.data.deleted).toBe(true);

    const afterDel = await request(app)
      .get(`/api/statuses/${statusId}`)
      .set("Authorization", `Bearer ${bobToken}`);
    expect(afterDel.status).toBe(404);
  });

  it("creates and serves image status and rejects unsupported image MIME types", async () => {
    const badMime = await request(app)
      .post("/api/statuses/image?fileName=bad.svg")
      .set("Authorization", `Bearer ${aliceToken}`)
      .set("Content-Type", "image/svg+xml")
      .send(Buffer.from("<svg></svg>"));
    expect(badMime.status).toBe(400);

    const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]);
    const uploadRes = await request(app)
      .post("/api/statuses/image?fileName=photo.png&caption=Sunset")
      .set("Authorization", `Bearer ${aliceToken}`)
      .set("Content-Type", "image/png")
      .send(pngBytes);

    expect(uploadRes.status).toBe(201);
    expect(uploadRes.body.data.type).toBe("image");
    expect(uploadRes.body.data.visibility).toBe("public");
    expect(uploadRes.body.data.textContent).toBe("Sunset");

    const statusId = uploadRes.body.data.id as string;
    const imgRes = await request(app)
      .get(`/api/statuses/${statusId}/image`)
      .set("Authorization", `Bearer ${bobToken}`);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers["content-type"]).toContain("image/png");
    expect(Buffer.compare(imgRes.body, pngBytes)).toBe(0);
  });

  it("enforces the 500-character limit on text status posts", async () => {
    const exact500 = "a".repeat(500);
    const okRes = await request(app)
      .post("/api/statuses")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ textContent: exact500 });
    expect(okRes.status).toBe(201);

    const over500 = "a".repeat(501);
    const errRes = await request(app)
      .post("/api/statuses")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ textContent: over500 });
    expect(errRes.status).toBe(400);
    expect(JSON.stringify(errRes.body)).toContain(
      "Text Status cannot exceed 500 characters"
    );
  });

  it("enforces ownership and participant permissions when sharing public statuses", async () => {
    const createRes = await request(app)
      .post("/api/statuses")
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ textContent: "Public update from Alice" });
    expect(createRes.status).toBe(201);
    const statusId = createRes.body.data.id as string;

    const conv1 = "00000000-0000-4000-8000-000000000101";
    const conv2 = "00000000-0000-4000-8000-000000000102";
    const forbiddenConv = "00000000-0000-4000-8000-000000000103";
    allowedParticipantConvs.add(`${conv1}:${ALICE_ID}`);
    allowedParticipantConvs.add(`${conv1}:${BOB_ID}`);
    allowedParticipantConvs.add(`${conv2}:${BOB_ID}`);

    // Author cannot share their own status
    const selfShare = await request(app)
      .post(`/api/statuses/${statusId}/share`)
      .set("Authorization", `Bearer ${aliceToken}`)
      .send({ conversationIds: [conv1] });
    expect(selfShare.status).toBe(403);

    // Non-participant conversation is rejected
    const notParticipantShare = await request(app)
      .post(`/api/statuses/${statusId}/share`)
      .set("Authorization", `Bearer ${bobToken}`)
      .send({ conversationIds: [forbiddenConv] });
    expect(notParticipantShare.status).toBe(403);

    // Bob can share Alice's public status to conversations he belongs to
    const okShare = await request(app)
      .post(`/api/statuses/${statusId}/share`)
      .set("Authorization", `Bearer ${bobToken}`)
      .send({ conversationIds: [conv1, conv2, conv1] });
    expect(okShare.status).toBe(200);
    expect(okShare.body.data.status.id).toBe(statusId);
    expect(okShare.body.data.status.author.id).toBe(ALICE_ID);
    expect(okShare.body.data.conversationIds).toEqual([conv1, conv2]);
  });
});
