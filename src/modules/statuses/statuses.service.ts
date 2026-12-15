import crypto from "crypto";
import { config } from "../../config";
import { query, withTransaction } from "../../config/database";
import { getSocketIO } from "../../sockets/io";
import { AppError } from "../../utils/app-error";
import {
  isVerifiedUntilActive,
  verifiedUntilToIso,
} from "../subscription/verified-status";
import { assertConversationParticipant } from "../conversations/conversations.service";
import {
  getMusicTrackById,
  incrementMusicTrackPlayCount,
} from "../music/music.service";
import { MusicLanguage } from "../music/music.types";
import { createStatusLikeNotification } from "../notifications/notifications.service";
import { getRelationshipBetweenUsers } from "../relationships/relationships.queries";
import {
  createSignedVideoStatusUploadAuth,
  deleteCloudinaryAsset,
  isCloudinaryConfigured,
  SignedVideoStatusUploadAuth,
  uploadPublicImageToCloudinary,
  verifySignedVideoStatusToken,
} from "../messages/cloudinary.service";
import {
  PaginatedStatusLikers,
  PaginatedStatusReposts,
  PaginatedStatuses,
  StatusAuthor,
  StatusItem,
  StatusRepostItem,
  StatusType,
  StatusVisibility,
} from "./statuses.types";

export const MAX_STATUS_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_STATUS_VIDEO_BYTES = 100 * 1024 * 1024;
export const MAX_STATUS_VIDEO_DURATION_SECONDS = 60;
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

const ALLOWED_STATUS_VIDEO_MIMES = new Set([
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "video/x-m4v",
  "video/3gpp",
]);

export function normalizeStatusVideoMimeType(
  rawContentType: string | undefined
): string {
  const base =
    (rawContentType || "")
      .split(";")[0]
      ?.trim()
      .toLowerCase() || "";
  if (!ALLOWED_STATUS_VIDEO_MIMES.has(base)) {
    throw new AppError(
      "Unsupported video format. Allowed: MP4, WebM, MOV, M4V, 3GP",
      400,
      "UNSUPPORTED_STATUS_VIDEO"
    );
  }
  return base;
}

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

export interface StatusRow {
  id: string;
  user_id: string;
  type: StatusType;
  text_content: string | null;
  background_color: string | null;
  image_public_id: string | null;
  image_url: string | null;
  image_mime_type: string | null;
  image_byte_size: number | null;
  video_public_id?: string | null;
  video_url?: string | null;
  video_mime_type?: string | null;
  video_byte_size?: number | null;
  video_duration_seconds?: number | null;
  video_width?: number | null;
  video_height?: number | null;
  visibility: StatusVisibility;
  expires_at: Date | null;
  created_at: Date;
  author_name: string;
  author_username: string;
  author_avatar_url: string | null;
  author_verified_until?: Date | null;
  reaction_count?: number | string;
  repost_count?: number | string;
  comment_count?: number | string;
  reacted_by_me?: boolean;
  reposted_by_me?: boolean;
  music_track_id?: string | null;
  music_start_seconds?: number | null;
  music_end_seconds?: number | null;
  mt_title?: string | null;
  mt_artist?: string | null;
  mt_language?: MusicLanguage | null;
  mt_genre?: string | null;
  mt_mood?: string | null;
  mt_duration_seconds?: number | null;
  mt_audio_url?: string | null;
  mt_cover_image_url?: string | null;
  mt_license_type?: string | null;
  mt_source?: string | null;
  mt_is_trending?: boolean | null;
  mt_play_count?: number | null;
}

export function mapStatusRow(row: StatusRow): StatusItem {
  const imageUrl =
    row.type === "image"
      ? row.image_url || `/statuses/${row.id}/image`
      : null;

  const music =
    row.music_track_id &&
    row.mt_title &&
    row.mt_artist &&
    row.mt_audio_url &&
    row.music_start_seconds !== null &&
    row.music_start_seconds !== undefined &&
    row.music_end_seconds !== null &&
    row.music_end_seconds !== undefined
      ? {
          trackId: row.music_track_id,
          startSeconds: Number(row.music_start_seconds),
          endSeconds: Number(row.music_end_seconds),
          track: {
            id: row.music_track_id,
            title: row.mt_title,
            artist: row.mt_artist,
            language: row.mt_language || "English",
            genre: row.mt_genre || "Classic",
            mood: row.mt_mood || "Calm",
            durationSeconds: Number(row.mt_duration_seconds ?? 180),
            audioUrl: row.mt_audio_url,
            coverImageUrl: row.mt_cover_image_url ?? null,
            licenseType: row.mt_license_type || "Public Domain",
            source: row.mt_source || "Wikimedia Commons",
            isTrending: Boolean(row.mt_is_trending),
            playCount: Number(row.mt_play_count ?? 0),
          },
        }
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
    videoUrl: row.video_url ?? null,
    videoMimeType: row.video_mime_type ?? null,
    videoByteSize:
      row.video_byte_size !== null && row.video_byte_size !== undefined
        ? Number(row.video_byte_size)
        : null,
    videoDurationSeconds:
      row.video_duration_seconds !== null &&
      row.video_duration_seconds !== undefined
        ? Number(row.video_duration_seconds)
        : null,
    videoWidth:
      row.video_width !== null && row.video_width !== undefined
        ? Number(row.video_width)
        : null,
    videoHeight:
      row.video_height !== null && row.video_height !== undefined
        ? Number(row.video_height)
        : null,
    visibility: row.visibility,
    expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    reactionCount: Number(row.reaction_count ?? 0),
    repostCount: Number(row.repost_count ?? 0),
    commentCount: Number(row.comment_count ?? 0),
    reactedByMe: Boolean(row.reacted_by_me),
    repostedByMe: Boolean(row.reposted_by_me),
    music,
    author: {
      id: row.user_id,
      name: row.author_name,
      username: row.author_username,
      avatarUrl: row.author_avatar_url,
      isVerified: isVerifiedUntilActive(row.author_verified_until),
      verifiedUntil: verifiedUntilToIso(row.author_verified_until),
    },
  };
}

