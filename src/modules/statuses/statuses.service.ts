import type { PoolClient } from "pg";
import sharp from "sharp";
import { config } from "../../config";
import { signMediaToken } from "../../utils/jwt";
import { query, withTransaction } from "../../config/database";
import { getSocketIO } from "../../sockets/io";
import { syncStatusHashtags } from "./hashtags.helper";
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
import {
  deleteFile as deleteB2File,
  getPublicFileUrl,
  getSignedDownloadUrl as getB2SignedDownloadUrl,
  getSignedUploadUrl as getB2SignedUploadUrl,
  getWorkerFileUrl,
  isB2Configured,
  isValidB2MediaUrl,
  uploadAudio as uploadAudioToB2,
  uploadImage as uploadImageToB2,
  uploadVideo as uploadVideoToB2,
} from "../../services/b2";
import {
  createSignedAudioStatusUploadAuth,
  createSignedVideoStatusUploadAuth,
  deleteCloudinaryAsset,
  verifySignedAudioStatusToken,
  verifySignedVideoStatusToken,
} from "../messages/cloudinary.service";
import {
  computePostEditQuota,
  MAX_DAILY_POST_EDITS,
  PaginatedStatusLikers,
  PaginatedStatuses,
  PostEditQuota,
  StatusItem,
  StatusType,
  StatusVisibility,
  B2VideoStatusUploadAuth,
  B2AudioStatusUploadAuth,
} from "./statuses.types";
import {
  MAX_STATUS_AUDIO_BYTES,
  MAX_STATUS_AUDIO_DURATION_SECONDS,
  MAX_STATUS_CAPTION_LENGTH,
  MAX_STATUS_IMAGE_BYTES,
  MAX_STATUS_VIDEO_BYTES,
  MAX_STATUS_VIDEO_DURATION_SECONDS,
  MAX_TEXT_STATUS_LENGTH,
} from "./statuses.limits";
export {
  MAX_STATUS_AUDIO_BYTES,
  MAX_STATUS_AUDIO_DURATION_SECONDS,
  MAX_STATUS_IMAGE_BYTES,
  MAX_STATUS_VIDEO_BYTES,
  MAX_STATUS_VIDEO_DURATION_SECONDS,
};
const DEFAULT_STATUS_BG = "#1f2c34";
// Media access tokens issued to the Cloudflare Worker are short-lived so an
// outstanding token cannot be reused long after a status is deleted or expires.
const STATUS_MEDIA_TOKEN_TTL_SECONDS = 300;
// B2 signed URLs (fallback path) may live up to 7 days, the B2 maximum.
const STATUS_MEDIA_EXPIRY_SECONDS = 604800;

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

const ALLOWED_STATUS_AUDIO_MIMES = new Set([
  "audio/mpeg",
  "audio/mp3",
  "audio/mp4",
  "audio/x-m4a",
  "audio/m4a",
  "audio/aac",
  "audio/x-aac",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/ogg",
  "audio/opus",
  "audio/webm",
  "audio/flac",
  "audio/x-flac",
  "audio/3gpp",
]);

const ALLOWED_STATUS_AUDIO_EXTENSIONS = new Set([
  "mp3",
  "m4a",
  "mp4",
  "aac",
  "wav",
  "ogg",
  "opus",
  "webm",
  "flac",
  "3gp",
]);

export function normalizeStatusAudioMetadata(
  rawContentType: string | undefined,
  fileName?: string | null
): string {
  const base =
    (rawContentType || "")
      .split(";")[0]
      ?.trim()
      .toLowerCase() || "";
  if (!ALLOWED_STATUS_AUDIO_MIMES.has(base)) {
    throw new AppError(
      "Unsupported audio format. Allowed: MP3, M4A, AAC, WAV, OGG, OPUS, WebM, FLAC",
      400,
      "UNSUPPORTED_STATUS_AUDIO"
    );
  }
  const cleanName = (fileName || "").trim();
  if (cleanName) {
    const baseName = cleanName.split(/[\\/]/).pop() ?? cleanName;
    const dotIdx = baseName.lastIndexOf(".");
    if (dotIdx >= 0 && dotIdx < baseName.length - 1) {
      const ext = baseName.slice(dotIdx + 1).toLowerCase();
      if (!ALLOWED_STATUS_AUDIO_EXTENSIONS.has(ext)) {
        throw new AppError(
          "Unsupported audio file extension. Allowed: .mp3, .m4a, .aac, .wav, .ogg, .opus, .webm, .flac",
          400,
          "UNSUPPORTED_STATUS_AUDIO_EXTENSION"
        );
      }
    }
  }
  return base;
}

