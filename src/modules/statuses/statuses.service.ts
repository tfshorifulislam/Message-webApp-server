import type { PoolClient } from "pg";
import { query, withTransaction } from "../../config/database";
import {
    deleteFile as deleteB2File,
    getSignedDownloadUrl as getB2SignedDownloadUrl,
    getSignedUploadUrl as getB2SignedUploadUrl,
    getPublicFileUrl,
    getWorkerFileUrl,
    isB2Configured,
    isValidB2MediaUrl,
    uploadImage as uploadImageToB2
} from "../../services/b2";
import { getSocketIO } from "../../sockets/io";
import { SOCKET_EVENTS } from "../../sockets/socket.constants";
import { AppError } from "../../utils/app-error";
import { convertToLosslessWebp } from "../../utils/webp-lossless";
import { MEDIA_TOKEN_TTL_SECONDS, signMediaToken } from "../../utils/jwt";
import { refundLiveCampaignsForPost } from "../ads/ads-refund.helper";
import { assertConversationParticipant } from "../conversations/conversations.service";
import {
    createSignedAudioStatusUploadAuth,
    createSignedVideoPreviewUploadAuth,
    createSignedVideoStatusUploadAuth,
    deleteCloudinaryAsset,
    verifySignedAudioStatusToken,
    verifySignedVideoPreviewToken,
    verifySignedVideoStatusToken,
} from "../messages/cloudinary.service";
import {
    messageBatcher,
    QueueCapacityReservation,
    QueuedLoveRecord,
} from "../messages/message-batcher";
import { createStatusLikeNotification } from "../notifications/notifications.service";
import {
    getBlockedStatusMapForUser,
    getRelationshipBetweenUsers,
} from "../relationships/relationships.queries";
import {
    isVerifiedUntilActive,
    verifiedUntilToIso,
} from "../subscription/verified-status";
import { syncStatusHashtags } from "./hashtags.helper";
import { attachPollsToStatuses } from "../polls/polls.helper";
import {
  attachMentionsToStatuses,
  emitPostMentionNotifications,
  syncPostMentions,
} from "./mentions.helper";
import { attachSavedStateToStatuses } from "./saved-posts.helper";
import { attachRepostStateToStatuses } from "./reposts.helper";
import { assertSpaceExists, attachSpaceToStatuses } from "../spaces/spaces.helper";
import {
    MAX_STATUS_AUDIO_BYTES,
    MAX_STATUS_AUDIO_DURATION_SECONDS,
    MAX_STATUS_CAPTION_LENGTH,
    MAX_STATUS_IMAGE_BYTES,
    MAX_STATUS_VIDEO_BYTES,
    MAX_STATUS_VIDEO_DURATION_SECONDS,
    MAX_STATUS_VIDEO_PREVIEW_BYTES,
    MAX_TEXT_STATUS_LENGTH,
} from "./statuses.limits";
import {
    B2AudioStatusUploadAuth,
    B2VideoStatusUploadAuth,
    computePostEditQuota,
    MAX_DAILY_POST_EDITS,
    PaginatedStatuses,
    PostEditQuota,
    StatusItem,
    StatusType,
    StatusVisibility,
} from "./statuses.types";
export {
    MAX_STATUS_AUDIO_BYTES,
    MAX_STATUS_AUDIO_DURATION_SECONDS,
    MAX_STATUS_IMAGE_BYTES,
    MAX_STATUS_VIDEO_BYTES,
    MAX_STATUS_VIDEO_DURATION_SECONDS,
    MAX_STATUS_VIDEO_PREVIEW_BYTES
};
const DEFAULT_STATUS_BG = "#1f2c34";
// Media access tokens issued to the Cloudflare Worker align with the edge cache
// TTL (1 hour) so client caches and playback sessions stay valid without
// breaking private access.
const STATUS_MEDIA_TOKEN_TTL_SECONDS = MEDIA_TOKEN_TTL_SECONDS;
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
  return base === "image/jpg" ? "image/jpeg" : base;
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
  video_preview_public_id?: string | null;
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
  author_is_verified?: boolean | null;
  author_verified_until?: Date | null;
  reaction_count?: number | string;
  comment_count?: number | string;
  reacted_by_me?: boolean;
  saved_by_me?: boolean;
  repost_count?: number | string;
  reposted_by_me?: boolean;
  space_id?: string | null;
  space_name?: string | null;
}