async function resolveValidatedMusicSelection(
  musicTrackId?: string,
  startSeconds?: number,
  endSeconds?: number
): Promise<{ trackId: string; startSeconds: number; endSeconds: number } | null> {
  if (!musicTrackId) return null;
  const track = await getMusicTrackById(musicTrackId);
  const start = Math.max(0, Math.floor(startSeconds ?? 0));
  const defaultEnd = Math.min(track.durationSeconds, start + 30);
  const end = Math.min(
    track.durationSeconds,
    Math.floor(endSeconds ?? defaultEnd)
  );
  const segLen = end - start;
  const minRequired = Math.min(15, track.durationSeconds);

  if (segLen < minRequired || segLen > 30 || end <= start) {
    throw new AppError(
      "Music segment must be between 15 and 30 seconds",
      400,
      "INVALID_MUSIC_SEGMENT"
    );
  }

  return { trackId: track.id, startSeconds: start, endSeconds: end };
}

/**
 * Statuses (posts and the Home "Day" story strip, which reuses them) are
 * ephemeral: `expires_at` defaults to NOW() + 24 hours at the database
 * level (see the user_statuses schema in database/init.ts), so every
 * insert path gets the same 24h lifetime without repeating it. The read
 * paths below enforce that expiry. Rows created before the default
 * existed have a NULL `expires_at` and stay visible (treated as
 * non-expiring) so existing feed content is not retroactively hidden.
 */
const ACTIVE_STATUS_WHERE = "(s.expires_at IS NULL OR s.expires_at > NOW())";