function parseAudioWaveform(raw: unknown): number[] | null {
  let arr: unknown = raw;
  if (typeof arr === "string") {
    try {
      arr = JSON.parse(arr);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(arr) || arr.length === 0) return null;
  const cleaned = arr
    .slice(0, 64)
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v))
    .map((v) => Number(Math.min(1, Math.max(0.08, v)).toFixed(3)));
  return cleaned.length > 0 ? cleaned : null;
}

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
  audio_public_id?: string | null;
  audio_url?: string | null;
  audio_mime_type?: string | null;
  audio_byte_size?: number | null;
  audio_duration_seconds?: number | null;
  audio_waveform?: unknown;
  visibility: StatusVisibility;
  expires_at: Date | null;
  created_at: Date;
  author_name: string;
  author_username: string;
  author_avatar_url: string | null;
  author_verified_until?: Date | null;
  reaction_count?: number | string;
  comment_count?: number | string;
  view_count?: number | string;
  reacted_by_me?: boolean;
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

async function buildMediaUrl(
  key: string,
  userId: string,
  options: { expiresInSeconds: number }
): Promise<string> {
  try {
    const base = getWorkerFileUrl(key);
    const token = signMediaToken({ sub: userId, key });
    return `${base}?token=${encodeURIComponent(token)}`;
  } catch {
    return getB2SignedDownloadUrl(key, options);
  }
}