async function buildMediaUrl(
  key: string,
  userId: string,
  options: { expiresInSeconds: number }
): Promise<string> {
  const cleanKey = key.trim().replace(/^\/+/, "");
  try {
    const base = getWorkerFileUrl(cleanKey);
    const token = signMediaToken(
      { sub: userId, key: cleanKey },
      { expiresInSeconds: STATUS_MEDIA_TOKEN_TTL_SECONDS }
    );
    return `${base}?token=${encodeURIComponent(token)}`;
  } catch {
    return getB2SignedDownloadUrl(cleanKey, options);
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
    row.type === "video" &&
    row.video_preview_public_id &&
    row.video_preview_public_id.startsWith("qmeet/statuses/")
  ) {
    item.videoPreviewUrl = await buildMediaUrl(
      row.video_preview_public_id,
      row.user_id,
      {
        expiresInSeconds: STATUS_MEDIA_EXPIRY_SECONDS,
      }
    );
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
    videoPreviewUrl: null,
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
    reactedByMe: Boolean(row.reacted_by_me),
    ...(row.saved_by_me !== undefined
      ? { savedByMe: Boolean(row.saved_by_me) }
      : {}),
    ...(row.repost_count !== undefined
      ? { repostCount: Number(row.repost_count ?? 0) }
      : {}),
    ...(row.reposted_by_me !== undefined
      ? { repostedByMe: Boolean(row.reposted_by_me) }
      : {}),
    ...(row.space_id !== undefined
      ? {
          space:
            row.space_id && row.space_name
              ? { id: row.space_id, name: row.space_name }
              : null,
        }
      : {}),
    author: {
      id: row.user_id,
      name: row.author_name,
      username: row.author_username,
      avatarUrl: row.author_avatar_url,
      isVerified: isVerifiedUntilActive(
        row.author_verified_until,
        Boolean(row.author_is_verified)
      ),
      verifiedUntil: verifiedUntilToIso(row.author_verified_until),
    },
  };
}

/**
 * Runs a status/feed read with flush-epoch consistency whenever pending Love
 * operations exist in RAM, avoiding double-counting or stale states mid-flush.
 */
export async function runWithLoveReadConsistency<T>(
  reader: () => Promise<T>
): Promise<T> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      await messageBatcher.waitForActiveFlush();
    }
    const epochBefore = messageBatcher.getFlushEpoch();
    const res = await reader();
    if (attempt === 0 && messageBatcher.getFlushEpoch() !== epochBefore) {
      continue;
    }
    return res;
  }
  return reader();
}

/**
 * Overlays unpersisted RAM Love (Like/Unlike) states onto status items read
 * from PostgreSQL so reactionCount and reactedByMe remain immediately exact.
 */
export async function applyPendingLoveOverlay<
  T extends { id: string; reactionCount: number; reactedByMe: boolean }
>(items: T[], viewerUserId?: string): Promise<T[]> {
  if (items.length === 0 || messageBatcher.getLoveQueueLength() === 0) {
    return items;
  }

  const statusIds = Array.from(new Set(items.map((item) => item.id)));
  const pending = messageBatcher.getPendingLoveForStatusIds(statusIds);
  if (pending.length === 0) {
    return items;
  }

  const pendingUserIds = Array.from(new Set(pending.map((p) => p.userId)));
  const dbRes = await query<{ status_id: string; user_id: string }>(
    `SELECT status_id, user_id
     FROM status_reactions
     WHERE status_id = ANY($1::uuid[])
       AND user_id = ANY($2::uuid[])`,
    [statusIds, pendingUserIds]
  );

  const dbPairSet = new Set(
    dbRes.rows.map((r) => `${r.status_id}:${r.user_id}`)
  );

  const byStatus = new Map<string, QueuedLoveRecord[]>();
  for (const p of pending) {
    const list = byStatus.get(p.statusId) ?? [];
    list.push(p);
    byStatus.set(p.statusId, list);
  }

  return items.map((item) => {
    const list = byStatus.get(item.id);
    if (!list || list.length === 0) {
      return item;
    }

    let delta = 0;
    let reactedByMe = item.reactedByMe;
    for (const p of list) {
      const inDb = dbPairSet.has(`${p.statusId}:${p.userId}`);
      if (p.reacted && !inDb) {
        delta += 1;
      } else if (!p.reacted && inDb) {
        delta -= 1;
      }
      if (viewerUserId && p.userId === viewerUserId) {
        reactedByMe = p.reacted;
      }
    }

    return {
      ...item,
      reactionCount: Math.max(0, item.reactionCount + delta),
      reactedByMe,
    };
  });
}

/**
 * Statuses are permanent (`expires_at = NULL`) and remain available until
 * deleted by their owner. No automatic 24-hour expiry or expiry filtering
 * is applied.
 */