export async function createTextStatus(
  userId: string,
  input: {
    textContent: string;
    backgroundColor?: string;
    musicTrackId?: string;
    musicStartSeconds?: number;
    musicEndSeconds?: number;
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

  const music = await resolveValidatedMusicSelection(
    input.musicTrackId,
    input.musicStartSeconds,
    input.musicEndSeconds
  );

  const inserted = await query<{ id: string }>(
    `INSERT INTO user_statuses (
       user_id, type, text_content, background_color, visibility,
       music_track_id, music_start_seconds, music_end_seconds
     )
     VALUES ($1, 'text', $2, $3, 'public', $4, $5, $6)
     RETURNING id`,
    [
      userId,
      trimmed,
      input.backgroundColor || DEFAULT_STATUS_BG,
      music?.trackId ?? null,
      music?.startSeconds ?? null,
      music?.endSeconds ?? null,
    ]
  );

  if (music) {
    void incrementMusicTrackPlayCount(music.trackId).catch(() => {});
  }

  return getStatusById(inserted.rows[0].id, userId);
}

export async function createImageStatus(
  userId: string,
  input: {
    fileBuffer: Buffer;
    fileName: string;
    mimeType: string;
    caption?: string;
    musicTrackId?: string;
    musicStartSeconds?: number;
    musicEndSeconds?: number;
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

  const music = await resolveValidatedMusicSelection(
    input.musicTrackId,
    input.musicStartSeconds,
    input.musicEndSeconds
  );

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
       visibility,
       music_track_id,
       music_start_seconds,
       music_end_seconds
     )
     VALUES ($1, 'image', $2, $3, $4, $5, $6, $7, 'public', $8, $9, $10)
     RETURNING id`,
    [
      userId,
      caption,
      cloudUpload?.publicId ?? null,
      cloudUpload?.secureUrl ?? null,
      normalizedMime,
      cloudUpload ? cloudUpload.bytes : input.fileBuffer.length,
      cloudUpload ? null : input.fileBuffer,
      music?.trackId ?? null,
      music?.startSeconds ?? null,
      music?.endSeconds ?? null,
    ]
  );

  if (music) {
    void incrementMusicTrackPlayCount(music.trackId).catch(() => {});
  }

  return getStatusById(inserted.rows[0].id, userId);
}

export async function listPublicStatuses(options: {
  page: number;
  limit: number;
  userId?: string;
  type?: "text" | "image" | "video";
  excludeUserId?: string;
  viewerUserId?: string;
}): Promise<PaginatedStatuses> {
  const { page, limit, userId, type, excludeUserId, viewerUserId } = options;
  const offset = (page - 1) * limit;

  const conditions = [
    "s.deleted_at IS NULL",
    "s.visibility = 'public'",
    ACTIVE_STATUS_WHERE,
  ];
  const filterParams: unknown[] = [];

  if (userId) {
    conditions.push(`s.user_id = $${filterParams.push(userId)}`);
  } else if (excludeUserId) {
    conditions.push(`s.user_id != $${filterParams.push(excludeUserId)}`);
  }

  if (type) {
    conditions.push(`s.type = $${filterParams.push(type)}`);
  }

  const whereClause = conditions.join(" AND ");
  const countRes = await query<{ total: string }>(
    `SELECT COUNT(*)::text AS total
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
     WHERE ${whereClause}`,
    filterParams
  );

  const total = Number(countRes.rows[0]?.total || 0);
  const totalPages = Math.max(1, Math.ceil(total / limit));

  const listParams: unknown[] = [...filterParams];
  const limitParam = `$${listParams.push(limit)}`;
  const offsetParam = `$${listParams.push(offset)}`;
  const reactedExpr = viewerUserId
    ? `EXISTS (SELECT 1 FROM status_reactions sr2 WHERE sr2.status_id = s.id AND sr2.user_id = $${listParams.push(viewerUserId)})`
    : "FALSE";
  const repostedExpr = viewerUserId
    ? `EXISTS (SELECT 1 FROM status_reposts srp2 WHERE srp2.status_id = s.id AND srp2.user_id = $${listParams.push(viewerUserId)})`
    : "FALSE";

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
       s.video_public_id,
       s.video_url,
       s.video_mime_type,
       s.video_byte_size,
       s.video_duration_seconds,
       s.video_width,
       s.video_height,
       s.visibility,
       s.expires_at,
       s.created_at,
       s.music_track_id,
       s.music_start_seconds,
       s.music_end_seconds,
       mt.title AS mt_title,
       mt.artist AS mt_artist,
       mt.language AS mt_language,
       mt.genre AS mt_genre,
       mt.mood AS mt_mood,
       mt.duration_seconds AS mt_duration_seconds,
       mt.audio_url AS mt_audio_url,
       mt.cover_image_url AS mt_cover_image_url,
       mt.license_type AS mt_license_type,
       mt.source AS mt_source,
       mt.is_trending AS mt_is_trending,
       mt.play_count AS mt_play_count,
       u.name AS author_name,
       u.username AS author_username,
       u.avatar_url AS author_avatar_url, u.verified_until AS author_verified_until,
       (SELECT COUNT(*)::int FROM status_reactions sr WHERE sr.status_id = s.id) AS reaction_count,
       s.comment_count,
       ${reactedExpr} AS reacted_by_me,
       (SELECT COUNT(*)::int FROM status_reposts srp WHERE srp.status_id = s.id) AS repost_count,
       ${repostedExpr} AS reposted_by_me
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
     LEFT JOIN music_tracks mt ON mt.id = s.music_track_id AND mt.is_active = TRUE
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
       s.video_public_id,
       s.video_url,
       s.video_mime_type,
       s.video_byte_size,
       s.video_duration_seconds,
       s.video_width,
       s.video_height,
       s.visibility,
       s.expires_at,
       s.created_at,
       s.music_track_id,
       s.music_start_seconds,
       s.music_end_seconds,
       mt.title AS mt_title,
       mt.artist AS mt_artist,
       mt.language AS mt_language,
       mt.genre AS mt_genre,
       mt.mood AS mt_mood,
       mt.duration_seconds AS mt_duration_seconds,
       mt.audio_url AS mt_audio_url,
       mt.cover_image_url AS mt_cover_image_url,
       mt.license_type AS mt_license_type,
       mt.source AS mt_source,
       mt.is_trending AS mt_is_trending,
       mt.play_count AS mt_play_count,
       u.name AS author_name,
       u.username AS author_username,
       u.avatar_url AS author_avatar_url, u.verified_until AS author_verified_until,
       (SELECT COUNT(*)::int FROM status_reactions sr WHERE sr.status_id = s.id) AS reaction_count,
       s.comment_count,
       EXISTS (SELECT 1 FROM status_reactions sr2 WHERE sr2.status_id = s.id AND sr2.user_id = $1) AS reacted_by_me,
       (SELECT COUNT(*)::int FROM status_reposts srp WHERE srp.status_id = s.id) AS repost_count,
       EXISTS (SELECT 1 FROM status_reposts srp2 WHERE srp2.status_id = s.id AND srp2.user_id = $1) AS reposted_by_me
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id
     LEFT JOIN music_tracks mt ON mt.id = s.music_track_id AND mt.is_active = TRUE
       WHERE s.user_id = $1
         AND s.deleted_at IS NULL
         AND ${ACTIVE_STATUS_WHERE}
       ORDER BY s.created_at DESC`,
    [userId]
  );

  return rowsRes.rows.map(mapStatusRow);
}