export async function mapAndSignStatusRow(row: StatusRow): Promise<StatusItem> {
  const item = mapStatusRow(row);
  if (!isB2Configured()) {
    return item;
  }
  if (
    row.image_url &&
    row.image_public_id &&
    !row.image_url.includes("res.cloudinary.com")
  ) {
    item.imageUrl = await buildMediaUrl(row.image_public_id, row.user_id, {
      expiresInSeconds: STATUS_MEDIA_EXPIRY_SECONDS,
    });
  }

  if (
    item.videoUrl &&
    row.video_public_id &&
    !item.videoUrl.includes("res.cloudinary.com")
  ) {
    item.videoUrl = await buildMediaUrl(row.video_public_id, row.user_id, {
      expiresInSeconds: STATUS_MEDIA_EXPIRY_SECONDS,
    });
  }

  if (
    item.audioUrl &&
    row.audio_public_id &&
    !item.audioUrl.includes("res.cloudinary.com")
  ) {
    item.audioUrl = await buildMediaUrl(row.audio_public_id, row.user_id, {
      expiresInSeconds: STATUS_MEDIA_EXPIRY_SECONDS,
    });
  }
  return item;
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
    audioUrl: row.audio_url ?? null,
    audioMimeType: row.audio_mime_type ?? null,
    audioByteSize:
      row.audio_byte_size !== null && row.audio_byte_size !== undefined
        ? Number(row.audio_byte_size)
        : null,
    audioDurationSeconds:
      row.audio_duration_seconds !== null &&
      row.audio_duration_seconds !== undefined
        ? Number(row.audio_duration_seconds)
        : null,
    audioWaveform: parseAudioWaveform(row.audio_waveform),
    visibility: row.visibility,
    expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
    reactionCount: Number(row.reaction_count ?? 0),
    commentCount: Number(row.comment_count ?? 0),
    viewCount: Number(row.view_count ?? 0),
    reactedByMe: Boolean(row.reacted_by_me),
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
const MAX_DAILY_POSTS = 3;

const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function getNextDhakaMidnightIso(now: Date = new Date()): string {
  const dhakaNowMs = now.getTime() + DHAKA_OFFSET_MS;
  const currentDhakaMidnightUtcMs =
    Math.floor(dhakaNowMs / DAY_MS) * DAY_MS - DHAKA_OFFSET_MS;
  return new Date(currentDhakaMidnightUtcMs + DAY_MS).toISOString();
}

async function assertDailyPostLimitNotReached(
  client: PoolClient,
  userId: string
): Promise<void> {
  // Serialize concurrent post creations for the same user.
  await client.query(`SELECT id FROM users WHERE id = $1 FOR UPDATE`, [userId]);

  const countRes = await client.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count
     FROM user_statuses
     WHERE user_id = $1
       AND (created_at AT TIME ZONE 'Asia/Dhaka')::date = (NOW() AT TIME ZONE 'Asia/Dhaka')::date`,
    [userId]
  );

  if ((countRes.rows[0]?.count ?? 0) >= MAX_DAILY_POSTS) {
    throw new AppError(
      "Daily posting limit of 3 posts reached. You can post again tomorrow.",
      429,
      "DAILY_POST_LIMIT_REACHED",
      { nextAvailableAt: getNextDhakaMidnightIso() }
    );
  }
}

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
  if (trimmed.length > MAX_TEXT_STATUS_LENGTH) {
    throw new AppError(
      "Text Status cannot exceed 300 characters",
      400,
      "TEXT_STATUS_TOO_LONG"
    );
  }

  const music = await resolveValidatedMusicSelection(
    input.musicTrackId,
    input.musicStartSeconds,
    input.musicEndSeconds
  );

  const inserted = await withTransaction(async (client) => {
    await assertDailyPostLimitNotReached(client, userId);
    const res = await client.query<{ id: string }>(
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
    await syncStatusHashtags(client, res.rows[0].id, trimmed);
    return res;
  });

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
      "Status image exceeds maximum size of 4 MB",
      413,
      "STATUS_IMAGE_TOO_LARGE"
    );
  }

  const normalizedMime = normalizeStatusImageMimeType(input.mimeType);
  const safeFileName =
    input.fileName.replace(/[\r\n"\\/]+/g, "_").trim().slice(0, 200) ||
    "status";
  const caption = input.caption?.trim() || null;
  if (!caption) {
    throw new AppError(
      "Caption is required for image posts",
      400,
      "CAPTION_REQUIRED"
    );
  }
  if (caption.length > MAX_STATUS_CAPTION_LENGTH) {
    throw new AppError(
      "Caption cannot exceed 300 characters",
      400,
      "CAPTION_TOO_LONG"
    );
  }

  // Optimize image: convert to WebP, resize if too large, strip metadata
  let optimized: Buffer;
  try {
    optimized = await sharp(input.fileBuffer)
      .resize(1200, 1200, {
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality: 82, effort: 4 })
      .withMetadata({})
      .toBuffer();
  } catch {
    // If sharp cannot process the image (e.g. corrupt/truncated data),
    // fall back to the original buffer so valid uploads are not blocked.
    optimized = input.fileBuffer;
  }

  if (!isB2Configured()) {
    throw new AppError(
      "Backblaze B2 storage is required for status image uploads. Please configure B2 environment variables.",
      503,
      "B2_STORAGE_REQUIRED"
    );
  }

  const b2Upload = await uploadImageToB2({
    body: optimized,
    contentType: "image/webp",
    folder: `qmeet/statuses/${userId}`,
    fileName: safeFileName,
  });

  const music = await resolveValidatedMusicSelection(
    input.musicTrackId,
    input.musicStartSeconds,
    input.musicEndSeconds
  );

  let inserted: { rows: Array<{ id: string }> };
  try {
    inserted = await withTransaction(async (client) => {
      await assertDailyPostLimitNotReached(client, userId);
      const res = await client.query<{ id: string }>(
        `INSERT INTO user_statuses (
           user_id,
           type,
           text_content,
           image_public_id,
           image_url,
           image_mime_type,
           image_byte_size,
           visibility,
           music_track_id,
           music_start_seconds,
           music_end_seconds
         )
          VALUES ($1, 'image', $2, $3, $4, $5, $6, 'public', $7, $8, $9)
          RETURNING id`,
        [
          userId,
          caption,
          b2Upload.key,
          b2Upload.url,
          "image/webp",
          b2Upload.sizeBytes,
          music?.trackId ?? null,
          music?.startSeconds ?? null,
          music?.endSeconds ?? null,
        ]
      );
      await syncStatusHashtags(client, res.rows[0].id, caption);
      return res;
    });
  } catch (error) {
    await deleteB2File(b2Upload.key).catch(() => {});
    throw error;
  }

  if (music) {
    void incrementMusicTrackPlayCount(music.trackId).catch(() => {});
  }

  return getStatusById(inserted.rows[0].id, userId);
}

export async function listPublicStatuses(options: {
  page: number;
  limit: number;
  userId?: string;
  type?: StatusType;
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
       s.audio_public_id,
       s.audio_url,
       s.audio_mime_type,
       s.audio_byte_size,
       s.audio_duration_seconds,
       s.audio_waveform,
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
       s.view_count,
       ${reactedExpr} AS reacted_by_me
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
     LEFT JOIN music_tracks mt ON mt.id = s.music_track_id AND mt.is_active = TRUE
     WHERE ${whereClause}
     ORDER BY s.created_at DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    listParams
  );

  return {
    items: await Promise.all(rowsRes.rows.map(mapAndSignStatusRow)),
    pagination: {
      page,
      limit,
      total,
      totalPages,
    },
  };
}

export const DEFAULT_MY_STATUSES_LIMIT = 20;
export const MAX_MY_STATUSES_LIMIT = 50;

export async function listMyStatuses(
  userId: string,
  options?: { page?: number; limit?: number }
): Promise<PaginatedStatuses> {
  const page = Math.max(1, options?.page ?? 1);
  const limit = Math.min(
    MAX_MY_STATUSES_LIMIT,
    Math.max(1, options?.limit ?? DEFAULT_MY_STATUSES_LIMIT)
  );
  const offset = (page - 1) * limit;

  const rowsRes = await query<StatusRow & { total_count?: number }>(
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
       s.audio_public_id,
       s.audio_url,
       s.audio_mime_type,
       s.audio_byte_size,
       s.audio_duration_seconds,
       s.audio_waveform,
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
       s.view_count,
       EXISTS (SELECT 1 FROM status_reactions sr2 WHERE sr2.status_id = s.id AND sr2.user_id = $1) AS reacted_by_me,
       COUNT(*) OVER()::int AS total_count
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id
     LEFT JOIN music_tracks mt ON mt.id = s.music_track_id AND mt.is_active = TRUE
       WHERE s.user_id = $1
         AND s.deleted_at IS NULL
         AND ${ACTIVE_STATUS_WHERE}
       ORDER BY s.created_at DESC
       LIMIT $2 OFFSET $3`,
    [userId, limit, offset]
  );

  const total = Number(rowsRes.rows[0]?.total_count ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const items = await Promise.all(rowsRes.rows.map(mapAndSignStatusRow));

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

export async function getStatusById(
  statusId: string,
  viewerUserId?: string
): Promise<StatusItem> {
  const params: unknown[] = [statusId];
  const reactedExpr = viewerUserId
    ? `EXISTS (SELECT 1 FROM status_reactions sr2 WHERE sr2.status_id = s.id AND sr2.user_id = $${params.push(viewerUserId)})`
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
       s.audio_public_id,
       s.audio_url,
       s.audio_mime_type,
       s.audio_byte_size,
       s.audio_duration_seconds,
       s.audio_waveform,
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
       s.view_count,
       ${reactedExpr} AS reacted_by_me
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

  return mapAndSignStatusRow(res.rows[0]);
}

export async function getStatusImageData(statusId: string): Promise<{
  mimeType: string;
  data: Buffer;
  redirectUrl?: string;
}> {
  const res = await query<{
    type: StatusType;
    user_id: string;
    image_public_id: string | null;
    image_url: string | null;
    image_mime_type: string | null;
  }>(
    `SELECT s.type, s.user_id, s.image_public_id, s.image_url, s.image_mime_type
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

  if (!row.image_url) {
    throw new AppError("Status image not found", 404, "STATUS_IMAGE_NOT_FOUND");
  }

  const isB2Object =
    Boolean(row.image_public_id) &&
    isB2Configured() &&
    !row.image_url.includes("res.cloudinary.com");
  const redirectUrl = isB2Object
    ? await buildMediaUrl(row.image_public_id!, row.user_id, {
        expiresInSeconds: STATUS_MEDIA_EXPIRY_SECONDS,
      })
    : row.image_url;
  return {
    mimeType: row.image_mime_type || "image/jpeg",
    data: Buffer.alloc(0),
    redirectUrl,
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
    audio_public_id: string | null;
    deleted_at: Date | null;
  }>(
    `SELECT id, user_id, image_public_id, video_public_id, audio_public_id, deleted_at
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

  await withTransaction(async (client) => {
    await client.query(
      `UPDATE user_statuses
       SET deleted_at = NOW()
       WHERE id = $1 AND user_id = $2`,
      [statusId, userId]
    );
    await client.query(`DELETE FROM status_hashtags WHERE status_id = $1`, [
      statusId,
    ]);
  });

  if (row.image_public_id) {
    if (row.image_public_id.startsWith("qmeet/statuses/")) {
      void deleteB2File(row.image_public_id).catch(() => {});
    } else {
      void deleteCloudinaryAsset(row.image_public_id, "image", "upload");
    }
  }
  if (row.video_public_id) {
    if (row.video_public_id.startsWith("qmeet/statuses/")) {
      void deleteB2File(row.video_public_id).catch(() => {});
    } else {
      void deleteCloudinaryAsset(row.video_public_id, "video", "upload");
    }
  }
  if (row.audio_public_id) {
    if (row.audio_public_id.startsWith("qmeet/statuses/")) {
      void deleteB2File(row.audio_public_id).catch(() => {});
    } else {
      void deleteCloudinaryAsset(row.audio_public_id, "video", "upload");
    }
  }

  return { id: statusId, deleted: true };
}

export async function editOwnStatusCaption(
  statusId: string,
  userId: string,
  input: { caption?: string | null; textContent?: string | null }
): Promise<{ status: StatusItem; editQuota: PostEditQuota }> {
  const rawCaption =
    input.caption !== undefined ? input.caption : input.textContent;
  if (rawCaption === undefined) {
    throw new AppError("Caption is required", 400, "CAPTION_REQUIRED");
  }

  const trimmed = typeof rawCaption === "string" ? rawCaption.trim() : "";
  if (trimmed.length > MAX_STATUS_CAPTION_LENGTH) {
    throw new AppError(
      "Caption cannot exceed 300 characters",
      400,
      "CAPTION_TOO_LONG"
    );
  }
  const nextTextContent = trimmed.length > 0 ? trimmed : null;

  const updatedQuota = await withTransaction(async (client) => {
    // Acquire user lock first (matches assertDailyPostLimitNotReached lock order)
    // so concurrent edits by the same user serialize cleanly without deadlocks.
    const userRes = await client.query<{
      id: string;
      post_edit_date: string | null;
      post_edit_count: number;
      today_dhaka: string;
    }>(
      `SELECT
         id,
         post_edit_date::text AS post_edit_date,
         post_edit_count,
         ((NOW() AT TIME ZONE 'Asia/Dhaka')::date)::text AS today_dhaka
       FROM users
       WHERE id = $1
       FOR UPDATE`,
      [userId]
    );
    const userRow = userRes.rows[0];
    if (!userRow) {
      throw new AppError("User not found", 404, "USER_NOT_FOUND");
    }

    const existingRes = await client.query<{
      id: string;
      user_id: string;
      type: StatusType;
      deleted_at: Date | null;
      is_active_status: boolean;
    }>(
      `SELECT
         id,
         user_id,
         type,
         deleted_at,
         (expires_at IS NULL OR expires_at > NOW()) AS is_active_status
       FROM user_statuses
       WHERE id = $1
       FOR UPDATE`,
      [statusId]
    );
    const statusRow = existingRes.rows[0];
    if (!statusRow || statusRow.deleted_at || !statusRow.is_active_status) {
      throw new AppError("Status not found", 404, "STATUS_NOT_FOUND");
    }

    if (statusRow.user_id !== userId) {
      throw new AppError(
        "You can only edit your own post",
        403,
        "FORBIDDEN_STATUS_ACTION"
      );
    }

    if (statusRow.type === "text") {
      if (!nextTextContent) {
        throw new AppError(
          "Status text cannot be empty",
          400,
          "EMPTY_STATUS_TEXT"
        );
      }
      if (nextTextContent.length > MAX_TEXT_STATUS_LENGTH) {
        throw new AppError(
          "Text Status cannot exceed 300 characters",
          400,
          "TEXT_STATUS_TOO_LONG"
        );
      }
    }

    const currentQuota = computePostEditQuota(
      userRow.post_edit_date,
      userRow.post_edit_count,
      userRow.today_dhaka
    );
    if (currentQuota.used >= MAX_DAILY_POST_EDITS) {
      throw new AppError(
        "Daily edit limit reached (5/5)",
        429,
        "DAILY_POST_EDIT_LIMIT_REACHED"
      );
    }

    await client.query(
      `UPDATE user_statuses
       SET text_content = $1
       WHERE id = $2 AND user_id = $3 AND deleted_at IS NULL`,
      [nextTextContent, statusId, userId]
    );
    await syncStatusHashtags(client, statusId, nextTextContent);

    const quotaUpdateRes = await client.query<{
      post_edit_date: string;
      post_edit_count: number;
    }>(
      `UPDATE users
       SET
         post_edit_date = ($2)::date,
         post_edit_count = CASE
           WHEN post_edit_date = ($2)::date THEN post_edit_count + 1
           ELSE 1
         END
       WHERE id = $1
       RETURNING post_edit_date::text AS post_edit_date, post_edit_count`,
      [userId, userRow.today_dhaka]
    );

    const nextRow = quotaUpdateRes.rows[0];
    return computePostEditQuota(
      nextRow?.post_edit_date ?? userRow.today_dhaka,
      nextRow?.post_edit_count ?? currentQuota.used + 1,
      userRow.today_dhaka
    );
  });

  const status = await getStatusById(statusId, userId);
  return { status, editQuota: updatedQuota };
}

export async function authorizeVideoStatusUpload(
  userId: string,
  input: {
    fileName: string;
    mimeType: string;
    byteSize: number;
    durationSeconds: number;
  }
): Promise<B2VideoStatusUploadAuth> {
  const normalizedMime = normalizeStatusVideoMimeType(input.mimeType);
  if (input.byteSize <= 0 || input.byteSize > MAX_STATUS_VIDEO_BYTES) {
    throw new AppError(
      "Optimized video exceeds maximum size of 15 MB",
      413,
      "STATUS_VIDEO_TOO_LARGE"
    );
  }
  if (
    input.durationSeconds <= 0 ||
    input.durationSeconds > MAX_STATUS_VIDEO_DURATION_SECONDS
  ) {
    throw new AppError(
      "Video duration cannot exceed 30 seconds",
      400,
      "STATUS_VIDEO_TOO_LONG"
    );
  }

  const auth = createSignedVideoStatusUploadAuth({
    userId,
    mimeType: normalizedMime,
    maxBytes: input.byteSize,
  });

  if (!isB2Configured()) {
    throw new AppError(
      "Backblaze B2 storage is required for status video uploads. Please configure B2 environment variables.",
      503,
      "B2_STORAGE_REQUIRED"
    );
  }

  const b2Folder = `qmeet/statuses/${userId}`;
  const objectKey = `${b2Folder}/${auth.publicId}`;
  const b2UploadUrl = await getB2SignedUploadUrl(objectKey, normalizedMime, {
    expiresInSeconds: 900,
  });
  const publicUrl = getPublicFileUrl(objectKey);
  return {
    uploadUrl: b2UploadUrl,
    folder: b2Folder,
    publicId: auth.publicId,
    uploadToken: auth.uploadToken,
    publicUrl,
  };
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
  const expectedB2PublicId = `qmeet/statuses/${userId}/${token.publicId}`;
  if (input.publicId !== expectedB2PublicId) {
    throw new AppError(
      "Uploaded video public ID does not match authorization",
      400,
      "INVALID_VIDEO_UPLOAD_TOKEN"
    );
  }

  if (
    typeof token.maxBytes === "number" &&
    input.bytes > token.maxBytes
  ) {
    throw new AppError(
      "Uploaded video exceeds the authorized byte size",
      400,
      "INVALID_VIDEO_UPLOAD_TOKEN"
    );
  }
  const normalizedMime = normalizeStatusVideoMimeType(input.mimeType);
  if (input.bytes <= 0 || input.bytes > MAX_STATUS_VIDEO_BYTES) {
    throw new AppError(
      "Optimized video exceeds maximum size of 15 MB",
      413,
      "STATUS_VIDEO_TOO_LARGE"
    );
  }
  if (
    input.durationSeconds <= 0 ||
    input.durationSeconds > MAX_STATUS_VIDEO_DURATION_SECONDS
  ) {
    throw new AppError(
      "Video duration cannot exceed 30 seconds",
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
  if (!caption) {
    throw new AppError(
      "Caption is required for video posts",
      400,
      "CAPTION_REQUIRED"
    );
  }
  if (caption.length > MAX_STATUS_CAPTION_LENGTH) {
    throw new AppError(
      "Caption cannot exceed 300 characters",
      400,
      "CAPTION_TOO_LONG"
    );
  }

  if (!isValidB2MediaUrl(input.secureUrl, expectedB2PublicId)) {
    throw new AppError(
      "Video URL must be a valid Backblaze B2 HTTPS URL for the authorized upload",
      400,
      "INVALID_VIDEO_URL"
    );
  }

  const canonicalVideoUrl = isB2Configured()
    ? getPublicFileUrl(expectedB2PublicId)
    : input.secureUrl;

  let insertedId: string;
  try {
    insertedId = await withTransaction(async (client) => {
      await assertDailyPostLimitNotReached(client, userId);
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
          expectedB2PublicId,
          canonicalVideoUrl,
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

      await syncStatusHashtags(client, inserted.rows[0].id, caption);
      return inserted.rows[0].id;
    });
  } catch (error) {
    if (isB2Configured()) {
      await deleteB2File(expectedB2PublicId).catch(() => {});
    }
    throw error;
  }

  if (music) {
    void incrementMusicTrackPlayCount(music.trackId).catch(() => {});
  }

  const status = await getStatusById(insertedId, userId);
  return status;
}

export async function authorizeAudioStatusUpload(
  userId: string,
  input: {
    fileName: string;
    mimeType: string;
    byteSize: number;
    durationSeconds: number;
  }
): Promise<B2AudioStatusUploadAuth> {
  const normalizedMime = normalizeStatusAudioMetadata(
    input.mimeType,
    input.fileName
  );
  if (input.byteSize <= 0 || input.byteSize > MAX_STATUS_AUDIO_BYTES) {
    throw new AppError(
      "Audio file exceeds maximum size of 3 MB",
      413,
      "STATUS_AUDIO_TOO_LARGE"
    );
  }
  if (
    input.durationSeconds <= 0 ||
    input.durationSeconds > MAX_STATUS_AUDIO_DURATION_SECONDS
  ) {
    throw new AppError(
      "Audio duration cannot exceed 3 minutes",
      400,
      "STATUS_AUDIO_TOO_LONG"
    );
  }

  const auth = createSignedAudioStatusUploadAuth({
    userId,
    mimeType: normalizedMime,
    maxBytes: input.byteSize,
  });

  if (!isB2Configured()) {
    throw new AppError(
      "Backblaze B2 storage is required for status audio uploads. Please configure B2 environment variables.",
      503,
      "B2_STORAGE_REQUIRED"
    );
  }

  const b2Folder = `qmeet/statuses/${userId}`;
  const objectKey = `${b2Folder}/${auth.publicId}`;
  const b2UploadUrl = await getB2SignedUploadUrl(objectKey, normalizedMime, {
    expiresInSeconds: 900,
  });
  const publicUrl = getPublicFileUrl(objectKey);
  return {
    uploadUrl: b2UploadUrl,
    folder: b2Folder,
    publicId: auth.publicId,
    uploadToken: auth.uploadToken,
    publicUrl,
  };
}

export async function createAudioStatus(
  userId: string,
  input: {
    uploadToken: string;
    publicId: string;
    secureUrl: string;
    bytes: number;
    durationSeconds: number;
    mimeType: string;
    fileName?: string;
    caption?: string;
    waveform?: number[];
  }
): Promise<StatusItem> {
  const token = verifySignedAudioStatusToken(input.uploadToken, userId);
  const expectedB2PublicId = `qmeet/statuses/${userId}/${token.publicId}`;
  if (input.publicId !== expectedB2PublicId) {
    throw new AppError(
      "Uploaded audio public ID does not match authorization",
      400,
      "INVALID_AUDIO_UPLOAD_TOKEN"
    );
  }

  if (
    typeof token.maxBytes === "number" &&
    input.bytes > token.maxBytes
  ) {
    throw new AppError(
      "Uploaded audio exceeds the authorized byte size",
      400,
      "INVALID_AUDIO_UPLOAD_TOKEN"
    );
  }
  const normalizedMime = normalizeStatusAudioMetadata(
    input.mimeType,
    input.fileName
  );
  if (input.bytes <= 0 || input.bytes > MAX_STATUS_AUDIO_BYTES) {
    throw new AppError(
      "Audio file exceeds maximum size of 3 MB",
      413,
      "STATUS_AUDIO_TOO_LARGE"
    );
  }
  if (
    input.durationSeconds <= 0 ||
    input.durationSeconds > MAX_STATUS_AUDIO_DURATION_SECONDS
  ) {
    throw new AppError(
      "Audio duration cannot exceed 3 minutes",
      400,
      "STATUS_AUDIO_TOO_LONG"
    );
  }

  const caption = input.caption?.trim() || null;
  if (!caption) {
    throw new AppError(
      "Caption is required for audio posts",
      400,
      "CAPTION_REQUIRED"
    );
  }
  if (caption.length > MAX_STATUS_CAPTION_LENGTH) {
    throw new AppError(
      "Caption cannot exceed 300 characters",
      400,
      "CAPTION_TOO_LONG"
    );
  }

  const waveform = Array.isArray(input.waveform)
    ? input.waveform
        .slice(0, 64)
        .map((v) =>
          Number(Math.min(1, Math.max(0.08, Number(v) || 0.08)).toFixed(3))
        )
    : null;

  if (!isValidB2MediaUrl(input.secureUrl, expectedB2PublicId)) {
    throw new AppError(
      "Audio URL must be a valid Backblaze B2 HTTPS URL for the authorized upload",
      400,
      "INVALID_AUDIO_URL"
    );
  }

  const canonicalAudioUrl = isB2Configured()
    ? getPublicFileUrl(expectedB2PublicId)
    : input.secureUrl;

  let insertedId: string;
  try {
    insertedId = await withTransaction(async (client) => {
      await assertDailyPostLimitNotReached(client, userId);
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO user_statuses (
           user_id,
           type,
           text_content,
           audio_public_id,
           audio_url,
           audio_mime_type,
           audio_byte_size,
           audio_duration_seconds,
           audio_waveform,
           visibility
         )
          VALUES ($1, 'audio', $2, $3, $4, $5, $6, $7, $8::jsonb, 'public')
          RETURNING id`,
        [
          userId,
          caption,
          expectedB2PublicId,
          canonicalAudioUrl,
          normalizedMime,
          input.bytes,
          input.durationSeconds,
          waveform ? JSON.stringify(waveform) : null,
        ]
      );

      await syncStatusHashtags(client, inserted.rows[0].id, caption);
      return inserted.rows[0].id;
    });
  } catch (error) {
    if (isB2Configured()) {
      await deleteB2File(expectedB2PublicId).catch(() => {});
    }
    throw error;
  }

  return getStatusById(insertedId, userId);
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

export async function canAccessStatusRoom(
  statusId: string,
  viewerUserId: string
): Promise<boolean> {
  const res = await query<{ ok: number }>(
    `SELECT 1 AS ok
     FROM user_statuses s
     JOIN users u ON u.id = s.user_id
     WHERE s.id = $1
       AND s.deleted_at IS NULL
       AND ${ACTIVE_STATUS_WHERE}
       AND u.is_active = TRUE
       AND (s.visibility = 'public' OR s.user_id = $2)
       AND NOT EXISTS (
         SELECT 1 FROM user_relationships ur
         WHERE ur.status = 'blocked'
           AND (
             (ur.user_one_id = $2 AND ur.user_two_id = s.user_id)
             OR (ur.user_one_id = s.user_id AND ur.user_two_id = $2)
           )
       )
     LIMIT 1`,
    [statusId, viewerUserId]
  );

  return Boolean(res.rows[0]);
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

  const io = getSocketIO();
  if (io) {
    const targetRooms = Array.from(
      new Set([`user:${status.userId}`, `user:${userId}`, `status:${statusId}`])
    );
    io.to(targetRooms).emit("status:reaction:updated", {
      statusId,
      reactionCount,
      userId,
      reacted: reactedByMe,
    });
  }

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
            s.visibility, s.view_count, s.expires_at, s.created_at,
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
    group.days.push({ ...(await mapAndSignStatusRow(row)), viewedByMe });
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

  if (inserted.rows[0]) {
    await query(
      `UPDATE user_statuses
       SET view_count = view_count + 1
       WHERE id = $1 AND user_id <> $2`,
      [statusId, userId]
    );
  } else {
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


export interface BatchRecordViewsResult {
  newlyCountedIds: string[];
  updatedCounts: Record<string, number>;
}

/**
 * Records unique post views in bulk for a single authenticated viewer.
 * Excludes the viewer's own posts, deleted/private/expired posts, and
 * repeated views from the same user via INSERT ... ON CONFLICT DO NOTHING,
 * incrementing user_statuses.view_count only for newly inserted views.
 */
export async function recordStatusViewsBatch(
  postIds: string[],
  userId: string
): Promise<BatchRecordViewsResult> {
  const uniquePostIds = Array.from(new Set(postIds));
  if (uniquePostIds.length === 0) {
    return { newlyCountedIds: [], updatedCounts: {} };
  }

  return withTransaction(async (client) => {
    const res = await client.query<{
      newly_viewed_ids: string[] | null;
      updated_counts: Array<{ postId: string; viewCount: number }> | null;
    }>(
      `WITH target_posts AS (
         SELECT s.id
         FROM user_statuses s
         JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
         WHERE s.id = ANY($1::uuid[])
           AND s.deleted_at IS NULL
           AND s.visibility = 'public'
           AND ${ACTIVE_STATUS_WHERE}
           AND s.user_id <> $2
       ),
       inserted AS (
         INSERT INTO status_views (status_id, user_id)
         SELECT id, $2 FROM target_posts
         ON CONFLICT (status_id, user_id) DO NOTHING
         RETURNING status_id
       ),
       updated AS (
         UPDATE user_statuses s
         SET view_count = s.view_count + 1
         FROM inserted i
         WHERE s.id = i.status_id
         RETURNING s.id, s.view_count
       )
       SELECT
         COALESCE(ARRAY(SELECT status_id FROM inserted), ARRAY[]::uuid[]) AS newly_viewed_ids,
         COALESCE(
           (SELECT json_agg(json_build_object('postId', id, 'viewCount', view_count)) FROM updated),
           '[]'::json
         ) AS updated_counts`,
      [uniquePostIds, userId]
    );

    const row = res.rows[0];
    const newlyCountedIds = row?.newly_viewed_ids ?? [];
    const updatedCounts: Record<string, number> = {};
    for (const entry of row?.updated_counts ?? []) {
      updatedCounts[entry.postId] = Number(entry.viewCount ?? 0);
    }

    return { newlyCountedIds, updatedCounts };
  });
}
