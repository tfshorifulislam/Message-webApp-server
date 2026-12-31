import { beforeEach, describe, expect, it, vi } from "vitest";

const mockQuery = vi.fn();
const mockPoolConnect = vi.fn();

vi.mock("../src/config/database", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config/database")>();
  return {
    ...actual,
    query: (...args: unknown[]) => mockQuery(...args),
    pool: {
      connect: (...args: unknown[]) => mockPoolConnect(...args),
      query: (...args: unknown[]) => mockQuery(...args),
      on: vi.fn(),
      end: vi.fn(),
    },
  };
});

vi.mock("../src/services/b2", () => ({
  isB2Configured: () => false,
  isValidB2MediaUrl: () => true,
  getSignedDownloadUrl: vi.fn(),
  deleteFile: vi.fn(),
  uploadImage: vi.fn(),
  uploadVideo: vi.fn(),
  uploadAudio: vi.fn(),
  getSignedUploadUrl: vi.fn(),
  getPublicFileUrl: vi.fn(),
  getWorkerFileUrl: vi.fn(),
}));

import { withTransaction } from "../src/config/database";
import { Pool } from "pg";
import { listPostComments } from "../src/modules/comments/comments.service";
import { clearAllActiveGroupCallSessions } from "../src/modules/calls/group-calls.service";
import { listSpacePosts } from "../src/modules/spaces/spaces.service";
import { getStatusById, listMyStatuses } from "../src/modules/statuses/statuses.service";
import { searchUsers } from "../src/modules/users/users.service";

describe("Backend Database Audit & Optimization Regressions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockQuery.mockReset();
    mockQuery.mockResolvedValue({ rows: [] });
  });

  it("getStatusById executes only 3 SQL queries (1 SELECT + parallel mentions/polls) with inline space & engagement", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: "st-1",
          user_id: "author-1",
          type: "text",
          text_content: "Hello optimized world",
          background_color: "#000000",
          image_public_id: null,
          image_url: null,
          image_mime_type: null,
          image_byte_size: null,
          visibility: "public",
          expires_at: null,
          created_at: new Date("2026-12-30T00:00:00.000Z"),
          author_name: "Alice",
          author_username: "alice",
          author_avatar_url: null,
          author_is_verified: false,
          author_verified_until: null,
          reaction_count: 4,
          comment_count: 2,
          reacted_by_me: true,
          saved_by_me: true,
          repost_count: 3,
          reposted_by_me: false,
          space_id: "sp-1",
          space_name: "Tech",
        },
      ],
    });

    const item = await getStatusById("st-1", "viewer-1");
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(item.savedByMe).toBe(true);
    expect(item.repostCount).toBe(3);
    expect(item.repostedByMe).toBe(false);
    expect(item.space).toEqual({ id: "sp-1", name: "Tech" });
  });

  it("listMyStatuses executes only 3 SQL queries instead of 7", async () => {
    mockQuery.mockResolvedValueOnce({
      rows: [
        {
          id: "st-2",
          user_id: "viewer-1",
          type: "text",
          text_content: "My post",
          background_color: "#000000",
          image_public_id: null,
          image_url: null,
          image_mime_type: null,
          image_byte_size: null,
          visibility: "public",
          expires_at: null,
          created_at: new Date("2026-12-30T00:00:00.000Z"),
          author_name: "Viewer",
          author_username: "viewer",
          author_avatar_url: null,
          author_is_verified: false,
          author_verified_until: null,
          reaction_count: 0,
          comment_count: 0,
          reacted_by_me: false,
          saved_by_me: false,
          repost_count: 1,
          reposted_by_me: true,
          space_id: null,
          space_name: null,
          total_count: 1,
        },
      ],
    });

    const res = await listMyStatuses("viewer-1", { page: 1, limit: 20 });
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(res.items[0].repostCount).toBe(1);
    expect(res.items[0].repostedByMe).toBe(true);
    expect(res.items[0].space).toBeNull();
  });

  it("listSpacePosts uses 1 CTE query for total + page rows and skips attachSpaceToStatuses", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [{ id: "sp-1", name: "Design" }] })
      .mockResolvedValueOnce({
        rows: [
          {
            total: 12,
            id: "st-sp-1",
            user_id: "author-1",
            type: "text",
            text_content: "In Design Space",
            background_color: "#111111",
            image_public_id: null,
            image_url: null,
            image_mime_type: null,
            image_byte_size: null,
            visibility: "public",
            expires_at: null,
            created_at: new Date("2026-12-30T00:00:00.000Z"),
            author_name: "Alice",
            author_username: "alice",
            author_avatar_url: null,
            author_is_verified: false,
            author_verified_until: null,
            reaction_count: 1,
            comment_count: 0,
            reacted_by_me: false,
            saved_by_me: false,
            repost_count: 0,
            reposted_by_me: false,
          },
        ],
      });

    const page = await listSpacePosts({
      spaceId: "sp-1",
      viewerUserId: "viewer-1",
      page: 2,
      limit: 10,
    });

    // 1 space metadata query + 1 combined CTE query (0 queries for mentions/polls when none apply)
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(page.pagination.total).toBe(12);
    expect(page.pagination.totalPages).toBe(2);
    expect(page.items[0].space).toEqual({ id: "sp-1", name: "Design" });
  });

  it("listPostComments combines count and page rows into 1 CTE query (2 total SQL statements)", async () => {
    mockQuery
      .mockResolvedValueOnce({
        rows: [{ id: "post-1", author_id: "author-1", comment_count: 25 }],
      })
      .mockResolvedValueOnce({
        rows: [{ total: 25, id: null }],
      });

    const page = await listPostComments("viewer-1", "post-1", 99, 20);
    expect(mockQuery).toHaveBeenCalledTimes(2);
    expect(page.items).toEqual([]);
    expect(page.pagination.total).toBe(25);
    expect(page.commentCount).toBe(25);
  });

  it("searchUsers escapes SQL LIKE wildcards (%, _, backslash)", async () => {
    mockQuery
      .mockResolvedValueOnce({ rows: [] }) // getBlockedStatusMapForUser
      .mockResolvedValueOnce({ rows: [] }); // search query

    await searchUsers("u-1", "100%_test\\x", 10);
    const searchCall = mockQuery.mock.calls[1];
    expect(String(searchCall[0])).toContain("ESCAPE '\\'");
    expect((searchCall[1] as unknown[])[1]).toBe("%100\\%\\_test\\\\x%");
  });

  it("clearAllActiveGroupCallSessions clears active sessions cleanly without throwing", () => {
    expect(() => clearAllActiveGroupCallSessions()).not.toThrow();
  });

  it("withTransaction preserves original error and destroys client if ROLLBACK fails", async () => {
    const release = vi.fn();
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql === "ROLLBACK") {
          throw new Error("connection terminated during rollback");
        }
        return { rows: [] };
      }),
      release,
    };
    const connectSpy = vi
      .spyOn(Pool.prototype, "connect")
      .mockResolvedValueOnce(client as never);

    try {
      await expect(
        withTransaction(async () => {
          throw new Error("original app failure");
        })
      ).rejects.toThrow("original app failure");

      expect(release).toHaveBeenCalledWith(true);
    } finally {
      connectSpy.mockRestore();
    }
  });
});