export async function getStatusById(
  statusId: string,
  viewerUserId?: string
): Promise<StatusItem> {
  const params: unknown[] = [statusId];
  const reactedExpr = viewerUserId
    ? `EXISTS (SELECT 1 FROM status_reactions sr2 WHERE sr2.status_id = s.id AND sr2.user_id = $${params.push(viewerUserId)})`
    : "FALSE";
  const repostedExpr = viewerUserId
    ? `EXISTS (SELECT 1 FROM status_reposts srp2 WHERE srp2.status_id = s.id AND srp2.user_id = $${params.push(viewerUserId)})`
    : "FALSE";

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
       s.video_public_id,
       s.video_url,
       s.video_mime_type,
       s.video_byte_size,
       s.video_duration_seconds,
       s.video_width,
       s.video_height,
       s.visibility,
       s.expires_at,
       s.created_at,
       s.music_track_id,
       s.music_start_seconds,
       s.music_end_seconds,
       mt.title AS mt_title,
       mt.artist AS mt_artist,
       mt.language AS mt_language,
       mt.genre AS mt_genre,
       mt.mood AS mt_mood,
       mt.duration_seconds AS mt_duration_seconds,
       mt.audio_url AS mt_audio_url,
       mt.cover_image_url AS mt_cover_image_url,
       mt.license_type AS mt_license_type,
       mt.source AS mt_source,
       mt.is_trending AS mt_is_trending,
       mt.play_count AS mt_play_count,
       u.name AS author_name,
       u.username AS author_username,
       u.avatar_url AS author_avatar_url, u.verified_until AS author_verified_until,
       (SELECT COUNT(*)::int FROM status_reactions sr WHERE sr.status_id = s.id) AS reaction_count,
       s.comment_count,
       ${reactedExpr} AS reacted_by_me,
       (SELECT COUNT(*)::int FROM status_reposts srp WHERE srp.status_id = s.id) AS repost_count,
       ${repostedExpr} AS reposted_by_me
      FROM user_statuses s
      JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
      LEFT JOIN music_tracks mt ON mt.id = s.music_track_id AND mt.is_active = TRUE
       WHERE s.id = $1
         AND s.deleted_at IS NULL
         AND ${ACTIVE_STATUS_WHERE}
         AND s.visibility = 'public'`,
    params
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
       AND ${ACTIVE_STATUS_WHERE}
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
    video_public_id: string | null;
    deleted_at: Date | null;
  }>(
    `SELECT id, user_id, image_public_id, video_public_id, deleted_at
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
  if (row.video_public_id) {
    void deleteCloudinaryAsset(row.video_public_id, "video", "upload");
  }

  return { id: statusId, deleted: true };
}

export async function authorizeVideoStatusUpload(
  userId: string,
  input: {
    fileName: string;
    mimeType: string;
    byteSize: number;
    durationSeconds: number;
  }
): Promise<SignedVideoStatusUploadAuth> {
  const normalizedMime = normalizeStatusVideoMimeType(input.mimeType);
  if (input.byteSize <= 0 || input.byteSize > MAX_STATUS_VIDEO_BYTES) {
    throw new AppError(
      "Optimized video exceeds maximum size of 100 MB",
      413,
      "STATUS_VIDEO_TOO_LARGE"
    );
  }
  if (
    input.durationSeconds <= 0 ||
    input.durationSeconds > MAX_STATUS_VIDEO_DURATION_SECONDS
  ) {
    throw new AppError(
      "Video duration cannot exceed 60 seconds",
      400,
      "STATUS_VIDEO_TOO_LONG"
    );
  }

  const auth = createSignedVideoStatusUploadAuth({
    userId,
    mimeType: normalizedMime,
    maxBytes: input.byteSize,
  });

  return auth;
}