const MAX_DAILY_POSTS = 10;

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
  const userRes = await client.query<{
    id: string;
    db_now?: Date | string;
    recent_post_timestamps?: Array<Date | string> | null;
  }>(
    `SELECT id, NOW() AS db_now, recent_post_timestamps FROM users WHERE id = $1 FOR UPDATE`,
    [userId]
  );

  const rawTimestamps = userRes?.rows?.[0]?.recent_post_timestamps;
  if (Array.isArray(rawTimestamps)) {
    const dbNowRaw = userRes?.rows?.[0]?.db_now;
    const dbNowMs = dbNowRaw ? new Date(dbNowRaw).getTime() : NaN;
    const nowMs = Number.isFinite(dbNowMs) ? dbNowMs : Date.now();
    const cutoffMs = nowMs - DAY_MS;
    const activeMs = rawTimestamps
      .map((ts) => new Date(ts).getTime())
      .filter((ms) => Number.isFinite(ms) && ms > cutoffMs);

    if (activeMs.length >= MAX_DAILY_POSTS) {
      const oldestMs = Math.min(...activeMs);
      const nextAvailableAt = new Date(oldestMs + DAY_MS).toISOString();
      throw new AppError(
        "Daily posting limit of 10 posts reached. You can post again tomorrow.",
        429,
        "DAILY_POST_LIMIT_REACHED",
        { nextAvailableAt }
      );
    }
    return;
  }

  // Fallback for unit-test mocks that do not return `recent_post_timestamps`
  const countRes = await client.query<{
    count: number;
    oldest_created_at: Date | string | null;
  }>(
    `SELECT COUNT(*)::int AS count,
            MIN(created_at) AS oldest_created_at
     FROM user_statuses
     WHERE user_id = $1
       AND created_at > NOW() - INTERVAL '24 hours'`,
    [userId]
  );

  if ((countRes.rows[0]?.count ?? 0) >= MAX_DAILY_POSTS) {
    const oldest = countRes.rows[0]?.oldest_created_at;
    const oldestMs = oldest ? new Date(oldest).getTime() : NaN;
    const nextAvailableAt = Number.isFinite(oldestMs)
      ? new Date(oldestMs + DAY_MS).toISOString()
      : new Date(Date.now() + DAY_MS).toISOString();
    throw new AppError(
      "Daily posting limit of 10 posts reached. You can post again tomorrow.",
      429,
      "DAILY_POST_LIMIT_REACHED",
      { nextAvailableAt }
    );
  }
}

async function recordRecentPostTimestamp(
  client: PoolClient,
  userId: string
): Promise<void> {
  await client.query(
    `UPDATE users
     SET recent_post_timestamps = array_append(
       COALESCE(
         (SELECT array_agg(t)
          FROM unnest(recent_post_timestamps) AS t
          WHERE t > NOW() - INTERVAL '24 hours'),
         '{}'::timestamptz[]
       ),
       NOW()
     )
     WHERE id = $1`,
    [userId]
  );
}

export async function createTextStatus(
  userId: string,
  input: {
    textContent: string;
    backgroundColor?: string;
    spaceId?: string | null;
  }
): Promise<StatusItem> {
  const trimmed = input.textContent.trim();
  if (!trimmed) {
    throw new AppError("Status text cannot be empty", 400, "EMPTY_STATUS_TEXT");
  }
  if (trimmed.length > MAX_TEXT_STATUS_LENGTH) {
    throw new AppError(
      `Text Status cannot exceed ${MAX_TEXT_STATUS_LENGTH} characters`,
      400,
      "TEXT_STATUS_TOO_LONG"
    );
  }
  const spaceId = input.spaceId ?? null;

  const { statusId, mentionNotifications } = await withTransaction(async (client) => {
    await assertDailyPostLimitNotReached(client, userId);
    if (spaceId) {
      await assertSpaceExists(spaceId, client);
    }
    const res = await client.query<{ id: string }>(
      `INSERT INTO user_statuses (
         user_id, type, text_content, background_color, visibility, expires_at, space_id
       )
       VALUES ($1, 'text', $2, $3, 'public', NULL, $4)
       RETURNING id`,
      [
        userId,
        trimmed,
        input.backgroundColor || DEFAULT_STATUS_BG,
        spaceId,
      ]
    );
    await recordRecentPostTimestamp(client, userId);
    await syncStatusHashtags(client, res.rows[0].id, trimmed);
    const createdMentions = await syncPostMentions(
      client,
      res.rows[0].id,
      trimmed,
      userId,
      { notify: true }
    );
    return { statusId: res.rows[0].id, mentionNotifications: createdMentions };
  });

  const status = await getStatusById(statusId, userId);
  emitPostMentionNotifications(mentionNotifications, {
    actorId: userId,
    actorName: status.author.name,
    statusId: status.id,
  });
  return status;
}

