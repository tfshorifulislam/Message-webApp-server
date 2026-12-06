import crypto from "crypto";
import { query } from "../../config/database";
import { AppError } from "../../utils/app-error";
import { assertConversationParticipant } from "../conversations/conversations.service";
import {
  deleteCloudinaryAsset,
  isCloudinaryConfigured,
  uploadPublicImageToCloudinary,
} from "../messages/cloudinary.service";
import {
  PaginatedStatuses,
  StatusItem,
  StatusType,
  StatusVisibility,
} from "./statuses.types";

export const MAX_STATUS_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TEXT_STATUS_LENGTH = 500;
const DEFAULT_STATUS_BG = "#1f2c34";

const ALLOWED_STATUS_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
]);

export function normalizeStatusImageMimeType(
  rawContentType: string | undefined
): string {
  const base =
    (rawContentType || "")
      .split(";")[0]
      ?.trim()
      .toLowerCase() || "";

  if (!ALLOWED_STATUS_IMAGE_MIMES.has(base)) {
    throw new AppError(
      "Unsupported status image type. Allowed: JPEG, PNG, WebP, GIF, HEIC.",
      400,
      "UNSUPPORTED_STATUS_IMAGE_TYPE"
    );
  }
  return base;
}

interface StatusRow {
  id: string;
  user_id: string;
  type: StatusType;
  text_content: string | null;
  background_color: string | null;
  image_public_id: string | null;
  image_url: string | null;
  image_mime_type: string | null;
  image_byte_size: number | null;
  visibility: StatusVisibility;
  expires_at: Date;
  created_at: Date;
  author_name: string;
  author_username: string;
  author_avatar_url: string | null;
}

function mapStatusRow(row: StatusRow): StatusItem {
  const imageUrl =
    row.type === "image"
      ? row.image_url || `/statuses/${row.id}/image`
      : null;

  return {
    id: row.id,
    userId: row.user_id,
    type: row.type,
    textContent: row.text_content,
    backgroundColor: row.background_color,
    imageUrl,
    imageMimeType: row.image_mime_type,
    imageByteSize:
      row.image_byte_size !== null ? Number(row.image_byte_size) : null,
    visibility: row.visibility,
    expiresAt: row.expires_at.toISOString(),
    createdAt: row.created_at.toISOString(),
    author: {
      id: row.user_id,
      name: row.author_name,
      username: row.author_username,
      avatarUrl: row.author_avatar_url,
    },
  };
}

export async function createTextStatus(
  userId: string,
  input: {
    textContent: string;
    backgroundColor?: string;
  }
): Promise<StatusItem> {
  const trimmed = input.textContent.trim();
  if (!trimmed) {
    throw new AppError("Status text cannot be empty", 400, "EMPTY_STATUS_TEXT");
  }
  if (input.textContent.length > MAX_TEXT_STATUS_LENGTH) {
    throw new AppError(
      "Text Status cannot exceed 500 characters",
      400,
      "TEXT_STATUS_TOO_LONG"
    );
  }

  const inserted = await query<{ id: string }>(
    `INSERT INTO user_statuses (
       user_id, type, text_content, background_color, visibility
     )
     VALUES ($1, 'text', $2, $3, 'public')
     RETURNING id`,
    [userId, trimmed, input.backgroundColor || DEFAULT_STATUS_BG]
  );

  return getStatusById(inserted.rows[0].id);
}