export async function createVideoStatus(
  userId: string,
  input: {
    uploadToken: string;
    publicId: string;
    secureUrl: string;
    bytes: number;
    durationSeconds: number;
    width: number;
    height: number;
    mimeType: string;
    caption?: string;
    musicTrackId?: string;
    musicStartSeconds?: number;
    musicEndSeconds?: number;
  }
): Promise<StatusItem> {
  const token = verifySignedVideoStatusToken(input.uploadToken, userId);
  const expectedFullPublicId = `${token.folder}/${token.publicId}`;
  if (
    input.publicId !== expectedFullPublicId &&
    input.publicId !== token.publicId
  ) {
    throw new AppError(
      "Uploaded video public ID does not match authorization",
      400,
      "INVALID_VIDEO_UPLOAD_TOKEN"
    );
  }

  const expectedCloudPrefix = config.cloudinary.cloudName
    ? `https://res.cloudinary.com/${config.cloudinary.cloudName}/video/upload/`
    : "https://res.cloudinary.com/";
  if (!input.secureUrl.startsWith(expectedCloudPrefix)) {
    throw new AppError(
      "Video URL does not match configured Cloudinary account",
      400,
      "INVALID_VIDEO_URL"
    );
  }

  const normalizedMime = normalizeStatusVideoMimeType(input.mimeType);
  if (input.bytes <= 0 || input.bytes > MAX_STATUS_VIDEO_BYTES) {
    throw new AppError(
      "Optimized video exceeds maximum size of 100 MB",
      413,
      "STATUS_VIDEO_TOO_LARGE"
    );
  }
  if (
    input.durationSeconds <= 0 ||
    input.durationSeconds > MAX_STATUS_VIDEO_DURATION_SECONDS
  ) {
    void deleteCloudinaryAsset(expectedFullPublicId, "video", "upload");
    throw new AppError(
      "Video duration cannot exceed 60 seconds",
      400,
      "STATUS_VIDEO_TOO_LONG"
    );
  }

  const music = await resolveValidatedMusicSelection(
    input.musicTrackId,
    input.musicStartSeconds,
    input.musicEndSeconds
  );
  const caption = input.caption?.trim() || null;

  const insertedId = await withTransaction(async (client) => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO user_statuses (
         user_id,
         type,
         text_content,
         video_public_id,
         video_url,
         video_mime_type,
         video_byte_size,
         video_duration_seconds,
         video_width,
         video_height,
         visibility,
         music_track_id,
         music_start_seconds,
         music_end_seconds
       )
       VALUES ($1, 'video', $2, $3, $4, $5, $6, $7, $8, $9, 'public', $10, $11, $12)
       RETURNING id`,
      [
        userId,
        caption,
        expectedFullPublicId,
        input.secureUrl,
        normalizedMime,
        input.bytes,
        input.durationSeconds,
        input.width,
        input.height,
        music?.trackId ?? null,
        music?.startSeconds ?? null,
        music?.endSeconds ?? null,
      ]
    );

    return inserted.rows[0].id;
  });

  if (music) {
    void incrementMusicTrackPlayCount(music.trackId).catch(() => {});
  }

  const status = await getStatusById(insertedId, userId);
  return status;
}

export async function sharePublicStatus(
  statusId: string,
  requesterId: string,
  conversationIds: string[]
): Promise<{ status: StatusItem; conversationIds: string[] }> {
  const status = await getStatusById(statusId, requesterId);

  const uniqueTargets = Array.from(new Set(conversationIds));
  for (const targetConvId of uniqueTargets) {
    await assertConversationParticipant(targetConvId, requesterId);
  }

  return {
    status,
    conversationIds: uniqueTargets,
  };
}

export async function toggleStatusLoveReaction(
  statusId: string,
  userId: string,
  desiredReacted?: boolean
): Promise<{
  statusId: string;
  reactionCount: number;
  reactedByMe: boolean;
}> {
  const status = await getStatusById(statusId, userId);

  // Reaction change + notification creation happen in one transaction so
  // a like can never be recorded without its notification (or vice versa).
  // Policy: unliking keeps the historical notification; only the reaction
  // row is removed. Self-likes never notify, and a notification is created
  // only when the reaction row was actually inserted by this request.
  const createdNotification = await withTransaction(async (client) => {
    const insertReaction = async () =>
      client.query<{ id: string }>(
        `INSERT INTO status_reactions (status_id, user_id, reaction)
         VALUES ($1, $2, 'love')
         ON CONFLICT (status_id, user_id) DO NOTHING
         RETURNING id`,
        [statusId, userId]
      );

    let inserted = false;
    if (desiredReacted === true) {
      inserted = (await insertReaction()).rowCount === 1;
    } else if (desiredReacted === false) {
      await client.query(
        `DELETE FROM status_reactions
         WHERE status_id = $1 AND user_id = $2`,
        [statusId, userId]
      );
    } else {
      const deleted = await client.query<{ id: string }>(
        `DELETE FROM status_reactions
         WHERE status_id = $1 AND user_id = $2
         RETURNING id`,
        [statusId, userId]
      );
      if (!deleted.rowCount || deleted.rowCount === 0) {
        inserted = (await insertReaction()).rowCount === 1;
      }
    }

    if (!inserted) {
      return null;
    }

    return createStatusLikeNotification(client, {
      recipientId: status.userId,
      actorId: userId,
      statusId,
    });
  });

  const summary = await query<{
    reaction_count: number | string;
    reacted_by_me: boolean;
  }>(
    `SELECT
       COUNT(*)::int AS reaction_count,
       EXISTS (
         SELECT 1 FROM status_reactions
         WHERE status_id = $1 AND user_id = $2
       ) AS reacted_by_me
     FROM status_reactions
     WHERE status_id = $1`,
    [statusId, userId]
  );

  const reactionCount = Number(summary.rows[0]?.reaction_count ?? 0);
  const reactedByMe = Boolean(summary.rows[0]?.reacted_by_me);

  getSocketIO()?.emit("status:reaction:updated", {
    statusId,
    reactionCount,
    userId,
    reacted: reactedByMe,
  });

  if (createdNotification) {
    getSocketIO()?.to(`user:${status.userId}`).emit("notification:new", {
      id: createdNotification.id,
      type: "status_like",
      actorId: userId,
      recipientId: status.userId,
      statusId,
      readAt: null,
      createdAt: new Date(createdNotification.createdAt).toISOString(),
    });
  }

  return {
    statusId,
    reactionCount,
    reactedByMe,
  };
}

/**
 * Repost toggle shared by Status (text/image) and Reels (video) posts —
 * both are `user_statuses` rows, so one endpoint serves both pages.
 * One row per (status, user) in `status_reposts` (PK) prevents duplicate
 * reposts; omitting `desiredReposted` toggles, `true`/`false` set the
 * state idempotently. The status is resolved through getStatusById first,
 * preserving the existing 404 behavior for missing/deleted/expired or
 * inaccessible posts.
 */
export async function toggleStatusRepost(
  statusId: string,
  userId: string,
  desiredReposted?: boolean
): Promise<{
  statusId: string;
  reposted: boolean;
  repostedByMe: boolean;
  isReposted: boolean;
  repostCount: number;
}> {
  await getStatusById(statusId, userId);

  await withTransaction(async (client) => {
    const insertRepost = () =>
      client.query(
        `INSERT INTO status_reposts (status_id, user_id)
         VALUES ($1, $2)
         ON CONFLICT (status_id, user_id) DO NOTHING`,
        [statusId, userId]
      );

    if (desiredReposted === true) {
      await insertRepost();
    } else if (desiredReposted === false) {
      await client.query(
        `DELETE FROM status_reposts
         WHERE status_id = $1 AND user_id = $2`,
        [statusId, userId]
      );
    } else {
      const deleted = await client.query(
        `DELETE FROM status_reposts
         WHERE status_id = $1 AND user_id = $2
         RETURNING status_id`,
        [statusId, userId]
      );
      if (!deleted.rowCount || deleted.rowCount === 0) {
        await insertRepost();
      }
    }
  });

  const summary = await query<{
    repost_count: number | string;
    reposted_by_me: boolean;
  }>(
    `SELECT
       COUNT(*)::int AS repost_count,
       EXISTS (
         SELECT 1 FROM status_reposts
         WHERE status_id = $1 AND user_id = $2
       ) AS reposted_by_me
     FROM status_reposts
     WHERE status_id = $1`,
    [statusId, userId]
  );

  const repostCount = Number(summary.rows[0]?.repost_count ?? 0);
  const repostedByMe = Boolean(summary.rows[0]?.reposted_by_me);

  getSocketIO()?.emit("status:repost:updated", {
    statusId,
    repostCount,
    userId,
    reposted: repostedByMe,
  });

  return {
    statusId,
    reposted: repostedByMe,
    repostedByMe,
    isReposted: repostedByMe,
    repostCount,
  };
}

/**
 * Paginated list of Status/Reel posts reposted by one user (Profile
 * Reposts tab), newest repost first. Each item is the original post
 * (content, media, author unchanged) plus repost attribution
 * (`repostedBy` = the target user, `repostedAt`), the viewer's own
 * repost state (`repostedByMe`) and the post's total `repostCount`.
 *
 * Privacy follows the existing status/feed rules: the original post must
 * be public, undeleted, unexpired and authored by an active user, and
 * posts by authors blocked with the viewer (either direction) are
 * excluded. A missing/inactive target user is 404 USER_NOT_FOUND; a
 * blocked viewer↔target relationship is 403 RELATIONSHIP_BLOCKED.
 */
export async function listUserReposts(options: {
  targetUserId: string;
  viewerUserId: string;
  page: number;
  limit: number;
}): Promise<PaginatedStatusReposts> {
  const { targetUserId, viewerUserId, page, limit } = options;
  const offset = (page - 1) * limit;

  const targetRes = await query<{
    id: string;
    name: string;
    username: string;
    avatar_url: string | null;
    verified_until: Date | null;
  }>(
    `SELECT id, name, username, avatar_url, verified_until
     FROM users
     WHERE id = $1 AND is_active = TRUE`,
    [targetUserId]
  );
  const target = targetRes.rows[0];
  if (!target) {
    throw new AppError("User not found", 404, "USER_NOT_FOUND");
  }

  if (targetUserId !== viewerUserId) {
    const relationship = await getRelationshipBetweenUsers(
      viewerUserId,
      targetUserId
    );
    if (relationship?.status === "blocked") {
      throw new AppError(
        "You cannot view reposts for this user",
        403,
        "RELATIONSHIP_BLOCKED"
      );
    }
  }

  // $1 = target (reposter), $2 = viewer (block check against the author).
  const WHERE_CLAUSE = `
     rp.user_id = $1
     AND s.deleted_at IS NULL
     AND s.visibility = 'public'
     AND ${ACTIVE_STATUS_WHERE}
     AND NOT EXISTS (
       SELECT 1 FROM user_relationships ur
       WHERE ur.status = 'blocked'
         AND (
           (ur.user_one_id = $2 AND ur.user_two_id = s.user_id)
           OR (ur.user_one_id = s.user_id AND ur.user_two_id = $2)
         )
     )`;

  const countRes = await query<{ total: string }>(
    `SELECT COUNT(*)::text AS total
     FROM status_reposts rp
     JOIN user_statuses s ON s.id = rp.status_id
     JOIN users au ON au.id = s.user_id AND au.is_active = TRUE
     WHERE ${WHERE_CLAUSE}`,
    [targetUserId, viewerUserId]
  );
  const total = Number(countRes.rows[0]?.total || 0);
  const totalPages = Math.max(1, Math.ceil(total / limit));

  const rowsRes = await query<StatusRow & { reposted_at: Date }>(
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
       s.video_public_id,
       s.video_url,
       s.video_mime_type,
       s.video_byte_size,
       s.video_duration_seconds,
       s.video_width,
       s.video_height,
       s.visibility,
       s.expires_at,
       s.created_at,
       s.music_track_id,
       s.music_start_seconds,
       s.music_end_seconds,
       mt.title AS mt_title,
       mt.artist AS mt_artist,
       mt.language AS mt_language,
       mt.genre AS mt_genre,
       mt.mood AS mt_mood,
       mt.duration_seconds AS mt_duration_seconds,
       mt.audio_url AS mt_audio_url,
       mt.cover_image_url AS mt_cover_image_url,
       mt.license_type AS mt_license_type,
       mt.source AS mt_source,
       mt.is_trending AS mt_is_trending,
       mt.play_count AS mt_play_count,
       u.name AS author_name,
       u.username AS author_username,
       u.avatar_url AS author_avatar_url, u.verified_until AS author_verified_until,
       (SELECT COUNT(*)::int FROM status_reactions sr WHERE sr.status_id = s.id) AS reaction_count,
       s.comment_count,
       EXISTS (SELECT 1 FROM status_reactions sr2 WHERE sr2.status_id = s.id AND sr2.user_id = $2) AS reacted_by_me,
       (SELECT COUNT(*)::int FROM status_reposts srp WHERE srp.status_id = s.id) AS repost_count,
       EXISTS (SELECT 1 FROM status_reposts srp2 WHERE srp2.status_id = s.id AND srp2.user_id = $2) AS reposted_by_me,
       rp.created_at AS reposted_at
     FROM status_reposts rp
     JOIN user_statuses s ON s.id = rp.status_id
     JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
     JOIN users ru ON ru.id = rp.user_id AND ru.is_active = TRUE
     LEFT JOIN music_tracks mt ON mt.id = s.music_track_id AND mt.is_active = TRUE
     WHERE ${WHERE_CLAUSE}
     ORDER BY rp.created_at DESC, s.id DESC
     LIMIT $3 OFFSET $4`,
    [targetUserId, viewerUserId, limit, offset]
  );

  const repostedBy: StatusAuthor = {
    id: target.id,
    name: target.name,
    username: target.username,
    avatarUrl: target.avatar_url,
    isVerified: isVerifiedUntilActive(target.verified_until),
    verifiedUntil: verifiedUntilToIso(target.verified_until),
  };

  const items: StatusRepostItem[] = rowsRes.rows.map((row) => ({
    ...mapStatusRow(row),
    repostedBy,
    repostedAt: new Date(row.reposted_at).toISOString(),
  }));

  return {
    items,
    pagination: {
      page,
      limit,
      total,
      totalPages,
    },
  };
}