export async function createImageStatus(
  userId: string,
  input: {
    fileBuffer: Buffer;
    fileName: string;
    mimeType: string;
    caption?: string;
    spaceId?: string | null;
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
  void normalizedMime;
  const baseFileName =
    input.fileName.replace(/[\r\n"\\/]+/g, "_").trim().slice(0, 200) ||
    "status";
  const webpFileName = baseFileName.replace(/\.[^.]+$/, "") + ".webp";
  const caption = input.caption?.trim() || null;
  if (caption && caption.length > MAX_STATUS_CAPTION_LENGTH) {
    throw new AppError(
      `Caption cannot exceed ${MAX_STATUS_CAPTION_LENGTH} characters`,
      400,
      "CAPTION_TOO_LONG"
    );
  }

  const converted = await convertToLosslessWebp(input.fileBuffer, {
    maxOutputBytes: MAX_STATUS_IMAGE_BYTES,
  });

  if (!isB2Configured()) {
    throw new AppError(
      "Backblaze B2 storage is required for status image uploads. Please configure B2 environment variables.",
      503,
      "B2_STORAGE_REQUIRED"
    );
  }

  const b2Upload = await uploadImageToB2({
    body: converted.buffer,
    contentType: "image/webp",
    folder: `qmeet/statuses/${userId}`,
    fileName: webpFileName,
  });

  const spaceId = input.spaceId ?? null;
  if (spaceId) {
    await assertSpaceExists(spaceId);
  }
  let createdResult: {
    statusId: string;
    mentionNotifications: Awaited<ReturnType<typeof syncPostMentions>>;
  };
  try {
    createdResult = await withTransaction(async (client) => {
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
           expires_at,
           space_id
         )
          VALUES ($1, 'image', $2, $3, $4, $5, $6, 'public', NULL, $7)
          RETURNING id`,
        [
          userId,
          caption,
          b2Upload.key,
          b2Upload.url,
          "image/webp",
          b2Upload.sizeBytes,
          spaceId,
        ]
      );
      await recordRecentPostTimestamp(client, userId);
      await syncStatusHashtags(client, res.rows[0].id, caption ?? "");
      const createdMentions = caption
        ? await syncPostMentions(client, res.rows[0].id, caption, userId, {
            notify: true,
          })
        : [];
      return { statusId: res.rows[0].id, mentionNotifications: createdMentions };
    });
  } catch (error) {
    await deleteB2File(b2Upload.key).catch(() => {});
    throw error;
  }

  const status = await getStatusById(createdResult.statusId, userId);
  emitPostMentionNotifications(createdResult.mentionNotifications, {
    actorId: userId,
    actorName: status.author.name,
    statusId: status.id,
  });
  return status;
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

  if (userId && viewerUserId) {
    const rel = await getRelationshipBetweenUsers(viewerUserId, userId);
    if (rel?.status === "blocked") {
      return {
        items: [],
        pagination: { page, limit, total: 0, totalPages: 0 },
      };
    }
  }

  const conditions = [
    "s.deleted_at IS NULL",
    "s.visibility = 'public'",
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
  const viewerParam = viewerUserId ? `$${listParams.push(viewerUserId)}` : null;
  const reactedExpr = viewerParam
    ? `EXISTS (SELECT 1 FROM status_reactions sr2 WHERE sr2.status_id = s.id AND sr2.user_id = ${viewerParam})`
    : "FALSE";
  const savedExpr = viewerParam
    ? `EXISTS (SELECT 1 FROM saved_posts sp WHERE sp.status_id = s.id AND sp.user_id = ${viewerParam})`
    : "FALSE";
  const repostedExpr = viewerParam
    ? `EXISTS (SELECT 1 FROM reposts rp2 WHERE rp2.status_id = s.id AND rp2.user_id = ${viewerParam})`
    : "FALSE";

  return runWithLoveReadConsistency(async () => {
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
         s.video_preview_public_id,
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
         u.name AS author_name,
         u.username AS author_username,
         u.avatar_url AS author_avatar_url, u.is_verified AS author_is_verified, u.verified_until AS author_verified_until,
         (SELECT COUNT(*)::int FROM status_reactions sr WHERE sr.status_id = s.id) AS reaction_count,
         s.comment_count,
         ${reactedExpr} AS reacted_by_me,
         ${savedExpr} AS saved_by_me,
         (SELECT COUNT(*)::int FROM reposts rp WHERE rp.status_id = s.id) AS repost_count,
         ${repostedExpr} AS reposted_by_me,
         sp.id AS space_id,
         sp.name AS space_name
       FROM user_statuses s
       JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
       LEFT JOIN spaces sp ON sp.id = s.space_id
       WHERE ${whereClause}
       ORDER BY s.created_at DESC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      listParams
    );

    const mapped = await Promise.all(rowsRes.rows.map(mapAndSignStatusRow));
    const withLove = await applyPendingLoveOverlay(mapped, viewerUserId);
    const [withMentions, withPolls] = await Promise.all([
      attachMentionsToStatuses(withLove),
      attachPollsToStatuses(withLove, viewerUserId),
    ]);
    const pollsById = new Map(withPolls.map((item) => [item.id, item.poll]));
    const items = withMentions.map((item) => ({
      ...item,
      poll: pollsById.get(item.id) ?? null,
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
  });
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

  return runWithLoveReadConsistency(async () => {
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
         s.video_preview_public_id,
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
         u.name AS author_name,
         u.username AS author_username,
         u.avatar_url AS author_avatar_url, u.is_verified AS author_is_verified, u.verified_until AS author_verified_until,
         (SELECT COUNT(*)::int FROM status_reactions sr WHERE sr.status_id = s.id) AS reaction_count,
         s.comment_count,
         EXISTS (SELECT 1 FROM status_reactions sr2 WHERE sr2.status_id = s.id AND sr2.user_id = $1) AS reacted_by_me,
         EXISTS (SELECT 1 FROM saved_posts sp2 WHERE sp2.status_id = s.id AND sp2.user_id = $1) AS saved_by_me,
         (SELECT COUNT(*)::int FROM reposts rp WHERE rp.status_id = s.id) AS repost_count,
         EXISTS (SELECT 1 FROM reposts rp2 WHERE rp2.status_id = s.id AND rp2.user_id = $1) AS reposted_by_me,
         sp.id AS space_id,
         sp.name AS space_name,
         COUNT(*) OVER()::int AS total_count
       FROM user_statuses s
       JOIN users u ON u.id = s.user_id
       LEFT JOIN spaces sp ON sp.id = s.space_id
         WHERE s.user_id = $1
           AND s.deleted_at IS NULL
         ORDER BY s.created_at DESC
         LIMIT $2 OFFSET $3`,
      [userId, limit, offset]
    );

    const total = Number(rowsRes.rows[0]?.total_count ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const mapped = await Promise.all(rowsRes.rows.map(mapAndSignStatusRow));
    const withLove = await applyPendingLoveOverlay(mapped, userId);
    const [withMentions, withPolls] = await Promise.all([
      attachMentionsToStatuses(withLove),
      attachPollsToStatuses(withLove, userId),
    ]);
    const pollsById = new Map(withPolls.map((item) => [item.id, item.poll]));
    const items = withMentions.map((item) => ({
      ...item,
      poll: pollsById.get(item.id) ?? null,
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
  });
}

export async function getStatusById(
  statusId: string,
  viewerUserId?: string
): Promise<StatusItem> {
  return runWithLoveReadConsistency(async () => {
    const params: unknown[] = [statusId];
    const viewerParam = viewerUserId ? `$${params.push(viewerUserId)}` : null;
    const reactedExpr = viewerParam
      ? `EXISTS (SELECT 1 FROM status_reactions sr2 WHERE sr2.status_id = s.id AND sr2.user_id = ${viewerParam})`
      : "FALSE";
    const savedExpr = viewerParam
      ? `EXISTS (SELECT 1 FROM saved_posts sp2 WHERE sp2.status_id = s.id AND sp2.user_id = ${viewerParam})`
      : "FALSE";
    const repostedExpr = viewerParam
      ? `EXISTS (SELECT 1 FROM reposts rp2 WHERE rp2.status_id = s.id AND rp2.user_id = ${viewerParam})`
      : "FALSE";
    const blockWhere = viewerParam
      ? `AND (
           s.user_id = ${viewerParam}
           OR NOT EXISTS (
             SELECT 1 FROM user_relationships ur
             WHERE ur.status = 'blocked'
               AND (
                 (ur.user_one_id = ${viewerParam} AND ur.user_two_id = s.user_id)
                 OR (ur.user_two_id = ${viewerParam} AND ur.user_one_id = s.user_id)
               )
           )
         )`
      : "";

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
         s.video_preview_public_id,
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
         u.name AS author_name,
         u.username AS author_username,
         u.avatar_url AS author_avatar_url, u.is_verified AS author_is_verified, u.verified_until AS author_verified_until,
         (SELECT COUNT(*)::int FROM status_reactions sr WHERE sr.status_id = s.id) AS reaction_count,
         s.comment_count,
         ${reactedExpr} AS reacted_by_me,
         ${savedExpr} AS saved_by_me,
         (SELECT COUNT(*)::int FROM reposts rp WHERE rp.status_id = s.id) AS repost_count,
         ${repostedExpr} AS reposted_by_me,
         sp.id AS space_id,
         sp.name AS space_name
        FROM user_statuses s
        JOIN users u ON u.id = s.user_id AND u.is_active = TRUE
        LEFT JOIN spaces sp ON sp.id = s.space_id
         WHERE s.id = $1
           AND s.deleted_at IS NULL
           AND s.visibility = 'public'
           ${blockWhere}`,
      params
    );

    if (!res.rows[0]) {
      throw new AppError("Status not found", 404, "STATUS_NOT_FOUND");
    }

    const mapped = await mapAndSignStatusRow(res.rows[0]);
    const overlaid = await applyPendingLoveOverlay([mapped], viewerUserId);
    const [withMentions, withPolls] = await Promise.all([
      attachMentionsToStatuses(overlaid),
      attachPollsToStatuses(overlaid, viewerUserId),
    ]);
    return {
      ...withMentions[0],
      poll: withPolls[0]?.poll ?? null,
    };
  });
}

export async function getStatusImageData(
  statusId: string,
  viewerId?: string
): Promise<{
  mimeType: string;
  data: Buffer;
  redirectUrl?: string;
}> {
  const params: unknown[] = [statusId];
  const blockFilter = viewerId
    ? `AND (
         s.user_id = $2
         OR NOT EXISTS (
           SELECT 1 FROM user_relationships ur
           WHERE ur.status = 'blocked'
             AND (
               (ur.user_one_id = $2 AND ur.user_two_id = s.user_id)
               OR (ur.user_two_id = $2 AND ur.user_one_id = s.user_id)
             )
         )
       )`
    : "";
  if (viewerId) {
    params.push(viewerId);
  }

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
       AND s.visibility = 'public'
       ${blockFilter}`,
    params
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
    video_preview_public_id?: string | null;
    audio_public_id: string | null;
    deleted_at: Date | null;
  }>(
    `SELECT id, user_id, image_public_id, video_public_id, video_preview_public_id, audio_public_id, deleted_at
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

  const voiceCommentAudioKeys = await withTransaction(async (client) => {
    // Lock the status row first so concurrent ad campaign creation serializes
    // with deletion in consistent lock order (user_statuses -> ad_campaigns).
    await client.query<{ id: string }>(
      `SELECT id
       FROM user_statuses
       WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL
       FOR UPDATE`,
      [statusId, userId]
    );

    const voiceCommentsRes = await client.query<{ audio_public_id: string }>(
      `SELECT audio_public_id
       FROM post_comments
       WHERE post_id = $1 AND type = 'audio' AND audio_public_id IS NOT NULL`,
      [statusId]
    );

    await client.query(
      `DELETE FROM notifications
       WHERE status_id = $1
          OR comment_id IN (SELECT id FROM post_comments WHERE post_id = $1)`,
      [statusId]
    );

    await refundLiveCampaignsForPost(client, statusId);

    const deletedRes = await client.query(
      `DELETE FROM user_statuses
       WHERE id = $1 AND user_id = $2`,
      [statusId, userId]
    );

    if (
      deletedRes &&
      typeof deletedRes.rowCount === "number" &&
      deletedRes.rowCount === 0
    ) {
      throw new AppError("Status not found", 404, "STATUS_NOT_FOUND");
    }

    return voiceCommentsRes.rows
      .map((r) => r.audio_public_id)
      .filter((k): k is string => Boolean(k));
  });

  messageBatcher.markStatusDeleted(statusId);
  messageBatcher.removeLoveForStatus(statusId);

  for (const audioKey of voiceCommentAudioKeys) {
    if (isB2Configured()) {
      void deleteB2File(audioKey).catch((err) => {
        console.error("[Statuses] Failed to delete B2 voice comment audio:", {
          key: audioKey,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  if (row.image_public_id) {
    if (row.image_public_id.startsWith("qmeet/statuses/")) {
      void deleteB2File(row.image_public_id).catch((err) => {
        console.error("[Statuses] Failed to delete B2 image:", {
          key: row.image_public_id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    } else {
      void deleteCloudinaryAsset(row.image_public_id, "image", "upload");
    }
  }
  if (row.video_public_id) {
    if (row.video_public_id.startsWith("qmeet/statuses/")) {
      void deleteB2File(row.video_public_id).catch((err) => {
        console.error("[Statuses] Failed to delete B2 video:", {
          key: row.video_public_id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    } else {
      void deleteCloudinaryAsset(row.video_public_id, "video", "upload");
    }
  }
  if (
    row.video_preview_public_id &&
    row.video_preview_public_id.startsWith("qmeet/statuses/")
  ) {
    void deleteB2File(row.video_preview_public_id).catch((err) => {
      console.error("[Statuses] Failed to delete B2 video preview:", {
        key: row.video_preview_public_id,
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
  if (row.audio_public_id) {
    if (row.audio_public_id.startsWith("qmeet/statuses/")) {
      void deleteB2File(row.audio_public_id).catch((err) => {
        console.error("[Statuses] Failed to delete B2 audio:", {
          key: row.audio_public_id,
          error: err instanceof Error ? err.message : String(err),
        });
      });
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
      `Caption cannot exceed ${MAX_STATUS_CAPTION_LENGTH} characters`,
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
    }>(
      `SELECT
         id,
         user_id,
         type,
         deleted_at
       FROM user_statuses
       WHERE id = $1
       FOR UPDATE`,
      [statusId]
    );
    const statusRow = existingRes.rows[0];
    if (!statusRow || statusRow.deleted_at) {
      throw new AppError("Status not found", 404, "STATUS_NOT_FOUND");
    }

    if (statusRow.user_id !== userId) {
      throw new AppError(
        "You can only edit your own post",
        403,
        "FORBIDDEN_STATUS_ACTION"
      );
    }

    if (statusRow.type === "poll") {
      throw new AppError(
        "Polls cannot be edited after creation",
        400,
        "POLL_NOT_EDITABLE"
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
          `Text Status cannot exceed ${MAX_TEXT_STATUS_LENGTH} characters`,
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
    await syncPostMentions(client, statusId, nextTextContent, userId, {
      isEdit: true,
      notify: false,
    });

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
    previewByteSize?: number;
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

  let preview: B2VideoStatusUploadAuth["preview"];
  if (
    typeof input.previewByteSize === "number" &&
    Number.isFinite(input.previewByteSize)
  ) {
    if (
      input.previewByteSize <= 0 ||
      input.previewByteSize > MAX_STATUS_VIDEO_PREVIEW_BYTES
    ) {
      throw new AppError(
        `Video preview exceeds maximum size of ${Math.round(MAX_STATUS_VIDEO_PREVIEW_BYTES / 1024)} KB`,
        413,
        "STATUS_VIDEO_PREVIEW_TOO_LARGE"
      );
    }
    const previewAuth = createSignedVideoPreviewUploadAuth({
      userId,
      maxBytes: Math.round(input.previewByteSize),
    });
    const previewObjectKey = `${previewAuth.folder}/${previewAuth.publicId}`;
    const previewUploadUrl = await getB2SignedUploadUrl(
      previewObjectKey,
      "image/webp",
      { expiresInSeconds: 900 }
    );
    preview = {
      uploadUrl: previewUploadUrl,
      publicId: previewAuth.publicId,
      objectKey: previewObjectKey,
      uploadToken: previewAuth.uploadToken,
      contentType: "image/webp",
      maxBytes: Math.round(input.previewByteSize),
    };
  }

  return {
    uploadUrl: b2UploadUrl,
    folder: b2Folder,
    publicId: auth.publicId,
    uploadToken: auth.uploadToken,
    publicUrl,
    ...(preview ? { preview } : {}),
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
    previewPublicId?: string;
    previewUploadToken?: string;
    spaceId?: string | null;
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

  const caption = input.caption?.trim() || null;
  if (caption && caption.length > MAX_STATUS_CAPTION_LENGTH) {
    throw new AppError(
      `Caption cannot exceed ${MAX_STATUS_CAPTION_LENGTH} characters`,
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

  let expectedPreviewPublicId: string | null = null;
  if (input.previewPublicId || input.previewUploadToken) {
    if (!input.previewPublicId || !input.previewUploadToken) {
      throw new AppError(
        "Both previewPublicId and previewUploadToken are required",
        400,
        "INVALID_VIDEO_PREVIEW_TOKEN"
      );
    }
    const previewToken = verifySignedVideoPreviewToken(
      input.previewUploadToken,
      userId
    );
    const derivedPreviewKey = `qmeet/statuses/${userId}/${previewToken.publicId}`;
    if (
      input.previewPublicId !== derivedPreviewKey ||
      !derivedPreviewKey.endsWith("-preview.webp")
    ) {
      throw new AppError(
        "Video preview object key does not match authorization",
        400,
        "INVALID_VIDEO_PREVIEW_TOKEN"
      );
    }
    expectedPreviewPublicId = derivedPreviewKey;
  }

  const spaceId = input.spaceId ?? null;
  let videoCreateResult: {
    statusId: string;
    mentionNotifications: Awaited<ReturnType<typeof syncPostMentions>>;
  };
  try {
    videoCreateResult = await withTransaction(async (client) => {
      await assertDailyPostLimitNotReached(client, userId);
      if (spaceId) {
        await assertSpaceExists(spaceId, client);
      }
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
           expires_at,
           video_preview_public_id,
           space_id
         )
          VALUES ($1, 'video', $2, $3, $4, $5, $6, $7, $8, $9, 'public', NULL, $10, $11)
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
          expectedPreviewPublicId,
          spaceId,
        ]
      );

      await recordRecentPostTimestamp(client, userId);
      await syncStatusHashtags(client, inserted.rows[0].id, caption ?? "");
      const createdMentions = caption
        ? await syncPostMentions(
            client,
            inserted.rows[0].id,
            caption,
            userId,
            { notify: true }
          )
        : [];
      return {
        statusId: inserted.rows[0].id,
        mentionNotifications: createdMentions,
      };
    });
  } catch (error) {
    if (isB2Configured()) {
      await deleteB2File(expectedB2PublicId).catch(() => {});
      if (expectedPreviewPublicId) {
        await deleteB2File(expectedPreviewPublicId).catch(() => {});
      }
    }
    throw error;
  }

  const status = await getStatusById(videoCreateResult.statusId, userId);
  emitPostMentionNotifications(videoCreateResult.mentionNotifications, {
    actorId: userId,
    actorName: status.author.name,
    statusId: status.id,
  });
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
    spaceId?: string | null;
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
  if (caption && caption.length > MAX_STATUS_CAPTION_LENGTH) {
    throw new AppError(
      `Caption cannot exceed ${MAX_STATUS_CAPTION_LENGTH} characters`,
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

  const spaceId = input.spaceId ?? null;
  let audioCreateResult: {
    statusId: string;
    mentionNotifications: Awaited<ReturnType<typeof syncPostMentions>>;
  };
  try {
    audioCreateResult = await withTransaction(async (client) => {
      await assertDailyPostLimitNotReached(client, userId);
      if (spaceId) {
        await assertSpaceExists(spaceId, client);
      }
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
           visibility,
           expires_at,
           space_id
         )
          VALUES ($1, 'audio', $2, $3, $4, $5, $6, $7, $8::jsonb, 'public', NULL, $9)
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
          spaceId,
        ]
      );

      await recordRecentPostTimestamp(client, userId);
      await syncStatusHashtags(client, inserted.rows[0].id, caption ?? "");
      const createdMentions = caption
        ? await syncPostMentions(
            client,
            inserted.rows[0].id,
            caption,
            userId,
            { notify: true }
          )
        : [];
      return {
        statusId: inserted.rows[0].id,
        mentionNotifications: createdMentions,
      };
    });
  } catch (error) {
    if (isB2Configured()) {
      await deleteB2File(expectedB2PublicId).catch(() => {});
    }
    throw error;
  }

  const status = await getStatusById(audioCreateResult.statusId, userId);
  emitPostMentionNotifications(audioCreateResult.mentionNotifications, {
    actorId: userId,
    actorName: status.author.name,
    statusId: status.id,
  });
  return status;
}

export async function sharePublicStatus(
  statusId: string,
  requesterId: string,
  conversationIds: string[]
): Promise<{ status: StatusItem; conversationIds: string[] }> {
  const status = await getStatusById(statusId, requesterId);

  const uniqueTargets = Array.from(new Set(conversationIds));
  await Promise.all(
    uniqueTargets.map((targetConvId) =>
      assertConversationParticipant(targetConvId, requesterId)
    )
  );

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
  const loveOp = messageBatcher.beginSendOperation();
  try {
    return await messageBatcher.runWithLoveKeyLock(statusId, userId, async () => {
      let reservation: QueueCapacityReservation | null = null;
      try {
        const status = await getStatusById(statusId, userId);

        const wasReacted = status.reactedByMe;
        const nextReacted =
          typeof desiredReacted === "boolean" ? desiredReacted : !wasReacted;
        const reactionCount =
          nextReacted === wasReacted
            ? status.reactionCount
            : nextReacted
              ? status.reactionCount + 1
              : Math.max(0, status.reactionCount - 1);

        if (messageBatcher.isStatusDeleted(statusId)) {
          throw new AppError("Status not found", 404, "STATUS_NOT_FOUND");
        }

        reservation = messageBatcher.reserveLoveCapacity(statusId, userId, {
          operation: loveOp,
        });

        // Policy: unliking keeps the historical notification; self-likes never
        // notify; a notification is created only when transitioning from
        // unliked -> liked. Write the notification BEFORE enqueueLove so a DB
        // error cannot leave a dangling RAM Like that suppresses retries.
        const createdNotification =
          !wasReacted && nextReacted
            ? await createStatusLikeNotification(
                { query },
                {
                  recipientId: status.userId,
                  actorId: userId,
                  statusId,
                }
              )
            : null;

        if (messageBatcher.isStatusDeleted(statusId)) {
          throw new AppError("Status not found", 404, "STATUS_NOT_FOUND");
        }

        messageBatcher.enqueueLove(
          {
            statusId,
            userId,
            reacted: nextReacted,
          },
          {
            operation: loveOp,
            reservation,
          }
        );

        const io = getSocketIO();
        if (io) {
          const targetRooms = Array.from(
            new Set([`user:${status.userId}`, `user:${userId}`, `status:${statusId}`])
          );
          io.to(targetRooms).emit(SOCKET_EVENTS.STATUS_REACTION_UPDATED, {
            statusId,
            reactionCount,
            userId,
            reacted: nextReacted,
          });
        }

        if (createdNotification) {
          getSocketIO()?.to(`user:${status.userId}`).emit(SOCKET_EVENTS.NOTIFICATION_NEW, {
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
          reactedByMe: nextReacted,
        };
      } finally {
        reservation?.release();
      }
    });
  } finally {
    loveOp.finish();
  }
}