export async function createImageStatus(
  userId: string,
  input: {
    fileBuffer: Buffer;
    fileName: string;
    mimeType: string;
    caption?: string;
  }
): Promise<StatusItem> {
  if (!Buffer.isBuffer(input.fileBuffer) || input.fileBuffer.length === 0) {
    throw new AppError(
      "Status image file cannot be empty",
      400,
      "EMPTY_STATUS_IMAGE"
    );
  }

  if (input.fileBuffer.length > MAX_STATUS_IMAGE_BYTES) {
    throw new AppError(
      "Status image exceeds maximum size of 10 MB",
      413,
      "STATUS_IMAGE_TOO_LARGE"
    );
  }

  const normalizedMime = normalizeStatusImageMimeType(input.mimeType);
  const safeFileName =
    input.fileName.replace(/[\r\n"\\/]+/g, "_").trim().slice(0, 200) ||
    "status";
  const caption = input.caption?.trim() || null;

  const cloudUpload = isCloudinaryConfigured()
    ? await uploadPublicImageToCloudinary({
        buffer: input.fileBuffer,
        fileName: safeFileName,
        mimeType: normalizedMime,
        folder: `callink/statuses/${userId}`,
        publicId: crypto.randomUUID(),
      })
    : null;

  const inserted = await query<{ id: string }>(
    `INSERT INTO user_statuses (
       user_id,
       type,
       text_content,
       image_public_id,
       image_url,
       image_mime_type,
       image_byte_size,
       image_data,
       visibility
     )
     VALUES ($1, 'image', $2, $3, $4, $5, $6, $7, 'public')
     RETURNING id`,
    [
      userId,
      caption,
      cloudUpload?.publicId ?? null,
      cloudUpload?.secureUrl ?? null,
      normalizedMime,
      cloudUpload ? cloudUpload.bytes : input.fileBuffer.length,
      cloudUpload ? null : input.fileBuffer,
    ]
  );

  return getStatusById(inserted.rows[0].id);
}

export async function listPublicStatuses(options: {
  page: number;
  limit: number;
  userId?: string;
}): Promise<PaginatedStatuses> {
  const { page, limit, userId } = options;
  const offset = (page - 1) * limit;

  const whereClause = userId
    ? `s.deleted_at IS NULL AND s.expires_at > NOW() AND s.visibility = 'public' AND s.user_id = $1`
    : `s.deleted_at IS NULL AND s.expires_at > NOW() AND s.visibility = 'public'`;

  const countParams = userId ? [userId] : [];
  const countRes = await query<{ total: string }>(
    `SELECT COUNT(*)::text AS total
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
     WHERE ${whereClause}`,
    countParams
  );

  const total = Number(countRes.rows[0]?.total || 0);
  const totalPages = Math.max(1, Math.ceil(total / limit));

  const listParams = userId ? [userId, limit, offset] : [limit, offset];
  const limitParam = userId ? "$2" : "$1";
  const offsetParam = userId ? "$3" : "$2";

  const rowsRes = await query<StatusRow>(
    `SELECT
       s.id,
       s.user_id,
       s.type,
       s.text_content,
       s.background_color,
       s.image_public_id,
       s.image_url,
       s.image_mime_type,
       s.image_byte_size,
       s.visibility,
       s.expires_at,
       s.created_at,
       u.name AS author_name,
       u.username AS author_username,
       u.avatar_url AS author_avatar_url
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
     WHERE ${whereClause}
     ORDER BY s.created_at DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    listParams
  );

  return {
    items: rowsRes.rows.map(mapStatusRow),
    pagination: {
      page,
      limit,
      total,
      totalPages,
    },
  };
}

export async function listMyStatuses(userId: string): Promise<StatusItem[]> {
  const rowsRes = await query<StatusRow>(
    `SELECT
       s.id,
       s.user_id,
       s.type,
       s.text_content,
       s.background_color,
       s.image_public_id,
       s.image_url,
       s.image_mime_type,
       s.image_byte_size,
       s.visibility,
       s.expires_at,
       s.created_at,
       u.name AS author_name,
       u.username AS author_username,
       u.avatar_url AS author_avatar_url
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id
     WHERE s.user_id = $1
       AND s.deleted_at IS NULL
       AND s.expires_at > NOW()
     ORDER BY s.created_at DESC`,
    [userId]
  );

  return rowsRes.rows.map(mapStatusRow);
}

export async function getStatusById(statusId: string): Promise<StatusItem> {
  const res = await query<StatusRow>(
    `SELECT
       s.id,
       s.user_id,
       s.type,
       s.text_content,
       s.background_color,
       s.image_public_id,
       s.image_url,
       s.image_mime_type,
       s.image_byte_size,
       s.visibility,
       s.expires_at,
       s.created_at,
       u.name AS author_name,
       u.username AS author_username,
       u.avatar_url AS author_avatar_url
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
     WHERE s.id = $1
       AND s.deleted_at IS NULL
       AND s.expires_at > NOW()
       AND s.visibility = 'public'`,
    [statusId]
  );

  if (!res.rows[0]) {
    throw new AppError("Status not found", 404, "STATUS_NOT_FOUND");
  }

  return mapStatusRow(res.rows[0]);
}

export async function getStatusImageData(statusId: string): Promise<{
  mimeType: string;
  data: Buffer;
  redirectUrl?: string;
}> {
  const res = await query<{
    type: StatusType;
    image_url: string | null;
    image_mime_type: string | null;
    image_data: Buffer | null;
  }>(
    `SELECT s.type, s.image_url, s.image_mime_type, s.image_data
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
     WHERE s.id = $1
       AND s.deleted_at IS NULL
       AND s.expires_at > NOW()
       AND s.visibility = 'public'`,
    [statusId]
  );

  const row = res.rows[0];
  if (!row || row.type !== "image") {
    throw new AppError("Status image not found", 404, "STATUS_IMAGE_NOT_FOUND");
  }

  if (row.image_url) {
    return {
      mimeType: row.image_mime_type || "image/jpeg",
      data: Buffer.alloc(0),
      redirectUrl: row.image_url,
    };
  }

  if (!row.image_data) {
    throw new AppError("Status image not found", 404, "STATUS_IMAGE_NOT_FOUND");
  }

  return {
    mimeType: row.image_mime_type || "image/jpeg",
    data: Buffer.isBuffer(row.image_data)
      ? row.image_data
      : Buffer.from(row.image_data),
  };
}

export async function deleteOwnStatus(
  statusId: string,
  userId: string
): Promise<{ id: string; deleted: true }> {
  const existing = await query<{
    id: string;
    user_id: string;
    image_public_id: string | null;
    deleted_at: Date | null;
  }>(
    `SELECT id, user_id, image_public_id, deleted_at
     FROM user_statuses
     WHERE id = $1`,
    [statusId]
  );

  const row = existing.rows[0];
  if (!row || row.deleted_at) {
    throw new AppError("Status not found", 404, "STATUS_NOT_FOUND");
  }

  if (row.user_id !== userId) {
    throw new AppError(
      "You can only delete your own status",
      403,
      "FORBIDDEN_STATUS_ACTION"
    );
  }

  await query(
    `UPDATE user_statuses
     SET deleted_at = NOW()
     WHERE id = $1 AND user_id = $2`,
    [statusId, userId]
  );

  if (row.image_public_id) {
    void deleteCloudinaryAsset(row.image_public_id, "image", "upload");
  }

  return { id: statusId, deleted: true };
}

export async function sharePublicStatus(
  statusId: string,
  requesterId: string,
  conversationIds: string[]
): Promise<{ status: StatusItem; conversationIds: string[] }> {
  const status = await getStatusById(statusId);

  if (status.author.id === requesterId) {
    throw new AppError(
      "You can only share other users' public status posts",
      403,
      "FORBIDDEN_STATUS_ACTION"
    );
  }

  const uniqueTargets = Array.from(new Set(conversationIds));
  for (const targetConvId of uniqueTargets) {
    await assertConversationParticipant(targetConvId, requesterId);
  }

  return {
    status,
    conversationIds: uniqueTargets,
  };
}