export interface DaySummaryDay extends StatusItem {
  viewedByMe: boolean;
}

export interface DaySummaryAuthor {
  author: StatusItem["author"];
  latestCreatedAt: string;
  dayCount: number;
  hasUnviewed: boolean;
  days: DaySummaryDay[];
}

// Bounds for the lightweight strip query: newest active text/image
// statuses only (no media bytes are selected), grouped per author.
const DAY_SUMMARY_ROW_LIMIT = 300;
const DAY_SUMMARY_AUTHOR_LIMIT = 50;

/**
 * Active-Day summary for the Home story strip: one entry per author with
 * at least one unexpired text/image status in the last 24h (including the
 * viewer, whose own entry drives the "Your Day" viewer). Selects metadata
 * and URLs only — never image_data/video bytes — and joins status_views
 * once to report per-day viewed state. Authors are ordered by their most
 * recent Day; days within an author are chronological.
 */
export async function listActiveDaySummary(
  viewerUserId: string
): Promise<DaySummaryAuthor[]> {
  const res = await query<StatusRow & { viewed_by_me: boolean }>(
    `SELECT s.id, s.user_id, s.type, s.text_content, s.background_color,
            s.image_public_id, s.image_url, s.image_mime_type, s.image_byte_size,
            s.visibility, s.expires_at, s.created_at,
            u.name AS author_name,
            u.username AS author_username,
            u.avatar_url AS author_avatar_url, u.verified_until AS author_verified_until,
            (sv.status_id IS NOT NULL) AS viewed_by_me
       FROM user_statuses s
       JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
       LEFT JOIN status_views sv
         ON sv.status_id = s.id AND sv.user_id = $1
      WHERE s.deleted_at IS NULL
        AND s.visibility = 'public'
        AND s.type IN ('text', 'image')
        AND ${ACTIVE_STATUS_WHERE}
      ORDER BY s.created_at DESC
      LIMIT ${DAY_SUMMARY_ROW_LIMIT}`,
    [viewerUserId]
  );

  const byAuthor = new Map<string, DaySummaryAuthor>();
  for (const row of res.rows) {
    let group = byAuthor.get(row.user_id);
    if (!group) {
      group = {
        author: {
          id: row.user_id,
          name: row.author_name,
          username: row.author_username,
          avatarUrl: row.author_avatar_url,
          isVerified: isVerifiedUntilActive(row.author_verified_until),
          verifiedUntil: verifiedUntilToIso(row.author_verified_until),
        },
        latestCreatedAt: row.created_at.toISOString(),
        dayCount: 0,
        hasUnviewed: false,
        days: [],
      };
      byAuthor.set(row.user_id, group);
    }
    const viewedByMe = Boolean(row.viewed_by_me);
    group.days.push({ ...mapStatusRow(row), viewedByMe });
    group.dayCount = group.days.length;
    if (!viewedByMe) group.hasUnviewed = true;
  }

  const groups = Array.from(byAuthor.values()).slice(
    0,
    DAY_SUMMARY_AUTHOR_LIMIT
  );
  for (const group of groups) {
    group.days.reverse();
  }
  return groups;
}

/**
 * Records that the viewer has seen a status in the Day viewer. One
 * INSERT ... SELECT (no-op on repeat via the PK) so a missing, deleted,
 * private, or expired status yields no row and maps to 404 — unless the
 * viewer had already viewed it, which stays a 200.
 */
export async function markStatusViewed(
  statusId: string,
  userId: string
): Promise<{ statusId: string; viewed: true }> {
  const inserted = await query<{ status_id: string }>(
    `INSERT INTO status_views (status_id, user_id)
     SELECT s.id, $2
       FROM user_statuses s
       JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
      WHERE s.id = $1
        AND s.deleted_at IS NULL
        AND s.visibility = 'public'
        AND ${ACTIVE_STATUS_WHERE}
     ON CONFLICT (status_id, user_id) DO NOTHING
     RETURNING status_id`,
    [statusId, userId]
  );

  if (!inserted.rows[0]) {
    const existing = await query<{ ok: number }>(
      `SELECT 1 AS ok FROM status_views WHERE status_id = $1 AND user_id = $2`,
      [statusId, userId]
    );
    if (!existing.rows[0]) {
      throw new AppError("Status not found", 404, "STATUS_NOT_FOUND");
    }
  }

  return { statusId, viewed: true };
}

/**
 * Lists users who liked ("love"-reacted to) a status, newest first.
 * Owner-only: resolves the status through getStatusById first (preserving
 * its 404 behavior for missing/deleted/expired/inaccessible statuses),
 * then rejects non-owners. Inactive likers are excluded.
 */
export async function listStatusReactions(
  statusId: string,
  requesterId: string,
  options: { page: number; limit: number }
): Promise<PaginatedStatusLikers> {
  const status = await getStatusById(statusId, requesterId);

  if (status.userId !== requesterId) {
    throw new AppError(
      "Only the status owner can view its likers",
      403,
      "STATUS_REACTION_FORBIDDEN"
    );
  }

  const { page, limit } = options;
  const offset = (page - 1) * limit;

  const countRes = await query<{ total: string }>(
    `SELECT COUNT(*)::text AS total
     FROM status_reactions sr
     JOIN users u ON u.id = sr.user_id AND u.is_active = TRUE
     WHERE sr.status_id = $1`,
    [statusId]
  );
  const total = Number(countRes.rows[0]?.total ?? 0);

  const likersRes = await query<{
    user_id: string;
    name: string;
    username: string;
    avatar_url: string | null;
    verified_until: Date | null;
    reaction: string;
    reacted_at: Date;
  }>(
    `SELECT
       u.id AS user_id,
       u.name,
       u.username,
       u.avatar_url,
       u.verified_until,
       sr.reaction,
       sr.created_at AS reacted_at
     FROM status_reactions sr
     JOIN users u ON u.id = sr.user_id AND u.is_active = TRUE
     WHERE sr.status_id = $1
     ORDER BY sr.created_at DESC
     LIMIT $2 OFFSET $3`,
    [statusId, limit, offset]
  );

  return {
    items: likersRes.rows.map((row) => ({
      user: {
        id: row.user_id,
        name: row.name,
        username: row.username,
        avatarUrl: row.avatar_url,
        isVerified: isVerifiedUntilActive(row.verified_until),
        verifiedUntil: verifiedUntilToIso(row.verified_until),
      },
      reaction: row.reaction,
      reactedAt: new Date(row.reacted_at).toISOString(),
    })),
    pagination: {
      page,
      limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    },
  };
}
